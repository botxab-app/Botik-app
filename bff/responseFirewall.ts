/**
 * Self-contained BFF Gateway Outbound JSON Response Firewall.
 * Intentionally has ZERO imports from src/server/* so the DMZ BFF container
 * remains isolated while acting as an independent second-line defense against
 * accidental sensitive field leaks from Core API.
 */

const ENCRYPTED_CIPHERTEXT_RE = /^enc:v\d+:[A-Za-z0-9+/=:-]{8,}$/i;
const BCRYPT_HASH_RE = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{20,}$/;
const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const SERVER_FS_PATH_RE = /^\/(?:home|root|var|etc|srv|opt|usr|app)\/[^\s]+/i;
const SERVER_INTERNAL_PATH_INLINE_RE = /(?:\/(?:home|root|var|etc|srv|opt|usr|app)\/[^\s"'`<>|;,)]*(?:bot_data|state|logs|trading_bot|\.env|\.master\.key)[^\s"'`<>|;,)]*)/gi;
const ENCRYPTED_INLINE_RE = /enc:v\d+:[A-Za-z0-9+/=:-]{8,}/gi;

/**
 * Keys that must NEVER leave the BFF on ANY proxied Core API response (including admin routes).
 */
const ALWAYS_FORBIDDEN_KEYS = new Set([
  'password',
  'passwordhash',
  'password_hash',
  'globalrefreshtoken',
  'global_refresh_token',
  'refreshtoken',
  'refresh_token',
  'brokertokens',
  'broker_tokens',
  'brokertoken',
  'broker_token',
  'pinhash',
  'pin_hash',
  'tokenhash',
  'token_hash',
  'salt',
  'secret',
  'privatekey',
  'private_key',
  'credentialpublickey',
  'credential_public_key',
  'masterkey',
  'master_key',
  'sessiontoken',
  'session_token',
  'apikey',
  'api_key',
  'accesskey',
  'access_key',
  'telegramchatid',
  'telegram_chat_id',
  'tokenversion',
  'token_version',
  'workdir',
  'config_signature',
  'tema_startup_bar_key',
  'tema_flat_exit_consumed_bar_key',
  'adverse_exit_bar_key',
  'last_adverse_exit_ts',
  'post_adverse_bias_pending',
  'ma_hyst_origin_side',
  'macd_hyst_origin_side',
  'own_position_confirmed',
  'deferred_order',
  'bias_baseline_trades_count',
]);

/**
 * Additional keys stripped on all non-admin proxied API routes.
 */
const NON_ADMIN_FORBIDDEN_KEYS = new Set([
  'pid',
  'shardindex',
  'shard_index',
  'executionmode',
  'execution_mode',
  'clickscount',
  'clicks_count',
]);

/**
 * Paths where a masked `globalRefreshToken` / `refresh_token` placeholder (e.g. "••••••••1234")
 * is preserved for backward-compatible UI connection checks, while raw/encrypted values are STILL blocked.
 */
const MASKED_TOKEN_FIELD_NAMES = new Set([
  'token',
  'globalrefreshtoken',
  'global_refresh_token',
  'refreshtoken',
  'refresh_token',
  'maskedtoken',
  'masked_token',
]);

const TELEGRAM_BIND_TOKEN_PATH = '/api/notifications/telegram/bind-token';

export interface ScrubOptions {
  requestPath: string;
}

export interface ScrubStats {
  strippedKeys: number;
  redactedValues: number;
}

function normalizeKey(key: string): string {
  return key.trim().toLowerCase();
}

function isMaskedDisplayToken(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed) return true;
  if (ENCRYPTED_CIPHERTEXT_RE.test(trimmed) || BCRYPT_HASH_RE.test(trimmed)) return false;
  return trimmed.includes('••••') || trimmed.includes('***');
}

function isAdminPath(requestPath: string): boolean {
  const clean = (requestPath || '').split('?')[0].toLowerCase().replace(/\/{2,}/g, '/');
  return clean === '/api/admin' || clean.startsWith('/api/admin/');
}

function isTelegramBindTokenPath(requestPath: string): boolean {
  const clean = (requestPath || '').split('?')[0].toLowerCase().replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return clean === TELEGRAM_BIND_TOKEN_PATH;
}

function scrubStringValue(value: string, stats: ScrubStats): string {
  if (!value) return value;

  if (ENCRYPTED_CIPHERTEXT_RE.test(value.trim()) || BCRYPT_HASH_RE.test(value.trim()) || PRIVATE_KEY_RE.test(value)) {
    stats.redactedValues += 1;
    return '[REDACTED]';
  }

  let updated = value;
  if (ENCRYPTED_INLINE_RE.test(updated)) {
    ENCRYPTED_INLINE_RE.lastIndex = 0;
    updated = updated.replace(ENCRYPTED_INLINE_RE, '[REDACTED]');
    stats.redactedValues += 1;
  }
  if (SERVER_INTERNAL_PATH_INLINE_RE.test(updated)) {
    SERVER_INTERNAL_PATH_INLINE_RE.lastIndex = 0;
    updated = updated.replace(SERVER_INTERNAL_PATH_INLINE_RE, '[path]');
    stats.redactedValues += 1;
  }
  return updated;
}

function scrubNode(
  node: unknown,
  opts: { isAdmin: boolean; allowTopLevelBindToken: boolean },
  depth: number,
  stats: ScrubStats
): unknown {
  if (depth > 32 || node === null || node === undefined) {
    return node;
  }

  if (typeof node === 'string') {
    return scrubStringValue(node, stats);
  }

  if (typeof node !== 'object') {
    return node;
  }

  if (Array.isArray(node)) {
    return node.map((item) => scrubNode(item, { isAdmin: opts.isAdmin, allowTopLevelBindToken: false }, depth + 1, stats));
  }

  const record = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const [rawKey, rawVal] of Object.entries(record)) {
    const key = normalizeKey(rawKey);

    // Special handling for masked token fields: allow ONLY already-masked UI placeholders (or empty string),
    // normalizing any non-empty masked placeholder to fixed "••••••••" (zero trailing chars),
    // and allow single-use top-level Telegram bind token on /api/notifications/telegram/bind-token.
    if (MASKED_TOKEN_FIELD_NAMES.has(key)) {
      if (key === 'token' && depth === 0 && opts.allowTopLevelBindToken && typeof rawVal === 'string') {
        if (!ENCRYPTED_CIPHERTEXT_RE.test(rawVal.trim()) && !BCRYPT_HASH_RE.test(rawVal.trim())) {
          out[rawKey] = rawVal;
          continue;
        }
      }
      if (typeof rawVal === 'string' && isMaskedDisplayToken(rawVal)) {
        const trimmed = rawVal.trim();
        if (trimmed.length === 0) {
          out[rawKey] = '';
        } else {
          if (trimmed !== '••••••••') {
            stats.redactedValues += 1;
          }
          out[rawKey] = '••••••••';
        }
        continue;
      }
      // Raw secret, ciphertext, or non-masked token -> strip completely
      stats.strippedKeys += 1;
      continue;
    }

    if (ALWAYS_FORBIDDEN_KEYS.has(key)) {
      stats.strippedKeys += 1;
      continue;
    }

    if (!opts.isAdmin && NON_ADMIN_FORBIDDEN_KEYS.has(key)) {
      stats.strippedKeys += 1;
      continue;
    }

    // Never allow any object key whose value is an encrypted ciphertext, bcrypt hash, private key, or raw server FS path
    if (typeof rawVal === 'string') {
      const trimmed = rawVal.trim();
      if (
        ENCRYPTED_CIPHERTEXT_RE.test(trimmed) ||
        BCRYPT_HASH_RE.test(trimmed) ||
        PRIVATE_KEY_RE.test(trimmed) ||
        SERVER_FS_PATH_RE.test(trimmed)
      ) {
        stats.strippedKeys += 1;
        continue;
      }
      out[rawKey] = scrubStringValue(rawVal, stats);
      continue;
    }

    out[rawKey] = scrubNode(rawVal, { isAdmin: opts.isAdmin, allowTopLevelBindToken: false }, depth + 1, stats);
  }

  return out;
}

/**
 * Recursively scrubs a parsed JSON payload coming from Core API before forwarding it to clients.
 */
export function scrubBffJsonPayload<T = unknown>(
  payload: T,
  options: ScrubOptions
): { data: T; stats: ScrubStats } {
  const stats: ScrubStats = { strippedKeys: 0, redactedValues: 0 };
  const cleaned = scrubNode(
    payload,
    {
      isAdmin: isAdminPath(options.requestPath),
      allowTopLevelBindToken: isTelegramBindTokenPath(options.requestPath),
    },
    0,
    stats
  ) as T;

  return { data: cleaned, stats };
}

/**
 * Applies strict no-cache / private anti-dumping headers to proxied API responses.
 */
export function applyPrivateApiCacheHeaders(
  headers: Record<string, string | string[]>,
  options?: { isStream?: boolean }
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (
      lower === 'etag' ||
      lower === 'last-modified' ||
      lower === 'cache-control' ||
      lower === 'pragma' ||
      lower === 'expires'
    ) {
      continue;
    }
    out[k] = v;
  }

  if (options?.isStream) {
    out['cache-control'] = 'no-cache, no-transform';
    out['x-accel-buffering'] = 'no';
  } else {
    out['cache-control'] = 'no-store, no-cache, must-revalidate, private';
    out['pragma'] = 'no-cache';
    out['expires'] = '0';
  }

  return out;
}

/**
 * Determines whether a response content-type is JSON and should pass through the BFF Response Firewall.
 */
export function isJsonContentType(contentType: string | string[] | undefined): boolean {
  const raw = Array.isArray(contentType) ? contentType.join(';') : String(contentType || '');
  return /\bapplication\/(?:[a-z0-9.+-]+\+)?json\b/i.test(raw);
}
