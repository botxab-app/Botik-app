import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';

export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  maxEntries?: number;
  message?: string;
  keyGenerator?: (req: Request) => string;
  skip?: (req: Request) => boolean;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
  retryAfterSeconds: number;
}

const DEFAULT_MAX_RATE_LIMIT_ENTRIES = 50_000;

/**
 * Standalone in-memory rate-limit store (pure logic, bounded memory, easily unit-tested).
 */
export class MemoryRateLimitStore {
  private hits = new Map<string, { count: number; resetAt: number }>();
  private cleanupTimer?: NodeJS.Timeout;
  private readonly maxEntries: number;

  constructor(
    private readonly windowMs: number,
    private readonly maxRequests: number,
    maxEntries: number = DEFAULT_MAX_RATE_LIMIT_ENTRIES
  ) {
    this.maxEntries = Math.max(10, maxEntries);
    const intervalMs = Math.max(30_000, Math.min(windowMs * 2, 300_000));
    this.cleanupTimer = setInterval(() => this.prune(), intervalMs);
    if (typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref();
    }
  }

  public check(key: string, now: number = Date.now()): RateLimitDecision {
    const current = this.hits.get(key);
    if (!current || now >= current.resetAt) {
      if (!current && this.hits.size >= this.maxEntries) {
        this.prune(now);
        while (this.hits.size >= this.maxEntries) {
          const oldestKey = this.hits.keys().next().value;
          if (oldestKey === undefined) break;
          this.hits.delete(oldestKey);
        }
      }
      const resetAt = now + this.windowMs;
      this.hits.set(key, { count: 1, resetAt });
      return {
        allowed: true,
        limit: this.maxRequests,
        remaining: Math.max(0, this.maxRequests - 1),
        resetAt,
        retryAfterSeconds: Math.ceil(this.windowMs / 1000),
      };
    }

    if (current.count >= this.maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((current.resetAt - now) / 1000));
      return {
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        resetAt: current.resetAt,
        retryAfterSeconds,
      };
    }

    current.count += 1;
    return {
      allowed: true,
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - current.count),
      resetAt: current.resetAt,
      retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - now) / 1000)),
    };
  }

  public prune(now: number = Date.now()): void {
    for (const [key, entry] of this.hits.entries()) {
      if (now >= entry.resetAt) {
        this.hits.delete(key);
      }
    }
  }

  public size(): number {
    return this.hits.size;
  }

  public destroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
    this.hits.clear();
  }
}

export function createRateLimitMiddleware(options: RateLimiterOptions) {
  const store = new MemoryRateLimitStore(options.windowMs, options.maxRequests, options.maxEntries);
  const errorMessage =
    options.message || 'Превышен лимит запросов к API. Пожалуйста, повторите попытку чуть позже.';

  const middleware = (req: Request, res: Response, next: NextFunction) => {
    if (options.skip && options.skip(req)) {
      return next();
    }

    const key = options.keyGenerator
      ? options.keyGenerator(req)
      : String(req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');

    const decision = store.check(key);
    res.setHeader('X-RateLimit-Limit', String(decision.limit));
    res.setHeader('X-RateLimit-Remaining', String(decision.remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(decision.resetAt / 1000)));

    if (!decision.allowed) {
      res.setHeader('Retry-After', String(decision.retryAfterSeconds));
      return res.status(429).json({
        success: false,
        error: errorMessage,
      });
    }

    next();
  };

  return { middleware, store };
}

const SENSITIVE_DIR_PREFIXES = [
  '/trading_bot',
  '/state',
  '/bot_data',
  '/logs',
  '/certs',
  '/scripts',
  '/deploy',
  '/bff',
  '/src/server',
  '/.git',
  '/.aistudio',
];

const SENSITIVE_EXACT_PATHS = new Set([
  '/server.ts',
  '/server.js',
  '/package.json',
  '/package-lock.json',
  '/bun.lock',
  '/tsconfig.json',
  '/vite.config.ts',
  '/dockerfile',
  '/dockerfile.bff',
  '/docker-compose.yml',
  '/docker-compose.yaml',
  '/requirements.txt',
  '/long_bot_config.json',
  '/metadata.json',
]);

const SENSITIVE_EXTENSIONS = /\.(py|pyc|pyo|env|key|pem|crt|p12|sql|sqlite|db|log|bak|old|orig|sh|bat|ps1|pid|secret)$/i;

/**
 * Detects attempts to probe or download server-side bot source code, secrets, state files,
 * or traverse directories over HTTP (protects both production and dev Vite middleware).
 */
export function isSensitiveSourcePath(
  rawUrlPath: string,
  options?: { allowViteDevDeps?: boolean }
): boolean {
  if (!rawUrlPath || typeof rawUrlPath !== 'string') return false;

  // Reject null bytes and raw path traversal encodings
  if (rawUrlPath.includes('\0') || /%00/i.test(rawUrlPath)) {
    return true;
  }

  let decoded = rawUrlPath;
  try {
    decoded = decodeURIComponent(rawUrlPath.split('?')[0]);
  } catch {
    return true;
  }

  const normalized = decoded.replace(/\\/g, '/').toLowerCase();

  // Block path traversal segments
  if (normalized.includes('/../') || normalized.endsWith('/..') || normalized === '..') {
    return true;
  }

  // In non-production dev mode, allow Vite's internal pre-bundled dependency cache
  // and the shared frontend/backend notification types module (never allowed in production)
  const allowViteDevDeps = options?.allowViteDevDeps ?? process.env.NODE_ENV !== 'production';
  if (
    allowViteDevDeps &&
    (normalized.startsWith('/node_modules/.vite/') ||
      normalized === '/src/server/notifications/eventtypes.ts')
  ) {
    return false;
  }

  // Block dotfiles (.env, .env.local, .git, .master.key, etc.) except .well-known
  const segments = normalized.split('/').filter(Boolean);
  for (const seg of segments) {
    if (seg.startsWith('.') && seg !== '.well-known') {
      return true;
    }
  }

  // Block non-allowlisted files inside /assets/aistudio/ (only app logo & icon are public)
  if (
    normalized === '/assets/aistudio' ||
    (normalized.startsWith('/assets/aistudio/') &&
      normalized !== '/assets/aistudio/botik_white_28c929b8.png' &&
      normalized !== '/assets/aistudio/ico_botik_6d015371.png')
  ) {
    return true;
  }

  // Never block legitimate /api/* routes here (those are handled by API auth & BFF allowlist)
  if (normalized === '/api' || normalized.startsWith('/api/')) {
    return false;
  }

  if (SENSITIVE_EXACT_PATHS.has(normalized)) {
    return true;
  }

  for (const prefix of SENSITIVE_DIR_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return true;
    }
  }

  if (SENSITIVE_EXTENSIONS.test(normalized)) {
    return true;
  }

  return false;
}

/**
 * Constant-time verification of the X-BFF-Secret header shared between BFF Gateway and Core API.
 */
export function verifyBffSecretHeader(
  provided: string | string[] | undefined,
  expectedSecret: string | undefined
): boolean {
  const expected = (expectedSecret || '').trim();
  if (!expected) return true; // Standalone mode (no BFF secret configured)

  const raw = Array.isArray(provided) ? provided[0] : provided;
  if (!raw || typeof raw !== 'string') return false;

  const a = Buffer.from(raw.trim(), 'utf-8');
  const b = Buffer.from(expected, 'utf-8');
  if (a.length !== b.length) return false;

  return crypto.timingSafeEqual(a, b);
}

/**
 * Resolves and sanitizes the CSP frame-ancestors directive value for production.
 * Defaults to 'self' and strips directive delimiters (;, CR, LF) to prevent header/CSP injection.
 */
export function resolveFrameAncestors(rawValue?: string): string {
  const cleaned = String(rawValue || '')
    .replace(/[;\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || "'self'";
}
