import { spawnSync } from 'child_process';
import fs from 'fs';

export interface BacktestIsolationConfig {
  /** Optional systemd slice unit, e.g. "botik-backtest.slice" */
  slice?: string;
  /** Optional per-scope CPUQuota, e.g. "150%" */
  cpuQuota?: string;
  /** Optional per-scope MemoryMax, e.g. "1536M" or "2G" */
  memoryMax?: string;
  /** Optional per-scope IOWeight (1..10000), e.g. 50 */
  ioWeight?: number;
  /** Optional CPU affinity list, e.g. "2-3" or "2,3" */
  cpuAffinity?: string;
  /** systemd bus mode: 'true' (--user), 'false' (system bus), 'auto' (--user when non-root) */
  systemdUserMode: 'true' | 'false' | 'auto';
  /** Explicit flag to enable systemd-run even without per-unit property overrides */
  systemdExplicitEnable: boolean;
  /** Process niceness for os.setPriority (default 10) */
  nice: number;
  /** Value for /proc/self/oom_score_adj inside Python child (default "1000", or "off") */
  oomScoreAdj: string;
  /** Optional RLIMIT_CPU override in seconds (otherwise derived from timeoutMs + 15s) */
  rlimitCpuSec?: number;
  /** Optional opt-in RLIMIT_AS in MB (disabled by default to avoid glibc virtual arena MemoryError) */
  rlimitAsMb?: number;
}

export interface BacktestSpawnCommand {
  command: string;
  args: string[];
  wrappedBySystemd: boolean;
}

const SLICE_RE = /^[a-zA-Z0-9._:@-]{1,128}\.slice$/;
const CPU_QUOTA_RE = /^([1-9]\d{0,3})%$/;
const MEMORY_MAX_RE = /^([1-9]\d{0,5})([KMGTP])?$/i;
const CPU_AFFINITY_RE = /^\d+(-\d+)?(,\d+(-\d+)?)*$/;

function cleanStr(val: string | undefined): string {
  return typeof val === 'string' ? val.trim() : '';
}

function parseBoolEnv(val: string | undefined): boolean {
  const s = cleanStr(val).toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

export function resolveBacktestIsolationConfig(
  env: NodeJS.ProcessEnv = process.env
): BacktestIsolationConfig {
  const rawSlice = cleanStr(env.BACKTEST_SYSTEMD_SLICE);
  const slice = rawSlice && SLICE_RE.test(rawSlice) ? rawSlice : undefined;

  const rawCpuQuota = cleanStr(env.BACKTEST_CPU_QUOTA);
  let cpuQuota: string | undefined;
  const quotaMatch = rawCpuQuota.match(CPU_QUOTA_RE);
  if (quotaMatch) {
    const pct = Number(quotaMatch[1]);
    if (pct >= 1 && pct <= 6400) {
      cpuQuota = `${pct}%`;
    }
  }

  const rawMemMax = cleanStr(env.BACKTEST_MEMORY_MAX);
  let memoryMax: string | undefined;
  const memMatch = rawMemMax.match(MEMORY_MAX_RE);
  if (memMatch) {
    memoryMax = `${memMatch[1]}${memMatch[2] ? memMatch[2].toUpperCase() : ''}`;
  }

  const rawIoWeight = cleanStr(env.BACKTEST_IO_WEIGHT);
  let ioWeight: number | undefined;
  if (/^\d{1,5}$/.test(rawIoWeight)) {
    const num = Number(rawIoWeight);
    if (num >= 1 && num <= 10_000) {
      ioWeight = num;
    }
  }

  const rawAffinity = cleanStr(env.BACKTEST_CPU_AFFINITY);
  const cpuAffinity = rawAffinity && CPU_AFFINITY_RE.test(rawAffinity) ? rawAffinity : undefined;

  const rawUserMode = cleanStr(env.BACKTEST_SYSTEMD_USER).toLowerCase();
  let systemdUserMode: 'true' | 'false' | 'auto' = 'auto';
  if (rawUserMode === 'true' || rawUserMode === '1' || rawUserMode === 'yes') {
    systemdUserMode = 'true';
  } else if (rawUserMode === 'false' || rawUserMode === '0' || rawUserMode === 'no') {
    systemdUserMode = 'false';
  }

  const systemdExplicitEnable = parseBoolEnv(env.BACKTEST_SYSTEMD_ENABLE);

  const rawNice = cleanStr(env.BACKTEST_NICE);
  let nice = 10;
  if (/^-?\d{1,2}$/.test(rawNice)) {
    const parsedNice = Number(rawNice);
    if (parsedNice >= -20 && parsedNice <= 19) {
      nice = parsedNice;
    }
  }

  const rawOom = cleanStr(env.BACKTEST_OOM_SCORE_ADJ).toLowerCase();
  let oomScoreAdj = '1000';
  if (rawOom === 'off' || rawOom === 'none' || rawOom === 'false' || rawOom === 'disabled') {
    oomScoreAdj = 'off';
  } else if (/^\d{1,4}$/.test(rawOom)) {
    oomScoreAdj = String(Math.max(0, Math.min(1000, Number(rawOom))));
  }

  const rawRlimitCpu = cleanStr(env.BACKTEST_RLIMIT_CPU_SEC);
  let rlimitCpuSec: number | undefined;
  if (/^\d{1,4}$/.test(rawRlimitCpu)) {
    const sec = Number(rawRlimitCpu);
    if (sec >= 5 && sec <= 3600) {
      rlimitCpuSec = sec;
    }
  }

  const rawRlimitAs = cleanStr(env.BACKTEST_RLIMIT_AS_MB);
  let rlimitAsMb: number | undefined;
  if (/^\d{3,6}$/.test(rawRlimitAs)) {
    const mb = Number(rawRlimitAs);
    if (mb >= 512) {
      rlimitAsMb = mb;
    }
  }

  return {
    slice,
    cpuQuota,
    memoryMax,
    ioWeight,
    cpuAffinity,
    systemdUserMode,
    systemdExplicitEnable,
    nice,
    oomScoreAdj,
    rlimitCpuSec,
    rlimitAsMb,
  };
}

export function shouldUseSystemdUserBus(
  cfg: BacktestIsolationConfig,
  uid: number | undefined = typeof process.getuid === 'function' ? process.getuid() : undefined
): boolean {
  if (cfg.systemdUserMode === 'true') return true;
  if (cfg.systemdUserMode === 'false') return false;
  return uid !== undefined && uid !== 0;
}

export function isSystemdRequested(cfg: BacktestIsolationConfig): boolean {
  return Boolean(
    cfg.systemdExplicitEnable ||
      cfg.slice ||
      cfg.cpuQuota ||
      cfg.memoryMax ||
      cfg.ioWeight !== undefined
  );
}

/**
 * Ensures XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS are populated for PM2 non-root
 * processes when invoking `systemd-run --user` on Linux VPS.
 */
export function buildSystemdUserEnvPatch(
  baseEnv: Record<string, string>,
  uid: number | undefined = typeof process.getuid === 'function' ? process.getuid() : undefined,
  existsSyncFn: (p: string) => boolean = fs.existsSync
): Record<string, string> {
  if (uid === undefined || uid === 0) return {};
  const patch: Record<string, string> = {};
  const runtimeDir = baseEnv.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  const busPath = `${runtimeDir}/bus`;
  if (!baseEnv.XDG_RUNTIME_DIR && existsSyncFn(runtimeDir)) {
    patch.XDG_RUNTIME_DIR = runtimeDir;
  }
  if (!baseEnv.DBUS_SESSION_BUS_ADDRESS && existsSyncFn(busPath)) {
    patch.DBUS_SESSION_BUS_ADDRESS = `unix:path=${busPath}`;
  }
  return patch;
}

export function buildBacktestSpawnCommand(
  pythonExe: string,
  pythonArgs: string[],
  cfg: BacktestIsolationConfig,
  useSystemdRun: boolean,
  uid: number | undefined = typeof process.getuid === 'function' ? process.getuid() : undefined
): BacktestSpawnCommand {
  if (!useSystemdRun) {
    return {
      command: pythonExe,
      args: [...pythonArgs],
      wrappedBySystemd: false,
    };
  }

  const args: string[] = [];
  if (shouldUseSystemdUserBus(cfg, uid)) {
    args.push('--user');
  }
  args.push('--scope', '--quiet');

  if (cfg.slice) {
    args.push(`--slice=${cfg.slice}`);
  }
  if (cfg.cpuQuota) {
    args.push('-p', `CPUQuota=${cfg.cpuQuota}`);
  }
  if (cfg.memoryMax) {
    args.push('-p', `MemoryMax=${cfg.memoryMax}`);
  }
  if (cfg.ioWeight !== undefined) {
    args.push('-p', `IOWeight=${cfg.ioWeight}`);
  }
  if (cfg.cpuAffinity) {
    args.push('-p', `AllowedCPUs=${cfg.cpuAffinity}`);
  }

  args.push('--', pythonExe, ...pythonArgs);
  return {
    command: 'systemd-run',
    args,
    wrappedBySystemd: true,
  };
}

interface SystemdProbeCacheEntry {
  cacheKey: string;
  available: boolean;
  checkedAt: number;
}

const SYSTEMD_PROBE_RETRY_MS = 5 * 60_000;
let cachedProbe: SystemdProbeCacheEntry | null = null;

export function resetSystemdProbeCache(): void {
  cachedProbe = null;
}

export function isSystemdRunAvailable(
  cfg: BacktestIsolationConfig,
  env: Record<string, string>
): boolean {
  if (process.platform !== 'linux') return false;
  if (!isSystemdRequested(cfg)) return false;

  const useUserBus = shouldUseSystemdUserBus(cfg);
  const cacheKey = `${useUserBus ? 'user' : 'sys'}:${cfg.slice || ''}`;
  const now = Date.now();
  if (cachedProbe && cachedProbe.cacheKey === cacheKey) {
    if (cachedProbe.available || now - cachedProbe.checkedAt < SYSTEMD_PROBE_RETRY_MS) {
      return cachedProbe.available;
    }
  }

  const probeArgs: string[] = [];
  if (useUserBus) {
    probeArgs.push('--user');
  }
  probeArgs.push('--scope', '--quiet');
  if (cfg.slice) {
    probeArgs.push(`--slice=${cfg.slice}`);
  }
  probeArgs.push('--', '/bin/true');

  try {
    const res = spawnSync('systemd-run', probeArgs, {
      env,
      timeout: 2500,
      stdio: 'pipe',
      encoding: 'utf-8',
      shell: false,
    });
    const ok = !res.error && res.status === 0;
    if (!ok) {
      const reason =
        res.error?.message ||
        (typeof res.stderr === 'string' && res.stderr.trim().slice(0, 200)) ||
        `exit=${res.status}`;
      console.warn(
        `[BacktestIsolation] systemd-run недоступен (${reason}); используется fallback-изоляция (nice + prctl + oom_score_adj + affinity).`
      );
    }
    cachedProbe = { cacheKey, available: ok, checkedAt: now };
    return ok;
  } catch (err: any) {
    console.warn(
      `[BacktestIsolation] Ошибка проверки systemd-run (${err?.message || err}); используется fallback-изоляция.`
    );
    cachedProbe = { cacheKey, available: false, checkedAt: now };
    return false;
  }
}
