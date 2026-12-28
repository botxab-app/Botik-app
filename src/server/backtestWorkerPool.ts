import { ChildProcess, spawn } from 'child_process';
import crypto from 'crypto';
import os from 'os';
import {
  BacktestIsolationConfig,
  buildBacktestSpawnCommand,
  isSystemdRunAvailable,
  resolveBacktestIsolationConfig,
} from './backtestIsolation';

export interface BacktestWorkerPoolConfig {
  enabled: boolean;
  maxIdleWorkers: number;
  maxJobsPerWorker: number;
  idleTtlMs: number;
  maxRssMb: number;
  startupTimeoutMs: number;
}

export interface BacktestWorkerPoolStats {
  enabled: boolean;
  busyWorkers: number;
  idleWorkers: number;
  spawnedTotal: number;
  reusedTotal: number;
  recycledTotal: number;
}

export interface WorkerRunJobOptions {
  timeoutMs: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  onProgress?: (stage: string, percent: number) => void;
}

export interface WorkerPoolErrorLike {
  status: number;
  message: string;
  code: string;
}

export interface BacktestWorkerPoolDeps {
  pythonExecutable?: string;
  workerArgs?: string[];
  envBuilder?: (isolationCfg: BacktestIsolationConfig, config: BacktestWorkerPoolConfig) => Record<string, string>;
  errorFactory?: (status: number, message: string, code: string) => Error;
}

function parseBoolEnv(raw: string | undefined, defaultVal: boolean): boolean {
  if (raw === undefined || raw === null || raw.trim() === '') return defaultVal;
  const v = raw.trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true;
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false;
  return defaultVal;
}

function parseBoundedIntEnv(
  raw: string | undefined,
  defaultVal: number,
  min: number,
  max: number
): number {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    return defaultVal;
  }
  const n = Number(raw.trim());
  if (!Number.isFinite(n)) return defaultVal;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function resolveBacktestWorkerPoolConfig(
  env: NodeJS.ProcessEnv = process.env
): BacktestWorkerPoolConfig {
  return {
    enabled: parseBoolEnv(env.BACKTEST_WORKER_POOL_ENABLED, false),
    maxIdleWorkers: parseBoundedIntEnv(env.BACKTEST_WORKER_POOL_MAX_IDLE, 2, 0, 8),
    maxJobsPerWorker: parseBoundedIntEnv(env.BACKTEST_WORKER_MAX_JOBS, 50, 1, 500),
    idleTtlMs: parseBoundedIntEnv(env.BACKTEST_WORKER_IDLE_TTL_MS, 120_000, 5_000, 3_600_000),
    maxRssMb: parseBoundedIntEnv(env.BACKTEST_WORKER_MAX_RSS_MB, 768, 256, 8192),
    startupTimeoutMs: 15_000,
  };
}

interface ActiveJobHook {
  jobId: string;
  maxOutputBytes: number;
  outputBytes: number;
  onProgress?: (stage: string, percent: number) => void;
  resolve: (report: Record<string, any>) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
  settled: boolean;
}

interface ManagedWorker {
  id: string;
  child: ChildProcess;
  ready: boolean;
  alive: boolean;
  retiring: boolean;
  jobsCompleted: number;
  stdoutBuf: string;
  stderrTail: string;
  idleTimer: NodeJS.Timeout | null;
  killTimer: NodeJS.Timeout | null;
  killedReason: 'timeout' | 'abort' | 'overflow' | 'shutdown' | 'idle' | 'protocol' | null;
  readyResolve: (() => void) | null;
  readyReject: ((err: Error) => void) | null;
  currentJob: ActiveJobHook | null;
}

const DEFAULT_MAX_OUTPUT_BYTES = 24 * 1024 * 1024;

export class BacktestWorkerPool {
  private readonly config: BacktestWorkerPoolConfig;
  private readonly pythonExecutable: string;
  private readonly workerArgs: string[];
  private readonly envBuilder: (
    isolationCfg: BacktestIsolationConfig,
    config: BacktestWorkerPoolConfig
  ) => Record<string, string>;
  private readonly createError: (status: number, message: string, code: string) => Error;

  private readonly idleWorkers: ManagedWorker[] = [];
  private readonly busyWorkers = new Set<ManagedWorker>();
  private readonly allWorkers = new Set<ManagedWorker>();

  private spawnedTotal = 0;
  private reusedTotal = 0;
  private recycledTotal = 0;
  private isShuttingDown = false;

  constructor(
    overrides?: Partial<BacktestWorkerPoolConfig>,
    deps?: BacktestWorkerPoolDeps
  ) {
    this.config = {
      ...resolveBacktestWorkerPoolConfig(),
      ...(overrides || {}),
    };
    this.pythonExecutable = deps?.pythonExecutable || 'python3';
    this.workerArgs = deps?.workerArgs || ['-m', 'trading_bot.backtest_worker'];
    this.envBuilder =
      deps?.envBuilder ||
      ((_iso, cfg) => ({
        ...process.env,
        PYTHONUNBUFFERED: '1',
        PYTHONIOENCODING: 'utf-8',
        BACKTEST_PARENT_PID: String(process.pid),
        BACKTEST_WORKER_MAX_JOBS: String(cfg.maxJobsPerWorker),
        BACKTEST_WORKER_MAX_RSS_MB: String(cfg.maxRssMb),
      }));
    this.createError =
      deps?.errorFactory ||
      ((status, message, code) => {
        const err = new Error(message) as Error & WorkerPoolErrorLike;
        err.status = status;
        err.code = code;
        return err;
      });
  }

  public isEnabled(): boolean {
    return this.config.enabled;
  }

  public getConfig(): BacktestWorkerPoolConfig {
    return { ...this.config };
  }

  public getActiveProcessCount(): number {
    return this.allWorkers.size;
  }

  public getStats(): BacktestWorkerPoolStats {
    return {
      enabled: this.config.enabled,
      busyWorkers: this.busyWorkers.size,
      idleWorkers: this.idleWorkers.length,
      spawnedTotal: this.spawnedTotal,
      reusedTotal: this.reusedTotal,
      recycledTotal: this.recycledTotal,
    };
  }

  private terminateWorker(
    worker: ManagedWorker,
    reason: 'timeout' | 'abort' | 'overflow' | 'shutdown' | 'idle' | 'protocol',
    graceMs = 2000
  ): void {
    if (worker.killedReason && reason !== 'shutdown') return;
    worker.killedReason = reason;
    worker.retiring = true;

    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }

    const idx = this.idleWorkers.indexOf(worker);
    if (idx >= 0) {
      this.idleWorkers.splice(idx, 1);
    }

    if (reason === 'idle' || reason === 'shutdown') {
      try {
        if (worker.child.stdin && !worker.child.stdin.destroyed) {
          worker.child.stdin.write('{"type":"shutdown"}\n', 'utf-8');
          worker.child.stdin.end();
        }
      } catch {
        // fallback to signal below
      }
    }

    if (reason !== 'idle') {
      try {
        worker.child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }

    if (!worker.killTimer) {
      worker.killTimer = setTimeout(() => {
        try {
          worker.child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, graceMs);
      if (typeof worker.killTimer.unref === 'function') {
        worker.killTimer.unref();
      }
    }
  }

  private spawnWorker(): Promise<ManagedWorker> {
    if (this.isShuttingDown) {
      return Promise.reject(
        this.createError(
          503,
          'Сервер перезапускается, расчёт бэктеста остановлен.',
          'SERVICE_SHUTTING_DOWN'
        )
      );
    }

    const isolationCfg = resolveBacktestIsolationConfig();
    const childEnv = this.envBuilder(isolationCfg, this.config);
    childEnv.BACKTEST_WORKER_MAX_JOBS = String(this.config.maxJobsPerWorker);
    childEnv.BACKTEST_WORKER_MAX_RSS_MB = String(this.config.maxRssMb);

    const useSystemd = isSystemdRunAvailable(isolationCfg, childEnv);
    const spawnCmd = buildBacktestSpawnCommand(
      this.pythonExecutable,
      this.workerArgs,
      isolationCfg,
      useSystemd
    );

    const child = spawn(spawnCmd.command, spawnCmd.args, {
      cwd: process.cwd(),
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });

    if (child.pid) {
      try {
        os.setPriority(child.pid, isolationCfg.nice);
      } catch {
        // Ignore EPERM/ESRCH
      }
    }

    this.spawnedTotal += 1;

    const worker: ManagedWorker = {
      id: `btw_${crypto.randomBytes(6).toString('hex')}`,
      child,
      ready: false,
      alive: true,
      retiring: false,
      jobsCompleted: 0,
      stdoutBuf: '',
      stderrTail: '',
      idleTimer: null,
      killTimer: null,
      killedReason: null,
      readyResolve: null,
      readyReject: null,
      currentJob: null,
    };

    this.allWorkers.add(worker);

    const readyPromise = new Promise<ManagedWorker>((resolve, reject) => {
      const startTimer = setTimeout(() => {
        if (!worker.ready) {
          this.terminateWorker(worker, 'timeout', 1000);
          reject(
            this.createError(
              500,
              'Тёплый воркер бэктеста не успел инициализироваться.',
              'WORKER_STARTUP_TIMEOUT'
            )
          );
        }
      }, this.config.startupTimeoutMs);
      if (typeof startTimer.unref === 'function') {
        startTimer.unref();
      }

      worker.readyResolve = () => {
        clearTimeout(startTimer);
        worker.ready = true;
        worker.readyResolve = null;
        worker.readyReject = null;
        resolve(worker);
      };
      worker.readyReject = (err: Error) => {
        clearTimeout(startTimer);
        worker.readyResolve = null;
        worker.readyReject = null;
        reject(err);
      };
    });

    const handleProtoLine = (line: string) => {
      if (!line) return;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      const msgType = String(msg.type || '');
      if (msgType === 'ready') {
        worker.readyResolve?.();
        return;
      }

      if (msgType === 'retiring') {
        worker.retiring = true;
        return;
      }

      const job = worker.currentJob;
      if (!job || job.settled) return;
      if (msg.jobId && msg.jobId !== job.jobId) return;

      if (msgType === 'progress') {
        const stage = typeof msg.stage === 'string' ? msg.stage : '';
        const pct = typeof msg.percent === 'number' ? msg.percent : 0;
        if (stage) {
          job.onProgress?.(stage, pct);
        }
        return;
      }

      if (msgType === 'result') {
        const report = msg.report;
        job.settled = true;
        worker.currentJob = null;
        job.cleanup();

        if (!report || typeof report !== 'object') {
          job.reject(
            this.createError(500, 'Движок бэктеста вернул некорректный ответ.', 'INVALID_ENGINE_OUTPUT')
          );
          return;
        }
        if (report.ok === false) {
          const errMsg =
            typeof report.error === 'string' && report.error.trim()
              ? report.error.trim()
              : 'Ошибка выполнения исторического расчёта.';
          const isDataIssue =
            errMsg.includes('Нет исторических') ||
            errMsg.includes('Не удалось') ||
            errMsg.includes('не найден');
          job.reject(
            this.createError(
              isDataIssue ? 422 : 500,
              errMsg,
              isDataIssue ? 'NO_HISTORICAL_DATA' : 'ENGINE_FAILED'
            )
          );
          return;
        }
        job.resolve(report);
        return;
      }

      if (msgType === 'error') {
        job.settled = true;
        worker.currentJob = null;
        job.cleanup();
        const errMsg =
          typeof msg.error === 'string' && msg.error.trim()
            ? msg.error.trim()
            : 'Ошибка выполнения исторического расчёта.';
        job.reject(this.createError(500, errMsg, 'ENGINE_FAILED'));
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      const job = worker.currentJob;
      if (job && !job.settled) {
        job.outputBytes += chunk.length;
        if (job.outputBytes > job.maxOutputBytes) {
          this.terminateWorker(worker, 'overflow', 1000);
          return;
        }
      }
      worker.stdoutBuf += chunk.toString('utf-8');
      const lines = worker.stdoutBuf.split(/\r?\n/);
      worker.stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        handleProtoLine(line.trim());
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (worker.stderrTail.length < 4096) {
        worker.stderrTail += chunk.toString('utf-8');
        if (worker.stderrTail.length > 4096) {
          worker.stderrTail = worker.stderrTail.slice(-4096);
        }
      }
    });

    child.stdin?.on('error', () => {
      // Handled by close/error
    });

    child.on('error', (err) => {
      worker.alive = false;
      this.cleanupExitedWorker(worker);
      worker.readyReject?.(
        this.createError(500, `Не удалось запустить воркер бэктеста: ${err.message}`, 'SPAWN_ERROR')
      );
      if (worker.currentJob && !worker.currentJob.settled) {
        const job = worker.currentJob;
        job.settled = true;
        worker.currentJob = null;
        job.cleanup();
        job.reject(
          this.createError(500, `Ошибка воркера бэктеста: ${err.message}`, 'SPAWN_ERROR')
        );
      }
    });

    child.on('close', () => {
      worker.alive = false;
      if (worker.stdoutBuf.trim()) {
        handleProtoLine(worker.stdoutBuf.trim());
        worker.stdoutBuf = '';
      }
      this.cleanupExitedWorker(worker);

      if (worker.readyReject) {
        const detail = worker.stderrTail.trim() ? ` (${worker.stderrTail.trim().slice(0, 200)})` : '';
        worker.readyReject(
          this.createError(500, `Воркер бэктеста завершился до готовности${detail}.`, 'SPAWN_ERROR')
        );
      }

      if (worker.currentJob && !worker.currentJob.settled) {
        const job = worker.currentJob;
        job.settled = true;
        worker.currentJob = null;
        job.cleanup();
        job.reject(this.buildTerminationError(worker));
      }
    });

    return readyPromise;
  }

  private buildTerminationError(worker: ManagedWorker): Error {
    if (worker.killedReason === 'shutdown') {
      return this.createError(
        503,
        'Сервер перезапускается, расчёт бэктеста был остановлен. Повторите запуск через пару секунд.',
        'SERVICE_SHUTTING_DOWN'
      );
    }
    if (worker.killedReason === 'abort') {
      return this.createError(499, 'Запрос бэктеста отменён.', 'ABORTED');
    }
    if (worker.killedReason === 'timeout') {
      return this.createError(
        504,
        'Превышено время ожидания расчёта бэктеста. Попробуйте уменьшить период или выбрать режим по свечам.',
        'TIMEOUT'
      );
    }
    if (worker.killedReason === 'overflow') {
      return this.createError(
        422,
        'Объём результатов бэктеста слишком велик. Уменьшите период тестирования.',
        'OUTPUT_TOO_LARGE'
      );
    }
    const detail = worker.stderrTail.trim() ? ` (${worker.stderrTail.trim().slice(0, 240)})` : '';
    return this.createError(
      500,
      `Воркер бэктеста аварийно завершился${detail}.`,
      'INVALID_ENGINE_OUTPUT'
    );
  }

  private cleanupExitedWorker(worker: ManagedWorker): void {
    this.allWorkers.delete(worker);
    this.busyWorkers.delete(worker);
    const idx = this.idleWorkers.indexOf(worker);
    if (idx >= 0) {
      this.idleWorkers.splice(idx, 1);
    }
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }
    if (worker.killTimer) {
      clearTimeout(worker.killTimer);
      worker.killTimer = null;
    }
  }

  private async acquireWorker(): Promise<ManagedWorker> {
    while (this.idleWorkers.length > 0) {
      const candidate = this.idleWorkers.pop()!;
      if (candidate.idleTimer) {
        clearTimeout(candidate.idleTimer);
        candidate.idleTimer = null;
      }
      if (
        candidate.alive &&
        candidate.ready &&
        !candidate.retiring &&
        candidate.child.exitCode === null &&
        candidate.child.signalCode === null
      ) {
        this.reusedTotal += 1;
        this.busyWorkers.add(candidate);
        return candidate;
      }
    }

    const fresh = await this.spawnWorker();
    this.busyWorkers.add(fresh);
    return fresh;
  }

  private releaseWorker(worker: ManagedWorker, clean: boolean): void {
    this.busyWorkers.delete(worker);

    if (!clean || !worker.alive || worker.killedReason) {
      return;
    }

    worker.jobsCompleted += 1;
    const canKeep =
      !this.isShuttingDown &&
      !worker.retiring &&
      worker.jobsCompleted < this.config.maxJobsPerWorker &&
      this.idleWorkers.length < this.config.maxIdleWorkers &&
      worker.child.exitCode === null &&
      worker.child.signalCode === null;

    if (!canKeep) {
      this.recycledTotal += 1;
      this.terminateWorker(worker, 'idle', 2000);
      return;
    }

    worker.stderrTail = '';
    worker.idleTimer = setTimeout(() => {
      worker.idleTimer = null;
      this.recycledTotal += 1;
      this.terminateWorker(worker, 'idle', 2000);
    }, this.config.idleTtlMs);
    if (typeof worker.idleTimer.unref === 'function') {
      worker.idleTimer.unref();
    }
    this.idleWorkers.push(worker);
  }

  public async runJob(
    pythonPayload: Record<string, any>,
    options: WorkerRunJobOptions
  ): Promise<Record<string, any>> {
    if (this.isShuttingDown) {
      throw this.createError(
        503,
        'Сервер перезапускается, расчёт бэктеста был остановлен. Повторите запуск через пару секунд.',
        'SERVICE_SHUTTING_DOWN'
      );
    }
    if (options.signal?.aborted) {
      throw this.createError(499, 'Запрос бэктеста отменён.', 'ABORTED');
    }
    if (
      typeof pythonPayload?.alor_jwt_token === 'string' &&
      pythonPayload.alor_jwt_token.trim().length > 0
    ) {
      throw this.createError(
        400,
        'Запросы с персональным токеном брокера не выполняются в общем тёплом пуле воркеров.',
        'SENSITIVE_PAYLOAD_FORBIDDEN'
      );
    }

    const worker = await this.acquireWorker();
    if (this.isShuttingDown) {
      this.terminateWorker(worker, 'shutdown', 1000);
      throw this.createError(
        503,
        'Сервер перезапускается, расчёт бэктеста был остановлен. Повторите запуск через пару секунд.',
        'SERVICE_SHUTTING_DOWN'
      );
    }
    if (options.signal?.aborted) {
      // Job aborted while spawning worker — worker itself is clean and unused!
      this.busyWorkers.delete(worker);
      if (worker.alive && !worker.retiring && this.idleWorkers.length < this.config.maxIdleWorkers) {
        worker.idleTimer = setTimeout(() => {
          worker.idleTimer = null;
          this.recycledTotal += 1;
          this.terminateWorker(worker, 'idle', 2000);
        }, this.config.idleTtlMs);
        if (typeof worker.idleTimer.unref === 'function') {
          worker.idleTimer.unref();
        }
        this.idleWorkers.push(worker);
      } else {
        this.terminateWorker(worker, 'idle', 1000);
      }
      throw this.createError(499, 'Запрос бэктеста отменён.', 'ABORTED');
    }

    const jobId = `job_${crypto.randomBytes(8).toString('hex')}`;
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

    return new Promise<Record<string, any>>((resolve, reject) => {
      const onAbort = () => {
        this.terminateWorker(worker, 'abort', 1500);
      };

      const timeoutTimer = setTimeout(() => {
        this.terminateWorker(worker, 'timeout', 1500);
      }, options.timeoutMs);
      if (typeof timeoutTimer.unref === 'function') {
        timeoutTimer.unref();
      }

      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
        } else {
          options.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const cleanup = () => {
        clearTimeout(timeoutTimer);
        if (options.signal) {
          options.signal.removeEventListener('abort', onAbort);
        }
      };

      worker.currentJob = {
        jobId,
        maxOutputBytes,
        outputBytes: 0,
        onProgress: options.onProgress,
        resolve: (report) => {
          this.releaseWorker(worker, true);
          resolve(report);
        },
        reject: (err) => {
          // If worker failed cleanly with an application error (e.g. NO_HISTORICAL_DATA),
          // it is still alive and reusable; if killed/crashed, releaseWorker(false) discards it.
          const clean = worker.alive && !worker.killedReason;
          this.releaseWorker(worker, clean);
          reject(err);
        },
        cleanup,
        settled: false,
      };

      try {
        const line = JSON.stringify({ type: 'run', jobId, config: pythonPayload }) + '\n';
        worker.child.stdin?.write(line, 'utf-8');
      } catch (err: any) {
        if (worker.currentJob && !worker.currentJob.settled) {
          const hook = worker.currentJob;
          hook.settled = true;
          worker.currentJob = null;
          hook.cleanup();
          this.terminateWorker(worker, 'protocol', 1000);
          this.busyWorkers.delete(worker);
          hook.reject(
            this.createError(
              500,
              `Не удалось отправить задачу в воркер бэктеста: ${err?.message || err}`,
              'SPAWN_ERROR'
            )
          );
        }
      }
    });
  }

  public async shutdown(graceMs = 3000): Promise<void> {
    this.isShuttingDown = true;
    const workers = Array.from(this.allWorkers);
    if (workers.length === 0) return;

    const waits = workers.map(
      (worker) =>
        new Promise<void>((resolve) => {
          if (!worker.alive || worker.child.exitCode !== null || worker.child.signalCode !== null) {
            this.cleanupExitedWorker(worker);
            resolve();
            return;
          }
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            this.cleanupExitedWorker(worker);
            resolve();
          };
          worker.child.once('close', finish);
          worker.child.once('exit', finish);
          this.terminateWorker(worker, 'shutdown', graceMs);
        })
    );

    await Promise.race([
      Promise.all(waits),
      new Promise<void>((resolve) => {
        const hardTimer = setTimeout(resolve, graceMs + 600);
        if (typeof hardTimer.unref === 'function') {
          hardTimer.unref();
        }
      }),
    ]);
  }
}
