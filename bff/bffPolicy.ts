/**
 * Self-contained BFF Gateway firewall policy & header sanitization rules.
 * Intentionally has ZERO dependencies on src/server/*, databases, crypto keys, or Python bot runners
 * so the BFF container can be built without any backend or trading engine source code.
 */

export const ALLOWED_API_PREFIXES: readonly string[] = [
  '/api/health',
  '/api/system',
  '/api/auth',
  '/api/user',
  '/api/bots',
  '/api/config',
  '/api/token',
  '/api/moex',
  '/api/bcs',
  '/api/email',
  '/api/feedback',
  '/api/admin',
  '/api/analytics',
  '/api/notifications',
  '/api/bonus',
  '/api/robokassa',
  '/api/statistics',
  '/api/marketplace',
  '/api/banners',
  '/api/backtest',
  '/api/backtests',
  '/api/security',
];

const BLOCKED_NON_API_PREFIXES = [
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

const BLOCKED_EXACT_PATHS = new Set([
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

const BLOCKED_FILE_EXTENSIONS = /\.(py|pyc|pyo|env|key|pem|crt|p12|sql|sqlite|db|log|bak|old|orig|sh|bat|ps1|pid|secret)$/i;

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const STRIPPED_INBOUND_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  'host',
  'expect',
  'x-internal-secret',
  'x-bff-secret',
  'x-bff-pow-verified',
  'x-botik-pow',
]);

const STRIPPED_OUTBOUND_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  'x-powered-by',
  'server',
  'content-security-policy',
  'x-internal-secret',
  'x-bff-secret',
  'x-bff-pow-verified',
]);

const STRICT_AUTH_MUTATING_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/register-request',
  '/api/auth/register-verify',
  '/api/auth/resend-code',
  '/api/auth/forgot-password',
  '/api/auth/verify-code',
  '/api/auth/reset-password',
  '/api/auth/send-verification-email',
  '/api/auth/demo',
  '/api/auth/passkey/login/options',
  '/api/auth/passkey/login/verify',
  '/api/auth/pin/login',
  '/api/auth/2fa/verify',
  '/api/auth/2fa/resend',
]);

const LARGE_15MB_PREFIXES = ['/api/admin/banners', '/api/banners', '/api/backtests'];
const LARGE_10MB_PREFIXES = ['/api/user/profile'];

export const DEFAULT_MAX_API_BODY_BYTES = 1024 * 1024; // 1 MiB safety cap at BFF (Core enforces 512 KiB)
export const MEDIUM_MAX_API_BODY_BYTES = 11 * 1024 * 1024; // 11 MiB (Core enforces 10 MiB)
export const LARGE_MAX_API_BODY_BYTES = 16 * 1024 * 1024; // 16 MiB (Core enforces 15 MiB)

export interface BffRouteDecision {
  allowed: boolean;
  normalizedPath?: string;
  reason?: string;
}

/**
 * Safely decodes and canonicalizes a URL pathname without query string.
 * Collapses duplicate slashes and rejects invalid encoding, null bytes, dot-segments (/./, /../), or double-encoded traversal.
 */
export function normalizePathSafely(rawUrl: string): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  if (rawUrl.includes('\0') || /%00/i.test(rawUrl)) return null;

  const pathPart = rawUrl.split('?')[0];
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    return null;
  }

  // Catch double-encoded traversal or path separators (%252e, %252f, %255c)
  if (/%2e/i.test(decoded) || /%2f/i.test(decoded) || /%5c/i.test(decoded)) {
    return null;
  }

  const normalized = decoded.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '..' || seg === '.') {
      return null;
    }
  }

  return normalized;
}

const ALLOWED_AISTUDIO_STATIC_PATHS = new Set([
  '/assets/aistudio/botik_white_28c929b8.png',
  '/assets/aistudio/ico_botik_6d015371.png',
]);

/**
 * Checks if a non-API request targets sensitive source code, dotfiles, or runtime state.
 */
export function isBlockedStaticProbe(rawUrl: string): boolean {
  const normalized = normalizePathSafely(rawUrl);
  if (!normalized) return true;

  const lower = normalized.toLowerCase();
  const segments = lower.split('/').filter(Boolean);
  for (const seg of segments) {
    if (seg.startsWith('.') && seg !== '.well-known') {
      return true;
    }
  }

  if (lower === '/assets/aistudio' || lower.startsWith('/assets/aistudio/')) {
    return !ALLOWED_AISTUDIO_STATIC_PATHS.has(lower);
  }

  if (BLOCKED_EXACT_PATHS.has(lower)) return true;

  for (const prefix of BLOCKED_NON_API_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}/`)) {
      return true;
    }
  }

  if (BLOCKED_FILE_EXTENSIONS.test(lower)) return true;

  return false;
}

/**
 * Evaluates whether an /api/* request is permitted to be proxied from BFF Gateway to Core API.
 * Strictly blocks /api/internal/* and any route outside the explicit allowlist.
 */
export function evaluateApiProxyRoute(rawUrl: string): BffRouteDecision {
  const normalized = normalizePathSafely(rawUrl);
  if (!normalized) {
    return { allowed: false, reason: 'Malformed or unsafe request path' };
  }

  const lower = normalized.toLowerCase();
  if (!lower.startsWith('/api/')) {
    return { allowed: false, reason: 'Not an API route' };
  }

  // Hard block internal Python <-> Node routes at the BFF perimeter
  if (lower === '/api/internal' || lower.startsWith('/api/internal/')) {
    return { allowed: false, reason: 'Internal API routes are forbidden at BFF perimeter' };
  }

  const isAllowlisted = ALLOWED_API_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}/`)
  );
  if (!isAllowlisted) {
    return { allowed: false, reason: 'API route is not in BFF allowlist' };
  }

  return { allowed: true, normalizedPath: normalized };
}

/**
 * Returns true if the request targets a strict credential/auth mutation endpoint
 * (login, registration, password reset) rather than read-only session checks (/api/auth/me).
 */
export function isStrictAuthRateLimitPath(method: string, rawUrl: string): boolean {
  if (String(method || '').toUpperCase() !== 'POST') return false;
  const normalized = normalizePathSafely(rawUrl);
  if (!normalized) return false;
  const lower = normalized.toLowerCase().replace(/\/+$/, '');
  return STRICT_AUTH_MUTATING_PATHS.has(lower);
}

/**
 * Returns true if the request targets the lightweight /api/health probe.
 */
export function isHealthProbePath(rawUrl: string): boolean {
  const normalized = normalizePathSafely(rawUrl);
  if (!normalized) return false;
  return normalized.toLowerCase().replace(/\/+$/, '') === '/api/health';
}

/**
 * Checks whether a path is an SSE stream that must be forwarded without buffering or idle timeouts.
 */
export function isSseStreamPath(rawUrl: string): boolean {
  const normalized = normalizePathSafely(rawUrl);
  if (!normalized) return false;
  const lower = normalized.toLowerCase().replace(/\/+$/, '');
  return lower === '/api/notifications/stream' || /^\/api\/backtest\/jobs\/[^/]+\/stream$/.test(lower);
}

/**
 * Resolves upstream timeout in ms for a given API route.
 * SSE streams return 0 (no timeout), synchronous backtests get extended timeout.
 */
export function resolveUpstreamTimeoutMs(
  rawUrl: string,
  defaultTimeoutMs = 60_000,
  backtestTimeoutMs = 330_000
): number {
  if (isSseStreamPath(rawUrl)) return 0;
  const normalized = normalizePathSafely(rawUrl);
  if (!normalized) return defaultTimeoutMs;
  const lower = normalized.toLowerCase().replace(/\/+$/, '');
  if (lower === '/api/backtest/run') {
    return Math.max(defaultTimeoutMs, backtestTimeoutMs);
  }
  return defaultTimeoutMs;
}

/**
 * Resolves maximum allowed incoming request body size in bytes at the BFF perimeter.
 */
export function resolveMaxRequestBodyBytes(rawUrl: string): number {
  const normalized = normalizePathSafely(rawUrl);
  if (!normalized) return DEFAULT_MAX_API_BODY_BYTES;
  const lower = normalized.toLowerCase().replace(/\/+$/, '');
  if (LARGE_15MB_PREFIXES.some((p) => lower === p || lower.startsWith(`${p}/`))) {
    return LARGE_MAX_API_BODY_BYTES;
  }
  if (LARGE_10MB_PREFIXES.some((p) => lower === p || lower.startsWith(`${p}/`))) {
    return MEDIUM_MAX_API_BODY_BYTES;
  }
  return DEFAULT_MAX_API_BODY_BYTES;
}

/**
 * Checks whether a remote socket address belongs to loopback or RFC1918 private networks.
 */
export function isTrustedProxyAddress(addr: string): boolean {
  const clean = (addr || '').replace(/^::ffff:/, '').trim();
  return (
    clean === '127.0.0.1' ||
    clean === '::1' ||
    clean.startsWith('10.') ||
    clean.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(clean)
  );
}

/**
 * Extracts verified client IP using TRUST_PROXY_HOPS from the right end of X-Forwarded-For
 * when the connection arrives from a trusted proxy (loopback / private network).
 */
export function extractTrustedClientIp(params: {
  socketIp?: string;
  xForwardedFor?: string | string[];
  xRealIp?: string | string[];
  trustProxyHops?: number;
}): string {
  const socketIp = String(params.socketIp || '').replace(/^::ffff:/, '').trim() || 'unknown';
  if (!isTrustedProxyAddress(socketIp)) {
    return socketIp;
  }
  const hops = Math.max(1, Math.floor(params.trustProxyHops ?? 1) || 1);
  const rawXff = Array.isArray(params.xForwardedFor)
    ? params.xForwardedFor.join(',')
    : String(params.xForwardedFor || '');
  const xff = rawXff
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (xff.length > 0) {
    return xff[Math.max(0, xff.length - hops)] || socketIp;
  }
  const rawRealIp = Array.isArray(params.xRealIp) ? params.xRealIp[0] : params.xRealIp;
  const realIp = String(rawRealIp || '').trim();
  return realIp || socketIp;
}

/**
 * Builds clean upstream headers for Core API requests:
 * - Strips hop-by-hop and forged internal headers (x-internal-secret, x-bff-secret, expect)
 * - Injects genuine X-BFF-Secret and reverse-proxy client IP / host headers
 */
export function buildUpstreamHeaders(params: {
  incomingHeaders: Record<string, string | string[] | undefined>;
  clientIp: string;
  originalHost?: string;
  originalProto?: string;
  bffSecret?: string;
  powVerified?: boolean;
}): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};

  for (const [key, val] of Object.entries(params.incomingHeaders)) {
    if (val === undefined) continue;
    const lower = key.toLowerCase();
    if (STRIPPED_INBOUND_HEADERS.has(lower)) continue;
    out[lower] = val;
  }

  // BFF already resolved the verified client IP; replace X-Forwarded-For cleanly so spoofed client prefixes cannot leak to Core
  out['x-forwarded-for'] = params.clientIp;
  out['x-real-ip'] = params.clientIp;

  if (params.originalHost) {
    out['x-forwarded-host'] = params.originalHost;
  }
  if (params.originalProto) {
    out['x-forwarded-proto'] = params.originalProto;
  }
  if (params.bffSecret && params.bffSecret.trim()) {
    out['x-bff-secret'] = params.bffSecret.trim();
  }
  if (params.powVerified) {
    out['x-bff-pow-verified'] = '1';
  }

  return out;
}

/**
 * Filters upstream Core API response headers before returning to the browser.
 * Strips hop-by-hop, internal headers, server fingerprints, and upstream CSP (BFF owns edge CSP).
 */
export function filterDownstreamHeaders(
  upstreamHeaders: Record<string, string | string[] | undefined>
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, val] of Object.entries(upstreamHeaders)) {
    if (val === undefined) continue;
    const lower = key.toLowerCase();
    if (STRIPPED_OUTBOUND_HEADERS.has(lower)) continue;
    out[key] = val;
  }
  return out;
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
