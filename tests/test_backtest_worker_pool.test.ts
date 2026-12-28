import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BacktestWorkerPool,
  resolveBacktestWorkerPoolConfig,
} from '../src/server/backtestWorkerPool';
import { BacktestService } from '../src/server/backtestService';
import { BacktestResultCache } from '../src/server/backtestResultCache';
import type { StoredUser } from '../src/server/userStore';

function createFakeWorkerScript(): { dir: string; scriptPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-worker-pool-test-'));
  const scriptPath = path.join(dir, 'fake_worker.py');
  const code = `
import json
import os
import sys
import time

proto_out = sys.stdout
sys.stdout = sys.stderr

def send(obj):
    proto_out.write(json.dumps(obj, ensure_ascii=False) + "\\n")
    proto_out.flush()

max_jobs = int(os.environ.get("BACKTEST_WORKER_MAX_JOBS", "50"))
send({"type": "ready", "pid": os.getpid()})

jobs_done = 0
for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    msg = json.loads(line)
    mtype = msg.get("type")
    if mtype == "shutdown":
        break
    if mtype != "run":
        continue
    job_id = msg.get("jobId", "")
    cfg = msg.get("config") or {}
    # Stray stdout print should be redirected to stderr and never break NDJSON framing
    print("noisy diagnostic message that must not corrupt stdout")
    send({"type": "progress", "jobId": job_id, "stage": "Симуляция", "percent": 50})
    sleep_sec = float(cfg.get("sleep_sec", 0) or 0)
    if sleep_sec > 0:
        deadline = time.time() + sleep_sec
        while time.time() < deadline:
            time.sleep(0.05)
    jobs_done += 1
    if cfg.get("fail_data"):
        send({"type": "result", "jobId": job_id, "report": {"ok": False, "error": "Нет исторических данных"}})
    else:
        send({
            "type": "result",
            "jobId": job_id,
            "report": {
                "ok": True,
                "worker_pid": os.getpid(),
                "job_seq": jobs_done,
                "ticker": cfg.get("ticker", "SBER"),
                "data_load_ms": 5,
                "simulation_ms": 10,
            },
        })
    if jobs_done >= max_jobs:
        send({"type": "retiring", "reason": "max_jobs"})
        break
`;
  fs.writeFileSync(scriptPath, code, 'utf-8');
  return { dir, scriptPath };
}

function makeTestUser(id = 'u_pool_1'): StoredUser {
  return {
    id,
    email: `${id}@example.com`,
    passwordHash: 'hash',
    role: 'user',
    bots: [],
    createdAt: new Date().toISOString(),
  } as unknown as StoredUser;
}

test('resolveBacktestWorkerPoolConfig parses defaults and bounded overrides', () => {
  const defaults = resolveBacktestWorkerPoolConfig({});
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.maxIdleWorkers, 2);
  assert.equal(defaults.maxJobsPerWorker, 50);
  assert.equal(defaults.idleTtlMs, 120_000);
  assert.equal(defaults.maxRssMb, 768);

  const custom = resolveBacktestWorkerPoolConfig({
    BACKTEST_WORKER_POOL_ENABLED: 'true',
    BACKTEST_WORKER_POOL_MAX_IDLE: '99',
    BACKTEST_WORKER_MAX_JOBS: '0',
    BACKTEST_WORKER_IDLE_TTL_MS: '1000',
    BACKTEST_WORKER_MAX_RSS_MB: '512',
  });
  assert.equal(custom.enabled, true);
  assert.equal(custom.maxIdleWorkers, 8);
  assert.equal(custom.maxJobsPerWorker, 1);
  assert.equal(custom.idleTtlMs, 5_000);
  assert.equal(custom.maxRssMb, 512);
});

test('BacktestWorkerPool reuses warm worker, streams progress, and recycles after maxJobs', async () => {
  const { dir, scriptPath } = createFakeWorkerScript();
  const pool = new BacktestWorkerPool(
    {
      enabled: true,
      maxIdleWorkers: 2,
      maxJobsPerWorker: 2,
      idleTtlMs: 30_000,
    },
    {
      pythonExecutable: 'python3',
      workerArgs: [scriptPath],
    }
  );

  try {
    const progressEvents: Array<{ stage: string; percent: number }> = [];
    const r1 = await pool.runJob(
      { ticker: 'SBER' },
      {
        timeoutMs: 10_000,
        onProgress: (stage, percent) => progressEvents.push({ stage, percent }),
      }
    );
    assert.equal(r1.ok, true);
    assert.equal(r1.job_seq, 1);
    assert.ok(progressEvents.some((e) => e.stage === 'Симуляция' && e.percent === 50));

    const r2 = await pool.runJob({ ticker: 'GAZP' }, { timeoutMs: 10_000 });
    assert.equal(r2.ok, true);
    assert.equal(r2.worker_pid, r1.worker_pid, 'Second job should reuse the same warm worker PID');
    assert.equal(r2.job_seq, 2);

    const statsAfter2 = pool.getStats();
    assert.equal(statsAfter2.spawnedTotal, 1);
    assert.equal(statsAfter2.reusedTotal, 1);
    assert.ok(statsAfter2.recycledTotal >= 1, 'Worker should retire after reaching maxJobsPerWorker=2');

    // Job #3 must spawn a brand-new worker PID
    const r3 = await pool.runJob({ ticker: 'LKOH' }, { timeoutMs: 10_000 });
    assert.equal(r3.ok, true);
    assert.notEqual(r3.worker_pid, r1.worker_pid, 'Recycled worker must have a new PID');
    assert.equal(r3.job_seq, 1);
    assert.equal(pool.getStats().spawnedTotal, 2);
  } finally {
    await pool.shutdown(1000);
    assert.equal(pool.getActiveProcessCount(), 0);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BacktestWorkerPool kills worker on abort and timeout without reusing dirty process', async () => {
  const { dir, scriptPath } = createFakeWorkerScript();
  const pool = new BacktestWorkerPool(
    {
      enabled: true,
      maxIdleWorkers: 2,
      maxJobsPerWorker: 10,
      idleTtlMs: 30_000,
    },
    {
      pythonExecutable: 'python3',
      workerArgs: [scriptPath],
    }
  );

  try {
    // Warm up worker 1
    const warm = await pool.runJob({ ticker: 'SBER' }, { timeoutMs: 10_000 });
    const pid1 = warm.worker_pid;

    // Abort an active slow job on worker 1
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 120);
    await assert.rejects(
      () => pool.runJob({ ticker: 'SBER', sleep_sec: 5 }, { timeoutMs: 10_000, signal: ac.signal }),
      (err: any) => err?.code === 'ABORTED' && err?.status === 499
    );

    // Next job must spawn a fresh worker (worker 1 was killed, not returned to idle pool)
    const afterAbort = await pool.runJob({ ticker: 'GAZP' }, { timeoutMs: 10_000 });
    const pid2 = afterAbort.worker_pid;
    assert.notEqual(pid2, pid1, 'Aborted worker must never be reused');

    // Timeout an active slow job on worker 2
    await assert.rejects(
      () => pool.runJob({ ticker: 'GAZP', sleep_sec: 5 }, { timeoutMs: 150 }),
      (err: any) => err?.code === 'TIMEOUT' && err?.status === 504
    );

    // Next job must spawn worker 3 with a fresh PID
    const afterTimeout = await pool.runJob({ ticker: 'LKOH' }, { timeoutMs: 10_000 });
    assert.notEqual(afterTimeout.worker_pid, pid2, 'Timed-out worker must never be reused');
  } finally {
    await pool.shutdown(1000);
    assert.equal(pool.getActiveProcessCount(), 0);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BacktestService delegates to enabled BacktestWorkerPool and shuts it down cleanly', async () => {
  const { dir, scriptPath } = createFakeWorkerScript();
  const pool = new BacktestWorkerPool(
    {
      enabled: true,
      maxIdleWorkers: 2,
      maxJobsPerWorker: 10,
      idleTtlMs: 30_000,
    },
    {
      pythonExecutable: 'python3',
      workerArgs: [scriptPath],
    }
  );
  const service = new BacktestService(
    { fastSlots: 2, heavySlots: 1 },
    new BacktestResultCache(),
    pool
  );
  const user = makeTestUser();

  try {
    const r1 = await service.runBacktest(
      {
        strategy: 'antigeil',
        mode: 'tf_closed',
        ticker: 'SBER',
        timeframe: 'H1',
        startDate: '2025-01-10',
        endDate: '2025-02-10',
      },
      user,
      { skipRateLimit: true, bypassResultCache: true }
    );
    const r2 = await service.runBacktest(
      {
        strategy: 'antigeil',
        mode: 'tf_closed',
        ticker: 'GAZP',
        timeframe: 'H1',
        startDate: '2025-01-10',
        endDate: '2025-02-10',
      },
      user,
      { skipRateLimit: true, bypassResultCache: true }
    );

    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r1.worker_pid, r2.worker_pid, 'BacktestService should reuse warm worker via pool');

    const metrics = service.getMetrics();
    assert.equal(metrics.workerPool.enabled, true);
    assert.equal(metrics.workerPool.spawnedTotal, 1);
    assert.equal(metrics.workerPool.reusedTotal, 1);
    assert.equal(service.getActiveProcessCount(), 1, 'One warm idle worker should be tracked');

    await service.shutdown(1000);
    assert.equal(service.getActiveProcessCount(), 0, 'Shutdown must terminate all pooled workers');
  } finally {
    await service.shutdown(1000);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BacktestWorkerPool rejects alor_jwt_token payloads and BacktestService bypasses warm pool for Alor JWT jobs', async () => {
  const { dir, scriptPath } = createFakeWorkerScript();
  const pool = new BacktestWorkerPool(
    {
      enabled: true,
      maxIdleWorkers: 2,
      maxJobsPerWorker: 10,
      idleTtlMs: 30_000,
    },
    {
      pythonExecutable: 'python3',
      workerArgs: [scriptPath],
    }
  );
  const service = new BacktestService(
    { fastSlots: 2, heavySlots: 1 },
    new BacktestResultCache(),
    pool
  );
  const user = makeTestUser('u_alor_jwt');

  try {
    // 1. Direct call to BacktestWorkerPool.runJob with alor_jwt_token must be rejected without spawning any worker
    await assert.rejects(
      () =>
        pool.runJob(
          { ticker: 'SBER', alor_jwt_token: 'secret-user-alor-jwt' },
          { timeoutMs: 5_000 }
        ),
      (err: any) => err?.code === 'SENSITIVE_PAYLOAD_FORBIDDEN' && err?.status === 400
    );
    assert.equal(pool.getStats().spawnedTotal, 0, 'Worker pool must never spawn a worker for Alor JWT payload');

    // 2. BacktestService with enabled warm pool must route ticks_real + Alor JWT to one-shot isolated execution
    let oneShotCalls = 0;
    let receivedTokenInOneShot = '';
    (service as any).resolveAlorJwtForTicks = async () => 'ephemeral-user-alor-jwt';
    (service as any).runOneShotPythonBacktest = async (payload: Record<string, any>) => {
      oneShotCalls += 1;
      receivedTokenInOneShot = String(payload.alor_jwt_token || '');
      return {
        ok: true,
        used_one_shot: true,
        data_load_ms: 5,
        simulation_ms: 10,
        summary: { total_trades: 0 },
      };
    };

    const rep = await service.runBacktest(
      {
        strategy: 'antigeil',
        mode: 'ticks_real',
        ticker: 'SBER',
        timeframe: 'M5',
        startDate: '2025-01-10',
        endDate: '2025-01-12',
      },
      user,
      { skipRateLimit: true, bypassResultCache: true }
    );

    assert.equal(rep.ok, true);
    assert.equal(rep.used_one_shot, true);
    assert.equal(oneShotCalls, 1, 'Alor JWT job must execute via one-shot isolated process');
    assert.equal(receivedTokenInOneShot, 'ephemeral-user-alor-jwt');
    assert.equal(pool.getStats().spawnedTotal, 0, 'Warm worker pool must not be touched for Alor JWT jobs');
  } finally {
    await service.shutdown(1000);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
