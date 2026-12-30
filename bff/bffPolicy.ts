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
  'x-internal-secret',
  'x-bff-secret',
  'x-bff-pow-verified',
  'x-botik-pow',
]);

const STRIPPED_OUTBOUND_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  'x-powered-by',
  'server',
  'x-internal-secret',
  'x-bff-secret',
  'x-bff-pow-verified',
]);

export interface BffRouteDecision {
  allowed: boolean;
  reason?: string;
}

/**
 * Safely decodes and normalizes a URL pathname without query string.
 * Returns null if the path contains invalid encoding, null bytes, or traversal attempts.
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

  // Catch double-encoded traversal (%252e%252e)
  if (/%2e/i.test(decoded) || /%2f/i.test(decoded) || /%5c/i.test(decoded)) {
    return null;
  }

  const normalized = decoded.replace(/\\/g, '/');
  if (normalized.includes('/../') || normalized.endsWith('/..') || normalized === '..') {
    return null;
  }

  return normalized;
}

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

  return { allowed: true };
}

/**
 * Checks whether a path is an SSE stream that must be forwarded without buffering.
 */
export function isSseStreamPath(rawUrl: string): boolean {
  const normalized = normalizePathSafely(rawUrl);
  if (!normalized) return false;
  const lower = normalized.toLowerCase();
  return lower === '/api/notifications/stream' || /^\/api\/backtest\/jobs\/[^/]+\/stream$/.test(lower);
}

/**
 * Builds clean upstream headers for Core API requests:
 * - Strips hop-by-hop and forged internal headers (x-internal-secret, x-bff-secret)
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
