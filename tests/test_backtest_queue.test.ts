import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifyBacktestLane,
  FairLaneQueue,
  parsePythonProgressLine,
  resolveBacktestQueueConfig,
} from '../src/server/backtestQueue';
import { BacktestHttpError, BacktestJobSnapshot, BacktestService } from '../src/server/backtestService';

function createFakePythonExe(tmpDir: string, scriptName: string, pyBody: string): string {
  const pyPath = path.join(tmpDir, `${scriptName}.py`);
  const shPath = path.join(tmpDir, `${scriptName}.sh`);
  fs.writeFileSync(pyPath, pyBody, { mode: 0o755 });
  fs.writeFileSync(shPath, `#!/bin/sh\nexec python3 "${pyPath}"\n`, { mode: 0o755 });
  return shPath;
}

const FAST_REQ = {
  strategy: 'multik',
  mode: 'tf_closed',
  ticker: 'SBER',
  timeframe: 'H1',
  startDate: '2026-01-01',
  endDate: '2026-01-15',
};

const HEAVY_REQ = {
  strategy: 'multik',
  mode: 'm1_liquidity',
  ticker: 'SBER',
  timeframe: 'M5',
  startDate: '2026-01-01',
  endDate: '2026-01-05',
};

test('classifyBacktestLane separates fast and heavy requests accurately', () => {
  assert.equal(classifyBacktestLane('tf_closed', '2025-01-01', '2026-01-01'), 'fast');
  assert.equal(classifyBacktestLane('m1_fast', '2026-01-01', '2026-01-20'), 'fast');
  assert.equal(classifyBacktestLane('m1_fast', '2026-01-01', '2026-01-31'), 'fast');
  assert.equal(classifyBacktestLane('m1_fast', '2026-01-01', '2026-02-15'), 'heavy');
  assert.equal(classifyBacktestLane('m1_liquidity', '2026-01-01', '2026-01-03'), 'heavy');
  assert.equal(classifyBacktestLane('ticks_real', '2026-01-01', '2026-01-02'), 'heavy');
});

test('resolveBacktestQueueConfig scales by CPU and respects valid env overrides', () => {
  const singleCoreHost = resolveBacktestQueueConfig({}, 1);
  assert.equal(singleCoreHost.fastSlots, 1);
  assert.equal(singleCoreHost.heavySlots, 1);

  const twoCoreHost = resolveBacktestQueueConfig({}, 2);
  assert.equal(twoCoreHost.fastSlots, 1);
  assert.equal(twoCoreHost.heavySlots, 1);

  const smallHost = resolveBacktestQueueConfig({}, 4);
  assert.equal(smallHost.fastSlots, 2);
  assert.equal(smallHost.heavySlots, 1);

  const largeHost = resolveBacktestQueueConfig({}, 8);
  assert.equal(largeHost.fastSlots, 3);
  assert.equal(largeHost.heavySlots, 2);

  const custom = resolveBacktestQueueConfig(
    {
      BACKTEST_FAST_SLOTS: '4',
      BACKTEST_HEAVY_SLOTS: '2',
      BACKTEST_MAX_QUEUED_PER_USER: '5',
      BACKTEST_FAST_TIMEOUT_MS: '45000',
      BACKTEST_HEAVY_TIMEOUT_MS: '180000',
    },
    2
  );
  assert.equal(custom.fastSlots, 4);
  assert.equal(custom.heavySlots, 2);
  assert.equal(custom.maxQueuedPerUser, 5);
  assert.equal(custom.fastTimeoutMs, 45_000);
  assert.equal(custom.heavyTimeoutMs, 180_000);
});

test('FairLaneQueue enforces round-robin fairness across users and computes exact positions', () => {
  const q = new FairLaneQueue<{ id: string; userId: string }>();
  q.enqueue({ id: 'A1', userId: 'uA' });
  q.enqueue({ id: 'A2', userId: 'uA' });
  q.enqueue({ id: 'A3', userId: 'uA' });
  q.enqueue({ id: 'B1', userId: 'uB' });

  const positions = q.getPositions((item) => item.id);
  assert.equal(positions.get('A1'), 1);
  assert.equal(positions.get('B1'), 2);
  assert.equal(positions.get('A2'), 3);
  assert.equal(positions.get('A3'), 4);

  const order: string[] = [];
  while (q.size() > 0) {
    order.push(q.dequeue()!.id);
  }
  assert.deepEqual(order, ['A1', 'B1', 'A2', 'A3']);
});

test('parsePythonProgressLine extracts valid JSON progress and ignores non-progress stderr', () => {
  assert.deepEqual(
    parsePythonProgressLine('{"type":"progress","stage":"Симуляция (50%)","percent":72.4}'),
    { stage: 'Симуляция (50%)', percent: 72 }
  );
  assert.equal(parsePythonProgressLine('WARNING: plain log line'), null);
  assert.equal(parsePythonProgressLine('{"type":"other","percent":50}'), null);
});

test('BacktestService streams live stderr progress, enforces ownership isolation, and records split metrics', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-bt-progress-'));
  const fakeExe = createFakePythonExe(
    tmpDir,
    'progress_ok',
    `
import json, sys, time
_ = sys.stdin.read()
for stage, pct in [("Загрузка данных...", 20), ("Симуляция (50%)", 70), ("Формирование отчёта...", 96)]:
    sys.stderr.write(json.dumps({"type": "progress", "stage": stage, "percent": pct}, ensure_ascii=False) + "\\n")
    sys.stderr.flush()
    time.sleep(0.03)
sys.stderr.write("normal debug line that should not break progress\\n")
sys.stderr.flush()
print(json.dumps({
    "ok": True,
    "elapsed_ms": 110,
    "data_load_ms": 35,
    "simulation_ms": 70,
    "summary": {"net_profit_pct": 1.25},
    "dataset": {"ticker": "SBER"}
}))
`
  );

  const svc = new BacktestService({ fastSlots: 1, heavySlots: 1, maxQueuedPerUser: 3 });
  const userA: any = { id: 'u_alpha', role: 'user', bots: [] };
  const userB: any = { id: 'u_beta', role: 'user', bots: [] };
  const admin: any = { id: 'u_admin', role: 'admin', bots: [] };

  try {
    const initial = await svc.enqueueBacktestJob(FAST_REQ, userA, {
      pythonExecutable: fakeExe,
      skipRateLimit: true,
    });
    assert.match(initial.jobId, /^btj_[a-f0-9]{24}$/);
    assert.equal(initial.lane, 'fast');

    // Ownership isolation (IDOR check): User B must receive 404 JOB_NOT_FOUND
    assert.throws(
      () => svc.getJobSnapshot(initial.jobId, userB),
      (err: any) => err instanceof BacktestHttpError && err.status === 404 && err.code === 'JOB_NOT_FOUND'
    );
    // Admin is allowed to inspect
    assert.equal(svc.getJobSnapshot(initial.jobId, admin).jobId, initial.jobId);

    const events: Array<{ event: string; snap: BacktestJobSnapshot }> = [];
    const donePromise = new Promise<BacktestJobSnapshot>((resolve, reject) => {
      const sub = svc.subscribeToJob(initial.jobId, userA, (event, snap) => {
        events.push({ event, snap });
        if (event === 'completed') {
          sub.unsubscribe();
          resolve(snap);
        } else if (event === 'failed' || event === 'cancelled') {
          sub.unsubscribe();
          reject(new Error(`Unexpected terminal event: ${event} (${snap.error})`));
        }
      });
      if (sub.snapshot.status === 'completed') {
        sub.unsubscribe();
        resolve(sub.snapshot);
      }
    });

    const finalSnap = await donePromise;
    assert.equal(finalSnap.status, 'completed');
    assert.equal(finalSnap.percent, 100);
    assert.ok(finalSnap.runId);
    assert.equal(finalSnap.report?.data_load_ms, 35);
    assert.equal(finalSnap.report?.simulation_ms, 70);
    assert.ok(
      events.some((e) => e.event === 'progress' && e.snap.percent >= 70),
      'expected live progress events from Python stderr'
    );

    const metrics = svc.getMetrics();
    assert.equal(metrics.completedTotal, 1);
    assert.equal(metrics.avgDataLoadMs, 35);
    assert.equal(metrics.avgSimulationMs, 70);
  } finally {
    await svc.shutdown(1000);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BacktestService enforces work-conserving two-lane isolation, per-user queue limit, and queued cancellation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-bt-lanes-'));
  const slowExe = createFakePythonExe(
    tmpDir,
    'slow_sleep',
    `
import json, signal, sys, time
signal.signal(signal.SIGTERM, lambda *a: sys.exit(143))
_ = sys.stdin.read()
time.sleep(0.35)
print(json.dumps({"ok": True, "elapsed_ms": 350, "data_load_ms": 100, "simulation_ms": 250, "summary": {}, "dataset": {}}))
`
  );

  // 1 fast slot + 1 heavy slot, maxQueuedPerUser = 3
  const svc = new BacktestService({ fastSlots: 1, heavySlots: 1, maxQueuedPerUser: 3 });
  const userA: any = { id: 'u_lane_a', role: 'user', bots: [] };
  const userB: any = { id: 'u_lane_b', role: 'user', bots: [] };

  try {
    // 1. Heavy job occupies heavy slot; second distinct heavy job MUST queue (never steal free fast slot!)
    const heavy1 = await svc.enqueueBacktestJob({ ...HEAVY_REQ, ticker: 'SBER' }, userA, {
      pythonExecutable: slowExe,
      skipRateLimit: true,
    });
    const heavy2 = await svc.enqueueBacktestJob({ ...HEAVY_REQ, ticker: 'GAZP' }, userA, {
      pythonExecutable: slowExe,
      skipRateLimit: true,
    });
    assert.equal(heavy1.status, 'running');
    assert.equal(heavy2.status, 'queued');
    assert.equal(heavy2.queuePosition, 1);

    // 2. Fast job from User B starts immediately on the reserved fast slot even while heavy2 is waiting
    const fast1 = await svc.enqueueBacktestJob({ ...FAST_REQ, ticker: 'SBER' }, userB, {
      pythonExecutable: slowExe,
      skipRateLimit: true,
    });
    assert.equal(fast1.status, 'running');

    // 3. Per-user queue limit (userA has heavy1 active + heavy2 queued = 2; 3rd ok, 4th rejected with 429)
    const heavy3 = await svc.enqueueBacktestJob({ ...HEAVY_REQ, ticker: 'LKOH' }, userA, {
      pythonExecutable: slowExe,
      skipRateLimit: true,
    });
    assert.equal(heavy3.status, 'queued');
    assert.equal(heavy3.queuePosition, 2);

    await assert.rejects(
      () =>
        svc.enqueueBacktestJob({ ...HEAVY_REQ, ticker: 'ROSN' }, userA, {
          pythonExecutable: slowExe,
          skipRateLimit: true,
        }),
      (err: any) => err instanceof BacktestHttpError && err.status === 429 && err.code === 'USER_QUEUE_LIMIT'
    );

    // 4. Cancel queued job heavy2 -> removed immediately and heavy3 moves up to position #1
    const cancelled = svc.cancelBacktestJob(heavy2.jobId, userA);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(svc.getJobSnapshot(heavy3.jobId, userA).queuePosition, 1);
  } finally {
    await svc.shutdown(1500);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BacktestService allows fast jobs to borrow an idle heavy slot when heavy queue is empty', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-bt-borrow-'));
  const slowExe = createFakePythonExe(
    tmpDir,
    'borrow_sleep',
    `
import json, signal, sys, time
signal.signal(signal.SIGTERM, lambda *a: sys.exit(143))
_ = sys.stdin.read()
time.sleep(0.25)
print(json.dumps({"ok": True, "elapsed_ms": 250, "data_load_ms": 50, "simulation_ms": 200, "summary": {}, "dataset": {}}))
`
  );

  const svc = new BacktestService({ fastSlots: 1, heavySlots: 1, maxQueuedPerUser: 3 });
  const userA: any = { id: 'u_borrow', role: 'user', bots: [] };

  try {
    const f1 = await svc.enqueueBacktestJob({ ...FAST_REQ, ticker: 'SBER' }, userA, {
      pythonExecutable: slowExe,
      skipRateLimit: true,
    });
    const f2 = await svc.enqueueBacktestJob({ ...FAST_REQ, ticker: 'GAZP' }, userA, {
      pythonExecutable: slowExe,
      skipRateLimit: true,
    });
    const f3 = await svc.enqueueBacktestJob({ ...FAST_REQ, ticker: 'LKOH' }, userA, {
      pythonExecutable: slowExe,
      skipRateLimit: true,
    });

    assert.equal(f1.status, 'running');
    assert.equal(f2.status, 'running', 'fast job should borrow idle heavy slot');
    assert.equal(f3.status, 'queued');
    assert.equal(f3.queuePosition, 1);
  } finally {
    await svc.shutdown(1500);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
