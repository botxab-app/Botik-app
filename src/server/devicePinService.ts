import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import bcrypt from 'bcryptjs';
import { isDbConnected, isPostgresConfigured, query } from './db';

export const DEVICE_PIN_COOKIE_NAME = 'botik_device';
export const DEVICE_PIN_MIN_LENGTH = 4;
export const DEVICE_PIN_MAX_LENGTH = 6;
export const DEVICE_PIN_MAX_ATTEMPTS = 5;
export const DEVICE_PIN_TTL_DAYS = 30;
export const DEVICE_PIN_TTL_MS = DEVICE_PIN_TTL_DAYS * 24 * 60 * 60 * 1000;
export const DEVICE_PIN_TTL_SECONDS = DEVICE_PIN_TTL_DAYS * 24 * 60 * 60;
export const MAX_TRUSTED_DEVICES_PER_USER = 10;

export interface StoredTrustedDevice {
  id: string;
  userId: string;
  tokenHash: string; // SHA-256 hex of 256-bit random HttpOnly device cookie token
  pinHash: string; // bcrypt hash of 4-6 digit PIN
  deviceName: string;
  failedAttempts: number;
  maxAttempts: number;
  createdAt: string;
  lastUsedAt?: string | null;
  expiresAt: string;
}

export interface PublicTrustedDeviceInfo {
  id: string;
  deviceName: string;
  isCurrentDevice: boolean;
  failedAttempts: number;
  maxAttempts: number;
  createdAt: string;
  lastUsedAt?: string | null;
  expiresAt: string;
}

export interface DevicePinStatusResult {
  hasTrustedDevice: boolean;
  deviceName?: string;
  remainingAttempts?: number;
  maxAttempts?: number;
  expiresAt?: string;
  shouldClearCookie?: boolean;
}

export class DevicePinError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly remainingAttempts?: number;
  public readonly shouldClearCookie?: boolean;

  constructor(
    message: string,
    status = 400,
    code = 'DEVICE_PIN_ERROR',
    extras?: { remainingAttempts?: number; shouldClearCookie?: boolean }
  ) {
    super(message);
    this.name = 'DevicePinError';
    this.status = status;
    this.code = code;
    this.remainingAttempts = extras?.remainingAttempts;
    this.shouldClearCookie = extras?.shouldClearCookie;
  }
}

/**
 * Pure helper: validates 4–6 digit PIN format.
 */
export function validatePinFormat(rawPin: unknown): { valid: boolean; pin: string; error?: string } {
  if (typeof rawPin !== 'string') {
    return { valid: false, pin: '', error: `PIN-код должен состоять из ${DEVICE_PIN_MIN_LENGTH}–${DEVICE_PIN_MAX_LENGTH} цифр.` };
  }
  const pin = rawPin.trim();
  if (!/^\d+$/.test(pin)) {
    return { valid: false, pin: '', error: 'PIN-код может содержать только цифры (0–9).' };
  }
  if (pin.length < DEVICE_PIN_MIN_LENGTH || pin.length > DEVICE_PIN_MAX_LENGTH) {
    return {
      valid: false,
      pin: '',
      error: `PIN-код должен содержать от ${DEVICE_PIN_MIN_LENGTH} до ${DEVICE_PIN_MAX_LENGTH} цифр.`,
    };
  }
  return { valid: true, pin };
}

/**
 * Pure helper: checks whether a PIN is trivially guessable (all identical digits or strict +/-1 run).
 */
export function isTrivialPin(pin: string): boolean {
  if (!/^\d{4,6}$/.test(pin)) return false;
  if (/^(\d)\1+$/.test(pin)) return true; // e.g., 0000, 1111, 555555
  let ascending = true;
  let descending = true;
  for (let i = 1; i < pin.length; i += 1) {
    const prev = pin.charCodeAt(i - 1);
    const curr = pin.charCodeAt(i);
    if (curr !== prev + 1) ascending = false;
    if (curr !== prev - 1) descending = false;
  }
  return ascending || descending;
}

/**
 * Pure helper: sanitizes user-provided device name.
 */
export function sanitizeDeviceName(rawName: unknown, fallback: string): string {
  const cleaned = typeof rawName === 'string'
    ? rawName
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/[\u0000-\u001F\u007F]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80)
    : '';
  return cleaned || fallback;
}

/**
 * Pure helper: infers a clean default device label from User-Agent without leaking sensitive details.
 */
export function inferTrustedDeviceName(userAgent?: string, existingCount = 0): string {
  const ua = String(userAgent || '');
  let osLabel = '';
  if (/iPhone/i.test(ua)) osLabel = 'iPhone';
  else if (/iPad/i.test(ua)) osLabel = 'iPad';
  else if (/Android/i.test(ua)) osLabel = 'Android';
  else if (/Windows/i.test(ua)) osLabel = 'Windows';
  else if (/Macintosh|Mac OS X/i.test(ua)) osLabel = 'Mac';
  else if (/Linux/i.test(ua)) osLabel = 'Linux';

  let browserLabel = '';
  if (/Edg\//i.test(ua)) browserLabel = 'Edge';
  else if (/YaBrowser/i.test(ua)) browserLabel = 'Яндекс Браузер';
  else if (/OPR\/|Opera/i.test(ua)) browserLabel = 'Opera';
  else if (/Firefox\//i.test(ua)) browserLabel = 'Firefox';
  else if (/Chrome\//i.test(ua)) browserLabel = 'Chrome';
  else if (/Safari\//i.test(ua)) browserLabel = 'Safari';

  if (osLabel && browserLabel) return `${osLabel} • ${browserLabel}`;
  if (osLabel) return `${osLabel} (браузер)`;
  if (browserLabel) return `${browserLabel} #${existingCount + 1}`;
  return `Доверенное устройство #${existingCount + 1}`;
}

export function hashDeviceToken(rawToken: string): string {
  return crypto.createHash('sha256').update(String(rawToken), 'utf8').digest('hex');
}

export function extractDeviceTokenFromCookieHeader(cookieHeader?: string): string {
  if (!cookieHeader || typeof cookieHeader !== 'string') return '';
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${DEVICE_PIN_COOKIE_NAME}=([^;]+)`));
  if (!match) return '';
  let decoded = match[1];
  try {
    decoded = decodeURIComponent(match[1]);
  } catch {
    // keep raw value
  }
  const clean = decoded.trim();
  // Expect 256-bit base64url token (~43 chars); reject absurdly short or oversized values
  if (clean.length < 32 || clean.length > 128 || !/^[A-Za-z0-9_-]+$/.test(clean)) {
    return '';
  }
  return clean;
}

export function sanitizeTrustedDeviceRecord(
  record: StoredTrustedDevice,
  currentTokenHash?: string
): PublicTrustedDeviceInfo {
  return {
    id: record.id,
    deviceName: record.deviceName,
    isCurrentDevice: Boolean(currentTokenHash && timingSafeHexEqual(record.tokenHash, currentTokenHash)),
    failedAttempts: record.failedAttempts,
    maxAttempts: record.maxAttempts,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt ?? null,
    expiresAt: record.expiresAt,
  };
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

export interface DevicePinServiceOptions {
  storageFilePath?: string;
  usePostgres?: boolean;
  bcryptRounds?: number;
  ttlMs?: number;
  maxAttempts?: number;
}

export class DevicePinService {
  private readonly filePath: string;
  private readonly allowPostgres: boolean;
  private readonly bcryptRounds: number;
  private readonly ttlMs: number;
  private readonly maxAttempts: number;
  private recordsCache: StoredTrustedDevice[] | null = null;

  constructor(options: DevicePinServiceOptions = {}) {
    const stateDir = path.join(process.cwd(), 'state');
    if (!options.storageFilePath && !fs.existsSync(stateDir)) {
      try {
        fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      } catch {
        // ignore if read-only
      }
    }
    this.filePath = options.storageFilePath || path.join(stateDir, 'trusted_devices.json');
    this.allowPostgres = options.usePostgres ?? true;
    this.bcryptRounds = options.bcryptRounds ?? 10;
    this.ttlMs = options.ttlMs ?? DEVICE_PIN_TTL_MS;
    this.maxAttempts = options.maxAttempts ?? DEVICE_PIN_MAX_ATTEMPTS;
  }

  private isPgReady(): boolean {
    return this.allowPostgres && isPostgresConfigured() && isDbConnected();
  }

  private loadRecords(): StoredTrustedDevice[] {
    if (this.recordsCache !== null) {
      return this.recordsCache;
    }
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.recordsCache = parsed.filter(
            (r): r is StoredTrustedDevice =>
              Boolean(
                r &&
                  typeof r.id === 'string' &&
                  typeof r.userId === 'string' &&
                  typeof r.tokenHash === 'string' &&
                  typeof r.pinHash === 'string' &&
                  typeof r.expiresAt === 'string'
              )
          );
          return this.recordsCache;
        }
      }
    } catch (err: any) {
      console.warn('[DevicePinService] Failed to load trusted_devices.json:', err?.message || err);
    }
    this.recordsCache = [];
    return this.recordsCache;
  }

  private persistJsonSync(records: StoredTrustedDevice[]): void {
    this.recordsCache = records;
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, JSON.stringify(records, null, 2), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tmpPath, this.filePath);
    } catch (err: any) {
      console.error('[DevicePinService] Failed to persist trusted_devices.json:', err?.message || err);
    }
  }

  public async initializeFromPostgres(): Promise<boolean> {
    if (!this.isPgReady()) return false;
    try {
      // Prune already expired rows on boot
      await query(`DELETE FROM trusted_devices WHERE expires_at <= NOW()`);

      const res = await query<any>(
        `SELECT id, user_id, token_hash, pin_hash, device_name, failed_attempts, max_attempts, created_at, last_used_at, expires_at
         FROM trusted_devices
         ORDER BY created_at DESC`
      );
      if (res.rows.length > 0) {
        const loaded: StoredTrustedDevice[] = res.rows.map((row) => ({
          id: String(row.id),
          userId: String(row.user_id),
          tokenHash: String(row.token_hash),
          pinHash: String(row.pin_hash),
          deviceName: String(row.device_name || 'Доверенное устройство'),
          failedAttempts: Number(row.failed_attempts || 0),
          maxAttempts: Number(row.max_attempts || this.maxAttempts),
          createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
          lastUsedAt: row.last_used_at ? new Date(row.last_used_at).toISOString() : null,
          expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : new Date(Date.now() + this.ttlMs).toISOString(),
        }));
        this.persistJsonSync(loaded);
      } else {
        const local = this.loadRecords().filter((r) => !this.isExpired(r, Date.now()));
        for (const rec of local) {
          await this.upsertRecordToPg(rec);
        }
      }
      return true;
    } catch (err: any) {
      console.warn('[DevicePinService] PostgreSQL sync notice:', err?.message || err);
      return false;
    }
  }

  private async upsertRecordToPg(rec: StoredTrustedDevice): Promise<void> {
    if (!this.isPgReady()) return;
    await query(
      `INSERT INTO trusted_devices (id, user_id, token_hash, pin_hash, device_name, failed_attempts, max_attempts, created_at, last_used_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (id) DO UPDATE SET
         token_hash = EXCLUDED.token_hash,
         pin_hash = EXCLUDED.pin_hash,
         device_name = EXCLUDED.device_name,
         failed_attempts = EXCLUDED.failed_attempts,
         max_attempts = EXCLUDED.max_attempts,
         last_used_at = EXCLUDED.last_used_at,
         expires_at = EXCLUDED.expires_at`,
      [
        rec.id,
        rec.userId,
        rec.tokenHash,
        rec.pinHash,
        rec.deviceName,
        rec.failedAttempts,
        rec.maxAttempts,
        rec.createdAt,
        rec.lastUsedAt || null,
        rec.expiresAt,
      ]
    );
  }

  private async deleteRecordFromPg(deviceId: string, userId?: string): Promise<void> {
    if (!this.isPgReady()) return;
    if (userId) {
      await query(`DELETE FROM trusted_devices WHERE id = $1 AND user_id = $2`, [deviceId, userId]);
    } else {
      await query(`DELETE FROM trusted_devices WHERE id = $1`, [deviceId]);
    }
  }

  private async deleteAllForUserFromPg(userId: string): Promise<void> {
    if (!this.isPgReady()) return;
    await query(`DELETE FROM trusted_devices WHERE user_id = $1`, [userId]);
  }

  private isExpired(record: StoredTrustedDevice, now: number): boolean {
    const exp = new Date(record.expiresAt).getTime();
    return Number.isNaN(exp) || now >= exp;
  }

  private findByTokenHash(tokenHash: string): StoredTrustedDevice | null {
    if (!tokenHash) return null;
    const records = this.loadRecords();
    for (const rec of records) {
      if (timingSafeHexEqual(rec.tokenHash, tokenHash)) {
        return rec;
      }
    }
    return null;
  }

  /**
   * Lists non-expired trusted devices belonging to the authenticated user.
   */
  public listForUser(userId: string, currentDeviceToken?: string, now: number = Date.now()): PublicTrustedDeviceInfo[] {
    const all = this.loadRecords();
    const active: StoredTrustedDevice[] = [];
    let prunedAny = false;

    for (const rec of all) {
      if (this.isExpired(rec, now)) {
        prunedAny = true;
        void this.deleteRecordFromPg(rec.id).catch(() => {});
        continue;
      }
      active.push(rec);
    }
    if (prunedAny) {
      this.persistJsonSync(active);
    }

    const currentHash = currentDeviceToken ? hashDeviceToken(currentDeviceToken) : undefined;
    return active
      .filter((r) => r.userId === userId)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .map((r) => sanitizeTrustedDeviceRecord(r, currentHash));
  }

  /**
   * Unauthenticated status check strictly keyed by the browser's HttpOnly botik_device cookie.
   * Intentionally NEVER returns email, userId, or account PII (anti-enumeration).
   */
  public async getDeviceStatus(rawDeviceToken: string, now: number = Date.now()): Promise<DevicePinStatusResult> {
    if (!rawDeviceToken) {
      return { hasTrustedDevice: false };
    }
    const tokenHash = hashDeviceToken(rawDeviceToken);
    const rec = this.findByTokenHash(tokenHash);
    if (!rec) {
      return { hasTrustedDevice: false, shouldClearCookie: true };
    }
    if (this.isExpired(rec, now) || rec.failedAttempts >= rec.maxAttempts) {
      await this.removeDeviceById(rec.id);
      return { hasTrustedDevice: false, shouldClearCookie: true };
    }
    return {
      hasTrustedDevice: true,
      deviceName: rec.deviceName,
      remainingAttempts: Math.max(0, rec.maxAttempts - rec.failedAttempts),
      maxAttempts: rec.maxAttempts,
      expiresAt: rec.expiresAt,
    };
  }

  /**
   * Enables or updates the PIN for the current browser and issues a fresh 256-bit device token.
   * Always rotates the device token on setup/PIN change to prevent token fixation.
   */
  public async setupDevicePin(params: {
    userId: string;
    pin: string;
    deviceName?: string;
    userAgent?: string;
    existingDeviceToken?: string;
    now?: number;
  }): Promise<{ device: PublicTrustedDeviceInfo; rawDeviceToken: string; replacedExisting: boolean }> {
    const now = params.now ?? Date.now();
    const validation = validatePinFormat(params.pin);
    if (!validation.valid) {
      throw new DevicePinError(validation.error || 'Некорректный PIN-код.', 400, 'INVALID_PIN');
    }
    if (isTrivialPin(validation.pin)) {
      throw new DevicePinError(
        'Слишком простой PIN-код (например, 0000 или 1234). Выберите более надёжную комбинацию цифр.',
        400,
        'WEAK_PIN'
      );
    }

    const all = this.loadRecords().filter((r) => !this.isExpired(r, now));
    const existingHash = params.existingDeviceToken ? hashDeviceToken(params.existingDeviceToken) : '';
    const existingForThisBrowser = existingHash
      ? all.find((r) => r.userId === params.userId && timingSafeHexEqual(r.tokenHash, existingHash))
      : undefined;

    const userDevices = all.filter((r) => r.userId === params.userId);
    if (!existingForThisBrowser && userDevices.length >= MAX_TRUSTED_DEVICES_PER_USER) {
      throw new DevicePinError(
        `Достигнут лимит доверенных устройств (${MAX_TRUSTED_DEVICES_PER_USER}). Отзовите неиспользуемое устройство перед добавлением нового.`,
        400,
        'DEVICE_LIMIT_REACHED'
      );
    }

    const rawDeviceToken = crypto.randomBytes(32).toString('base64url');
    const nextTokenHash = hashDeviceToken(rawDeviceToken);
    const pinHash = await bcrypt.hash(validation.pin, this.bcryptRounds);
    const fallbackName =
      existingForThisBrowser?.deviceName || inferTrustedDeviceName(params.userAgent, userDevices.length);
    const cleanName = sanitizeDeviceName(params.deviceName, fallbackName);

    const record: StoredTrustedDevice = {
      id: existingForThisBrowser?.id || `dev_${crypto.randomBytes(12).toString('hex')}`,
      userId: params.userId,
      tokenHash: nextTokenHash,
      pinHash,
      deviceName: cleanName,
      failedAttempts: 0,
      maxAttempts: this.maxAttempts,
      createdAt: existingForThisBrowser?.createdAt || new Date(now).toISOString(),
      lastUsedAt: existingForThisBrowser?.lastUsedAt || null,
      expiresAt: new Date(now + this.ttlMs).toISOString(),
    };

    const nextAll = existingForThisBrowser
      ? all.map((r) => (r.id === existingForThisBrowser.id ? record : r))
      : [...all, record];

    this.persistJsonSync(nextAll);
    try {
      await this.upsertRecordToPg(record);
    } catch (err: any) {
      console.error('[DevicePinService] Failed to upsert trusted device in PostgreSQL:', err?.message || err);
    }

    return {
      device: sanitizeTrustedDeviceRecord(record, nextTokenHash),
      rawDeviceToken,
      replacedExisting: Boolean(existingForThisBrowser),
    };
  }

  /**
   * Verifies the HttpOnly device cookie + 4-6 digit PIN.
   * Persistently increments failedAttempts on mismatch and revokes the device at maxAttempts (5).
   */
  public async verifyDevicePinLogin(params: {
    rawDeviceToken: string;
    pin: string;
    now?: number;
  }): Promise<{ userId: string; deviceId: string; deviceName: string }> {
    const now = params.now ?? Date.now();
    if (!params.rawDeviceToken) {
      throw new DevicePinError(
        'Это устройство не привязано для входа по PIN. Войдите по email и паролю.',
        401,
        'DEVICE_NOT_TRUSTED',
        { shouldClearCookie: true }
      );
    }

    const pinCheck = validatePinFormat(params.pin);
    if (!pinCheck.valid) {
      throw new DevicePinError(pinCheck.error || 'Введите PIN-код из 4–6 цифр.', 400, 'INVALID_PIN');
    }

    const tokenHash = hashDeviceToken(params.rawDeviceToken);
    const rec = this.findByTokenHash(tokenHash);
    if (!rec) {
      throw new DevicePinError(
        'Привязка устройства не найдена или была отозвана. Войдите по email и паролю.',
        401,
        'DEVICE_NOT_TRUSTED',
        { shouldClearCookie: true }
      );
    }

    if (this.isExpired(rec, now)) {
      await this.removeDeviceById(rec.id);
      throw new DevicePinError(
        'Срок действия PIN для этого устройства истёк (30 дней). Войдите по паролю и при желании привяжите устройство заново.',
        401,
        'DEVICE_EXPIRED',
        { shouldClearCookie: true }
      );
    }

    const matches = await bcrypt.compare(pinCheck.pin, rec.pinHash);
    if (!matches) {
      const nextFailed = rec.failedAttempts + 1;
      const remaining = Math.max(0, rec.maxAttempts - nextFailed);

      if (nextFailed >= rec.maxAttempts) {
        await this.removeDeviceById(rec.id);
        throw new DevicePinError(
          'Превышено число неверных попыток ввода PIN (5 из 5). Доверенное устройство автоматически отозвано — войдите по email и паролю.',
          401,
          'DEVICE_PIN_REVOKED',
          { remainingAttempts: 0, shouldClearCookie: true }
        );
      }

      const all = this.loadRecords();
      const updated: StoredTrustedDevice = {
        ...rec,
        failedAttempts: nextFailed,
      };
      const nextAll = all.map((r) => (r.id === rec.id ? updated : r));
      this.persistJsonSync(nextAll);
      try {
        await this.upsertRecordToPg(updated);
      } catch (err: any) {
        console.warn('[DevicePinService] Failed to persist failed attempt in PostgreSQL:', err?.message || err);
      }

      throw new DevicePinError(
        `Неверный PIN-код. Осталось попыток: ${remaining} из ${rec.maxAttempts}.`,
        401,
        'WRONG_PIN',
        { remainingAttempts: remaining }
      );
    }

    // Success: reset failure counter and record lastUsedAt
    const all = this.loadRecords();
    const updated: StoredTrustedDevice = {
      ...rec,
      failedAttempts: 0,
      lastUsedAt: new Date(now).toISOString(),
    };
    const nextAll = all.map((r) => (r.id === rec.id ? updated : r));
    this.persistJsonSync(nextAll);
    try {
      await this.upsertRecordToPg(updated);
    } catch (err: any) {
      console.warn('[DevicePinService] Failed to update trusted device lastUsedAt in PostgreSQL:', err?.message || err);
    }

    return {
      userId: rec.userId,
      deviceId: rec.id,
      deviceName: rec.deviceName,
    };
  }

  private async removeDeviceById(deviceId: string): Promise<void> {
    const all = this.loadRecords();
    const next = all.filter((r) => r.id !== deviceId);
    if (next.length !== all.length) {
      this.persistJsonSync(next);
    }
    try {
      await this.deleteRecordFromPg(deviceId);
    } catch (err: any) {
      console.warn('[DevicePinService] Failed to delete trusted device in PostgreSQL:', err?.message || err);
    }
  }

  /**
   * Revokes a single trusted device with strict ownership enforcement.
   */
  public async revokeDevice(
    userId: string,
    deviceId: string,
    currentDeviceToken?: string
  ): Promise<{ removed: PublicTrustedDeviceInfo; wasCurrentDevice: boolean }> {
    const all = this.loadRecords();
    const idx = all.findIndex((r) => r.id === deviceId && r.userId === userId);
    if (idx < 0) {
      throw new DevicePinError('Доверенное устройство не найдено.', 404, 'DEVICE_NOT_FOUND');
    }

    const target = all[idx];
    const currentHash = currentDeviceToken ? hashDeviceToken(currentDeviceToken) : '';
    const wasCurrentDevice = Boolean(currentHash && timingSafeHexEqual(target.tokenHash, currentHash));

    const next = all.filter((_, i) => i !== idx);
    this.persistJsonSync(next);
    try {
      await this.deleteRecordFromPg(deviceId, userId);
    } catch (err: any) {
      console.warn('[DevicePinService] Failed to revoke trusted device in PostgreSQL:', err?.message || err);
    }

    return {
      removed: sanitizeTrustedDeviceRecord(target, currentHash),
      wasCurrentDevice,
    };
  }

  /**
   * Revokes ALL trusted devices for a user (used on password change, password reset, logout-all, or user action).
   */
  public async revokeAllForUser(userId: string): Promise<number> {
    const all = this.loadRecords();
    const next = all.filter((r) => r.userId !== userId);
    const removedCount = all.length - next.length;
    if (removedCount > 0) {
      this.persistJsonSync(next);
    }
    try {
      await this.deleteAllForUserFromPg(userId);
    } catch (err: any) {
      console.warn('[DevicePinService] Failed to revoke all trusted devices in PostgreSQL:', err?.message || err);
    }
    return removedCount;
  }
}

export const devicePinService = new DevicePinService();
