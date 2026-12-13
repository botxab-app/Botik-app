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
import { backtestStore } from '../src/server/backtestStore';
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
    assert.equal(body.data.modes.length, 4);
    assert.deepEqual(
      body.data.modes.map((m: any) => m.id),
      ['tf_closed', 'm1_fast', 'm1_liquidity', 'ticks_real']
    );
    assert.ok(Array.isArray(body.data.timeframes));
    assert.ok(body.data.timeframes.includes('M5'));
    assert.equal(typeof body.data.brokerCommissions.bcs, 'number');
    assert.equal(typeof body.data.brokerFuturesCommissions?.bcs, 'number');
    assert.equal(body.data.brokerFuturesCommissions.bcs, 0.00025);
    assert.equal(body.data.brokerFuturesCommissions.tbank, 0.0004);
    assert.ok(Array.isArray(body.data.brokerFuturesTariffs?.tbank));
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
    assert.equal(typeof body.data.runId, 'string');

    // Verify saving via lightweight runId payload (without re-uploading report)
    const lightSaveRes = await fetch(`${baseUrl}/api/backtests/saved`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        runId: body.data.runId,
        title: 'Saved via runId cache',
        params: { ticker, strategy: 'antigeil', mode: 'm1_fast', timeframe: 'M5' },
        isPublic: true,
        includeConfig: true,
      }),
    });
    assert.equal(lightSaveRes.status, 201);
    const lightSaveJson = (await lightSaveRes.json()) as any;
    assert.equal(lightSaveJson.success, true);
    assert.equal(lightSaveJson.data.title, 'Saved via runId cache');
    assert.ok(Array.isArray(lightSaveJson.data.report.candles));

    await fetch(`${baseUrl}/api/backtests/saved/${lightSaveJson.data.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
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

test('Saved & Shared Backtests API: save, list, BOLA, public share, includeConfig stripping, and delete', async () => {
  const users = userStore.getUsers();
  assert.ok(users.length >= 2, 'Expected at least two users in userStore');
  const owner = users.find((u) => u.role !== 'admin') || users[0];
  const otherUser = users.find((u) => u.id !== owner.id && u.role !== 'admin') || users[1];

  const ownerToken = signSessionToken(owner.id, owner.email, owner.role, owner.tokenVersion || 0);
  const otherToken = signSessionToken(
    otherUser.id,
    otherUser.email,
    otherUser.role,
    otherUser.tokenVersion || 0
  );

  const mockReport: any = {
    ok: true,
    strategy: 'antigeil',
    mode: 'm1_fast',
    broker_profile: 'bcs',
    commission_rate: 0.0003,
    elapsed_ms: 120,
    dataset: {
      ticker: 'SBER',
      timeframe: 'M5',
      interval_minutes: 5,
      start_utc: '2026-01-10T07:00:00Z',
      end_utc: '2026-01-12T15:00:00Z',
      warmup_m1_count: 100,
      m1_count: 500,
      warmup_tf_count: 20,
      tf_count: 100,
      ticks_count: 2000,
      real_ticks_count: 0,
      synthetic_ticks_count: 2000,
      ticks_source: 'none',
      lot_size: 10,
      price_step: 0.01,
      price_scale: 2,
    },
    summary: {
      initial_cash: 50000,
      final_equity: 52500,
      net_profit_rub: 2500,
      net_profit_pct: 5.0,
      realized_pnl_rub: 2500,
      unrealized_pnl_rub: 0,
      total_commission_rub: 45,
      max_drawdown_rub: 400,
      max_drawdown_pct: 0.8,
      buy_and_hold_pct: 1.2,
      total_trades: 4,
      win_trades: 4,
      loss_trades: 0,
      win_rate_pct: 100,
      profit_factor: null,
      avg_win_rub: 625,
      avg_loss_rub: 0,
      total_fills: 8,
      open_position_at_end: null,
      cycles_completed: 4,
    },
    trades: [],
    fills: [],
    equity_curve: [
      {
        ts_ms: 1768028400000,
        time: '2026-01-10T07:00:00Z',
        price: 270,
        equity: 50000,
        cash: 50000,
        position_qty: 0,
        drawdown_rub: 0,
        drawdown_pct: 0,
      },
    ],
    candles: [
      {
        time: '2026-01-10T07:00:00Z',
        open: 270,
        high: 271,
        low: 269,
        close: 270.5,
        volume: 1000,
        fast_ma: 270.1,
        slow_ma: 269.8,
      },
    ],
  };

  const { server, baseUrl } = await startTestServer();
  let createdId = '';
  try {
    // 1. Unauthenticated save rejected
    const unauthSave = await fetch(`${baseUrl}/api/backtests/saved`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: { ticker: 'SBER' }, report: mockReport }),
    });
    assert.equal(unauthSave.status, 401);

    // 2. Save backtest as owner (stripping sensitive token if passed)
    const saveRes = await fetch(`${baseUrl}/api/backtests/saved`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({
        title: 'SBER Test Run',
        params: {
          strategy: 'antigeil',
          mode: 'm1_fast',
          ticker: 'SBER',
          timeframe: 'M5',
          E: 50000,
          P: 1.5,
          Z: 0.8,
          C: 0.8,
          brokerToken: 'SECRET_SHOULD_BE_STRIPPED',
        },
        report: mockReport,
        isPublic: false,
        includeConfig: false,
      }),
    });
    assert.equal(saveRes.status, 201);
    const saveJson = (await saveRes.json()) as any;
    assert.equal(saveJson.success, true);
    createdId = saveJson.data.id;
    const shareToken = saveJson.data.shareToken;
    assert.ok(createdId);
    assert.ok(shareToken);
    assert.equal(saveJson.data.params.brokerToken, undefined);
    assert.equal(saveJson.data.params.P, 1.5);

    // 3. Owner sees it in list
    const listRes = await fetch(`${baseUrl}/api/backtests/saved`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as any;
    assert.ok(listJson.data.some((item: any) => item.id === createdId));

    // 4. BOLA: another user cannot read/patch/delete owner's private backtest
    if (otherUser.role !== 'admin') {
      const otherGet = await fetch(`${baseUrl}/api/backtests/saved/${createdId}`, {
        headers: { Authorization: `Bearer ${otherToken}` },
      });
      assert.equal(otherGet.status, 403);

      const otherPatch = await fetch(`${baseUrl}/api/backtests/saved/${createdId}/share`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${otherToken}`,
        },
        body: JSON.stringify({ isPublic: true }),
      });
      assert.equal(otherPatch.status, 403);
    }

    // 5. Public endpoint hides private backtest from guests
    const guestPrivateRes = await fetch(`${baseUrl}/api/backtests/shared/${shareToken}`);
    assert.equal(guestPrivateRes.status, 404);

    // 6. Owner enables public sharing (with includeConfig = false)
    const sharePatch = await fetch(`${baseUrl}/api/backtests/saved/${createdId}/share`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ isPublic: true, includeConfig: false }),
    });
    assert.equal(sharePatch.status, 200);
    const patchJson = (await sharePatch.json()) as any;
    assert.equal(patchJson.data.isPublic, true);

    // 7. Guest can now fetch shared report, and strategy params + MA indicators are stripped
    const guestPublicRes = await fetch(`${baseUrl}/api/backtests/shared/${shareToken}`);
    assert.equal(guestPublicRes.status, 200);
    const guestPublicJson = (await guestPublicRes.json()) as any;
    assert.equal(guestPublicJson.success, true);
    assert.equal(guestPublicJson.data.params.ticker, 'SBER');
    assert.equal(guestPublicJson.data.params.P, undefined);
    assert.equal(guestPublicJson.data.params.Z, undefined);
    assert.equal(guestPublicJson.data.report.candles[0].fast_ma, undefined);
    assert.equal(guestPublicJson.data.viewsCount, 1);

    // 8. Delete backtest as owner
    const delRes = await fetch(`${baseUrl}/api/backtests/saved/${createdId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(delRes.status, 200);
    createdId = '';
  } finally {
    if (createdId) {
      await fetch(`${baseUrl}/api/backtests/saved/${createdId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ownerToken}` },
      }).catch(() => {});
    }
    server.close();
  }
});

test('Marketplace verified backtest attachment enforces ownership and hides strategy params until purchased', async () => {
  const users = userStore.getUsers();
  assert.ok(users.length >= 2, 'Expected at least two users in userStore');
  const owner = users.find((u) => u.role !== 'admin') || users[0];
  const otherUser = users.find((u) => u.id !== owner.id && u.role !== 'admin') || users[1];

  const ownerToken = signSessionToken(owner.id, owner.email, owner.role, owner.tokenVersion || 0);
  const otherToken = signSessionToken(
    otherUser.id,
    otherUser.email,
    otherUser.role,
    otherUser.tokenVersion || 0
  );

  const mockReport: any = {
    ok: true,
    strategy: 'antigeil',
    mode: 'm1_fast',
    broker_profile: 'bcs',
    commission_rate: 0.0003,
    elapsed_ms: 90,
    dataset: {
      ticker: 'SBER',
      timeframe: 'M5',
      interval_minutes: 5,
      start_utc: '2026-01-10T07:00:00Z',
      end_utc: '2026-01-12T15:00:00Z',
      warmup_m1_count: 50,
      m1_count: 300,
      warmup_tf_count: 10,
      tf_count: 60,
      ticks_count: 1000,
      real_ticks_count: 0,
      synthetic_ticks_count: 1000,
      ticks_source: 'none',
      lot_size: 10,
      price_step: 0.01,
      price_scale: 2,
    },
    summary: {
      initial_cash: 50000,
      final_equity: 56000,
      net_profit_rub: 6000,
      net_profit_pct: 12.0,
      realized_pnl_rub: 6000,
      unrealized_pnl_rub: 0,
      total_commission_rub: 30,
      max_drawdown_rub: 500,
      max_drawdown_pct: 1.0,
      buy_and_hold_pct: 2.0,
      total_trades: 6,
      win_trades: 5,
      loss_trades: 1,
      win_rate_pct: 83.3,
      profit_factor: 4.5,
      avg_win_rub: 1300,
      avg_loss_rub: -500,
      total_fills: 12,
      open_position_at_end: null,
      cycles_completed: 6,
    },
    trades: [],
    fills: [],
    equity_curve: [
      {
        ts_ms: 1768028400000,
        time: '2026-01-10T07:00:00Z',
        price: 270,
        equity: 50000,
        cash: 50000,
        position_qty: 0,
        drawdown_rub: 0,
        drawdown_pct: 0,
      },
    ],
    candles: [
      {
        time: '2026-01-10T07:00:00Z',
        open: 270,
        high: 271,
        low: 269,
        close: 270.5,
        volume: 1000,
        fast_ma: 270.2,
        slow_ma: 269.5,
      },
    ],
  };

  const { server, baseUrl } = await startTestServer();
  let savedBtId = '';
  let publishedMktId = '';
  const origOwnerPresets = Array.isArray(owner.customPresets) ? [...owner.customPresets] : [];

  try {
    // 1. Owner saves a backtest with includeConfig: true
    const saveRes = await fetch(`${baseUrl}/api/backtests/saved`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({
        title: 'SBER MKT Verified Test',
        params: {
          strategy: 'antigeil',
          mode: 'm1_fast',
          ticker: 'SBER',
          timeframe: 'M5',
          E: 50000,
          P: 1.75,
          Z: 0.95,
          C: 0.7,
        },
        report: mockReport,
        isPublic: true,
        includeConfig: true,
      }),
    });
    assert.equal(saveRes.status, 201);
    const saveJson = (await saveRes.json()) as any;
    savedBtId = saveJson.data.id;

    // 2. BOLA: Another user cannot attach owner's saved backtest to their own marketplace preset
    const foreignAttachRes = await fetch(`${baseUrl}/api/marketplace/publish`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${otherToken}`,
      },
      body: JSON.stringify({
        preset: {
          id: `custom-foreign-${Date.now()}`,
          name: 'Foreign Preset Attempt',
          badge: 'Тест',
          description: '',
          icon: 'Zap',
          explanation: 'Test',
          recommendedWallet: 50000,
          C: 0.8,
          P: 1.5,
          Z: 0.8,
          orderType: 'market',
          riskLevel: 'medium',
          tags: ['SBER'],
          ticker: 'SBER',
          botType: 'antigeil',
          pnlPct: 5,
          tradesCount: 3,
          cyclesCompleted: 3,
          verifiedBacktestId: savedBtId,
        },
        priceBonus: 25,
        liveMetrics: { pnlPct: 5, tradesCount: 3, cyclesCompleted: 3 },
      }),
    });
    assert.equal(foreignAttachRes.status, 403);

    // 3. Owner attaches their own backtest (even passing spoofed summary -> server must override it)
    const ownerPubRes = await fetch(`${baseUrl}/api/marketplace/publish`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({
        preset: {
          id: `custom-verified-${Date.now()}`,
          name: 'Verified Backtest Strategy',
          badge: 'Проверенный',
          description: 'С прикреплённым отчётом',
          icon: 'ShieldCheck',
          explanation: 'Test',
          recommendedWallet: 50000,
          C: 0.7,
          P: 1.75,
          Z: 0.95,
          orderType: 'limit',
          riskLevel: 'low',
          tags: ['SBER'],
          ticker: 'SBER',
          botType: 'antigeil',
          pnlPct: 12.0,
          tradesCount: 6,
          cyclesCompleted: 6,
          verifiedBacktestId: savedBtId,
          verifiedBacktestSummary: {
            backtestId: savedBtId,
            title: 'SPOOFED',
            ticker: 'SBER',
            strategy: 'antigeil',
            timeframe: 'M5',
            mode: 'm1_fast',
            startDate: '2026-01-10',
            endDate: '2026-01-12',
            netProfitPct: 999.9,
            maxDrawdownPct: 0.01,
            winRatePct: 100,
            totalTrades: 999,
          },
        },
        priceBonus: 50,
        liveMetrics: { pnlPct: 12.0, tradesCount: 6, cyclesCompleted: 6 },
      }),
    });
    assert.equal(ownerPubRes.status, 200);
    const ownerPubJson = (await ownerPubRes.json()) as any;
    assert.equal(ownerPubJson.success, true);
    publishedMktId = ownerPubJson.data.id;
    assert.equal(ownerPubJson.data.verifiedBacktest.title, 'SBER MKT Verified Test');
    assert.equal(ownerPubJson.data.verifiedBacktest.netProfitPct, 12);
    assert.equal(ownerPubJson.data.verifiedBacktest.shareToken, undefined);

    // 4. Unpurchased buyer inspects attached backtest -> sees equity/report, but strategy params, MA overlays, and shareToken are stripped!
    const unpurchasedBtRes = await fetch(`${baseUrl}/api/marketplace/${publishedMktId}/backtest`, {
      headers: { Authorization: `Bearer ${otherToken}` },
    });
    assert.equal(unpurchasedBtRes.status, 200);
    const unpurchasedBtJson = (await unpurchasedBtRes.json()) as any;
    assert.equal(unpurchasedBtJson.success, true);
    assert.equal(unpurchasedBtJson.data.includeConfig, false);
    assert.equal(unpurchasedBtJson.data.shareToken, '');
    assert.equal(unpurchasedBtJson.data.params.P, undefined);
    assert.equal(unpurchasedBtJson.data.params.Z, undefined);
    assert.equal(unpurchasedBtJson.data.report.candles[0].fast_ma, undefined);
    assert.equal(unpurchasedBtJson.data.report.summary.net_profit_pct, 12);

    // 5. Author inspects attached backtest -> sees full strategy params and MA overlays
    const authorBtRes = await fetch(`${baseUrl}/api/marketplace/${publishedMktId}/backtest`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(authorBtRes.status, 200);
    const authorBtJson = (await authorBtRes.json()) as any;
    assert.equal(authorBtJson.success, true);
    assert.equal(authorBtJson.data.includeConfig, true);
    assert.equal(authorBtJson.data.params.P, 1.75);
    assert.equal(authorBtJson.data.report.candles[0].fast_ma, 270.2);
  } finally {
    if (publishedMktId) {
      await fetch(`${baseUrl}/api/marketplace/${publishedMktId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ownerToken}` },
      }).catch(() => {});
    }
    if (savedBtId) {
      await fetch(`${baseUrl}/api/backtests/saved/${savedBtId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ownerToken}` },
      }).catch(() => {});
    }
    userStore.saveUserData(owner.id, { customPresets: origOwnerPresets });
    server.close();
  }
});

test('validateAndNormalizeBacktestRequest normalizes futures strategy, SPBFUT/both defaults, and FORTS params', () => {
  const fakeUser: any = {
    id: 'fut-user-1',
    email: 'fut@example.com',
    name: 'Futures Trader',
    role: 'trader',
    bots: [
      {
        id: 'fut-bot-1',
        name: 'SiH7 Trend Futures',
        ticker: 'SiH7',
        classCode: 'SPBFUT',
        botType: 'futures',
        timeframe: 'M15',
        tradeMode: 'both',
        maxContracts: 5,
        closeBeforeExpirationDays: 2,
        autoCloseOnExpiration: true,
        avoidClearingMinutes: 3,
        fallbackStepPrice: 1.0,
        fallbackInitialMargin: 12000,
        brokerToken: 'SECRET_SHOULD_NOT_LEAK',
      },
    ],
  };

  const fromBot = validateAndNormalizeBacktestRequest(
    {
      botId: 'fut-bot-1',
      mode: 'tf_closed',
      startDate: '2026-04-01',
      endDate: '2026-04-15',
    },
    fakeUser
  );

  assert.equal(fromBot.strategy, 'futures');
  assert.equal(fromBot.ticker, 'SIH7');
  assert.equal(fromBot.class_code, 'SPBFUT');
  assert.equal(fromBot.trade_mode, 'both');
  assert.equal(fromBot.max_contracts, 5);
  assert.equal(fromBot.close_before_expiration_days, 2);
  assert.equal(fromBot.auto_close_on_expiration, true);
  assert.equal(fromBot.avoid_clearing_minutes, 3);
  assert.equal(fromBot.fallback_step_price, 1);
  assert.equal(fromBot.fallback_initial_margin, 12000);
  assert.equal((fromBot as any).brokerToken, undefined);

  // Auto-detect strategy='futures' and trade_mode='both' when classCode is SPBFUT
  const directFutures = validateAndNormalizeBacktestRequest(
    {
      ticker: 'BRM7',
      classCode: 'SPBFUT',
      mode: 'm1_fast',
      startDate: '2026-05-01',
      endDate: '2026-05-07',
    },
    fakeUser
  );

  assert.equal(directFutures.strategy, 'futures');
  assert.equal(directFutures.class_code, 'SPBFUT');
  assert.equal(directFutures.trade_mode, 'both');
});

test('POST /api/backtest/run executes FORTS futures backtest end-to-end and saves with classCode=SPBFUT', async () => {
  const ticker = 'ZZFUT';
  const cacheKey = `${ticker}__SPBFUT`;
  const cacheBase = path.join(process.cwd(), 'bot_data', 'backtest_cache');
  const metaPath = path.join(cacheBase, 'meta', `${cacheKey}.json`);
  const m1Dir = path.join(cacheBase, 'm1', cacheKey);

  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  fs.mkdirSync(m1Dir, { recursive: true });

  fs.writeFileSync(
    metaPath,
    JSON.stringify({
      ticker,
      lot_size: 1,
      price_step: 0.01,
      price_scale: 2,
      can_short: true,
      class_code: 'SPBFUT',
      settle_code: 'T0',
      name: 'Test Futures BR',
      currency: 'RUB',
      step_price: 7.8,
      initial_margin_buy: 15000,
      initial_margin_sell: 15000,
      expiration_date: '2026-06-01',
      basic_asset: 'BR',
    }),
    'utf-8'
  );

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
        high: Number((p + 0.05).toFixed(2)),
        low: Number((p - 0.05).toFixed(2)),
        close: p,
        volume: 5000,
      });
    }
    return out;
  };

  for (let d = 1; d <= 12; d++) {
    const dayStr = `2026-02-${String(d).padStart(2, '0')}`;
    const candles =
      d === 12
        ? buildM1Day(dayStr, [70, 70.1, 70.3, 70.6, 71.0, 71.4, 71.8, 72.0, 71.5, 70.8, 70.2, 69.8])
        : buildM1Day(dayStr, [70, 70, 70, 70, 70]);
    fs.writeFileSync(path.join(m1Dir, `${dayStr}.json.gz`), zlib.gzipSync(JSON.stringify(candles)));
  }

  const users = userStore.getUsers();
  const caller = users[0];
  assert.ok(caller, 'Expected at least one user');
  const token = signSessionToken(caller.id, caller.email, caller.role, caller.tokenVersion || 0);

  const { server, baseUrl } = await startTestServer();
  let savedId = '';
  try {
    const res = await fetch(`${baseUrl}/api/backtest/run`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        ticker,
        classCode: 'SPBFUT',
        strategy: 'futures',
        mode: 'm1_fast',
        timeframe: 'M5',
        broker: 'bcs',
        startDate: '2026-02-12',
        endDate: '2026-02-12',
        initialCash: 150000,
        tradeMode: 'both',
        maxContracts: 3,
        avoidClearingMinutes: 2,
        closeBeforeExpirationDays: 1,
        autoCloseOnExpiration: false,
        strategies: ['ma_cross'],
        fastPeriod: 2,
        slowPeriod: 5,
        adverseExitPercent: 0.8,
        warmupBars: 20,
      }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.success, true);
    assert.equal(body.data.ok, true);
    assert.equal(body.data.strategy, 'futures');
    assert.equal(body.data.dataset.is_futures, true);
    assert.equal(body.data.dataset.class_code, 'SPBFUT');
    assert.equal(body.data.summary.step_price, 7.8);
    assert.equal(body.data.summary.max_contracts, 3);
    assert.ok(Array.isArray(body.data.warnings));
    assert.ok(body.data.warnings.some((w: any) => w.code === 'constant_futures_spec'));
    assert.ok(body.data.warnings.some((w: any) => w.code === 'early_low_liquidity'));
    assert.ok(body.data.commission_info && body.data.commission_info.mode === 'percent');

    // Save solely by runId (no body.params) -> backtestStore must normalize snake_case storedParams to camelCase
    const saveRes = await fetch(`${baseUrl}/api/backtests/saved`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        runId: body.data.runId,
        isPublic: false,
        includeConfig: true,
      }),
    });
    assert.equal(saveRes.status, 201);
    const saveJson = (await saveRes.json()) as any;
    savedId = saveJson.data.id;
    assert.equal(saveJson.data.params.strategy, 'futures');
    assert.equal(saveJson.data.params.classCode, 'SPBFUT');
    assert.equal(saveJson.data.params.tradeMode, 'both');
    assert.equal(saveJson.data.params.maxContracts, 3);
    assert.equal(saveJson.data.params.avoidClearingMinutes, 2);
    assert.ok(saveJson.data.title.includes('Futures'));
  } finally {
    if (savedId) {
      await fetch(`${baseUrl}/api/backtests/saved/${savedId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => {});
    }
    server.close();
    try {
      fs.rmSync(metaPath, { force: true });
      fs.rmSync(m1Dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

test('validateAndNormalizeBacktestRequest clears bot FORTS overrides on explicit null and rejects invalid maxContracts', () => {
  const fakeUser: any = {
    id: 'fut-clear-user',
    email: 'futclear@example.com',
    name: 'Futures Clear',
    role: 'trader',
    bots: [
      {
        id: 'fut-bot-overrides',
        name: 'BR Override Bot',
        ticker: 'BRH7',
        classCode: 'SPBFUT',
        botType: 'futures',
        maxContracts: 5,
        fallbackStepPrice: 7.8,
        fallbackInitialMargin: 15000,
      },
    ],
  };

  const cleared = validateAndNormalizeBacktestRequest(
    {
      botId: 'fut-bot-overrides',
      mode: 'm1_fast',
      startDate: '2026-04-01',
      endDate: '2026-04-05',
      maxContracts: null,
      fallbackStepPrice: null,
      fallbackInitialMargin: '',
    },
    fakeUser
  );

  assert.equal(cleared.max_contracts, undefined);
  assert.equal(cleared.fallback_step_price, undefined);
  assert.equal(cleared.fallback_initial_margin, undefined);

  for (const badVal of [-5, 0, 'abc']) {
    assert.throws(
      () =>
        validateAndNormalizeBacktestRequest(
          {
            ticker: 'BRH7',
            classCode: 'SPBFUT',
            strategy: 'futures',
            mode: 'm1_fast',
            startDate: '2026-04-01',
            endDate: '2026-04-05',
            maxContracts: badVal,
          },
          fakeUser
        ),
      (err: any) =>
        err instanceof BacktestHttpError &&
        err.status === 400 &&
        (err.code === 'OUT_OF_RANGE' || err.code === 'INVALID_NUMBER')
    );
  }
});

test('validateAndNormalizeBacktestRequest normalizes futures per_contract commission tariff and exchange fee', () => {
  const fakeUser: any = {
    id: 'fut-tariff-user',
    email: 'futtariff@example.com',
    name: 'Tariff Trader',
    role: 'trader',
    bots: [],
  };

  const normalized = validateAndNormalizeBacktestRequest(
    {
      ticker: 'SIM7',
      classCode: 'SPBFUT',
      strategy: 'futures',
      mode: 'm1_fast',
      broker: 'bcs',
      startDate: '2026-04-01',
      endDate: '2026-04-05',
      commissionMode: 'per_contract',
      commissionPerContract: 3.0,
      exchangeFeePerContract: 1.5,
      commissionTariff: 'bcs_per_contract',
    },
    fakeUser
  );

  assert.equal(normalized.commission_mode, 'per_contract');
  assert.equal(normalized.commission_per_contract, 3.0);
  assert.equal(normalized.exchange_fee_per_contract, 1.5);
  assert.equal(normalized.commission_tariff, 'bcs_per_contract');
  assert.equal(normalized.auto_close_on_expiration, true);
  assert.equal(normalized.allow_min_one_contract, false);

  const normalizedOptIn = validateAndNormalizeBacktestRequest(
    {
      ticker: 'SIM7',
      classCode: 'SPBFUT',
      strategy: 'futures',
      mode: 'm1_fast',
      broker: 'tbank',
      startDate: '2026-04-01',
      endDate: '2026-04-05',
      allowMinOneContract: true,
      autoCloseOnExpiration: false,
    },
    fakeUser
  );
  assert.equal(normalizedOptIn.allow_min_one_contract, true);
  assert.equal(normalizedOptIn.auto_close_on_expiration, false);
});

test('validateAndNormalizeBacktestRequest handles Elliott Wave strategy, aliases, warmup default=600, and strict bounds', () => {
  const fakeUser: any = {
    id: 'ew-user-1',
    email: 'ew@example.com',
    name: 'Elliott Trader',
    role: 'trader',
    bots: [
      {
        id: 'ew-bot-1',
        name: 'SBER Elliott Bot',
        ticker: 'SBER',
        botType: 'multik',
        strategies: ['elliott_wave'],
        useElliott: true,
        elliottZigzagPct: 1.1,
        elliottPivotBars: 4,
        elliottClusterTolerancePct: 0.6,
        elliottRequireConfirmation: false,
      },
    ],
  };

  // Alias normalization in strategies & strategyWeights + auto multik + 600 warmup bars
  const normalizedAlias = validateAndNormalizeBacktestRequest(
    {
      ticker: 'GAZP',
      mode: 'm1_fast',
      startDate: '2026-04-01',
      endDate: '2026-04-10',
      strategies: ['elliott', 'macd'],
      strategyWeights: { elliottwave: 2.5, macd: 1.0 },
      elliottZigzagPct: 1.25,
      elliottPivotBars: 5,
      elliottClusterTolerancePct: 0.5,
      elliottRequireConfirmation: false,
    },
    fakeUser
  );

  assert.equal(normalizedAlias.strategy, 'multik');
  assert.equal(normalizedAlias.use_elliott, true);
  assert.deepEqual(normalizedAlias.strategies, ['elliott_wave', 'macd']);
  assert.deepEqual(normalizedAlias.strategy_weights, { elliott_wave: 2.5, macd: 1.0 });
  assert.equal(normalizedAlias.warmup_bars, 600);
  assert.equal(normalizedAlias.elliott_zigzag_pct, 1.25);
  assert.equal(normalizedAlias.elliott_pivot_bars, 5);
  assert.equal(normalizedAlias.elliott_cluster_tolerance_pct, 0.5);
  assert.equal(normalizedAlias.elliott_require_confirmation, false);

  // Owned bot inheritance
  const inheritedFromBot = validateAndNormalizeBacktestRequest(
    {
      botId: 'ew-bot-1',
      mode: 'm1_fast',
      startDate: '2026-04-01',
      endDate: '2026-04-10',
    },
    fakeUser
  );
  assert.equal(inheritedFromBot.use_elliott, true);
  assert.equal(inheritedFromBot.warmup_bars, 600);
  assert.equal(inheritedFromBot.elliott_zigzag_pct, 1.1);
  assert.equal(inheritedFromBot.elliott_pivot_bars, 4);
  assert.equal(inheritedFromBot.elliott_cluster_tolerance_pct, 0.6);
  assert.equal(inheritedFromBot.elliott_require_confirmation, false);

  // Strict bounds validation
  for (const invalidPatch of [
    { elliottZigzagPct: 50 },
    { elliottZigzagPct: 0.01 },
    { elliottPivotBars: 0 },
    { elliottPivotBars: 25 },
    { elliottClusterTolerancePct: -1 },
  ]) {
    assert.throws(
      () =>
        validateAndNormalizeBacktestRequest(
          {
            ticker: 'SBER',
            strategy: 'multik',
            mode: 'm1_fast',
            startDate: '2026-04-01',
            endDate: '2026-04-05',
            useElliott: true,
            ...invalidPatch,
          },
          fakeUser
        ),
      (err: any) => err instanceof BacktestHttpError && err.status === 400 && err.code === 'OUT_OF_RANGE'
    );
  }
});

test('backtestStore strips report.elliott and Elliott params when includeConfig is false', () => {
  const sampleRec: any = {
    id: 'bt-ew-test',
    userId: 'user-demo-1',
    authorName: 'Demo',
    title: 'SBER Elliott Backtest',
    isPublic: true,
    includeConfig: false,
    shareToken: 'share_ew_token_123',
    viewsCount: 0,
    createdAt: '2026-04-01T00:00:00.000Z',
    updatedAt: '2026-04-01T00:00:00.000Z',
    params: {
      strategy: 'multik',
      mode: 'm1_fast',
      ticker: 'SBER',
      timeframe: 'M5',
      broker: 'bcs',
      startDate: '2026-04-01',
      endDate: '2026-04-10',
      useElliott: true,
      elliottZigzagPct: 0.9,
      elliottPivotBars: 3,
      elliottClusterTolerancePct: 0.45,
      elliottRequireConfirmation: true,
    },
    report: {
      ok: true,
      strategy: 'multik',
      mode: 'm1_fast',
      broker_profile: 'bcs',
      dataset: {
        ticker: 'SBER',
        timeframe: 'M5',
        start_utc: '2026-04-01T00:00:00Z',
        end_utc: '2026-04-10T00:00:00Z',
        bars_count: 1,
        warmup_bars_used: 600,
      },
      summary: {
        initial_cash: 100000,
        final_equity: 105000,
        net_profit: 5000,
        return_percent: 5,
        max_drawdown_percent: 1.2,
        total_trades: 4,
        winning_trades: 3,
        losing_trades: 1,
        win_rate: 75,
        total_commission: 20,
        use_elliott: true,
      },
      elliott: {
        pattern_type: 'impulse',
        pattern_direction: 'up',
        current_wave: 'wave_3',
        trend_state: 'BUY',
        in_cluster: true,
        pivots: [{ idx: 10, price: 290, kind: 'low', time: '2026-04-01T07:00:00Z', wave_label: '2' }],
        clusters: [{ center_price: 295, low_price: 294, high_price: 296, target_wave: '3', role: 'entry', levels_count: 3, ratios: [0.618, 1.618] }],
      },
      candles: [
        {
          time: '2026-04-01T07:00:00Z',
          open: 290,
          high: 292,
          low: 289,
          close: 291,
          volume: 1000,
          fast_ma: 290.5,
          rsi: 55,
        },
      ],
      trades: [],
      equity_curve: [],
    },
  };

  const hiddenView = backtestStore.toMarketplaceBacktestView(sampleRec, false, false);
  assert.equal((hiddenView.params as any).useElliott, undefined);
  assert.equal((hiddenView.params as any).elliottZigzagPct, undefined);
  assert.equal(hiddenView.report.elliott, undefined);
  assert.equal(hiddenView.report.candles[0].fast_ma, undefined);
  assert.equal(hiddenView.report.candles[0].rsi, undefined);

  const openView = backtestStore.toMarketplaceBacktestView(sampleRec, true, false);
  assert.equal((openView.params as any).useElliott, true);
  assert.equal((openView.params as any).elliottZigzagPct, 0.9);
  assert.ok(openView.report.elliott);
  assert.equal(openView.report.elliott?.current_wave, 'wave_3');
});

test('userStore recovers Elliott params from multik_state and tracks changes in config signature', () => {
  const recovered = userStore.mergeBotConfigPreservingDefined(
    {},
    {
      id: 'nonexistent-ew-bot',
      botType: 'multik',
      strategies: ['elliott_wave'],
      state: {
        multik_state: {
          use_elliott: true,
          elliott_zigzag_pct: 1.4,
          elliott_pivot_bars: 5,
          elliott_cluster_tolerance_pct: 0.7,
          elliott_require_confirmation: false,
        },
      },
    }
  );

  assert.equal(recovered.useElliott, true);
  assert.equal(recovered.elliottZigzagPct, 1.4);
  assert.equal(recovered.elliottPivotBars, 5);
  assert.equal(recovered.elliottClusterTolerancePct, 0.7);
  assert.equal(recovered.elliottRequireConfirmation, false);

  const sigA = userStore.computeBotTradingSettingsSignature({
    botType: 'multik',
    ticker: 'SBER',
    strategies: ['elliott_wave'],
    useElliott: true,
    elliottZigzagPct: 0.8,
    elliottPivotBars: 3,
    elliottClusterTolerancePct: 0.45,
    elliottRequireConfirmation: true,
  });
  const sigB = userStore.computeBotTradingSettingsSignature({
    botType: 'multik',
    ticker: 'SBER',
    strategies: ['elliott_wave'],
    useElliott: true,
    elliottZigzagPct: 1.2,
    elliottPivotBars: 3,
    elliottClusterTolerancePct: 0.45,
    elliottRequireConfirmation: true,
  });
  assert.notEqual(sigA, sigB);
});

test('validateAndNormalizeBacktestRequest defaults warmup_bars=600 for all non-Elliott strategies and allows 2920 days for weekly tf_closed', () => {
  const fakeUser: any = {
    id: 'warmup-600-user',
    email: 'warmup600@example.com',
    name: 'Warmup User',
    role: 'trader',
    bots: [],
  };

  for (const params of [
    { strategy: 'multik', strategies: ['ma_cross'] },
    { strategy: 'multik', strategies: ['tema'] },
    { strategy: 'antigeil' },
    { strategy: 'futures', classCode: 'SPBFUT', strategies: ['macd'] },
  ]) {
    const normalized = validateAndNormalizeBacktestRequest(
      {
        ticker: 'SBER',
        mode: 'tf_closed',
        timeframe: 'D',
        startDate: '2025-01-01',
        endDate: '2026-01-01',
        ...params,
      },
      fakeUser
    );
    assert.equal(normalized.warmup_bars, 600);
  }

  // Weekly timeframe (W) in tf_closed allows ~8 years (2920 days)
  const weeklyOk = validateAndNormalizeBacktestRequest(
    {
      ticker: 'SBER',
      strategy: 'multik',
      mode: 'tf_closed',
      timeframe: 'W',
      startDate: '2018-06-01',
      endDate: '2026-05-01',
    },
    fakeUser
  );
  assert.equal(weeklyOk.timeframe, 'W');
  assert.equal(weeklyOk.warmup_bars, 600);

  // Exceeding 2920 days for W in tf_closed is rejected
  assert.throws(
    () =>
      validateAndNormalizeBacktestRequest(
        {
          ticker: 'SBER',
          strategy: 'multik',
          mode: 'tf_closed',
          timeframe: 'W',
          startDate: '2016-01-01',
          endDate: '2026-05-01',
        },
        fakeUser
      ),
    (err: any) => err instanceof BacktestHttpError && err.status === 400 && err.code === 'RANGE_LIMIT_EXCEEDED'
  );
});
