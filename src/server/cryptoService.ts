import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

// AES-256-GCM authenticated encryption & HKDF-SHA256 domain-separated key management
// Supports zero-downtime key rotation via APP_SECRET_KEY_PREVIOUS
function getKeyFilePath(): string {
  return path.join(path.resolve(process.cwd(), 'state'), '.master.key');
}

const HKDF_SALT = Buffer.from('botik-fintech-kdf-salt-2026', 'utf-8');
const INFO_BROKER_ENC = Buffer.from('botik:broker-token-encryption:v2', 'utf-8');
const INFO_SESSION_SIGN = Buffer.from('botik:session-hmac-signing:v2', 'utf-8');
const INFO_AUDIT_HMAC = Buffer.from('botik:audit-log-hmac:v1', 'utf-8');
const INFO_TWO_FACTOR_ENC = Buffer.from('botik:two-factor-secret-encryption:v1', 'utf-8');
const INFO_TWO_FACTOR_RECOVERY = Buffer.from('botik:two-factor-recovery-hmac:v1', 'utf-8');

let masterKey: Buffer | null = null;
let cachedEnvSecret: string | null = null;
let legacyFileKey: Buffer | null = null;
let legacyFileWarned = false;

function readLegacyKeyFile(): Buffer | null {
  try {
    const keyFile = getKeyFilePath();
    if (!fs.existsSync(keyFile)) return null;
    const hex = fs.readFileSync(keyFile, 'utf-8').trim();
    return /^[0-9a-f]{64}$/i.test(hex) ? Buffer.from(hex, 'hex') : null;
  } catch {
    return null;
  }
}

/**
 * Short session TTL (8 hours) used when the user unchecks "Remember me"
 */
export const SHORT_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

/**
 * Resolves configured session TTL (default 7 days; bounded between 1 hour and 30 days)
 */
export function getSessionTtlMs(): number {
  const rawHours = Number(process.env.SESSION_TTL_HOURS);
  const hours = Number.isFinite(rawHours) && rawHours >= 1 && rawHours <= 720 ? rawHours : 168; // 7 days
  return Math.round(hours * 60 * 60 * 1000);
}

export function getSessionTtlSeconds(): number {
  return Math.floor(getSessionTtlMs() / 1000);
}

function deriveDomainKey(rootKey: Buffer, info: Buffer): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', rootKey, HKDF_SALT, info, 32));
}

function getPreviousMasterKey(): Buffer | null {
  const prevSecret = (process.env.APP_SECRET_KEY_PREVIOUS || '').trim();
  if (prevSecret.length < 32) return null;
  return crypto.createHash('sha256').update(prevSecret).digest();
}

function ensureMasterKey(): Buffer {
  const isProd = process.env.NODE_ENV === 'production';
  const secretKey = (process.env.APP_SECRET_KEY || '').trim();

  // Invalidate cached key if APP_SECRET_KEY changed at runtime (e.g. rotation / tests)
  if (masterKey && secretKey.length >= 32 && cachedEnvSecret !== secretKey) {
    masterKey = null;
  }
  if (masterKey) return masterKey;

  // 1. Fail-Fast check: In production, APP_SECRET_KEY must be provided and >= 32 chars
  if (isProd) {
    if (!secretKey || secretKey.length < 32) {
      const errorMsg =
        '[CryptoService FATAL] Переменная окружения APP_SECRET_KEY не задана или содержит менее 32 символов в Production режиме!\n' +
        'Автоматическая генерация .master.key на диске в stateless/ephemeral контейнере запрещена, ' +
        'так как это приведет к потере доступа к ранее зашифрованным токенам брокеров при перезапуске.\n' +
        'Пожалуйста, укажите APP_SECRET_KEY в переменных окружения (минимум 32 символа).';
      console.error(errorMsg);
      throw new Error(errorMsg);
    }
  }

  // 2. Check environment variable first (Highest security: zero disk footprint)
  if (secretKey && secretKey.length >= 32) {
    masterKey = crypto.createHash('sha256').update(secretKey).digest();
    cachedEnvSecret = secretKey;
    // Не удаляем state/.master.key: если ключи брокеров ранее шифровались файловым ключом,
    // удаление сделало бы их нерасшифровываемыми. Используем файл только как запасной ключ
    // для расшифровки старых данных; новые и перешифрованные данные шифруются APP_SECRET_KEY.
    legacyFileKey = readLegacyKeyFile();
    if (legacyFileKey && !legacyFileKey.equals(masterKey) && !legacyFileWarned) {
      legacyFileWarned = true;
      console.warn(
        '[CryptoService] Найден state/.master.key, отличный от APP_SECRET_KEY: он используется только для ' +
          'расшифровки старых данных. После автоматического перешифрования ключей брокеров файл можно удалить вручную.'
      );
    }
    return masterKey;
  }

  // 3. Read or generate local persistent master key file (strictly allowed ONLY in dev / test)
  try {
    const stateDir = path.resolve(process.cwd(), 'state');
    const keyFile = path.join(stateDir, '.master.key');
    if (!fs.existsSync(stateDir)) {
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    }
    try { fs.chmodSync(stateDir, 0o700); } catch (_) {}

    if (fs.existsSync(keyFile)) {
      const hex = fs.readFileSync(keyFile, 'utf-8').trim();
      if (hex.length === 64) {
        masterKey = Buffer.from(hex, 'hex');
        cachedEnvSecret = null;
        try { fs.chmodSync(keyFile, 0o600); } catch (_) {}
        return masterKey;
      }
    }

    // Generate fresh 256-bit key for local development
    const newKey = crypto.randomBytes(32);
    fs.writeFileSync(keyFile, newKey.toString('hex'), { mode: 0o600, encoding: 'utf-8' });
    try { fs.chmodSync(keyFile, 0o600); } catch (_) {}
    masterKey = newKey;
    cachedEnvSecret = null;
    return masterKey;
  } catch (err) {
    console.warn('[CryptoService] Fallback to process memory key due to FS restriction:', err);
    masterKey = crypto.randomBytes(32);
    cachedEnvSecret = null;
    return masterKey;
  }
}

/**
 * Alias for ensureMasterKey to support getMasterKey() convention
 */
export const getMasterKey = ensureMasterKey;

export function getEncryptionKey(): Buffer {
  return deriveDomainKey(ensureMasterKey(), INFO_BROKER_ENC);
}

export function getSessionSigningKey(): Buffer {
  return deriveDomainKey(ensureMasterKey(), INFO_SESSION_SIGN);
}

export function getAuditLogHmacKey(): Buffer {
  return deriveDomainKey(ensureMasterKey(), INFO_AUDIT_HMAC);
}

/**
 * Returns candidate HMAC keys for verifying historical audit log entries across key migrations
 * (primary key first, then APP_SECRET_KEY_PREVIOUS, then legacy state/.master.key).
 */
export function getAuditLogHmacCandidateKeys(): Buffer[] {
  const primaryRoot = ensureMasterKey();
  const prevRoot = getPreviousMasterKey();
  const fileRoot = legacyFileKey && !legacyFileKey.equals(primaryRoot) ? legacyFileKey : null;
  const roots: Buffer[] = [primaryRoot, ...(prevRoot ? [prevRoot] : []), ...(fileRoot ? [fileRoot] : [])];
  return roots.map((r) => deriveDomainKey(r, INFO_AUDIT_HMAC));
}

export function isUsingEnvMasterKey(): boolean {
  return Boolean(process.env.APP_SECRET_KEY && process.env.APP_SECRET_KEY.trim().length >= 32);
}

/**
 * Checks whether a string is already an encrypted payload (v1 or v2)
 */
export function isEncryptedPayload(value: string | null | undefined): boolean {
  if (!value || typeof value !== 'string') return false;
  return value.startsWith('enc:v2:') || value.startsWith('enc:v1:');
}

/**
 * Format of v2 encrypted payload (HKDF-derived domain key):
 * "enc:v2:<iv_hex>:<authTag_hex>:<ciphertext_hex>"
 */
export function encryptSensitive(plaintext: string | null | undefined): string | null {
  if (!plaintext || typeof plaintext !== 'string') return null;
  if (isEncryptedPayload(plaintext)) return plaintext;

  try {
    const key = getEncryptionKey();
    const iv = crypto.randomBytes(12); // 96-bit standard IV for AES-GCM
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

    let encrypted = cipher.update(plaintext, 'utf-8', 'hex');
    encrypted += cipher.final('hex');

    const authTag = cipher.getAuthTag().toString('hex');
    return `enc:v2:${iv.toString('hex')}:${authTag}:${encrypted}`;
  } catch (err: any) {
    console.error('[CryptoService] Encryption error (fail-closed):', err?.message || err);
    throw new Error(`[CryptoService] Encryption failed: ${err?.message || 'unknown error'}`);
  }
}

function tryAesGcmDecrypt(key: Buffer, ivHex: string, authTagHex: string, ciphertextHex: string): string | null {
  try {
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    if (iv.length !== 12 || authTag.length !== 16) return null;

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(ciphertextHex, 'hex', 'utf-8');
    decrypted += decipher.final('utf-8');
    return decrypted;
  } catch {
    return null;
  }
}

/**
 * Decrypts enc:v2: (HKDF domain key) and legacy enc:v1: (raw master key) payloads.
 * Supports zero-downtime key rotation via APP_SECRET_KEY_PREVIOUS.
 * Returns null (fail-closed) on tampered or undecryptable enc:v* payloads.
 */
export function decryptSensitive(payload: string | null | undefined): string | null {
  if (!payload || typeof payload !== 'string') return null;
  if (!isEncryptedPayload(payload)) {
    // Backwards compatible: unencrypted legacy value
    return payload;
  }

  const parts = payload.split(':');
  if (parts.length !== 5) return null;

  const [, version, ivHex, authTagHex, ciphertextHex] = parts;
  const primaryRoot = ensureMasterKey();
  const prevRoot = getPreviousMasterKey();
  const fileRoot = legacyFileKey && !legacyFileKey.equals(primaryRoot) ? legacyFileKey : null;
  const roots: Buffer[] = [primaryRoot, ...(prevRoot ? [prevRoot] : []), ...(fileRoot ? [fileRoot] : [])];

  const candidateKeys: Buffer[] =
    version === 'v2' ? roots.map((r) => deriveDomainKey(r, INFO_BROKER_ENC)) : roots;

  for (const candidateKey of candidateKeys) {
    const plain = tryAesGcmDecrypt(candidateKey, ivHex, authTagHex, ciphertextHex);
    if (plain !== null) {
      return plain;
    }
  }

  console.error(`[CryptoService] Decryption failed or payload tampered (${version})`);
  return null;
}

/**
 * Derives the dedicated HMAC key for 2FA recovery code hashes (supports key rotation).
 */
export function getTwoFactorRecoveryHmacKey(): Buffer {
  return deriveDomainKey(ensureMasterKey(), INFO_TWO_FACTOR_RECOVERY);
}

export function getTwoFactorRecoveryHmacCandidateKeys(): Buffer[] {
  const primaryRoot = ensureMasterKey();
  const prevRoot = getPreviousMasterKey();
  const fileRoot = legacyFileKey && !legacyFileKey.equals(primaryRoot) ? legacyFileKey : null;
  const roots: Buffer[] = [primaryRoot, ...(prevRoot ? [prevRoot] : []), ...(fileRoot ? [fileRoot] : [])];
  return roots.map((r) => deriveDomainKey(r, INFO_TWO_FACTOR_RECOVERY));
}

/**
 * Encrypts a TOTP secret using a domain-separated AES-256-GCM key ("enc:2fa:v1:<iv>:<tag>:<cipher>").
 */
export function encryptTwoFactorSecret(plaintext: string): string {
  const clean = String(plaintext || '').trim();
  if (!clean) {
    throw new Error('[CryptoService] Cannot encrypt empty 2FA secret');
  }
  if (clean.startsWith('enc:2fa:v1:')) return clean;

  const key = deriveDomainKey(ensureMasterKey(), INFO_TWO_FACTOR_ENC);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let encrypted = cipher.update(clean, 'utf-8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return `enc:2fa:v1:${iv.toString('hex')}:${authTag}:${encrypted}`;
}

/**
 * Decrypts a 2FA TOTP secret with zero-downtime key rotation fallback. Fail-closed (returns null on tamper).
 */
export function decryptTwoFactorSecret(payload: string | null | undefined): string | null {
  if (!payload || typeof payload !== 'string') return null;
  const trimmed = payload.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith('enc:2fa:v1:')) return null;

  const parts = trimmed.split(':');
  if (parts.length !== 6) return null;
  const [, , , ivHex, authTagHex, ciphertextHex] = parts;

  const primaryRoot = ensureMasterKey();
  const prevRoot = getPreviousMasterKey();
  const fileRoot = legacyFileKey && !legacyFileKey.equals(primaryRoot) ? legacyFileKey : null;
  const roots: Buffer[] = [primaryRoot, ...(prevRoot ? [prevRoot] : []), ...(fileRoot ? [fileRoot] : [])];

  for (const root of roots) {
    const key = deriveDomainKey(root, INFO_TWO_FACTOR_ENC);
    const plain = tryAesGcmDecrypt(key, ivHex, authTagHex, ciphertextHex);
    if (plain !== null) {
      return plain;
    }
  }
  return null;
}

/**
 * Returns true if a non-empty token is plaintext, legacy enc:v1:, or encrypted with a non-primary
 * fallback key (APP_SECRET_KEY_PREVIOUS or state/.master.key) and can be safely re-encrypted.
 */
export function needsReencryption(payload: string | null | undefined): boolean {
  if (!payload || typeof payload !== 'string' || !payload.trim()) return false;
  if (!isEncryptedPayload(payload)) return true;
  if (payload.startsWith('enc:v1:')) {
    return decryptSensitive(payload) !== null;
  }
  const parts = payload.split(':');
  if (parts.length !== 5 || parts[1] !== 'v2') return false;
  const [, , ivHex, authTagHex, ciphertextHex] = parts;
  const primaryKey = deriveDomainKey(ensureMasterKey(), INFO_BROKER_ENC);
  if (tryAesGcmDecrypt(primaryKey, ivHex, authTagHex, ciphertextHex) !== null) {
    return false;
  }
  return decryptSensitive(payload) !== null;
}

/**
 * Re-encrypts legacy enc:v1: or previous/file-key payloads under the current v2 HKDF encryption key.
 */
export function reencryptSensitive(payload: string | null | undefined): string | null {
  if (!payload || typeof payload !== 'string') return null;
  const plain = decryptSensitive(payload);
  if (plain === null) return null;
  return encryptSensitive(plain);
}

/**
 * Creates a strict fixed-length masked representation of a sensitive token ("••••••••").
 * Never exposes trailing characters or encrypted ciphertext fragments.
 */
export function maskToken(token: string | null | undefined): string {
  if (!token || typeof token !== 'string' || !token.trim()) return '';
  return '••••••••';
}

/**
 * Sign session token with HKDF-derived HMAC-SHA256 signing key (v2 format: "v2.<body_b64url>.<hmac_b64url>")
 * Optional ttlMs allows issuing shorter-lived tokens (e.g. 8 hours when "Remember me" is unchecked),
 * strictly clamped to the configured maximum session TTL.
 */
export function signSessionToken(
  userId: string,
  email: string,
  role: string,
  tokenVersion: number = 0,
  options?: { ttlMs?: number }
): string {
  const key = getSessionSigningKey();
  const issuedAt = Date.now();
  const maxTtlMs = getSessionTtlMs();
  const requestedTtl = options?.ttlMs;
  const effectiveTtlMs =
    typeof requestedTtl === 'number' && Number.isFinite(requestedTtl) && requestedTtl > 0
      ? Math.min(Math.round(requestedTtl), maxTtlMs)
      : maxTtlMs;
  const expiresAt = issuedAt + effectiveTtlMs;
  const payload = {
    v: 2,
    userId,
    email,
    role,
    tokenVersion,
    issuedAt,
    expiresAt,
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const hmac = crypto.createHmac('sha256', key).update(`v2.${body}`).digest('base64url');
  return `v2.${body}.${hmac}`;
}

function timingSafeBase64Equal(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies signed session token (supports v2 HKDF-signed tokens, legacy v1 tokens, and APP_SECRET_KEY_PREVIOUS rotation).
 * Returns null if invalid, expired, or tampered.
 */
export function verifySessionToken(
  token: string | null | undefined
): { userId: string; email: string; role: string; tokenVersion: number } | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  const primaryRoot = ensureMasterKey();
  const prevRoot = getPreviousMasterKey();

  try {
    let body = '';
    let verified = false;

    if (parts.length === 3 && parts[0] === 'v2') {
      const [, b, receivedHmac] = parts;
      body = b;
      const keys = [
        deriveDomainKey(primaryRoot, INFO_SESSION_SIGN),
        ...(prevRoot ? [deriveDomainKey(prevRoot, INFO_SESSION_SIGN)] : []),
      ];
      for (const k of keys) {
        const expected = crypto.createHmac('sha256', k).update(`v2.${body}`).digest('base64url');
        if (timingSafeBase64Equal(receivedHmac, expected)) {
          verified = true;
          break;
        }
      }
    } else if (parts.length === 2) {
      // Legacy v1 token verification (raw master key)
      const [b, receivedHmac] = parts;
      body = b;
      const keys = [primaryRoot, ...(prevRoot ? [prevRoot] : [])];
      for (const k of keys) {
        const expected = crypto.createHmac('sha256', k).update(body).digest('base64url');
        if (timingSafeBase64Equal(receivedHmac, expected)) {
          verified = true;
          break;
        }
      }
    } else {
      return null;
    }

    if (!verified) return null;

    const json = JSON.parse(Buffer.from(body, 'base64url').toString('utf-8'));
    if (!json || typeof json.userId !== 'string' || typeof json.issuedAt !== 'number') {
      return null;
    }

    const now = Date.now();
    const maxAgeMs = getSessionTtlMs();
    if (typeof json.expiresAt === 'number') {
      if (now > json.expiresAt) return null;
    }
    if (now - json.issuedAt > maxAgeMs) {
      return null;
    }

    return {
      userId: json.userId,
      email: json.email,
      role: json.role,
      tokenVersion: typeof json.tokenVersion === 'number' ? json.tokenVersion : 0,
    };
  } catch {
    return null;
  }
}

/**
 * Resets cached master key (intended for automated security rotation tests).
 */
export function _resetCryptoCacheForTesting(): void {
  masterKey = null;
  cachedEnvSecret = null;
  legacyFileKey = null;
  legacyFileWarned = false;
}
