import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildBacktestSpawnCommand,
  buildSystemdUserEnvPatch,
  isSystemdRequested,
  resolveBacktestIsolationConfig,
  shouldUseSystemdUserBus,
} from '../src/server/backtestIsolation';
import { BacktestHttpError, BacktestService } from '../src/server/backtestService';

test('resolveBacktestIsolationConfig parses valid values and rejects unsafe inputs', () => {
  const valid = resolveBacktestIsolationConfig({
    BACKTEST_SYSTEMD_SLICE: 'botik-backtest.slice',
    BACKTEST_CPU_QUOTA: '200%',
    BACKTEST_MEMORY_MAX: '1536m',
    BACKTEST_IO_WEIGHT: '50',
    BACKTEST_CPU_AFFINITY: '2-3',
    BACKTEST_SYSTEMD_USER: 'true',
    BACKTEST_NICE: '12',
    BACKTEST_OOM_SCORE_ADJ: '900',
    BACKTEST_RLIMIT_CPU_SEC: '120',
    BACKTEST_RLIMIT_AS_MB: '2048',
  });

  assert.equal(valid.slice, 'botik-backtest.slice');
  assert.equal(valid.cpuQuota, '200%');
  assert.equal(valid.memoryMax, '1536M');
  assert.equal(valid.ioWeight, 50);
  assert.equal(valid.cpuAffinity, '2-3');
  assert.equal(valid.systemdUserMode, 'true');
  assert.equal(valid.nice, 12);
  assert.equal(valid.oomScoreAdj, '900');
  assert.equal(valid.rlimitCpuSec, 120);
  assert.equal(valid.rlimitAsMb, 2048);
  assert.equal(isSystemdRequested(valid), true);

  const unsafe = resolveBacktestIsolationConfig({
    BACKTEST_SYSTEMD_SLICE: 'bad.slice; rm -rf /',
    BACKTEST_CPU_QUOTA: '99999%',
    BACKTEST_MEMORY_MAX: '1G --exec=sh',
    BACKTEST_IO_WEIGHT: '999999',
    BACKTEST_CPU_AFFINITY: '0;whoami',
    BACKTEST_NICE: '99',
    BACKTEST_OOM_SCORE_ADJ: 'off',
    BACKTEST_RLIMIT_AS_MB: '128', // below 512MB safety floor
  });

  assert.equal(unsafe.slice, undefined);
  assert.equal(unsafe.cpuQuota, undefined);
  assert.equal(unsafe.memoryMax, undefined);
  assert.equal(unsafe.ioWeight, undefined);
  assert.equal(unsafe.cpuAffinity, undefined);
  assert.equal(unsafe.nice, 10);
  assert.equal(unsafe.oomScoreAdj, 'off');
  assert.equal(unsafe.rlimitAsMb, undefined);
  assert.equal(isSystemdRequested(unsafe), false);
});

test('buildBacktestSpawnCommand builds direct and systemd-run scope commands properly', () => {
  const cfg = resolveBacktestIsolationConfig({
    BACKTEST_SYSTEMD_SLICE: 'botik-backtest.slice',
    BACKTEST_CPU_QUOTA: '150%',
    BACKTEST_MEMORY_MAX: '2G',
    BACKTEST_IO_WEIGHT: '50',
    BACKTEST_CPU_AFFINITY: '2,3',
    BACKTEST_SYSTEMD_USER: 'auto',
  });

  const direct = buildBacktestSpawnCommand(
    'python3',
    ['-m', 'trading_bot.backtest_engine', '--json'],
    cfg,
    false,
    1000
  );
  assert.equal(direct.command, 'python3');
  assert.deepEqual(direct.args, ['-m', 'trading_bot.backtest_engine', '--json']);
  assert.equal(direct.wrappedBySystemd, false);

  const wrappedUser = buildBacktestSpawnCommand(
    'python3',
    ['-m', 'trading_bot.backtest_engine', '--json'],
    cfg,
    true,
    1000
  );
  assert.equal(wrappedUser.command, 'systemd-run');
  assert.equal(wrappedUser.wrappedBySystemd, true);
  assert.deepEqual(wrappedUser.args, [
    '--user',
    '--scope',
    '--quiet',
    '--slice=botik-backtest.slice',
    '-p',
    'CPUQuota=150%',
    '-p',
    'MemoryMax=2G',
    '-p',
    'IOWeight=50',
    '-p',
    'AllowedCPUs=2,3',
    '--',
    'python3',
    '-m',
    'trading_bot.backtest_engine',
    '--json',
  ]);

  const wrappedRoot = buildBacktestSpawnCommand(
    'python3',
    ['-m', 'trading_bot.backtest_engine', '--json'],
    cfg,
    true,
    0
  );
  assert.equal(wrappedRoot.args.includes('--user'), false);
  assert.equal(shouldUseSystemdUserBus(cfg, 0), false);
  assert.equal(shouldUseSystemdUserBus(cfg, 1000), true);
});

test('buildSystemdUserEnvPatch auto-populates XDG_RUNTIME_DIR and DBUS bus for non-root PM2', () => {
  const patch = buildSystemdUserEnvPatch(
    {},
    1000,
    (p) => p === '/run/user/1000' || p === '/run/user/1000/bus'
  );
  assert.equal(patch.XDG_RUNTIME_DIR, '/run/user/1000');
  assert.equal(patch.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/user/1000/bus');

  const rootPatch = buildSystemdUserEnvPatch({}, 0, () => true);
  assert.deepEqual(rootPatch, {});
});

test('BacktestService.shutdown terminates running child cleanly and rejects new runs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-bt-shutdown-'));
  const fakeExe = path.join(tmpDir, 'fake_python.sh');
  fs.writeFileSync(
    fakeExe,
    '#!/bin/sh\nexec python3 -c "import signal, sys, time; signal.signal(signal.SIGTERM, lambda *a: sys.exit(143)); time.sleep(30)"\n',
    { mode: 0o755 }
  );

  const svc = new BacktestService();
  const fakeUser: any = { id: 'u_shutdown_test', role: 'user', bots: [] };

  try {
    const runPromise = svc.runBacktest(
      {
        strategy: 'multik',
        mode: 'tf_closed',
        ticker: 'SBER',
        timeframe: 'H1',
        startDate: '2026-01-01',
        endDate: '2026-01-10',
      },
      fakeUser,
      { pythonExecutable: fakeExe, timeoutMs: 25_000, skipRateLimit: true }
    );

    // Wait briefly until the child is spawned and registered
    const deadline = Date.now() + 2000;
    while (svc.getActiveProcessCount() === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(svc.getActiveProcessCount(), 1);

    const t0 = Date.now();
    await svc.shutdown(1500);
    const elapsedMs = Date.now() - t0;

    assert.equal(svc.getActiveProcessCount(), 0);
    assert.ok(elapsedMs < 3000, `shutdown took too long: ${elapsedMs}ms`);

    await assert.rejects(runPromise, (err: any) => {
      return err instanceof BacktestHttpError && err.status === 503 && err.code === 'SERVICE_SHUTTING_DOWN';
    });

    await assert.rejects(
      svc.runBacktest({ ticker: 'SBER' }, fakeUser, { skipRateLimit: true }),
      (err: any) => err instanceof BacktestHttpError && err.status === 503 && err.code === 'SERVICE_SHUTTING_DOWN'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
