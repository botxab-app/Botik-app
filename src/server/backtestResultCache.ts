import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { promisify } from 'util';
import { isDbConnected, query } from './db';

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

const FUTURES_CLASS_CODES = new Set(['SPBFUT', 'RFUD', 'FORTS', 'FUT']);
const NON_SIMULATION_CONFIG_KEYS = new Set(['bot_id', 'name', 'alor_jwt_token', 'use_cache']);

const MAX_CACHE_GZIP_BYTES = 8 * 1024 * 1024; // 8 MB compressed ceiling per report
const MAX_MEMORY_CACHE_ENTRIES = 40;
const PRUNE_MIN_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

export interface BacktestCacheKeyResult {
  cacheKey: string;
  engineVersion: string;
  userScope: string;
  specDateScope: string | null;
  cacheable: boolean;
  ttlMs: number;
}

export interface BacktestResultCacheMetadata {
  cacheKey: string;
  engineVersion: string;
  ticker: string;
  strategy: string;
  mode: string;
  startDate: string;
  endDate: string;
  userScope: string;
  ttlMs: number;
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

let cachedDefaultEngineVersion: string | null = null;

function collectPythonFiles(rootDir: string, currentDir: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === '__pycache__') {
      continue;
    }
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectPythonFiles(rootDir, fullPath, out);
    } else if (entry.isFile() && entry.name.endsWith('.py')) {
      const relPosix = path.relative(rootDir, fullPath).split(path.sep).join('/');
      out.push(relPosix);
    }
  }
}

function collectRootPythonFiles(rootDir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.py')) {
      out.push(entry.name);
    }
  }
  out.sort();
  return out;
}

/**
 * Automatically computes a deterministic SHA-256 fingerprint across all `trading_bot/**\/*.py` files
 * AND root-level `*.py` files (including `martingale_v3.py` used by `backtest_engine.py`).
 * Any change to strategy, indicator, adapter, or data-loader Python code automatically invalidates
 * cached backtest results without relying on a manual version constant.
 */
export function computeEngineVersion(tradingBotDir?: string, rootDirOverride?: string): string {
  const isDefaultDir = !tradingBotDir && !rootDirOverride;
  if (isDefaultDir && cachedDefaultEngineVersion) {
    return cachedDefaultEngineVersion;
  }

  const targetDir = path.resolve(tradingBotDir || path.join(process.cwd(), 'trading_bot'));
  const relFiles: string[] = [];
  collectPythonFiles(targetDir, targetDir, relFiles);
  relFiles.sort();

  const rootDir = rootDirOverride
    ? path.resolve(rootDirOverride)
    : !tradingBotDir
      ? path.resolve(process.cwd())
      : path.basename(targetDir) === 'trading_bot'
        ? path.dirname(targetDir)
        : null;
  const rootPyFiles = rootDir ? collectRootPythonFiles(rootDir) : [];

  const hash = crypto.createHash('sha256');
  hash.update('botik-engine-v2\n');
  for (const rel of relFiles) {
    const fullPath = path.join(targetDir, ...rel.split('/'));
    try {
      const content = fs.readFileSync(fullPath);
      hash.update(rel);
      hash.update('\0');
      hash.update(content);
      hash.update('\n');
    } catch {
      // Skip unreadable transient files
    }
  }
  if (rootDir) {
    for (const fileName of rootPyFiles) {
      const fullPath = path.join(rootDir, fileName);
      try {
        const content = fs.readFileSync(fullPath);
        hash.update(`__root__/${fileName}`);
        hash.update('\0');
        hash.update(content);
        hash.update('\n');
      } catch {
        // Skip unreadable transient files
      }
    }
  }

  const digest = hash.digest('hex').slice(0, 32);
  if (isDefaultDir) {
    cachedDefaultEngineVersion = digest;
  }
  return digest;
}

/**
 * Produces canonical JSON with recursively sorted object keys so equivalent configs
 * always serialize to the exact same byte sequence.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'number') {
    if (!Number.isFinite(value as number)) return 'null';
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (t === 'boolean' || t === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    const pairs = keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`);
    return `{${pairs.join(',')}}`;
  }
  return 'null';
}

/**
 * Returns the current calendar date (`YYYY-MM-DD`) in Moscow time (UTC+3).
 */
export function getTodayMskDateStr(now: Date = new Date()): string {
  const mskMs = now.getTime() + 3 * 3600_000;
  const mskDate = new Date(mskMs);
  const y = mskDate.getUTCFullYear();
  const m = String(mskDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(mskDate.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Builds the canonical SHA-256 result cache key from the FULL normalized config
 * sent to `trading_bot.backtest_engine` + `engineVersion` + data source & user isolation scope.
 */
export function buildBacktestCacheKey(
  normalizedConfig: Record<string, any>,
  context: {
    engineVersion?: string;
    userId: string;
    hasAlorToken?: boolean;
    now?: Date;
    env?: NodeJS.ProcessEnv;
  }
): BacktestCacheKeyResult {
  const env = context.env || process.env;
  const engineVersion = context.engineVersion || computeEngineVersion();
  const todayMsk = getTodayMskDateStr(context.now);

  const sanitizedConfig: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(normalizedConfig || {})) {
    if (NON_SIMULATION_CONFIG_KEYS.has(k) || v === undefined) {
      continue;
    }
    sanitizedConfig[k] = v;
  }

  const mode = String(normalizedConfig?.mode || '').trim().toLowerCase();
  const strategy = String(normalizedConfig?.strategy || '').trim().toLowerCase();
  const classCode = String(normalizedConfig?.class_code || '').trim().toUpperCase();
  const endDate = String(normalizedConfig?.end_date || '').trim();
  const useCacheFlag = normalizedConfig?.use_cache !== false;

  const isFutures = strategy === 'futures' || FUTURES_CLASS_CODES.has(classCode);

  // Alor tick history depends on the caller's private broker account — isolate strictly per userId
  let userScope = 'public';
  if (mode === 'ticks_real') {
    userScope = context.hasAlorToken ? `alor:${context.userId}` : 'moex_public';
  }

  // Live MOEX FORTS specifications (STEPPRICE / INITIALMARGIN) can change daily
  const specDateScope = isFutures ? todayMsk : null;

  // Never serve stale persistent cache for ranges touching today's unfinished trading session
  const includesToday = Boolean(endDate && endDate >= todayMsk);
  const cacheable = useCacheFlag && !includesToday;

  const defaultTtlHours = parseBoundedIntEnv(env.BACKTEST_RESULT_CACHE_TTL_HOURS, 24 * 7, 1, 24 * 90);
  const ttlMs = isFutures
    ? Math.min(24 * 3600_000, defaultTtlHours * 3600_000)
    : defaultTtlHours * 3600_000;

  const keyMaterial = canonicalizeJson({
    v: 1,
    engineVersion,
    userScope,
    specDateScope,
    config: sanitizedConfig,
  });

  const cacheKey = crypto.createHash('sha256').update(keyMaterial, 'utf-8').digest('hex');

  return {
    cacheKey,
    engineVersion,
    userScope,
    specDateScope,
    cacheable,
    ttlMs,
  };
}

interface MemoryCacheEntry {
  gzip: Buffer;
  expiresAt: number;
}

export class BacktestResultCache {
  private readonly memoryLru = new Map<string, MemoryCacheEntry>();
  private readonly maxMemoryEntries: number;
  private readonly maxPgEntries: number;
  private lastPruneAt = 0;

  constructor(options?: { maxMemoryEntries?: number; maxPgEntries?: number; env?: NodeJS.ProcessEnv }) {
    const env = options?.env || process.env;
    this.maxMemoryEntries = options?.maxMemoryEntries ?? MAX_MEMORY_CACHE_ENTRIES;
    this.maxPgEntries =
      options?.maxPgEntries ??
      parseBoundedIntEnv(env.BACKTEST_RESULT_CACHE_MAX_ENTRIES, 500, 20, 10_000);
  }

  public async get(cacheKey: string): Promise<Record<string, any> | null> {
    if (!/^[a-f0-9]{64}$/.test(cacheKey)) {
      return null;
    }

    if (isDbConnected()) {
      try {
        const res = await query<{ report_gzip: Buffer }>(
          `SELECT report_gzip
           FROM backtest_result_cache
           WHERE cache_key = $1 AND expires_at > NOW()`,
          [cacheKey]
        );
        if (res.rows.length === 0 || !res.rows[0]?.report_gzip) {
          return null;
        }
        const rawBuf = await gunzipAsync(res.rows[0].report_gzip, {
          maxOutputLength: 32 * 1024 * 1024,
        });
        const parsed = JSON.parse(rawBuf.toString('utf-8'));
        if (!parsed || typeof parsed !== 'object') {
          return null;
        }
        // Update hit counter & LRU timestamp best-effort without blocking response
        void query(
          `UPDATE backtest_result_cache
           SET hit_count = hit_count + 1, last_accessed_at = NOW()
           WHERE cache_key = $1`,
          [cacheKey]
        ).catch(() => {});
        return parsed;
      } catch (err: any) {
        console.warn('[BacktestResultCache] PG read fallback:', err?.message || err);
        return null;
      }
    }

    // Local bounded gzipped LRU fallback when PostgreSQL is not configured
    const entry = this.memoryLru.get(cacheKey);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.memoryLru.delete(cacheKey);
      return null;
    }
    // Refresh LRU order
    this.memoryLru.delete(cacheKey);
    this.memoryLru.set(cacheKey, entry);

    try {
      const rawBuf = await gunzipAsync(entry.gzip, { maxOutputLength: 32 * 1024 * 1024 });
      const parsed = JSON.parse(rawBuf.toString('utf-8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      this.memoryLru.delete(cacheKey);
      return null;
    }
  }

  public async set(meta: BacktestResultCacheMetadata, report: Record<string, any>): Promise<boolean> {
    if (!/^[a-f0-9]{64}$/.test(meta.cacheKey)) {
      return false;
    }

    // Strip any per-user runId before caching so every caller gets a fresh owned runId
    const sanitizedReport = { ...report };
    delete sanitizedReport.runId;

    let gzipped: Buffer;
    try {
      const jsonBuf = Buffer.from(JSON.stringify(sanitizedReport), 'utf-8');
      gzipped = await gzipAsync(jsonBuf, { level: zlib.constants.Z_DEFAULT_COMPRESSION });
    } catch {
      return false;
    }

    if (gzipped.length > MAX_CACHE_GZIP_BYTES) {
      return false;
    }

    if (isDbConnected()) {
      try {
        const expiresAt = new Date(Date.now() + meta.ttlMs);
        await query(
          `INSERT INTO backtest_result_cache (
             cache_key, engine_version, ticker, strategy, mode,
             start_date, end_date, user_scope, report_gzip, size_bytes,
             hit_count, created_at, last_accessed_at, expires_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, NOW(), NOW(), $11)
           ON CONFLICT (cache_key) DO UPDATE SET
             engine_version = EXCLUDED.engine_version,
             report_gzip = EXCLUDED.report_gzip,
             size_bytes = EXCLUDED.size_bytes,
             last_accessed_at = NOW(),
             expires_at = EXCLUDED.expires_at`,
          [
            meta.cacheKey,
            meta.engineVersion.slice(0, 64),
            meta.ticker.slice(0, 32),
            meta.strategy.slice(0, 32),
            meta.mode.slice(0, 32),
            meta.startDate.slice(0, 32),
            meta.endDate.slice(0, 32),
            meta.userScope.slice(0, 160),
            gzipped,
            gzipped.length,
            expiresAt,
          ]
        );
        this.maybePrunePg();
        return true;
      } catch (err: any) {
        console.warn('[BacktestResultCache] PG write skipped:', err?.message || err);
        return false;
      }
    }

    // Local bounded gzipped LRU fallback
    const now = Date.now();
    for (const [k, v] of this.memoryLru.entries()) {
      if (now > v.expiresAt) {
        this.memoryLru.delete(k);
      }
    }
    if (this.memoryLru.has(meta.cacheKey)) {
      this.memoryLru.delete(meta.cacheKey);
    }
    while (this.memoryLru.size >= this.maxMemoryEntries) {
      const oldestKey = this.memoryLru.keys().next().value;
      if (!oldestKey) break;
      this.memoryLru.delete(oldestKey);
    }
    this.memoryLru.set(meta.cacheKey, {
      gzip: gzipped,
      expiresAt: now + meta.ttlMs,
    });
    return true;
  }

  private maybePrunePg(): void {
    const now = Date.now();
    if (now - this.lastPruneAt < PRUNE_MIN_INTERVAL_MS) return;
    this.lastPruneAt = now;

    void (async () => {
      try {
        await query(`DELETE FROM backtest_result_cache WHERE expires_at <= NOW()`);
        await query(
          `DELETE FROM backtest_result_cache
           WHERE cache_key IN (
             SELECT cache_key
             FROM backtest_result_cache
             ORDER BY last_accessed_at DESC
             OFFSET $1
           )`,
          [this.maxPgEntries]
        );
      } catch {
        // Non-critical background cleanup
      }
    })();
  }

  public clearMemoryCache(): void {
    this.memoryLru.clear();
  }

  public getMemoryCacheSize(): number {
    return this.memoryLru.size;
  }
}

export const backtestResultCache = new BacktestResultCache();
