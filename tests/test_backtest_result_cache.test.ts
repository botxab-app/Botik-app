import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BacktestResultCache,
  buildBacktestCacheKey,
  canonicalizeJson,
  computeEngineVersion,
  getTodayMskDateStr,
} from '../src/server/backtestResultCache';
import { BacktestJobSnapshot, BacktestService } from '../src/server/backtestService';

function createCountingPythonExe(
  tmpDir: string,
  scriptName: string,
  counterFile: string,
  sleepSec: number = 0.05
): string {
  const pyPath = path.join(tmpDir, `${scriptName}.py`);
  const shPath = path.join(tmpDir, `${scriptName}.sh`);
  const pyBody = `
import fcntl, json, os, signal, sys, time
signal.signal(signal.SIGTERM, lambda *a: sys.exit(143))
_ = sys.stdin.read()
counter_path = ${JSON.stringify(counterFile)}
with open(counter_path, "a+", encoding="utf-8") as f:
    fcntl.flock(f.fileno(), fcntl.LOCK_EX)
    f.seek(0)
    raw = f.read().strip()
    n = int(raw) if raw.isdigit() else 0
    f.seek(0)
    f.truncate()
    f.write(str(n + 1))
    f.flush()
    fcntl.flock(f.fileno(), fcntl.LOCK_UN)
sys.stderr.write(json.dumps({"type": "progress", "stage": "Симуляция (50%)", "percent": 65}) + "\\n")
sys.stderr.flush()
time.sleep(${sleepSec})
print(json.dumps({
    "ok": True,
    "elapsed_ms": 120,
    "data_load_ms": 40,
    "simulation_ms": 80,
    "summary": {"net_profit_pct": 4.2, "total_trades": 12},
    "dataset": {"ticker": "SBER"}
}))
`;
  fs.writeFileSync(pyPath, pyBody, { mode: 0o755 });
  fs.writeFileSync(shPath, `#!/bin/sh\nexec python3 "${pyPath}"\n`, { mode: 0o755 });
  return shPath;
}

function readCounter(counterFile: string): number {
  if (!fs.existsSync(counterFile)) return 0;
  const raw = fs.readFileSync(counterFile, 'utf-8').trim();
  return raw ? Number(raw) : 0;
}

test('computeEngineVersion is deterministic, updates on Python code changes, and ignores __pycache__', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-engine-ver-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'sub'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '__pycache__'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'backtest_engine.py'), 'def run(): return 1\n');
    fs.writeFileSync(path.join(tmpDir, 'sub', 'strategy.py'), 'X = 10\n');
    fs.writeFileSync(path.join(tmpDir, '__pycache__', 'ignored.py'), 'NOISE = 1\n');

    const v1 = computeEngineVersion(tmpDir);
    const v2 = computeEngineVersion(tmpDir);
    assert.equal(v1, v2);
    assert.match(v1, /^[a-f0-9]{32}$/);

    // Changing __pycache__ must NOT alter version
    fs.writeFileSync(path.join(tmpDir, '__pycache__', 'ignored.py'), 'NOISE = 999\n');
    assert.equal(computeEngineVersion(tmpDir), v1);

    // Changing any strategy Python file MUST invalidate version immediately
    fs.writeFileSync(path.join(tmpDir, 'sub', 'strategy.py'), 'X = 11\n');
    const v3 = computeEngineVersion(tmpDir);
    assert.notEqual(v3, v1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('computeEngineVersion also hashes root-level Python files (e.g. martingale_v3.py)', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-engine-root-'));
  const tradingBotDir = path.join(repoRoot, 'trading_bot');
  try {
    fs.mkdirSync(tradingBotDir, { recursive: true });
    fs.writeFileSync(path.join(tradingBotDir, 'backtest_engine.py'), 'ENGINE = 1\n');
    const martingalePath = path.join(repoRoot, 'martingale_v3.py');
    const originalContent = 'GRID_STEP = 0.5\n';
    fs.writeFileSync(martingalePath, originalContent);

    const v1 = computeEngineVersion(tradingBotDir);
    assert.match(v1, /^[a-f0-9]{32}$/);

    // Modifying root-level martingale_v3.py MUST invalidate ENGINE_VERSION
    fs.writeFileSync(martingalePath, 'GRID_STEP = 0.75\n');
    const v2 = computeEngineVersion(tradingBotDir);
    assert.notEqual(v2, v1, 'changes to root-level martingale_v3.py must invalidate engine version');

    // Reverting restores exact deterministic hash
    fs.writeFileSync(martingalePath, originalContent);
    const v3 = computeEngineVersion(tradingBotDir);
    assert.equal(v3, v1);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});

test('canonicalizeJson and buildBacktestCacheKey enforce canonical hashing, Alor isolation, futures scope, and today guard', () => {
  assert.equal(
    canonicalizeJson({ b: 2, a: { z: 1, y: [3, 2] }, undef: undefined }),
    '{"a":{"y":[3,2],"z":1},"b":2}'
  );

  const fixedNow = new Date('2026-03-10T10:00:00Z'); // 2026-03-10 MSK
  assert.equal(getTodayMskDateStr(fixedNow), '2026-03-10');

  const cfgA = {
    strategy: 'multik',
    mode: 'tf_closed',
    ticker: 'SBER',
    timeframe: 'H1',
    start_date: '2026-01-01',
    end_date: '2026-02-01',
    initial_capital: 100000,
    bot_id: 'bot_1',
    name: 'My Bot A',
    alor_jwt_token: 'secret-token-a',
    use_cache: true,
    params: { ma_fast: 10, ma_slow: 30 },
  };
  const cfgB = {
    params: { ma_slow: 30, ma_fast: 10 },
    initial_capital: 100000,
    end_date: '2026-02-01',
    start_date: '2026-01-01',
    timeframe: 'H1',
    ticker: 'SBER',
    mode: 'tf_closed',
    strategy: 'multik',
    bot_id: 'bot_999',
    name: 'Totally Different Name',
    alor_jwt_token: 'secret-token-b',
    use_cache: false,
  };

  const kA = buildBacktestCacheKey(cfgA, {
    engineVersion: 'eng_v1',
    userId: 'u1',
    now: fixedNow,
  });
  const kB = buildBacktestCacheKey(cfgB, {
    engineVersion: 'eng_v1',
    userId: 'u2',
    now: fixedNow,
  });
  assert.equal(kA.cacheKey, kB.cacheKey, 'public non-simulation fields & key order must produce identical cache key');
  assert.equal(kA.cacheable, true);
  assert.equal(kB.cacheable, false, 'use_cache=false must disable persistent cacheability');

  // Changing any simulation param changes hash
  const kChanged = buildBacktestCacheKey(
    { ...cfgA, params: { ma_fast: 12, ma_slow: 30 } },
    { engineVersion: 'eng_v1', userId: 'u1', now: fixedNow }
  );
  assert.notEqual(kChanged.cacheKey, kA.cacheKey);

  // Changing engine version invalidates hash
  const kNewEngine = buildBacktestCacheKey(cfgA, {
    engineVersion: 'eng_v2',
    userId: 'u1',
    now: fixedNow,
  });
  assert.notEqual(kNewEngine.cacheKey, kA.cacheKey);

  // Alor ticks_real strict per-user isolation
  const tickCfg = { ...cfgA, mode: 'ticks_real', start_date: '2026-02-01', end_date: '2026-02-03' };
  const tickAlorU1 = buildBacktestCacheKey(tickCfg, {
    engineVersion: 'eng_v1',
    userId: 'u1',
    hasAlorToken: true,
    now: fixedNow,
  });
  const tickAlorU2 = buildBacktestCacheKey(tickCfg, {
    engineVersion: 'eng_v1',
    userId: 'u2',
    hasAlorToken: true,
    now: fixedNow,
  });
  const tickMoexPublic = buildBacktestCacheKey(tickCfg, {
    engineVersion: 'eng_v1',
    userId: 'u3',
    hasAlorToken: false,
    now: fixedNow,
  });
  assert.equal(tickAlorU1.userScope, 'alor:u1');
  assert.equal(tickAlorU2.userScope, 'alor:u2');
  assert.equal(tickMoexPublic.userScope, 'moex_public');
  assert.notEqual(tickAlorU1.cacheKey, tickAlorU2.cacheKey);
  assert.notEqual(tickAlorU1.cacheKey, tickMoexPublic.cacheKey);

  // Futures scope changes across MSK days and TTL is capped <= 24h
  const futCfg = { ...cfgA, strategy: 'futures', ticker: 'SiH6', class_code: 'SPBFUT' };
  const futDay1 = buildBacktestCacheKey(futCfg, {
    engineVersion: 'eng_v1',
    userId: 'u1',
    now: new Date('2026-03-10T10:00:00Z'),
  });
  const futDay2 = buildBacktestCacheKey(futCfg, {
    engineVersion: 'eng_v1',
    userId: 'u1',
    now: new Date('2026-03-11T10:00:00Z'),
  });
  assert.equal(futDay1.specDateScope, '2026-03-10');
  assert.equal(futDay2.specDateScope, '2026-03-11');
  assert.notEqual(futDay1.cacheKey, futDay2.cacheKey);
  assert.ok(futDay1.ttlMs <= 24 * 3600_000);

  // Range including today's unfinished MSK session is NOT cacheable
  const todayCfg = { ...cfgA, end_date: '2026-03-10' };
  const todayKey = buildBacktestCacheKey(todayCfg, {
    engineVersion: 'eng_v1',
    userId: 'u1',
    now: fixedNow,
  });
  assert.equal(todayKey.cacheable, false);
});

test('BacktestService serves persistent cache hits across users with isolated per-user runId ownership', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-bt-cache-hit-'));
  const counterFile = path.join(tmpDir, 'count.txt');
  const fakeExe = createCountingPythonExe(tmpDir, 'count_cache', counterFile, 0.04);

  const isolatedCache = new BacktestResultCache({ maxMemoryEntries: 20 });
  const svc = new BacktestService({ fastSlots: 2, heavySlots: 1 }, isolatedCache);
  const userA: any = { id: 'u_cache_a', role: 'user', bots: [] };
  const userB: any = { id: 'u_cache_b', role: 'user', bots: [] };

  const req = {
    strategy: 'multik',
    mode: 'tf_closed',
    ticker: 'SBER',
    timeframe: 'H1',
    startDate: '2026-01-01',
    endDate: '2026-01-20',
  };

  try {
    const repA = await svc.runBacktest(req, userA, {
      pythonExecutable: fakeExe,
      skipRateLimit: true,
    });
    assert.equal(readCounter(counterFile), 1);
    assert.ok(repA.runId);

    // Second identical request from User B should hit cache immediately without spawning Python
    const snapB = await svc.enqueueBacktestJob(req, userB, {
      pythonExecutable: fakeExe,
      skipRateLimit: true,
    });
    assert.equal(snapB.status, 'completed');
    assert.equal(snapB.percent, 100);
    assert.ok(snapB.runId);
    assert.notEqual(snapB.runId, repA.runId, 'cached response must mint a distinct per-user runId');
    assert.equal(readCounter(counterFile), 1, 'Python must not be spawned on cache hit');

    // Ownership checks: each user can only access their own runId
    assert.ok(svc.getCachedRun(repA.runId, userA.id));
    assert.equal(svc.getCachedRun(repA.runId, userB.id), null);
    assert.ok(svc.getCachedRun(snapB.runId!, userB.id));
    assert.equal(svc.getCachedRun(snapB.runId!, userA.id), null);

    assert.equal(svc.getMetrics().cacheHitsTotal, 1);
  } finally {
    await svc.shutdown(1000);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BacktestService deduplicates simultaneous identical requests via single-flight and survives leader cancellation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-bt-sf-'));
  const counterFile = path.join(tmpDir, 'sf_count.txt');
  const slowExe = createCountingPythonExe(tmpDir, 'count_sf', counterFile, 0.2);

  const isolatedCache = new BacktestResultCache({ maxMemoryEntries: 20 });
  const svc = new BacktestService({ fastSlots: 2, heavySlots: 1 }, isolatedCache);
  const user1: any = { id: 'u_sf_1', role: 'user', bots: [] };
  const user2: any = { id: 'u_sf_2', role: 'user', bots: [] };
  const user3: any = { id: 'u_sf_3', role: 'user', bots: [] };

  const req = {
    strategy: 'multik',
    mode: 'tf_closed',
    ticker: 'GAZP',
    timeframe: 'H1',
    startDate: '2026-01-05',
    endDate: '2026-01-25',
  };

  try {
    // 1. Launch 3 simultaneous identical requests -> only 1 Python worker should spawn
    const [r1, r2, r3] = await Promise.all([
      svc.runBacktest(req, user1, { pythonExecutable: slowExe, skipRateLimit: true }),
      svc.runBacktest(req, user2, { pythonExecutable: slowExe, skipRateLimit: true }),
      svc.runBacktest(req, user3, { pythonExecutable: slowExe, skipRateLimit: true }),
    ]);
    assert.equal(readCounter(counterFile), 1, '3 simultaneous identical calls must spawn Python only once');
    assert.equal(new Set([r1.runId, r2.runId, r3.runId]).size, 3, 'all 3 users get distinct runIds');
    assert.equal(r1.summary.net_profit_pct, 4.2);
    assert.equal(r2.summary.net_profit_pct, 4.2);
    assert.equal(r3.summary.net_profit_pct, 4.2);
    assert.ok(svc.getMetrics().cacheHitsTotal >= 2);

    // 2. Leader cancellation while follower is still waiting must keep Python alive for the follower
    const req2 = { ...req, ticker: 'LKOH' };
    const leaderSnap = await svc.enqueueBacktestJob(req2, user1, {
      pythonExecutable: slowExe,
      skipRateLimit: true,
    });
    const followerSnap = await svc.enqueueBacktestJob(req2, user2, {
      pythonExecutable: slowExe,
      skipRateLimit: true,
    });

    const followerDone = new Promise<BacktestJobSnapshot>((resolve, reject) => {
      const sub = svc.subscribeToJob(followerSnap.jobId, user2, (event, snap) => {
        if (event === 'completed') {
          sub.unsubscribe();
          resolve(snap);
        } else if (event === 'failed' || event === 'cancelled') {
          sub.unsubscribe();
          reject(new Error(`Follower unexpectedly terminated with ${event}: ${snap.error}`));
        }
      });
      if (sub.snapshot.status === 'completed') {
        sub.unsubscribe();
        resolve(sub.snapshot);
      }
    });

    const cancelledLeader = svc.cancelBacktestJob(leaderSnap.jobId, user1);
    assert.equal(cancelledLeader.status, 'cancelled');

    const finalFollower = await followerDone;
    assert.equal(finalFollower.status, 'completed');
    assert.equal(finalFollower.report?.summary?.net_profit_pct, 4.2);
    assert.equal(readCounter(counterFile), 2, 'leader + follower shared a single Python run');
  } finally {
    await svc.shutdown(1500);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
