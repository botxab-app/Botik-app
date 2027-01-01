import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import QRCode from 'qrcode';
import {
  decryptTwoFactorSecret,
  encryptTwoFactorSecret,
  getTwoFactorRecoveryHmacCandidateKeys,
  getTwoFactorRecoveryHmacKey,
} from './cryptoService';
import { isDbConnected, isPostgresConfigured, query } from './db';

export type TwoFactorMethod = 'totp' | 'email' | 'telegram';
export type TwoFactorActionPurpose = 'broker_token' | 'disable_2fa' | 'regenerate_recovery';

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_WINDOW_STEPS = 1; // +/- 30s clock skew tolerance
export const TWO_FACTOR_RECOVERY_CODE_COUNT = 8;
export const TWO_FACTOR_SETUP_TTL_MS = 10 * 60 * 1000; // 10 min
export const TWO_FACTOR_LOGIN_CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 min
export const TWO_FACTOR_ACTION_CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 min
export const TWO_FACTOR_STEP_UP_TOKEN_TTL_MS = 5 * 60 * 1000; // 5 min
export const TWO_FACTOR_MAX_ATTEMPTS = 5;
export const TWO_FACTOR_RESEND_COOLDOWN_MS = 30 * 1000; // 30s
export const TWO_FACTOR_MAX_RESENDS = 3;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // Excludes 0/O/1/I for readability

export interface StoredTwoFactorRecord {
  userId: string;
  enabled: boolean;
  method: TwoFactorMethod;
  totpSecretEnc: string;
  recoveryCodeHashes: string[];
  lastUsedTotpStep: number | null;
  enabledAt: string | null;
  updatedAt: string;
}

export interface PublicTwoFactorStatus {
  enabled: boolean;
  method: TwoFactorMethod | null;
  enabledAt: string | null;
  recoveryCodesRemaining: number;
}

interface PendingSetupChallenge {
  setupToken: string;
  userId: string;
  email: string;
  method: TwoFactorMethod;
  totpSecret?: string;
  otpCode?: string;
  maskedDestination?: string;
  attempts: number;
  createdAt: number;
  expiresAt: number;
  lastSentAt: number;
  resendCount: number;
}

interface PendingLoginChallenge {
  challengeToken: string;
  userId: string;
  email: string;
  method: TwoFactorMethod;
  rememberMe: boolean;
  otpCode?: string;
  maskedDestination: string;
  attempts: number;
  createdAt: number;
  expiresAt: number;
  lastSentAt: number;
  resendCount: number;
}

interface PendingActionChallenge {
  challengeId: string;
  userId: string;
  purpose: TwoFactorActionPurpose;
  method: TwoFactorMethod;
  otpCode?: string;
  maskedDestination: string;
  attempts: number;
  createdAt: number;
  expiresAt: number;
  lastSentAt: number;
  resendCount: number;
}

interface IssuedStepUpToken {
  token: string;
  userId: string;
  purpose: TwoFactorActionPurpose;
  expiresAt: number;
}

export class TwoFactorError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly remainingAttempts?: number;
  public readonly cooldownSeconds?: number;

  constructor(
    message: string,
    status = 400,
    code = 'TWO_FACTOR_ERROR',
    extras?: { remainingAttempts?: number; cooldownSeconds?: number }
  ) {
    super(message);
    this.name = 'TwoFactorError';
    this.status = status;
    this.code = code;
    this.remainingAttempts = extras?.remainingAttempts;
    this.cooldownSeconds = extras?.cooldownSeconds;
  }
}

// ================= PURE RFC 6238 TOTP & RECOVERY HELPERS =================

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';

  for (let i = 0; i < buffer.length; i += 1) {
    value = (value << 8) | buffer[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(raw: string): Buffer {
  const cleaned = String(raw || '')
    .toUpperCase()
    .replace(/[\s=-]+/g, '');
  if (!cleaned) return Buffer.alloc(0);

  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (let i = 0; i < cleaned.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx === -1) {
      throw new Error(`Invalid Base32 character: ${cleaned[i]}`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(byteLength = 20): string {
  return base32Encode(crypto.randomBytes(Math.max(16, byteLength)));
}

export function generateHotpCode(secretBase32: string, counter: number, digits = TOTP_DIGITS): string {
  const key = base32Decode(secretBase32);
  if (key.length === 0) {
    throw new Error('Empty TOTP secret');
  }

  const counterBuf = Buffer.alloc(8);
  const bigCounter = BigInt(Math.max(0, Math.floor(counter)));
  counterBuf.writeBigUInt64BE(bigCounter, 0);

  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const mod = 10 ** digits;
  return String(binary % mod).padStart(digits, '0');
}

export function getTotpTimeStep(timestampMs: number = Date.now(), periodSeconds = TOTP_PERIOD_SECONDS): number {
  return Math.floor(timestampMs / 1000 / periodSeconds);
}

export function generateTotpCode(
  secretBase32: string,
  timestampMs: number = Date.now(),
  periodSeconds = TOTP_PERIOD_SECONDS,
  digits = TOTP_DIGITS
): string {
  return generateHotpCode(secretBase32, getTotpTimeStep(timestampMs, periodSeconds), digits);
}

export function normalizeOtpInput(code: unknown): string {
  if (typeof code !== 'string') return '';
  return code.replace(/[\s-]+/g, '').trim();
}

export function normalizeRecoveryCodeInput(code: unknown): string {
  if (typeof code !== 'string') return '';
  return code
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .trim();
}

export function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies a 6-digit TOTP code with +/- window tolerance and replay protection (matchedStep > lastUsedStep).
 */
export function verifyTotpCode(
  secretBase32: string,
  rawCode: string,
  options?: {
    timestampMs?: number;
    window?: number;
    periodSeconds?: number;
    digits?: number;
    lastUsedStep?: number | null;
  }
): { valid: boolean; matchedStep?: number; replayed?: boolean } {
  const cleanCode = normalizeOtpInput(rawCode);
  const digits = options?.digits ?? TOTP_DIGITS;
  if (!/^\d+$/.test(cleanCode) || cleanCode.length !== digits) {
    return { valid: false };
  }

  const periodSeconds = options?.periodSeconds ?? TOTP_PERIOD_SECONDS;
  const windowSteps = options?.window ?? TOTP_WINDOW_STEPS;
  const currentStep = getTotpTimeStep(options?.timestampMs ?? Date.now(), periodSeconds);

  for (let delta = -windowSteps; delta <= windowSteps; delta += 1) {
    const step = currentStep + delta;
    if (step < 0) continue;
    const expected = generateHotpCode(secretBase32, step, digits);
    if (timingSafeEqualString(cleanCode, expected)) {
      if (typeof options?.lastUsedStep === 'number' && step <= options.lastUsedStep) {
        return { valid: false, matchedStep: step, replayed: true };
      }
      return { valid: true, matchedStep: step };
    }
  }
  return { valid: false };
}

export function buildOtpAuthUri(params: {
  issuer?: string;
  accountName: string;
  secret: string;
}): string {
  const issuer = (params.issuer || 'BOTIK').trim();
  const account = params.accountName.trim();
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const queryParams = new URLSearchParams({
    secret: params.secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${queryParams.toString()}`;
}

export function generateRecoveryCodes(count = TWO_FACTOR_RECOVERY_CODE_COUNT): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i += 1) {
    let raw = '';
    for (let c = 0; c < 8; c += 1) {
      raw += RECOVERY_ALPHABET[crypto.randomInt(0, RECOVERY_ALPHABET.length)];
    }
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4)}`);
  }
  return codes;
}

export function hashRecoveryCode(rawCode: string): string {
  const normalized = normalizeRecoveryCodeInput(rawCode);
  const salt = crypto.randomBytes(16).toString('hex');
  const key = getTwoFactorRecoveryHmacKey();
  const digest = crypto.createHmac('sha256', key).update(`${salt}:${normalized}`, 'utf8').digest('hex');
  return `rc1:${salt}:${digest}`;
}

export function verifyRecoveryCodeAgainstHash(rawCode: string, storedHash: string): boolean {
  const normalized = normalizeRecoveryCodeInput(rawCode);
  if (normalized.length < 6) return false;
  if (!storedHash || !storedHash.startsWith('rc1:')) return false;

  const parts = storedHash.split(':');
  if (parts.length !== 3) return false;
  const [, salt, expectedDigest] = parts;
  if (!salt || !expectedDigest) return false;

  const candidateKeys = getTwoFactorRecoveryHmacCandidateKeys();
  for (const key of candidateKeys) {
    const computed = crypto.createHmac('sha256', key).update(`${salt}:${normalized}`, 'utf8').digest('hex');
    if (timingSafeEqualString(computed, expectedDigest)) {
      return true;
    }
  }
  return false;
}

export function generateNumericOtpCode(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

export function maskEmailFor2FA(email: string): string {
  const clean = String(email || '').trim().toLowerCase();
  const atIdx = clean.indexOf('@');
  if (atIdx <= 0) return 'email';
  const local = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx + 1);
  if (local.length <= 2) {
    return `${local[0]}***@${domain}`;
  }
  return `${local.slice(0, 2)}***@${domain}`;
}

export function maskTelegramFor2FA(username?: string): string {
  const clean = String(username || '').trim();
  if (!clean) return 'Telegram';
  const normalized = clean.startsWith('@') ? clean : `@${clean}`;
  if (normalized.length <= 4) return normalized;
  return `${normalized.slice(0, 3)}***${normalized.slice(-1)}`;
}

export function getTwoFactorMethodLabel(method: TwoFactorMethod | null | undefined): string {
  if (method === 'totp') return 'Приложение-аутентификатор (TOTP)';
  if (method === 'email') return 'Email OTP';
  if (method === 'telegram') return 'Telegram OTP';
  return '2FA';
}

export function isValidTwoFactorMethod(raw: unknown): raw is TwoFactorMethod {
  return raw === 'totp' || raw === 'email' || raw === 'telegram';
}

export function isValidActionPurpose(raw: unknown): raw is TwoFactorActionPurpose {
  return raw === 'broker_token' || raw === 'disable_2fa' || raw === 'regenerate_recovery';
}

// ================= TWO FACTOR SERVICE =================

export interface TwoFactorServiceOptions {
  filePath?: string;
  disablePostgres?: boolean;
  issuer?: string;
}

export class TwoFactorService {
  private readonly filePath: string;
  private readonly disablePostgres: boolean;
  private readonly issuer: string;

  private recordsByUser = new Map<string, StoredTwoFactorRecord>();
  private loadedFromDisk = false;

  private setupChallenges = new Map<string, PendingSetupChallenge>();
  private loginChallenges = new Map<string, PendingLoginChallenge>();
  private actionChallenges = new Map<string, PendingActionChallenge>();
  private stepUpTokens = new Map<string, IssuedStepUpToken>();
  private cleanupTimer?: NodeJS.Timeout;

  constructor(options: TwoFactorServiceOptions = {}) {
    this.filePath = options.filePath || path.join(process.cwd(), 'state', 'two_factor.json');
    this.disablePostgres = Boolean(options.disablePostgres);
    this.issuer = options.issuer || 'BOTIK';

    this.cleanupTimer = setInterval(() => this.pruneExpired(), 60_000);
    if (typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref();
    }
  }

  public destroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }

  private pruneExpired(now: number = Date.now()): void {
    for (const [k, v] of this.setupChallenges.entries()) {
      if (now > v.expiresAt) this.setupChallenges.delete(k);
    }
    for (const [k, v] of this.loginChallenges.entries()) {
      if (now > v.expiresAt) this.loginChallenges.delete(k);
    }
    for (const [k, v] of this.actionChallenges.entries()) {
      if (now > v.expiresAt) this.actionChallenges.delete(k);
    }
    for (const [k, v] of this.stepUpTokens.entries()) {
      if (now > v.expiresAt) this.stepUpTokens.delete(k);
    }
  }

  private ensureLoaded(): void {
    if (this.loadedFromDisk) return;
    this.loadedFromDisk = true;
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item.userId === 'string' && isValidTwoFactorMethod(item.method)) {
            this.recordsByUser.set(item.userId, {
              userId: item.userId,
              enabled: Boolean(item.enabled),
              method: item.method,
              totpSecretEnc: typeof item.totpSecretEnc === 'string' ? item.totpSecretEnc : '',
              recoveryCodeHashes: Array.isArray(item.recoveryCodeHashes)
                ? item.recoveryCodeHashes.filter((h: any) => typeof h === 'string')
                : [],
              lastUsedTotpStep: typeof item.lastUsedTotpStep === 'number' ? item.lastUsedTotpStep : null,
              enabledAt: typeof item.enabledAt === 'string' ? item.enabledAt : null,
              updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : new Date().toISOString(),
            });
          }
        }
      }
    } catch (err: any) {
      console.warn('[TwoFactorService] Failed to load JSON store:', err?.message || err);
    }
  }

  private persistJsonSync(): void {
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      const list = Array.from(this.recordsByUser.values());
      const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(list, null, 2), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tmpPath, this.filePath);
      try {
        fs.chmodSync(this.filePath, 0o600);
      } catch (_) {}
    } catch (err: any) {
      console.error('[TwoFactorService] Failed to persist JSON store:', err?.message || err);
    }
  }

  private async upsertPg(record: StoredTwoFactorRecord): Promise<void> {
    if (this.disablePostgres || !isPostgresConfigured() || !isDbConnected()) return;
    try {
      await query(
        `INSERT INTO user_two_factor (
          user_id, enabled, method, totp_secret_enc, recovery_code_hashes, last_used_totp_step, enabled_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
        ON CONFLICT (user_id) DO UPDATE SET
          enabled = EXCLUDED.enabled,
          method = EXCLUDED.method,
          totp_secret_enc = EXCLUDED.totp_secret_enc,
          recovery_code_hashes = EXCLUDED.recovery_code_hashes,
          last_used_totp_step = EXCLUDED.last_used_totp_step,
          enabled_at = EXCLUDED.enabled_at,
          updated_at = EXCLUDED.updated_at`,
        [
          record.userId,
          record.enabled,
          record.method,
          record.totpSecretEnc,
          JSON.stringify(record.recoveryCodeHashes),
          record.lastUsedTotpStep,
          record.enabledAt,
          record.updatedAt,
        ]
      );
    } catch (err: any) {
      console.error('[TwoFactorService] Failed to upsert PostgreSQL record:', err?.message || err);
    }
  }

  private async deletePg(userId: string): Promise<void> {
    if (this.disablePostgres || !isPostgresConfigured() || !isDbConnected()) return;
    try {
      await query(`DELETE FROM user_two_factor WHERE user_id = $1`, [userId]);
    } catch (err: any) {
      console.error('[TwoFactorService] Failed to delete PostgreSQL record:', err?.message || err);
    }
  }

  public async initializeFromPostgres(): Promise<void> {
    this.ensureLoaded();
    if (this.disablePostgres || !isPostgresConfigured() || !isDbConnected()) return;

    try {
      const res = await query(
        `SELECT user_id, enabled, method, totp_secret_enc, recovery_code_hashes, last_used_totp_step, enabled_at, updated_at
         FROM user_two_factor`
      );
      const pgUserIds = new Set<string>();
      for (const row of res.rows) {
        if (!row?.user_id || !isValidTwoFactorMethod(row.method)) continue;
        pgUserIds.add(row.user_id);
        this.recordsByUser.set(row.user_id, {
          userId: row.user_id,
          enabled: Boolean(row.enabled),
          method: row.method,
          totpSecretEnc: typeof row.totp_secret_enc === 'string' ? row.totp_secret_enc : '',
          recoveryCodeHashes: Array.isArray(row.recovery_code_hashes) ? row.recovery_code_hashes : [],
          lastUsedTotpStep:
            row.last_used_totp_step !== null && row.last_used_totp_step !== undefined
              ? Number(row.last_used_totp_step)
              : null,
          enabledAt: row.enabled_at ? new Date(row.enabled_at).toISOString() : null,
          updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : new Date().toISOString(),
        });
      }

      // Migrate any JSON-only records into PostgreSQL
      for (const [uid, rec] of this.recordsByUser.entries()) {
        if (!pgUserIds.has(uid)) {
          await this.upsertPg(rec);
        }
      }
      this.persistJsonSync();
      console.log(`[TwoFactorService] Loaded ${this.recordsByUser.size} 2FA records from PostgreSQL.`);
    } catch (err: any) {
      console.warn('[TwoFactorService] PostgreSQL bootstrap warning:', err?.message || err);
    }
  }

  public getRecord(userId: string): StoredTwoFactorRecord | null {
    this.ensureLoaded();
    return this.recordsByUser.get(userId) || null;
  }

  public isEnabled(userId: string): boolean {
    const rec = this.getRecord(userId);
    return Boolean(rec && rec.enabled);
  }

  public getEnabledMethod(userId: string): TwoFactorMethod | null {
    const rec = this.getRecord(userId);
    return rec && rec.enabled ? rec.method : null;
  }

  public getStatus(userId: string): PublicTwoFactorStatus {
    const rec = this.getRecord(userId);
    if (!rec || !rec.enabled) {
      return {
        enabled: false,
        method: null,
        enabledAt: null,
        recoveryCodesRemaining: 0,
      };
    }
    return {
      enabled: true,
      method: rec.method,
      enabledAt: rec.enabledAt,
      recoveryCodesRemaining: rec.recoveryCodeHashes.length,
    };
  }

  // ---------------- SETUP FLOW ----------------

  public async beginSetup(params: {
    userId: string;
    email: string;
    method: TwoFactorMethod;
    hasTelegram: boolean;
    telegramUsername?: string;
    now?: number;
  }): Promise<{
    setupToken: string;
    method: TwoFactorMethod;
    manualSecret?: string;
    otpauthUri?: string;
    qrDataUrl?: string;
    otpCodeToSend?: string;
    maskedDestination?: string;
    expiresInSeconds: number;
  }> {
    this.ensureLoaded();
    const now = params.now ?? Date.now();
    this.pruneExpired(now);

    if (!isValidTwoFactorMethod(params.method)) {
      throw new TwoFactorError('Неподдерживаемый метод 2FA. Доступны: TOTP, Email или Telegram.', 400, 'INVALID_METHOD');
    }

    if (params.method === 'telegram' && !params.hasTelegram) {
      throw new TwoFactorError(
        'Для подключения Telegram OTP сначала привяжите Telegram в разделе «Личный кабинет → Уведомления».',
        400,
        'TELEGRAM_NOT_LINKED'
      );
    }

    // Clear any previous pending setup for this user
    for (const [tok, ch] of this.setupChallenges.entries()) {
      if (ch.userId === params.userId) {
        this.setupChallenges.delete(tok);
      }
    }

    const setupToken = crypto.randomBytes(24).toString('hex');
    const expiresAt = now + TWO_FACTOR_SETUP_TTL_MS;
    const expiresInSeconds = Math.floor(TWO_FACTOR_SETUP_TTL_MS / 1000);

    if (params.method === 'totp') {
      const secret = generateTotpSecret(20);
      const otpauthUri = buildOtpAuthUri({
        issuer: this.issuer,
        accountName: params.email,
        secret,
      });
      const qrDataUrl = await QRCode.toDataURL(otpauthUri, {
        width: 220,
        margin: 2,
        errorCorrectionLevel: 'M',
        color: {
          dark: '#0f172a',
          light: '#ffffff',
        },
      });

      this.setupChallenges.set(setupToken, {
        setupToken,
        userId: params.userId,
        email: params.email,
        method: 'totp',
        totpSecret: secret,
        attempts: 0,
        createdAt: now,
        expiresAt,
        lastSentAt: now,
        resendCount: 0,
      });

      return {
        setupToken,
        method: 'totp',
        manualSecret: secret,
        otpauthUri,
        qrDataUrl,
        expiresInSeconds,
      };
    }

    const otpCode = generateNumericOtpCode();
    const maskedDestination =
      params.method === 'email' ? maskEmailFor2FA(params.email) : maskTelegramFor2FA(params.telegramUsername);

    this.setupChallenges.set(setupToken, {
      setupToken,
      userId: params.userId,
      email: params.email,
      method: params.method,
      otpCode,
      maskedDestination,
      attempts: 0,
      createdAt: now,
      expiresAt,
      lastSentAt: now,
      resendCount: 0,
    });

    return {
      setupToken,
      method: params.method,
      otpCodeToSend: otpCode,
      maskedDestination,
      expiresInSeconds,
    };
  }

  public resendSetupCode(params: {
    userId: string;
    setupToken: string;
    now?: number;
  }): { method: 'email' | 'telegram'; otpCodeToSend: string; maskedDestination: string; cooldownSeconds: number } {
    const now = params.now ?? Date.now();
    this.pruneExpired(now);
    const ch = this.setupChallenges.get(params.setupToken);
    if (!ch || ch.userId !== params.userId || now > ch.expiresAt) {
      throw new TwoFactorError('Сессия настройки 2FA истекла. Начните подключение заново.', 400, 'SETUP_EXPIRED');
    }
    if (ch.method === 'totp') {
      throw new TwoFactorError('Для приложения-аутентификатора повторная отправка кода не требуется.', 400, 'INVALID_METHOD');
    }
    if (ch.resendCount >= TWO_FACTOR_MAX_RESENDS) {
      throw new TwoFactorError('Превышен лимит повторной отправки кода. Начните настройку заново.', 429, 'RESEND_LIMIT');
    }
    const elapsed = now - ch.lastSentAt;
    if (elapsed < TWO_FACTOR_RESEND_COOLDOWN_MS) {
      const waitSec = Math.ceil((TWO_FACTOR_RESEND_COOLDOWN_MS - elapsed) / 1000);
      throw new TwoFactorError(`Повторная отправка доступна через ${waitSec} сек.`, 429, 'RESEND_COOLDOWN', {
        cooldownSeconds: waitSec,
      });
    }

    const freshCode = generateNumericOtpCode();
    ch.otpCode = freshCode;
    ch.lastSentAt = now;
    ch.resendCount += 1;

    return {
      method: ch.method,
      otpCodeToSend: freshCode,
      maskedDestination: ch.maskedDestination || '',
      cooldownSeconds: Math.floor(TWO_FACTOR_RESEND_COOLDOWN_MS / 1000),
    };
  }

  public async confirmSetup(params: {
    userId: string;
    setupToken: string;
    code: string;
    now?: number;
  }): Promise<{ status: PublicTwoFactorStatus; recoveryCodes: string[] }> {
    this.ensureLoaded();
    const now = params.now ?? Date.now();
    this.pruneExpired(now);

    const ch = this.setupChallenges.get(params.setupToken);
    if (!ch || ch.userId !== params.userId || now > ch.expiresAt) {
      this.setupChallenges.delete(params.setupToken);
      throw new TwoFactorError('Сессия настройки 2FA истекла. Начните подключение заново.', 400, 'SETUP_EXPIRED');
    }

    ch.attempts += 1;
    if (ch.attempts > TWO_FACTOR_MAX_ATTEMPTS) {
      this.setupChallenges.delete(params.setupToken);
      throw new TwoFactorError('Превышено количество попыток ввода кода. Начните настройку заново.', 429, 'TOO_MANY_ATTEMPTS');
    }

    let lastUsedTotpStep: number | null = null;
    if (ch.method === 'totp') {
      const check = verifyTotpCode(ch.totpSecret || '', params.code, { timestampMs: now });
      if (!check.valid) {
        const remaining = Math.max(0, TWO_FACTOR_MAX_ATTEMPTS - ch.attempts);
        if (remaining === 0) this.setupChallenges.delete(params.setupToken);
        throw new TwoFactorError('Неверный 6-значный код из приложения-аутентификатора.', 400, 'INVALID_CODE', {
          remainingAttempts: remaining,
        });
      }
      lastUsedTotpStep = check.matchedStep ?? null;
    } else {
      const cleanInput = normalizeOtpInput(params.code);
      if (!ch.otpCode || !timingSafeEqualString(cleanInput, ch.otpCode)) {
        const remaining = Math.max(0, TWO_FACTOR_MAX_ATTEMPTS - ch.attempts);
        if (remaining === 0) this.setupChallenges.delete(params.setupToken);
        throw new TwoFactorError('Неверный 6-значный код подтверждения.', 400, 'INVALID_CODE', {
          remainingAttempts: remaining,
        });
      }
    }

    // Consume setup challenge and persist active 2FA record
    this.setupChallenges.delete(params.setupToken);

    const recoveryCodes = generateRecoveryCodes(TWO_FACTOR_RECOVERY_CODE_COUNT);
    const recoveryCodeHashes = recoveryCodes.map((c) => hashRecoveryCode(c));
    const isoNow = new Date(now).toISOString();

    const record: StoredTwoFactorRecord = {
      userId: params.userId,
      enabled: true,
      method: ch.method,
      totpSecretEnc: ch.method === 'totp' && ch.totpSecret ? encryptTwoFactorSecret(ch.totpSecret) : '',
      recoveryCodeHashes,
      lastUsedTotpStep,
      enabledAt: isoNow,
      updatedAt: isoNow,
    };

    this.recordsByUser.set(params.userId, record);
    this.persistJsonSync();
    await this.upsertPg(record);

    return {
      status: this.getStatus(params.userId),
      recoveryCodes,
    };
  }

  // ---------------- INTERNAL CODE VERIFIER ----------------

  private async verifyPrimaryOrRecoveryCode(params: {
    userId: string;
    code: string;
    expectedOtpCode?: string;
    now?: number;
    allowRecoveryCode?: boolean;
  }): Promise<{ valid: boolean; usedRecoveryCode: boolean; replayed?: boolean }> {
    const now = params.now ?? Date.now();
    const record = this.getRecord(params.userId);
    if (!record || !record.enabled) {
      throw new TwoFactorError('Двухфакторная аутентификация не активирована.', 400, 'TWO_FACTOR_NOT_ENABLED');
    }

    // 1. Check primary factor
    if (record.method === 'totp') {
      const secret = decryptTwoFactorSecret(record.totpSecretEnc);
      if (secret) {
        const res = verifyTotpCode(secret, params.code, {
          timestampMs: now,
          lastUsedStep: record.lastUsedTotpStep,
        });
        if (res.replayed) {
          return { valid: false, usedRecoveryCode: false, replayed: true };
        }
        if (res.valid) {
          record.lastUsedTotpStep = res.matchedStep ?? record.lastUsedTotpStep;
          record.updatedAt = new Date(now).toISOString();
          this.recordsByUser.set(params.userId, record);
          this.persistJsonSync();
          await this.upsertPg(record);
          return { valid: true, usedRecoveryCode: false };
        }
      }
    } else if (params.expectedOtpCode) {
      const cleanInput = normalizeOtpInput(params.code);
      if (cleanInput.length === 6 && timingSafeEqualString(cleanInput, params.expectedOtpCode)) {
        return { valid: true, usedRecoveryCode: false };
      }
    }

    // 2. Fallback: single-use recovery code
    if (params.allowRecoveryCode !== false && record.recoveryCodeHashes.length > 0) {
      const matchIdx = record.recoveryCodeHashes.findIndex((h) => verifyRecoveryCodeAgainstHash(params.code, h));
      if (matchIdx !== -1) {
        record.recoveryCodeHashes.splice(matchIdx, 1);
        record.updatedAt = new Date(now).toISOString();
        this.recordsByUser.set(params.userId, record);
        this.persistJsonSync();
        await this.upsertPg(record);
        return { valid: true, usedRecoveryCode: true };
      }
    }

    return { valid: false, usedRecoveryCode: false };
  }

  // ---------------- LOGIN CHALLENGE FLOW ----------------

  public beginLoginChallenge(params: {
    userId: string;
    email: string;
    rememberMe: boolean;
    hasTelegram: boolean;
    telegramUsername?: string;
    now?: number;
  }): {
    challengeToken: string;
    method: TwoFactorMethod;
    maskedDestination: string;
    otpCodeToSend?: string;
    expiresInSeconds: number;
  } {
    this.ensureLoaded();
    const now = params.now ?? Date.now();
    this.pruneExpired(now);

    const record = this.getRecord(params.userId);
    if (!record || !record.enabled) {
      throw new TwoFactorError('2FA не включена для этого пользователя.', 400, 'TWO_FACTOR_NOT_ENABLED');
    }

    const challengeToken = crypto.randomBytes(24).toString('hex');
    const expiresAt = now + TWO_FACTOR_LOGIN_CHALLENGE_TTL_MS;
    const expiresInSeconds = Math.floor(TWO_FACTOR_LOGIN_CHALLENGE_TTL_MS / 1000);

    // If telegram was somehow unbound externally, fail safely to email only if needed? No — telegram unbind is blocked when telegram 2FA is active.
    const method = record.method;
    let otpCode: string | undefined;
    let maskedDestination = 'Приложение-аутентификатор';

    if (method === 'email') {
      otpCode = generateNumericOtpCode();
      maskedDestination = maskEmailFor2FA(params.email);
    } else if (method === 'telegram') {
      otpCode = generateNumericOtpCode();
      maskedDestination = maskTelegramFor2FA(params.telegramUsername);
    }

    this.loginChallenges.set(challengeToken, {
      challengeToken,
      userId: params.userId,
      email: params.email,
      method,
      rememberMe: params.rememberMe,
      otpCode,
      maskedDestination,
      attempts: 0,
      createdAt: now,
      expiresAt,
      lastSentAt: now,
      resendCount: 0,
    });

    return {
      challengeToken,
      method,
      maskedDestination,
      otpCodeToSend: otpCode,
      expiresInSeconds,
    };
  }

  public resendLoginChallenge(params: {
    challengeToken: string;
    now?: number;
  }): {
    userId: string;
    email: string;
    method: 'email' | 'telegram';
    otpCodeToSend: string;
    maskedDestination: string;
    cooldownSeconds: number;
  } {
    const now = params.now ?? Date.now();
    this.pruneExpired(now);

    const ch = this.loginChallenges.get(params.challengeToken);
    if (!ch || now > ch.expiresAt) {
      this.loginChallenges.delete(params.challengeToken);
      throw new TwoFactorError('Сессия входа истекла. Введите email и пароль повторно.', 401, 'CHALLENGE_EXPIRED');
    }
    if (ch.method === 'totp') {
      throw new TwoFactorError('Код генерируется в вашем приложении-аутентификаторе автоматически.', 400, 'INVALID_METHOD');
    }
    if (ch.resendCount >= TWO_FACTOR_MAX_RESENDS) {
      throw new TwoFactorError('Превышен лимит повторной отправки кода. Выполните вход заново.', 429, 'RESEND_LIMIT');
    }
    const elapsed = now - ch.lastSentAt;
    if (elapsed < TWO_FACTOR_RESEND_COOLDOWN_MS) {
      const waitSec = Math.ceil((TWO_FACTOR_RESEND_COOLDOWN_MS - elapsed) / 1000);
      throw new TwoFactorError(`Повторная отправка доступна через ${waitSec} сек.`, 429, 'RESEND_COOLDOWN', {
        cooldownSeconds: waitSec,
      });
    }

    const freshCode = generateNumericOtpCode();
    ch.otpCode = freshCode;
    ch.lastSentAt = now;
    ch.resendCount += 1;

    return {
      userId: ch.userId,
      email: ch.email,
      method: ch.method,
      otpCodeToSend: freshCode,
      maskedDestination: ch.maskedDestination,
      cooldownSeconds: Math.floor(TWO_FACTOR_RESEND_COOLDOWN_MS / 1000),
    };
  }

  public async verifyLoginChallenge(params: {
    challengeToken: string;
    code: string;
    now?: number;
  }): Promise<{
    userId: string;
    rememberMe: boolean;
    method: TwoFactorMethod;
    usedRecoveryCode: boolean;
    recoveryCodesRemaining: number;
  }> {
    this.ensureLoaded();
    const now = params.now ?? Date.now();
    this.pruneExpired(now);

    const ch = this.loginChallenges.get(params.challengeToken);
    if (!ch || now > ch.expiresAt) {
      this.loginChallenges.delete(params.challengeToken);
      throw new TwoFactorError('Сессия подтверждения входа истекла. Введите email и пароль повторно.', 401, 'CHALLENGE_EXPIRED');
    }

    ch.attempts += 1;
    if (ch.attempts > TWO_FACTOR_MAX_ATTEMPTS) {
      this.loginChallenges.delete(params.challengeToken);
      throw new TwoFactorError('Превышено число попыток ввода кода 2FA. Войдите заново.', 429, 'TOO_MANY_ATTEMPTS');
    }

    const check = await this.verifyPrimaryOrRecoveryCode({
      userId: ch.userId,
      code: params.code,
      expectedOtpCode: ch.otpCode,
      now,
      allowRecoveryCode: true,
    });

    if (check.replayed) {
      const remaining = Math.max(0, TWO_FACTOR_MAX_ATTEMPTS - ch.attempts);
      if (remaining === 0) this.loginChallenges.delete(params.challengeToken);
      throw new TwoFactorError('Этот код уже был использован. Дождитесь нового 6-значного кода в приложении.', 401, 'CODE_REPLAYED', {
        remainingAttempts: remaining,
      });
    }

    if (!check.valid) {
      const remaining = Math.max(0, TWO_FACTOR_MAX_ATTEMPTS - ch.attempts);
      if (remaining === 0) this.loginChallenges.delete(params.challengeToken);
      throw new TwoFactorError(
        remaining > 0
          ? `Неверный код подтверждения. Осталось попыток: ${remaining}.`
          : 'Превышено число попыток ввода кода 2FA. Выполните вход заново.',
        401,
        remaining > 0 ? 'INVALID_CODE' : 'TOO_MANY_ATTEMPTS',
        { remainingAttempts: remaining }
      );
    }

    this.loginChallenges.delete(params.challengeToken);
    const status = this.getStatus(ch.userId);
    return {
      userId: ch.userId,
      rememberMe: ch.rememberMe,
      method: ch.method,
      usedRecoveryCode: check.usedRecoveryCode,
      recoveryCodesRemaining: status.recoveryCodesRemaining,
    };
  }

  // ---------------- STEP-UP / ACTION CHALLENGE FLOW ----------------

  public beginActionChallenge(params: {
    userId: string;
    email: string;
    purpose: TwoFactorActionPurpose;
    telegramUsername?: string;
    now?: number;
  }): {
    challengeId: string;
    method: TwoFactorMethod;
    purpose: TwoFactorActionPurpose;
    maskedDestination: string;
    otpCodeToSend?: string;
    expiresInSeconds: number;
  } {
    this.ensureLoaded();
    const now = params.now ?? Date.now();
    this.pruneExpired(now);

    if (!isValidActionPurpose(params.purpose)) {
      throw new TwoFactorError('Неизвестный тип операции подтверждения 2FA.', 400, 'INVALID_PURPOSE');
    }

    const record = this.getRecord(params.userId);
    if (!record || !record.enabled) {
      throw new TwoFactorError('2FA не подключена для вашего аккаунта.', 400, 'TWO_FACTOR_NOT_ENABLED');
    }

    // Check cooldown if user already requested an OTP for the same purpose very recently
    for (const [id, existing] of this.actionChallenges.entries()) {
      if (existing.userId === params.userId && existing.purpose === params.purpose) {
        if (record.method !== 'totp') {
          const elapsed = now - existing.lastSentAt;
          if (elapsed < TWO_FACTOR_RESEND_COOLDOWN_MS) {
            const waitSec = Math.ceil((TWO_FACTOR_RESEND_COOLDOWN_MS - elapsed) / 1000);
            throw new TwoFactorError(`Повторная отправка кода доступна через ${waitSec} сек.`, 429, 'RESEND_COOLDOWN', {
              cooldownSeconds: waitSec,
            });
          }
        }
        this.actionChallenges.delete(id);
      }
    }

    const challengeId = crypto.randomBytes(20).toString('hex');
    const expiresAt = now + TWO_FACTOR_ACTION_CHALLENGE_TTL_MS;
    const expiresInSeconds = Math.floor(TWO_FACTOR_ACTION_CHALLENGE_TTL_MS / 1000);

    let otpCode: string | undefined;
    let maskedDestination = 'Приложение-аутентификатор';
    if (record.method === 'email') {
      otpCode = generateNumericOtpCode();
      maskedDestination = maskEmailFor2FA(params.email);
    } else if (record.method === 'telegram') {
      otpCode = generateNumericOtpCode();
      maskedDestination = maskTelegramFor2FA(params.telegramUsername);
    }

    this.actionChallenges.set(challengeId, {
      challengeId,
      userId: params.userId,
      purpose: params.purpose,
      method: record.method,
      otpCode,
      maskedDestination,
      attempts: 0,
      createdAt: now,
      expiresAt,
      lastSentAt: now,
      resendCount: 0,
    });

    return {
      challengeId,
      method: record.method,
      purpose: params.purpose,
      maskedDestination,
      otpCodeToSend: otpCode,
      expiresInSeconds,
    };
  }

  public async verifyActionCode(params: {
    userId: string;
    purpose: TwoFactorActionPurpose;
    code: string;
    challengeId?: string;
    issueStepUpToken?: boolean;
    now?: number;
  }): Promise<{
    verified: boolean;
    usedRecoveryCode: boolean;
    stepUpToken?: string;
    expiresInSeconds?: number;
  }> {
    this.ensureLoaded();
    const now = params.now ?? Date.now();
    this.pruneExpired(now);

    const record = this.getRecord(params.userId);
    if (!record || !record.enabled) {
      throw new TwoFactorError('2FA не активирована.', 400, 'TWO_FACTOR_NOT_ENABLED');
    }

    let expectedOtpCode: string | undefined;
    let activeChallenge: PendingActionChallenge | undefined;

    if (record.method !== 'totp') {
      // For email/telegram OTP, locate challenge (by explicit challengeId or latest active challenge for user+purpose)
      if (params.challengeId) {
        activeChallenge = this.actionChallenges.get(params.challengeId);
      } else {
        for (const ch of this.actionChallenges.values()) {
          if (ch.userId === params.userId && ch.purpose === params.purpose && now <= ch.expiresAt) {
            activeChallenge = ch;
            break;
          }
        }
      }

      if (activeChallenge) {
        if (activeChallenge.userId !== params.userId || activeChallenge.purpose !== params.purpose || now > activeChallenge.expiresAt) {
          this.actionChallenges.delete(activeChallenge.challengeId);
          activeChallenge = undefined;
        } else {
          activeChallenge.attempts += 1;
          if (activeChallenge.attempts > TWO_FACTOR_MAX_ATTEMPTS) {
            this.actionChallenges.delete(activeChallenge.challengeId);
            throw new TwoFactorError('Превышено число попыток ввода кода. Запросите новый код.', 429, 'TOO_MANY_ATTEMPTS');
          }
          expectedOtpCode = activeChallenge.otpCode;
        }
      }
    }

    const check = await this.verifyPrimaryOrRecoveryCode({
      userId: params.userId,
      code: params.code,
      expectedOtpCode,
      now,
      allowRecoveryCode: true,
    });

    if (check.replayed) {
      throw new TwoFactorError('Этот код уже был использован. Дождитесь следующего кода в приложении.', 403, 'CODE_REPLAYED');
    }

    if (!check.valid) {
      if (record.method !== 'totp' && !activeChallenge) {
        throw new TwoFactorError('Сначала запросите одноразовый код подтверждения (или введите резервный код).', 403, 'CHALLENGE_REQUIRED');
      }
      const remaining = activeChallenge ? Math.max(0, TWO_FACTOR_MAX_ATTEMPTS - activeChallenge.attempts) : undefined;
      if (activeChallenge && remaining === 0) {
        this.actionChallenges.delete(activeChallenge.challengeId);
      }
      throw new TwoFactorError(
        remaining !== undefined && remaining > 0
          ? `Неверный код подтверждения 2FA. Осталось попыток: ${remaining}.`
          : 'Неверный код подтверждения 2FA.',
        403,
        'TWO_FACTOR_INVALID',
        { remainingAttempts: remaining }
      );
    }

    if (activeChallenge) {
      this.actionChallenges.delete(activeChallenge.challengeId);
    }

    if (params.issueStepUpToken) {
      const token = crypto.randomBytes(24).toString('hex');
      const expiresAt = now + TWO_FACTOR_STEP_UP_TOKEN_TTL_MS;
      this.stepUpTokens.set(token, {
        token,
        userId: params.userId,
        purpose: params.purpose,
        expiresAt,
      });
      return {
        verified: true,
        usedRecoveryCode: check.usedRecoveryCode,
        stepUpToken: token,
        expiresInSeconds: Math.floor(TWO_FACTOR_STEP_UP_TOKEN_TTL_MS / 1000),
      };
    }

    return {
      verified: true,
      usedRecoveryCode: check.usedRecoveryCode,
    };
  }

  public validateStepUpToken(params: {
    userId: string;
    purpose: TwoFactorActionPurpose;
    stepUpToken: string;
    consume?: boolean;
    now?: number;
  }): boolean {
    const now = params.now ?? Date.now();
    this.pruneExpired(now);
    const clean = String(params.stepUpToken || '').trim();
    if (!clean) return false;
    const rec = this.stepUpTokens.get(clean);
    if (!rec) return false;
    if (rec.userId !== params.userId || rec.purpose !== params.purpose || now > rec.expiresAt) {
      if (now > rec.expiresAt) this.stepUpTokens.delete(clean);
      return false;
    }
    if (params.consume) {
      this.stepUpTokens.delete(clean);
    }
    return true;
  }

  // ---------------- DISABLE / REGENERATE / ADMIN RESET ----------------

  public async disableTwoFactor(params: {
    userId: string;
    code: string;
    challengeId?: string;
    now?: number;
  }): Promise<{ previousMethod: TwoFactorMethod }> {
    const record = this.getRecord(params.userId);
    if (!record || !record.enabled) {
      throw new TwoFactorError('Двухфакторная аутентификация уже отключена.', 400, 'TWO_FACTOR_NOT_ENABLED');
    }
    const previousMethod = record.method;

    await this.verifyActionCode({
      userId: params.userId,
      purpose: 'disable_2fa',
      code: params.code,
      challengeId: params.challengeId,
      now: params.now,
    });

    this.recordsByUser.delete(params.userId);
    // Invalidate any lingering step-up tokens & challenges for this user
    for (const [k, v] of this.stepUpTokens.entries()) {
      if (v.userId === params.userId) this.stepUpTokens.delete(k);
    }
    for (const [k, v] of this.actionChallenges.entries()) {
      if (v.userId === params.userId) this.actionChallenges.delete(k);
    }

    this.persistJsonSync();
    await this.deletePg(params.userId);

    return { previousMethod };
  }

  public async regenerateRecoveryCodes(params: {
    userId: string;
    code: string;
    challengeId?: string;
    now?: number;
  }): Promise<{ recoveryCodes: string[]; status: PublicTwoFactorStatus }> {
    const now = params.now ?? Date.now();
    const record = this.getRecord(params.userId);
    if (!record || !record.enabled) {
      throw new TwoFactorError('Двухфакторная аутентификация не подключена.', 400, 'TWO_FACTOR_NOT_ENABLED');
    }

    await this.verifyActionCode({
      userId: params.userId,
      purpose: 'regenerate_recovery',
      code: params.code,
      challengeId: params.challengeId,
      now,
    });

    const recoveryCodes = generateRecoveryCodes(TWO_FACTOR_RECOVERY_CODE_COUNT);
    record.recoveryCodeHashes = recoveryCodes.map((c) => hashRecoveryCode(c));
    record.updatedAt = new Date(now).toISOString();
    this.recordsByUser.set(params.userId, record);
    this.persistJsonSync();
    await this.upsertPg(record);

    return {
      recoveryCodes,
      status: this.getStatus(params.userId),
    };
  }

  public async adminResetTwoFactor(userId: string): Promise<{ wasEnabled: boolean; previousMethod: TwoFactorMethod | null }> {
    this.ensureLoaded();
    const rec = this.recordsByUser.get(userId);
    const wasEnabled = Boolean(rec?.enabled);
    const previousMethod = rec?.enabled ? rec.method : null;

    this.recordsByUser.delete(userId);
    for (const [k, v] of this.loginChallenges.entries()) {
      if (v.userId === userId) this.loginChallenges.delete(k);
    }
    for (const [k, v] of this.stepUpTokens.entries()) {
      if (v.userId === userId) this.stepUpTokens.delete(k);
    }
    for (const [k, v] of this.actionChallenges.entries()) {
      if (v.userId === userId) this.actionChallenges.delete(k);
    }
    this.persistJsonSync();
    await this.deletePg(userId);

    return { wasEnabled, previousMethod };
  }
}

export const twoFactorService = new TwoFactorService();
