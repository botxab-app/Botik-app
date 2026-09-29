import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

// AES-256-GCM authenticated encryption service for sensitive data (API tokens, broker secrets)
const STATE_DIR = path.resolve(process.cwd(), 'state');
const KEY_FILE = path.join(STATE_DIR, '.master.key');

let masterKey: Buffer | null = null;

function ensureMasterKey(): Buffer {
  if (masterKey) return masterKey;

  const isProd = process.env.NODE_ENV === 'production';
  const secretKey = process.env.APP_SECRET_KEY;

  // 1. Fail-Fast check: In production, APP_SECRET_KEY must be provided and >= 32 chars
  if (isProd) {
    if (!secretKey || secretKey.trim().length < 32) {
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
  if (secretKey && secretKey.trim().length >= 32) {
    masterKey = crypto.createHash('sha256').update(secretKey.trim()).digest();
    // Security: If environment key is configured, remove any legacy key file from disk
    try {
      if (fs.existsSync(KEY_FILE)) {
        fs.unlinkSync(KEY_FILE);
      }
    } catch (_) {}
    return masterKey;
  }

  // 3. Read or generate local persistent master key file (strictly allowed ONLY in dev / test)
  try {
    if (!fs.existsSync(STATE_DIR)) {
      fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    }
    try { fs.chmodSync(STATE_DIR, 0o700); } catch (_) {}

    if (fs.existsSync(KEY_FILE)) {
      const hex = fs.readFileSync(KEY_FILE, 'utf-8').trim();
      if (hex.length === 64) {
        masterKey = Buffer.from(hex, 'hex');
        try { fs.chmodSync(KEY_FILE, 0o600); } catch (_) {}
        return masterKey;
      }
    }

    // Generate fresh 256-bit key for local development
    const newKey = crypto.randomBytes(32);
    fs.writeFileSync(KEY_FILE, newKey.toString('hex'), { mode: 0o600, encoding: 'utf-8' });
    try { fs.chmodSync(KEY_FILE, 0o600); } catch (_) {}
    masterKey = newKey;
    return masterKey;
  } catch (err) {
    console.warn('[CryptoService] Fallback to process memory key due to FS restriction:', err);
    masterKey = crypto.randomBytes(32);
    return masterKey;
  }
}

/**
 * Alias for ensureMasterKey to support getMasterKey() convention
 */
export const getMasterKey = ensureMasterKey;

export function isUsingEnvMasterKey(): boolean {
  return Boolean(process.env.APP_SECRET_KEY && process.env.APP_SECRET_KEY.trim().length >= 32);
}

/**
 * Format of encrypted payload: "enc:v1:<iv_hex>:<authTag_hex>:<ciphertext_hex>"
 */
export function encryptSensitive(plaintext: string | null | undefined): string | null {
  if (!plaintext || typeof plaintext !== 'string') return null;
  // If already encrypted, return as is
  if (plaintext.startsWith('enc:v1:')) return plaintext;

  try {
    const key = ensureMasterKey();
    const iv = crypto.randomBytes(12); // 96-bit standard IV for AES-GCM
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

    let encrypted = cipher.update(plaintext, 'utf-8', 'hex');
    encrypted += cipher.final('hex');

    const authTag = cipher.getAuthTag().toString('hex');
    return `enc:v1:${iv.toString('hex')}:${authTag}:${encrypted}`;
  } catch (err) {
    console.error('[CryptoService] Encryption error:', err);
    return plaintext; // Safe fallback to avoid breaking bot operations
  }
}

/**
 * Decrypts data. Transparently handles plaintext for backwards compatibility.
 */
export function decryptSensitive(payload: string | null | undefined): string | null {
  if (!payload || typeof payload !== 'string') return null;
  if (!payload.startsWith('enc:v1:')) {
    // Backwards compatible: unencrypted legacy value
    return payload;
  }

  try {
    const parts = payload.split(':');
    if (parts.length !== 5) return payload;

    const [, , ivHex, authTagHex, ciphertextHex] = parts;
    const key = ensureMasterKey();
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(ciphertextHex, 'hex', 'utf-8');
    decrypted += decipher.final('utf-8');
    return decrypted;
  } catch (err) {
    console.error('[CryptoService] Decryption failed or payload tampered:', err);
    return null;
  }
}

/**
 * Creates a masked representation of a sensitive token (e.g., "••••••••abcd")
 */
export function maskToken(token: string | null | undefined): string {
  if (!token) return '';
  const raw = decryptSensitive(token) || token;
  if (raw.length <= 4) {
    return '••••••••';
  }
  const suffix = raw.slice(-4);
  return `••••••••${suffix}`;
}

/**
 * Sign session token with HMAC SHA-256 to prevent user impersonation
 */
export function signSessionToken(userId: string, email: string, role: string, tokenVersion: number = 0): string {
  const key = ensureMasterKey();
  const payload = {
    userId,
    email,
    role,
    tokenVersion,
    issuedAt: Date.now(),
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const hmac = crypto.createHmac('sha256', key).update(body).digest('base64url');
  return `${body}.${hmac}`;
}

/**
 * Verifies signed session token. Returns null if invalid or tampered.
 */
export function verifySessionToken(token: string | null | undefined): { userId: string; email: string; role: string; tokenVersion: number } | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [body, receivedHmac] = parts;
  try {
    const key = ensureMasterKey();
    const expectedHmac = crypto.createHmac('sha256', key).update(body).digest('base64url');

    // Constant-time comparison to avoid timing attacks
    if (!crypto.timingSafeEqual(Buffer.from(receivedHmac), Buffer.from(expectedHmac))) {
      return null;
    }

    const json = JSON.parse(Buffer.from(body, 'base64url').toString('utf-8'));
    // Sessions valid for 30 days
    if (Date.now() - json.issuedAt > 30 * 24 * 60 * 60 * 1000) {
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
