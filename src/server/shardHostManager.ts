import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import net from 'net';
import path from 'path';
import { spawn } from 'child_process';

export type BotRunnerMode = 'sharded' | 'legacy';

export interface ShardRobotInfo {
  botId: string;
  robot: string;
  client: string;
  userId?: string | null;
  broker: string;
  type: string;
  ticker: string;
  name: string;
  status: string;
  thread_alive: boolean;
  started_at?: number | null;
  uptime_seconds: number;
  restarts_last_hour: number;
  last_error?: string | null;
}

export interface BrokerHubSummary {
  enabled: boolean;
  clients: number;
  streams: number;
  connected: number;
  subscriptions: number;
  details: Record<string, any> | null;
}

export interface ShardDispatcherSummary {
  workers: number;
  queues: number[];
  queued_total: number;
  dropped: number;
  errors: number;
}

export interface ShardStatusSnapshot {
  shard: string;
  pid: number;
  updated_at: string;
  rss_mb: number | null;
  /** RSS шарда сразу после запуска, до роботов (общий рантайм: Python, grpc, модули, хабы) */
  baseline_rss_mb?: number | null;
  threads: number;
  robots_total: number;
  robots_by_status: Record<string, number>;
  robots_by_broker?: Record<string, number>;
  dispatcher?: ShardDispatcherSummary | null;
  hubs?: Record<'tinkoff' | 'alor' | 'finam' | 'bcs', BrokerHubSummary>;
  tbank_hub: Record<string, any> | null;
  alor_hub?: Record<string, any> | null;
  finam_hub?: Record<string, any> | null;
  bcs_hub?: Record<string, any> | null;
  robots: ShardRobotInfo[];
}

export interface ShardRecord {
  shardIndex: number;
  port: number;
  pid: number;
  startedAt: string;
  lastStatus?: ShardStatusSnapshot;
  lastStatusAt?: number;
}

interface PersistedShardRecord {
  shardIndex: number;
  port: number;
  pid: number;
  startedAt: string;
}

interface ShardHttpResponse {
  statusCode: number;
  body: any;
}

let cachedRuntimeSecret: string | null = null;

/**
 * Общий секрет Node <-> Python (управление шардами и внутренние события роботов).
 * INTERNAL_API_SECRET из .env, иначе — постоянный секрет из state/internal_api.secret (0600),
 * который создаётся один раз.
 *
 * Раньше при пустом INTERNAL_API_SECRET секрет генерировался заново при каждом старте Node.
 * Шарды запускаются detached и переживают рестарт Node, но новый Node не мог к ним подключиться
 * (401) и запускал ещё один шард на следующем порту. Старый продолжал торговать теми же роботами —
 * после двух рестартов было три процесса robot_host.py с одними и теми же роботами.
 */
export function getInternalApiSecret(): string {
  const envSecret = (process.env.INTERNAL_API_SECRET || '').trim();
  if (envSecret.length > 0) {
    return envSecret;
  }
  if (cachedRuntimeSecret) return cachedRuntimeSecret;
  const file = path.join(process.cwd(), 'state', 'internal_api.secret');
  try {
    const existing = fs.readFileSync(file, 'utf-8').trim();
    if (existing.length >= 32) {
      cachedRuntimeSecret = existing;
      return existing;
    }
  } catch (_) {}
  const fresh = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, fresh, { encoding: 'utf-8', mode: 0o600 });
  } catch (e: any) {
    console.error('[ShardHostManager] Не удалось сохранить state/internal_api.secret:', e?.message || e);
  }
  cachedRuntimeSecret = fresh;
  return fresh;
}

/**
 * Constant-time verification of X-Internal-Secret header.
 */
export function verifyInternalApiSecret(provided: string | string[] | undefined): boolean {
  const raw = Array.isArray(provided) ? provided[0] : provided;
  if (!raw || typeof raw !== 'string') return false;
  const expected = getInternalApiSecret();
  const a = Buffer.from(raw, 'utf-8');
  const b = Buffer.from(expected, 'utf-8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Computes deterministic client key matching robot_host.py so all bots sharing a
 * user/broker/account land on the same shard and share one adapter + OrdersHub.
 */
export function computeClientKey(params: {
  userId?: string;
  broker?: string;
  accountId?: string;
  keyId?: string;
  token?: string;
  explicitClientKey?: string;
}): string {
  if (params.explicitClientKey && params.explicitClientKey.trim()) {
    return params.explicitClientKey.trim();
  }
  let broker = (params.broker || 'bcs').trim().toLowerCase();
  if (broker === 'tbank') broker = 'tinkoff';
  const userId = (params.userId || '').trim() || 'user';
  const accountId = (params.accountId || '').trim();
  const keyId = (params.keyId || '').trim();
  const tokHash = params.token
    ? crypto.createHash('sha256').update(params.token, 'utf-8').digest('hex').slice(0, 12)
    : 'notok';
  const acctPart = accountId || keyId || tokHash;
  return `${userId}:${broker}:${acctPart}`;
}

/**
 * Matches robot_host.py stable_shard(client_id, shards) exactly:
 * int(hashlib.sha1(client_id.encode('utf-8')).hexdigest(), 16) % shards
 */
export function computeStableShard(clientKey: string, shardsCount: number): number {
  const n = Math.max(1, Math.floor(shardsCount));
  if (n <= 1) return 0;
  const hex = crypto.createHash('sha1').update(clientKey, 'utf-8').digest('hex');
  return Number(BigInt(`0x${hex}`) % BigInt(n));
}

function clampPort(raw: number, fallback: number): number {
  if (!Number.isFinite(raw) || raw < 1024 || raw > 64000) return fallback;
  return Math.floor(raw);
}

class ShardHostManager {
  public readonly runnerMode: BotRunnerMode;
  public readonly shardsCount: number;
  public readonly basePort: number;
  public readonly maxSubsPerStream: number;
  public readonly dispatchWorkers: number;
  public readonly maxRestartsPerHour: number;

  private shards: Map<number, ShardRecord> = new Map();
  private spawning: Map<number, Promise<ShardRecord>> = new Map();
  private shardsFilePath: string;

  constructor() {
    const rawMode = (process.env.BOT_RUNNER_MODE || 'sharded').trim().toLowerCase();
    this.runnerMode = rawMode === 'legacy' ? 'legacy' : 'sharded';

    const parsedShards = parseInt(process.env.BOT_SHARDS_COUNT || '1', 10);
    this.shardsCount = Number.isFinite(parsedShards) ? Math.max(1, Math.min(32, parsedShards)) : 1;

    const parsedBasePort = parseInt(process.env.BOT_SHARD_BASE_PORT || '18100', 10);
    this.basePort = clampPort(parsedBasePort, 18100);

    const parsedMaxSubs = parseInt(process.env.TBANK_MAX_SUBS_PER_STREAM || '250', 10);
    this.maxSubsPerStream = Number.isFinite(parsedMaxSubs) ? Math.max(10, Math.min(300, parsedMaxSubs)) : 250;

    const parsedWorkers = parseInt(process.env.TBANK_DISPATCH_WORKERS || '8', 10);
    this.dispatchWorkers = Number.isFinite(parsedWorkers) ? Math.max(1, Math.min(64, parsedWorkers)) : 8;

    const parsedMaxRestarts = parseInt(process.env.BOT_MAX_RESTARTS_PER_HOUR || '20', 10);
    this.maxRestartsPerHour = Number.isFinite(parsedMaxRestarts) ? Math.max(1, Math.min(200, parsedMaxRestarts)) : 20;

    this.shardsFilePath = path.join(process.cwd(), 'state', 'shards.json');
  }

  /** Базовая память шарда (без роботов) по PID — для честного расчёта памяти на робота */
  public getBaselineRssMb(pid: number): number | null {
    for (const rec of this.shards.values()) {
      if (rec.pid === pid) return rec.lastStatus?.baseline_rss_mb ?? null;
    }
    return null;
  }

  public isShardedMode(): boolean {
    return this.runnerMode === 'sharded';
  }

  public resolveShardIndex(clientKey: string): number {
    return computeStableShard(clientKey, this.shardsCount);
  }

  public getShardRecord(shardIndex: number): ShardRecord | undefined {
    return this.shards.get(shardIndex);
  }

  /**
   * Returns true if the given OS PID belongs to a live robot_host.py shard process.
   * Used as a strict safety barrier so single-bot stop never kills a shared shard PID.
   */
  public isShardPid(pid: number): boolean {
    if (!pid || pid <= 0) return false;
    for (const rec of this.shards.values()) {
      if (rec.pid === pid) return true;
    }
    if (process.platform === 'linux') {
      try {
        const cmdlinePath = `/proc/${pid}/cmdline`;
        if (fs.existsSync(cmdlinePath)) {
          const cmd = fs.readFileSync(cmdlinePath, 'utf-8');
          if (cmd.includes('robot_host.py')) return true;
        }
      } catch (_) {}
    }
    return false;
  }

  public isShardProcessAlive(pid: number): boolean {
    if (!pid || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      if (process.platform === 'linux') {
        const cmdlinePath = `/proc/${pid}/cmdline`;
        if (fs.existsSync(cmdlinePath)) {
          try {
            const cmd = fs.readFileSync(cmdlinePath, 'utf-8');
            return cmd.includes('robot_host.py');
          } catch (_) {}
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  private persistShards(): void {
    try {
      const dir = path.dirname(this.shardsFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      const list: PersistedShardRecord[] = [];
      for (const rec of this.shards.values()) {
        list.push({
          shardIndex: rec.shardIndex,
          port: rec.port,
          pid: rec.pid,
          startedAt: rec.startedAt,
        });
      }
      fs.writeFileSync(this.shardsFilePath, JSON.stringify(list, null, 2), { encoding: 'utf-8', mode: 0o600 });
    } catch (e: any) {
      console.error('[ShardHostManager] Ошибка сохранения state/shards.json:', e?.message || e);
    }
  }

  private requestShard(
    port: number,
    method: 'GET' | 'POST',
    endpoint: string,
    payload?: Record<string, any>,
    timeoutMs = 10000
  ): Promise<ShardHttpResponse> {
    return new Promise((resolve, reject) => {
      const safePort = clampPort(port, this.basePort);
      const bodyStr = payload !== undefined ? JSON.stringify(payload) : undefined;
      const headers: Record<string, string | number> = {
        'X-Internal-Secret': getInternalApiSecret(),
      };
      if (bodyStr !== undefined) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(bodyStr, 'utf-8');
      }

      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: safePort,
          path: endpoint,
          method,
          headers,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf-8');
            let parsed: any = null;
            try {
              parsed = raw ? JSON.parse(raw) : {};
            } catch {
              parsed = { raw };
            }
            resolve({
              statusCode: res.statusCode || 500,
              body: parsed,
            });
          });
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error(`Shard HTTP timeout (${timeoutMs}ms) on 127.0.0.1:${safePort}${endpoint}`));
      });
      req.on('error', (err) => reject(err));

      if (bodyStr !== undefined) {
        req.write(bodyStr);
      }
      req.end();
    });
  }

  private async checkShardHealth(port: number): Promise<{ ok: boolean; statusCode?: number; data?: any }> {
    try {
      const resp = await this.requestShard(port, 'GET', '/health', undefined, 2500);
      return {
        ok: resp.statusCode === 200 && Boolean(resp.body?.ok),
        statusCode: resp.statusCode,
        data: resp.body,
      };
    } catch {
      return { ok: false };
    }
  }

  private isPortFree(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const srv = net.createServer();
      srv.unref();
      srv.once('error', () => resolve(false));
      srv.once('listening', () => {
        srv.close(() => resolve(true));
      });
      srv.listen(port, '127.0.0.1');
    });
  }

  private async pickAvailablePort(preferredPort: number): Promise<number> {
    const start = clampPort(preferredPort, this.basePort);
    for (let offset = 0; offset < 200; offset++) {
      const candidate = start + offset;
      if (candidate > 64000) break;
      const inUseByTracked = Array.from(this.shards.values()).some((s) => s.port === candidate);
      if (inUseByTracked) continue;
      if (await this.isPortFree(candidate)) {
        return candidate;
      }
    }
    throw new Error(`Не найден свободный локальный порт для шард-хоста начиная с ${start}`);
  }

  /** PID всех процессов robot_host.py этого экземпляра приложения (по рабочей папке процесса) */
  private listLocalShardPids(): number[] {
    if (process.platform !== 'linux') return [];
    const root = fs.realpathSync(process.cwd());
    const out: number[] = [];
    let entries: string[] = [];
    try {
      entries = fs.readdirSync('/proc');
    } catch {
      return out;
    }
    for (const e of entries) {
      if (!/^\d+$/.test(e)) continue;
      const pid = Number(e);
      if (pid === process.pid) continue;
      try {
        const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8').split('\0').filter(Boolean);
        // только интерпретатор Python, запущенный со скриптом robot_host.py (не редактор, не tail и т.п.)
        if (argv.length < 2 || !path.basename(argv[0]).startsWith('python')) continue;
        if (!argv.slice(1, 3).some((a) => a === 'robot_host.py' || a.endsWith('/robot_host.py'))) continue;
        const cwd = fs.realpathSync(`/proc/${pid}/cwd`);
        if (cwd === root) out.push(pid);
      } catch (_) {}
    }
    return out;
  }

  /**
   * Останавливает «осиротевшие» шарды: процессы robot_host.py этой папки, к которым Node не смог
   * подключиться (другой секрет, потерян state/shards.json). Их роботы будут запущены заново в
   * подключённом шарде; иначе один и тот же робот торговал бы в двух процессах одновременно.
   */
  public async terminateOrphanShards(): Promise<number[]> {
    const adopted = new Set(Array.from(this.shards.values()).map((r) => r.pid));
    const orphans = this.listLocalShardPids().filter((pid) => !adopted.has(pid));
    if (orphans.length === 0) return [];
    console.warn(`[ShardHostManager] Найдены неподключённые шарды robot_host.py: ${orphans.join(', ')} — останавливаю (SIGTERM)`);
    for (const pid of orphans) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch (_) {}
    }
    // роботы сохраняют состояние и выходят из циклов до ~75 с
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline && orphans.some((pid) => this.isShardProcessAlive(pid))) {
      await new Promise((r) => setTimeout(r, 500));
    }
    for (const pid of orphans) {
      if (this.isShardProcessAlive(pid)) {
        console.error(`[ShardHostManager] Шард PID ${pid} не завершился за 90 с — SIGKILL`);
        try {
          process.kill(pid, 'SIGKILL');
        } catch (_) {}
      }
    }
    return orphans;
  }

  /**
   * Discovers surviving robot_host.py shards after a Node.js/PM2 restart (Zero-Downtime recovery).
   */
  public async discoverExistingShards(): Promise<Array<{ shardIndex: number; record: ShardRecord; status: ShardStatusSnapshot }>> {
    const discovered: Array<{ shardIndex: number; record: ShardRecord; status: ShardStatusSnapshot }> = [];
    if (!fs.existsSync(this.shardsFilePath)) {
      await this.terminateOrphanShards();
      return discovered;
    }

    try {
      const raw = fs.readFileSync(this.shardsFilePath, 'utf-8');
      const persisted: PersistedShardRecord[] = JSON.parse(raw);
      if (!Array.isArray(persisted)) return discovered;

      for (const item of persisted) {
        if (typeof item?.shardIndex !== 'number' || !item.pid || !item.port) continue;
        if (!this.isShardProcessAlive(item.pid)) continue;

        const health = await this.checkShardHealth(item.port);
        if (!health.ok) {
          if (health.statusCode === 401) {
            console.warn(
              `[ShardHostManager] Шард #${item.shardIndex} (PID ${item.pid}, порт ${item.port}) жив, но отклонил X-Internal-Secret (401). ` +
              `Задайте постоянный INTERNAL_API_SECRET в .env для бесшовного переподключения после рестарта Node.js.`
            );
          }
          continue;
        }

        const statusResp = await this.requestShard(item.port, 'GET', '/status', undefined, 4000).catch(() => null);
        if (statusResp && statusResp.statusCode === 200 && statusResp.body) {
          const rec: ShardRecord = {
            shardIndex: item.shardIndex,
            port: item.port,
            pid: Number(statusResp.body.pid || item.pid),
            startedAt: item.startedAt || new Date().toISOString(),
            lastStatus: statusResp.body as ShardStatusSnapshot,
            lastStatusAt: Date.now(),
          };
          this.shards.set(item.shardIndex, rec);
          discovered.push({ shardIndex: item.shardIndex, record: rec, status: rec.lastStatus! });
        }
      }
      this.persistShards();
    } catch (e: any) {
      console.error('[ShardHostManager] Ошибка восстановления шардов из state/shards.json:', e?.message || e);
    }
    await this.terminateOrphanShards();
    return discovered;
  }

  /**
   * Ensures a robot_host.py shard process is running and responsive on 127.0.0.1:<port>.
   * Concurrent calls for the same shardIndex share a single spawn promise.
   */
  public async ensureShard(shardIndex: number): Promise<ShardRecord> {
    const existing = this.shards.get(shardIndex);
    if (existing && this.isShardProcessAlive(existing.pid)) {
      const health = await this.checkShardHealth(existing.port);
      if (health.ok) {
        return existing;
      }
    }

    const inFlight = this.spawning.get(shardIndex);
    if (inFlight) return inFlight;

    const promise = this.spawnShardInternal(shardIndex).finally(() => {
      this.spawning.delete(shardIndex);
    });
    this.spawning.set(shardIndex, promise);
    return promise;
  }

  private async spawnShardInternal(shardIndex: number): Promise<ShardRecord> {
    const preferredPort = this.basePort + shardIndex;

    // Re-check if an already running shard is listening on preferredPort with matching secret
    const preHealth = await this.checkShardHealth(preferredPort);
    if (preHealth.ok && preHealth.data?.pid) {
      const rec: ShardRecord = {
        shardIndex,
        port: preferredPort,
        pid: Number(preHealth.data.pid),
        startedAt: new Date().toISOString(),
      };
      this.shards.set(shardIndex, rec);
      this.persistShards();
      return rec;
    }

    // Шард с этим номером мог остаться от прошлого запуска Node и не отвечать нам (401) — сначала остановить его
    if (!preHealth.ok) {
      await this.terminateOrphanShards();
    }
    const port = await this.pickAvailablePort(preferredPort);

    const logsDir = path.join(process.cwd(), 'logs');
    if (!fs.existsSync(logsDir)) {
      fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    }
    const shardLogPath = path.join(logsDir, `host-shard-${shardIndex}.log`);
    const outFd = fs.openSync(shardLogPath, 'a', 0o600);
    try {
      fs.chmodSync(shardLogPath, 0o600);
    } catch (_) {}

    // Principle of Least Privilege: pass strictly safe runtime variables + internal secret
    const safeEnvKeys = [
      'PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TZ', 'TERM', 'SHELL', 'SYSTEMROOT', 'TEMP', 'TMP',
      'GRPC_DEFAULT_SSL_ROOTS_FILE_PATH', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE',
      'BROKER_CA_BUNDLE', 'ALLOW_INSECURE_BROKER_TLS',
      // какие хабы включать и read-only токен котировок Т-Банка (раньше не передавался в шард вовсе)
      'BOT_HUBS', 'TBANK_MD_TOKEN', 'BOT_MAX_RESTARTS_PER_HOUR',
    ];
    const rootDir = process.cwd();
    const pythonPaths = [rootDir, path.join(rootDir, 'trading_bot')];
    if (process.env.PYTHONPATH) {
      pythonPaths.push(process.env.PYTHONPATH);
    }
    const defaultCaBundle = '/etc/ssl/certs/ca-certificates.crt';
    const childEnv: Record<string, string> = {
      PYTHONUNBUFFERED: '1',
      // glibc заводит отдельную арену malloc почти на каждый поток (до 8 × ядер); в шарде сотни потоков,
      // и RSS растёт за счёт фрагментации. 2 арены заметно снижают память многопоточного Python.
      MALLOC_ARENA_MAX: process.env.MALLOC_ARENA_MAX || '2',
      PORT: process.env.PORT || '3000',
      INTERNAL_API_SECRET: getInternalApiSecret(),
      PYTHONPATH: pythonPaths.join(path.delimiter),
      ...(fs.existsSync(defaultCaBundle) ? { GRPC_DEFAULT_SSL_ROOTS_FILE_PATH: defaultCaBundle } : {}),
    };
    for (const key of safeEnvKeys) {
      if (process.env[key]) {
        childEnv[key] = process.env[key]!;
      }
    }

    const args = [
      'robot_host.py',
      '--shard', String(shardIndex),
      '--shards', String(this.shardsCount),
      '--control-port', String(port),
      '--base-dir', rootDir,
      '--max-subs-per-stream', String(this.maxSubsPerStream),
      '--dispatch-workers', String(this.dispatchWorkers),
      '--max-restarts-per-hour', String(this.maxRestartsPerHour),
    ];

    const child = spawn('python3', args, {
      cwd: rootDir,
      env: childEnv,
      stdio: ['ignore', outFd, outFd],
      detached: true,
    });

    try {
      fs.closeSync(outFd);
    } catch (_) {}

    const pid = child.pid;
    if (!pid) {
      throw new Error(`Не удалось запустить шард-хост #${shardIndex}`);
    }
    child.unref();

    let exitedEarly = false;
    let earlyExitCode: number | null = null;
    child.once('exit', (code) => {
      exitedEarly = true;
      earlyExitCode = code;
    });

    // Wait for robot_host.py HTTP control server to become healthy (up to 15s)
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (exitedEarly) {
        throw new Error(`Шард-хост #${shardIndex} завершился при запуске (код ${earlyExitCode ?? 'unknown'}). См. logs/host-shard-${shardIndex}.log`);
      }
      const health = await this.checkShardHealth(port);
      if (health.ok) {
        const rec: ShardRecord = {
          shardIndex,
          port,
          pid,
          startedAt: new Date().toISOString(),
        };
        this.shards.set(shardIndex, rec);
        this.persistShards();
        console.log(`[ShardHostManager] Шард #${shardIndex} запущен (PID: ${pid}, control: 127.0.0.1:${port})`);
        return rec;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    try {
      process.kill(pid, 'SIGTERM');
    } catch (_) {}
    throw new Error(`Таймаут запуска шард-хоста #${shardIndex} на 127.0.0.1:${port}`);
  }

  public async startBotOnShard(
    shardIndex: number,
    payload: {
      config: Record<string, any>;
      token: string;
      workdir: string;
      clientKey: string;
      restart?: boolean;
    }
  ): Promise<{
    success: boolean;
    pid?: number;
    shardIndex: number;
    port?: number;
    alreadyRunning?: boolean;
    message: string;
  }> {
    const rec = await this.ensureShard(shardIndex);
    const resp = await this.requestShard(rec.port, 'POST', '/bot/start', payload, 15000);
    if (resp.statusCode === 200 && resp.body?.success) {
      // Refresh cached snapshot asynchronously without blocking response
      this.refreshShardStatus(shardIndex).catch(() => {});
      return {
        success: true,
        pid: Number(resp.body.pid || rec.pid),
        shardIndex,
        port: rec.port,
        alreadyRunning: Boolean(resp.body.alreadyRunning),
        message: resp.body.alreadyRunning
          ? `Робот ${payload.config.id} уже выполняется в шарде #${shardIndex} (PID: ${rec.pid})`
          : `Робот запущен в шард-хосте #${shardIndex} (PID: ${rec.pid})`,
      };
    }
    return {
      success: false,
      shardIndex,
      port: rec.port,
      message: resp.body?.error || resp.body?.message || `Ошибка запуска на шарде #${shardIndex} (HTTP ${resp.statusCode})`,
    };
  }

  public async stopBotOnShard(
    shardIndex: number,
    botId: string,
    waitSec = 5.0
  ): Promise<{ success: boolean; found?: boolean; message: string }> {
    const rec = this.shards.get(shardIndex);
    if (!rec || !this.isShardProcessAlive(rec.pid)) {
      return { success: true, found: false, message: `Шард #${shardIndex} не активен.` };
    }
    try {
      const resp = await this.requestShard(
        rec.port,
        'POST',
        '/bot/stop',
        { botId, waitSec },
        Math.max(8000, Math.round((waitSec + 4) * 1000))
      );
      this.refreshShardStatus(shardIndex).catch(() => {});
      if (resp.statusCode === 200 && resp.body?.success) {
        return {
          success: true,
          found: Boolean(resp.body.found ?? resp.body.wasRunning),
          message: `Робот ${botId} остановлен в шарде #${shardIndex}.`,
        };
      }
      return {
        success: false,
        message: resp.body?.error || `Ошибка остановки на шарде #${shardIndex} (HTTP ${resp.statusCode})`,
      };
    } catch (e: any) {
      return {
        success: false,
        message: `Нет связи с шардом #${shardIndex}: ${e?.message || e}`,
      };
    }
  }

  public async stopBotAcrossAllShards(botId: string, waitSec = 5.0): Promise<{ success: boolean; found: boolean }> {
    let found = false;
    for (const shardIndex of Array.from(this.shards.keys())) {
      const res = await this.stopBotOnShard(shardIndex, botId, waitSec);
      if (res.found) found = true;
    }
    return { success: true, found };
  }

  public async stopAllBotsAcrossShards(timeoutSec = 15.0): Promise<number> {
    let totalStopped = 0;
    const tasks = Array.from(this.shards.values()).map(async (rec) => {
      if (!this.isShardProcessAlive(rec.pid)) return;
      try {
        const resp = await this.requestShard(
          rec.port,
          'POST',
          '/bot/stop-all',
          { timeoutSec },
          Math.max(10000, Math.round((timeoutSec + 5) * 1000))
        );
        if (resp.statusCode === 200 && resp.body?.success) {
          totalStopped += Number(resp.body.stoppedCount || 0);
        }
        this.refreshShardStatus(rec.shardIndex).catch(() => {});
      } catch (_) {}
    });
    await Promise.all(tasks);
    return totalStopped;
  }

  public async refreshShardStatus(shardIndex: number): Promise<ShardStatusSnapshot | null> {
    const rec = this.shards.get(shardIndex);
    if (!rec) return null;
    if (!this.isShardProcessAlive(rec.pid)) {
      return null;
    }
    try {
      const resp = await this.requestShard(rec.port, 'GET', '/status', undefined, 4000);
      if (resp.statusCode === 200 && resp.body) {
        rec.lastStatus = resp.body as ShardStatusSnapshot;
        rec.lastStatusAt = Date.now();
        return rec.lastStatus;
      }
    } catch (_) {}
    return null;
  }

  public async refreshAllShards(): Promise<{
    deadShardIndices: number[];
    robotsByBotId: Map<string, { shardIndex: number; pid: number; info: ShardRobotInfo }>;
  }> {
    const deadShardIndices: number[] = [];
    const robotsByBotId = new Map<string, { shardIndex: number; pid: number; info: ShardRobotInfo }>();

    for (const [shardIndex, rec] of Array.from(this.shards.entries())) {
      const snap = await this.refreshShardStatus(shardIndex);
      if (!snap) {
        if (!this.isShardProcessAlive(rec.pid)) {
          deadShardIndices.push(shardIndex);
          this.shards.delete(shardIndex);
        }
        continue;
      }
      for (const r of snap.robots || []) {
        if (r && r.botId) {
          robotsByBotId.set(r.botId, { shardIndex, pid: rec.pid, info: r });
        }
      }
    }

    if (deadShardIndices.length > 0) {
      this.persistShards();
    }

    return { deadShardIndices, robotsByBotId };
  }

  /**
   * Synchronous summary of active shards (for /api/system-info and /api/admin/overview).
   */
  public getShardsSummary() {
    const list: Array<{
      shardIndex: number;
      pid: number;
      port: number;
      alive: boolean;
      rssMb: number | null;
      threads: number;
      robotsTotal: number;
      robotsByStatus: Record<string, number>;
      robotsByBroker: Record<string, number>;
      dispatcher: ShardDispatcherSummary | null;
      hubs: Record<'tinkoff' | 'alor' | 'finam' | 'bcs', BrokerHubSummary> | null;
      tbankHub: Record<string, any> | null;
      alorHub: Record<string, any> | null;
      finamHub: Record<string, any> | null;
      bcsHub: Record<string, any> | null;
      startedAt: string;
    }> = [];

    const hubsTotals: Record<'tinkoff' | 'alor' | 'finam' | 'bcs', {
      enabledShards: number;
      clients: number;
      streams: number;
      connected: number;
      subscriptions: number;
    }> = {
      tinkoff: { enabledShards: 0, clients: 0, streams: 0, connected: 0, subscriptions: 0 },
      alor: { enabledShards: 0, clients: 0, streams: 0, connected: 0, subscriptions: 0 },
      finam: { enabledShards: 0, clients: 0, streams: 0, connected: 0, subscriptions: 0 },
      bcs: { enabledShards: 0, clients: 0, streams: 0, connected: 0, subscriptions: 0 },
    };

    for (const rec of this.shards.values()) {
      const alive = this.isShardProcessAlive(rec.pid);
      const snap = rec.lastStatus;
      if (alive && snap?.hubs) {
        for (const broker of ['tinkoff', 'alor', 'finam', 'bcs'] as const) {
          const bh = snap.hubs[broker];
          if (!bh) continue;
          if (bh.enabled) hubsTotals[broker].enabledShards += 1;
          hubsTotals[broker].clients += Number(bh.clients || 0);
          hubsTotals[broker].streams += Number(bh.streams || 0);
          hubsTotals[broker].connected += Number(bh.connected || 0);
          hubsTotals[broker].subscriptions += Number(bh.subscriptions || 0);
        }
      }
      list.push({
        shardIndex: rec.shardIndex,
        pid: rec.pid,
        port: rec.port,
        alive,
        rssMb: snap?.rss_mb ?? null,
        threads: snap?.threads ?? 0,
        robotsTotal: snap?.robots_total ?? 0,
        robotsByStatus: snap?.robots_by_status ?? {},
        robotsByBroker: snap?.robots_by_broker ?? {},
        dispatcher: snap?.dispatcher ?? null,
        hubs: snap?.hubs ?? null,
        tbankHub: snap?.tbank_hub ?? null,
        alorHub: snap?.alor_hub ?? null,
        finamHub: snap?.finam_hub ?? null,
        bcsHub: snap?.bcs_hub ?? null,
        startedAt: rec.startedAt,
      });
    }

    return {
      runnerMode: this.runnerMode,
      configuredShards: this.shardsCount,
      activeShards: list.filter((s) => s.alive).length,
      hubsTotals,
      shards: list,
    };
  }
}

export const shardHostManager = new ShardHostManager();
