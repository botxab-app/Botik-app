import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';
import { apiRouter } from '../src/server/apiRouter';
import { signSessionToken } from '../src/server/cryptoService';
import { userStore } from '../src/server/userStore';
import {
  backtestService,
  BacktestHttpError,
  validateAndNormalizeBacktestRequest,
} from '../src/server/backtestService';

function startTestServer(): Promise<{ server: http.Server; baseUrl: string }> {
  const app = express();
  app.use('/api', apiRouter);
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('GET /api/backtest/capabilities returns modes, timeframes, limits, and commissions', async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    const res = await fetch(`${baseUrl}/api/backtest/capabilities`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.success, true);
    assert.ok(Array.isArray(body.data.modes));
    assert.equal(body.data.modes.length, 3);
    assert.deepEqual(
      body.data.modes.map((m: any) => m.id),
      ['m1_fast', 'm1_liquidity', 'ticks_real']
    );
    assert.ok(Array.isArray(body.data.timeframes));
    assert.ok(body.data.timeframes.includes('M5'));
    assert.equal(typeof body.data.brokerCommissions.bcs, 'number');
    assert.equal(body.data.limits.maxConcurrentPerUser, 1);
  } finally {
    server.close();
  }
});

test('POST /api/backtest/run rejects unauthenticated caller with 401', async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    const res = await fetch(`${baseUrl}/api/backtest/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticker: 'SBER', strategy: 'antigeil', mode: 'm1_fast' }),
    });
    assert.equal(res.status, 401);
    const body = (await res.json()) as any;
    assert.equal(body.success, false);
  } finally {
    server.close();
  }
});

test('POST /api/backtest/run enforces BOLA on botId and validates inputs', async () => {
  const users = userStore.getUsers();
  const nonAdmin = users.find((u) => u.role !== 'admin') || users[0];
  assert.ok(nonAdmin, 'Expected at least one user in userStore');

  const token = signSessionToken(
    nonAdmin.id,
    nonAdmin.email,
    nonAdmin.role,
    nonAdmin.tokenVersion || 0
  );

  const { server, baseUrl } = await startTestServer();
  try {
    // 1. BOLA check: botId owned by another user / nonexistent
    const foreignBotRes = await fetch(`${baseUrl}/api/backtest/run`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        botId: 'foreign-bot-999999',
        ticker: 'SBER',
        mode: 'm1_fast',
      }),
    });
    if (nonAdmin.role !== 'admin') {
      assert.equal(foreignBotRes.status, 403);
    }

    // 2. Invalid ticker
    const badTickerRes = await fetch(`${baseUrl}/api/backtest/run`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ ticker: 'SBER; rm -rf /', mode: 'm1_fast' }),
    });
    assert.equal(badTickerRes.status, 400);

    // 3. Invalid calendar date (Feb 31)
    const badDateRes = await fetch(`${baseUrl}/api/backtest/run`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        ticker: 'SBER',
        mode: 'm1_fast',
        startDate: '2026-02-31',
        endDate: '2026-03-02',
      }),
    });
    assert.equal(badDateRes.status, 400);

    // 4. Excessive date span for ticks_real (> 7 days)
    const spanRes = await fetch(`${baseUrl}/api/backtest/run`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        ticker: 'SBER',
        mode: 'ticks_real',
        startDate: '2026-04-01',
        endDate: '2026-04-20',
      }),
    });
    assert.equal(spanRes.status, 400);
    const spanJson = (await spanRes.json()) as any;
    assert.equal(spanJson.code, 'RANGE_LIMIT_EXCEEDED');
  } finally {
    server.close();
  }
});

test('validateAndNormalizeBacktestRequest merges owned bot config without leaking tokens', () => {
  const fakeUser: any = {
    id: 'test-user-1',
    email: 'test@example.com',
    name: 'Test User',
    role: 'trader',
    bots: [
      {
        id: 'my-bot-1',
        name: 'My Antigeil',
        ticker: 'gazp',
        botType: 'antigeil',
        E: 75000,
        P: 1.8,
        Z: 1.2,
        C: 0.7,
        startAmountM: 5000,
        brokerToken: 'SUPER_SECRET_TOKEN',
        refreshToken: 'SUPER_SECRET_REFRESH',
      },
    ],
  };

  const normalized = validateAndNormalizeBacktestRequest(
    {
      botId: 'my-bot-1',
      mode: 'm1_liquidity',
      timeframe: '15m',
      startDate: '2026-05-01',
      endDate: '2026-05-05',
      P: 2.2,
    },
    fakeUser
  );

  assert.equal(normalized.ticker, 'GAZP');
  assert.equal(normalized.strategy, 'antigeil');
  assert.equal(normalized.mode, 'm1_liquidity');
  assert.equal(normalized.timeframe, 'M15');
  assert.equal(normalized.E, 75000);
  assert.equal(normalized.P, 2.2);
  assert.equal(normalized.Z, 1.2);
  assert.equal(normalized.startAmountM, 5000);
  assert.equal((normalized as any).brokerToken, undefined);
  assert.equal((normalized as any).refreshToken, undefined);
});

test('backtestService enforces per-user concurrency lock and executes python via stdin cleanly', async () => {
  const fakeUser: any = {
    id: 'concurrent-test-user',
    email: 'conc@example.com',
    name: 'Concurrent',
    role: 'trader',
    bots: [],
  };

  // Run a tiny inline python script stub check? backtestService always invokes -m trading_bot.backtest_engine --json.
  // First verify concurrency limit by starting an immediately-failing or quick run alongside another if needed,
  // or by testing invalid payload timeout/abort cleanly.
  const ac = new AbortController();
  const run1 = backtestService.runBacktest(
    {
      ticker: 'SBER',
      strategy: 'antigeil',
      mode: 'm1_fast',
      startDate: '2026-05-01',
      endDate: '2026-05-02',
    },
    fakeUser,
    { signal: ac.signal, skipRateLimit: true }
  );

  // Immediately attempt second concurrent run for the same user -> must reject with 429
  await assert.rejects(
    () =>
      backtestService.runBacktest(
        {
          ticker: 'SBER',
          strategy: 'antigeil',
          mode: 'm1_fast',
          startDate: '2026-05-01',
          endDate: '2026-05-02',
        },
        fakeUser,
        { skipRateLimit: true }
      ),
    (err: any) => err instanceof BacktestHttpError && err.status === 429
  );

  ac.abort();
  await assert.rejects(
    () => run1,
    (err: any) => err instanceof BacktestHttpError && err.status === 499
  );
});

test('POST /api/backtest/run executes real Python backtest_engine end-to-end and returns JSON report', async () => {
  const ticker = 'ZZTST';
  const cacheBase = path.join(process.cwd(), 'bot_data', 'backtest_cache');
  const metaPath = path.join(cacheBase, 'meta', `${ticker}.json`);
  const m1Dir = path.join(cacheBase, 'm1', ticker);

  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  fs.mkdirSync(m1Dir, { recursive: true });

  fs.writeFileSync(
    metaPath,
    JSON.stringify({
      ticker,
      lot_size: 10,
      price_step: 0.01,
      price_scale: 2,
      can_short: true,
      class_code: 'TQBR',
      settle_code: 'T1',
      name: 'Test Ticker',
      currency: 'RUB',
    }),
    'utf-8'
  );

  // Create deterministic M1 candles for 2026-01-12 (MSK) and 2026-01-13 (MSK) + empty warmup days so zero network requests happen
  const buildM1Day = (mskDay: string, prices: number[]) => {
    const out: any[] = [];
    for (let i = 0; i < prices.length; i++) {
      const totalMin = 10 * 60 + i;
      const hhMsk = Math.floor(totalMin / 60);
      const mm = totalMin % 60;
      const hhUtc = hhMsk - 3;
      const timeIso = `${mskDay}T${String(hhUtc).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00Z`;
      const p = prices[i];
      out.push({
        time: timeIso,
        open: p,
        high: Number((p + 0.4).toFixed(2)),
        low: Number((p - 0.4).toFixed(2)),
        close: Number((p + 0.1).toFixed(2)),
        volume: 5000,
      });
    }
    return out;
  };

  for (let d = 1; d <= 12; d++) {
    const dayStr = `2026-01-${String(d).padStart(2, '0')}`;
    const candles =
      d === 12
        ? buildM1Day(dayStr, [100, 99.2, 98.5, 99.6, 100.8, 101.2])
        : buildM1Day(dayStr, [100, 100.1, 100.2, 100.0]);
    fs.writeFileSync(path.join(m1Dir, `${dayStr}.json.gz`), zlib.gzipSync(JSON.stringify(candles)));
  }

  const users = userStore.getUsers();
  const caller = users[0];
  assert.ok(caller, 'Expected at least one user');
  const token = signSessionToken(caller.id, caller.email, caller.role, caller.tokenVersion || 0);

  const { server, baseUrl } = await startTestServer();
  try {
    const res = await fetch(`${baseUrl}/api/backtest/run`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        ticker,
        strategy: 'antigeil',
        mode: 'm1_fast',
        timeframe: 'M5',
        broker: 'bcs',
        startDate: '2026-01-12',
        endDate: '2026-01-12',
        E: 50000,
        P: 1.0,
        Z: 0.8,
        C: 0.8,
        warmupBars: 20,
      }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.success, true);
    assert.equal(body.data.ok, true);
    assert.equal(body.data.strategy, 'antigeil');
    assert.equal(body.data.mode, 'm1_fast');
    assert.ok(body.data.summary);
    assert.ok(Array.isArray(body.data.equity_curve));
    assert.ok(Array.isArray(body.data.candles));
    assert.ok(body.data.summary.cycles_completed >= 1);
  } finally {
    server.close();
    try {
      fs.rmSync(metaPath, { force: true });
      fs.rmSync(m1Dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

