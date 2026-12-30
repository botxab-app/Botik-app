import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { Request } from 'express';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticatorTransport,
  type CredentialDeviceType,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  type AuthenticationResponseJSON,
} from '@simplewebauthn/server';
import { isDbConnected, isPostgresConfigured, query } from './db';

export interface StoredPasskey {
  id: string; // base64url credential ID
  userId: string;
  name: string;
  publicKey: string; // base64url encoded COSE public key
  counter: number;
  deviceType: CredentialDeviceType;
  backedUp: boolean;
  transports: AuthenticatorTransport[];
  aaguid: string;
  createdAt: string;
  lastUsedAt?: string | null;
}

export interface PublicPasskeyInfo {
  id: string;
  name: string;
  deviceType: CredentialDeviceType;
  backedUp: boolean;
  transports: AuthenticatorTransport[];
  createdAt: string;
  lastUsedAt?: string | null;
}

export interface WebAuthnContext {
  rpID: string;
  rpName: string;
  expectedOrigins: string[];
}

export interface WebAuthnChallengeRecord {
  id: string;
  type: 'registration' | 'authentication';
  challenge: string;
  rpID: string;
  expectedOrigins: string[];
  userId?: string;
  createdAt: number;
  expiresAt: number;
}

export class PasskeyError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(message: string, status = 400, code = 'PASSKEY_ERROR') {
    super(message);
    this.name = 'PasskeyError';
    this.status = status;
    this.code = code;
  }
}

export const MAX_PASSKEYS_PER_USER = 10;
export const PASSKEY_CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const MAX_CHALLENGE_ENTRIES = 10_000;
const ALLOWED_TRANSPORTS = new Set<string>(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']);

export function isTrustedProxyAddr(addr: string): boolean {
  const clean = String(addr || '').replace(/^::ffff:/, '').trim();
  return (
    clean === '127.0.0.1' ||
    clean === '::1' ||
    clean.startsWith('10.') ||
    clean.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(clean)
  );
}

function isLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
}

function sanitizeHostHeader(raw: string): string {
  const first = String(raw || '').split(',')[0].trim().toLowerCase();
  // Strip unsafe chars; allow hostname + optional :port or IPv6
  if (!first || !/^[a-z0-9.\-:\[\]]+$/.test(first)) {
    return '';
  }
  return first;
}

function extractHostnameFromHost(host: string): string {
  if (!host) return '';
  if (host.startsWith('[')) {
    const endIdx = host.indexOf(']');
    return endIdx > 0 ? host.slice(0, endIdx + 1) : host;
  }
  return host.split(':')[0];
}

/**
 * Pure helper to resolve WebAuthn RP ID and expected origins from environment variables
 * or trusted request headers. Never trusts X-Forwarded-* from untrusted external sockets.
 */
export function resolveWebAuthnContextFromParams(params: {
  socketAddr?: string;
  hostHeader?: string;
  forwardedHostHeader?: string;
  forwardedProtoHeader?: string;
  originHeader?: string;
  secure?: boolean;
  env?: NodeJS.ProcessEnv;
}): WebAuthnContext {
  const env = params.env || process.env;
  const rpName = (env.WEBAUTHN_RP_NAME || 'BOTIK').trim() || 'BOTIK';
  const envRpId = (env.WEBAUTHN_RP_ID || '').trim().toLowerCase();
  const envOriginsRaw = (env.WEBAUTHN_ORIGIN || '').trim();

  const trustedProxy = isTrustedProxyAddr(params.socketAddr || '');
  const effectiveHost = sanitizeHostHeader(
    (trustedProxy && params.forwardedHostHeader) ? params.forwardedHostHeader : (params.hostHeader || '')
  );

  const rawProto = trustedProxy && params.forwardedProtoHeader
    ? String(params.forwardedProtoHeader).split(',')[0].trim().toLowerCase()
    : (params.secure ? 'https' : 'http');
  const proto = rawProto === 'https' ? 'https' : 'http';

  let derivedHost = effectiveHost;
  if (!derivedHost && params.originHeader) {
    try {
      const u = new URL(params.originHeader);
      derivedHost = sanitizeHostHeader(u.host);
    } catch {
      // ignore invalid origin
    }
  }
  if (!derivedHost) {
    derivedHost = 'localhost:3000';
  }

  const derivedHostname = extractHostnameFromHost(derivedHost);
  const rpID = envRpId || derivedHostname || 'localhost';

  const expectedOriginsSet = new Set<string>();
  if (envOriginsRaw) {
    for (const part of envOriginsRaw.split(',')) {
      const trimmed = part.trim().replace(/\/+$/, '');
      if (!trimmed) continue;
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLocalHostname(parsed.hostname))) {
          expectedOriginsSet.add(parsed.origin);
        }
      } catch {
        // skip malformed origin
      }
    }
  }

  if (expectedOriginsSet.size === 0) {
    // Allow derived origin if secure context (https or localhost)
    const derivedOrigin = `${proto}://${derivedHost}`;
    if (proto === 'https' || isLocalHostname(derivedHostname)) {
      expectedOriginsSet.add(derivedOrigin);
    } else {
      // Behind some TLS-terminating proxies X-Forwarded-Proto may be omitted; allow https for non-local domains
      expectedOriginsSet.add(`https://${derivedHost}`);
    }

    // If browser sent an Origin header whose hostname matches our trusted host (e.g. https via reverse proxy), include it
    if (params.originHeader) {
      try {
        const parsedOrigin = new URL(params.originHeader);
        const originHost = parsedOrigin.host.toLowerCase();
        const originHostname = parsedOrigin.hostname.toLowerCase();
        const hostMatches =
          originHost === derivedHost ||
          originHostname === rpID ||
          originHostname.endsWith(`.${rpID}`);
        const isSecureOrigin =
          parsedOrigin.protocol === 'https:' ||
          (parsedOrigin.protocol === 'http:' && isLocalHostname(originHostname));
        if (hostMatches && isSecureOrigin) {
          expectedOriginsSet.add(parsedOrigin.origin);
        }
      } catch {
        // ignore invalid origin
      }
    }
  }

  return {
    rpID,
    rpName,
    expectedOrigins: Array.from(expectedOriginsSet),
  };
}

export function resolveWebAuthnContext(req: Request): WebAuthnContext {
  return resolveWebAuthnContextFromParams({
    socketAddr: String(req.socket?.remoteAddress || ''),
    hostHeader: typeof req.headers['host'] === 'string' ? req.headers['host'] : '',
    forwardedHostHeader: typeof req.headers['x-forwarded-host'] === 'string' ? req.headers['x-forwarded-host'] : '',
    forwardedProtoHeader: typeof req.headers['x-forwarded-proto'] === 'string' ? req.headers['x-forwarded-proto'] : '',
    originHeader: typeof req.headers['origin'] === 'string' ? req.headers['origin'] : '',
    secure: Boolean(req.secure),
    env: process.env,
  });
}

export function sanitizePasskeyName(rawName: unknown, fallback: string): string {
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

export function inferDefaultPasskeyName(userAgent?: string, existingCount = 0): string {
  const ua = String(userAgent || '');
  const idx = existingCount + 1;
  if (/iPhone/i.test(ua)) return `iPhone (Face ID / Touch ID)`;
  if (/iPad/i.test(ua)) return `iPad (Passkey)`;
  if (/Macintosh|Mac OS X/i.test(ua)) return `Mac (Touch ID / iCloud)`;
  if (/Android/i.test(ua)) return `Android (Passkey)`;
  if (/Windows/i.test(ua)) return `Windows Hello`;
  if (/Linux/i.test(ua)) return `Linux (Passkey #${idx})`;
  return `Ключ доступа #${idx}`;
}

export function toWebAuthnUserIdBytes(userId: string): Uint8Array<ArrayBuffer> {
  const raw = Buffer.from(String(userId), 'utf-8');
  // WebAuthn spec requires user.id <= 64 bytes
  const buf = raw.length <= 64 ? raw : crypto.createHash('sha256').update(raw).digest();
  const ab = new ArrayBuffer(buf.length);
  const view = new Uint8Array(ab);
  view.set(buf);
  return view;
}

function base64UrlToUint8Array(b64url: string): Uint8Array<ArrayBuffer> {
  const buf = Buffer.from(b64url, 'base64url');
  const ab = new ArrayBuffer(buf.length);
  const view = new Uint8Array(ab);
  view.set(buf);
  return view;
}

function uint8ArrayToBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

function normalizeTransports(input: unknown): AuthenticatorTransport[] {
  if (!Array.isArray(input)) return [];
  return input
    .filter((t): t is string => typeof t === 'string' && ALLOWED_TRANSPORTS.has(t))
    .slice(0, 8) as AuthenticatorTransport[];
}

export function sanitizePasskeyRecord(record: StoredPasskey): PublicPasskeyInfo {
  return {
    id: record.id,
    name: record.name,
    deviceType: record.deviceType,
    backedUp: Boolean(record.backedUp),
    transports: Array.isArray(record.transports) ? record.transports : [],
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt ?? null,
  };
}

/**
 * Bounded, single-use server-side WebAuthn challenge store.
 * Deleting on lookup guarantees strict replay protection even on failed verification.
 */
export class PasskeyChallengeStore {
  private readonly records = new Map<string, WebAuthnChallengeRecord>();
  private cleanupTimer?: NodeJS.Timeout;

  constructor(
    private readonly ttlMs: number = PASSKEY_CHALLENGE_TTL_MS,
    private readonly maxEntries: number = MAX_CHALLENGE_ENTRIES
  ) {
    this.cleanupTimer = setInterval(() => this.prune(), 60_000);
    if (typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref();
    }
  }

  public issue(params: {
    type: 'registration' | 'authentication';
    challenge: string;
    rpID: string;
    expectedOrigins: string[];
    userId?: string;
    now?: number;
  }): WebAuthnChallengeRecord {
    const now = params.now ?? Date.now();
    if (this.records.size >= this.maxEntries) {
      this.prune(now);
      while (this.records.size >= this.maxEntries) {
        const oldestKey = this.records.keys().next().value;
        if (oldestKey === undefined) break;
        this.records.delete(oldestKey);
      }
    }

    const id = crypto.randomBytes(24).toString('base64url');
    const record: WebAuthnChallengeRecord = {
      id,
      type: params.type,
      challenge: params.challenge,
      rpID: params.rpID,
      expectedOrigins: [...params.expectedOrigins],
      userId: params.userId,
      createdAt: now,
      expiresAt: now + this.ttlMs,
    };
    this.records.set(id, record);
    return record;
  }

  public consume(
    challengeId: string,
    expectedType: 'registration' | 'authentication',
    expectedUserId?: string,
    now: number = Date.now()
  ): WebAuthnChallengeRecord | null {
    if (!challengeId || typeof challengeId !== 'string') return null;
    const record = this.records.get(challengeId);
    if (!record) return null;
    // Strict single-use: delete immediately regardless of outcome
    this.records.delete(challengeId);

    if (now > record.expiresAt) return null;
    if (record.type !== expectedType) return null;
    if (expectedUserId && record.userId !== expectedUserId) return null;
    return record;
  }

  public prune(now: number = Date.now()): void {
    for (const [k, rec] of this.records.entries()) {
      if (now > rec.expiresAt) {
        this.records.delete(k);
      }
    }
  }

  public size(): number {
    return this.records.size;
  }

  public destroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
    this.records.clear();
  }
}

export interface PasskeyServiceOptions {
  storageFilePath?: string;
  usePostgres?: boolean;
  challengeTtlMs?: number;
}

export class PasskeyService {
  private readonly filePath: string;
  private readonly allowPostgres: boolean;
  private readonly challengeStore: PasskeyChallengeStore;
  private recordsCache: StoredPasskey[] | null = null;
  private pgSynced = false;

  constructor(options: PasskeyServiceOptions = {}) {
    const stateDir = path.join(process.cwd(), 'state');
    if (!options.storageFilePath && !fs.existsSync(stateDir)) {
      try {
        fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      } catch {
        // ignore if read-only
      }
    }
    this.filePath = options.storageFilePath || path.join(stateDir, 'passkeys.json');
    this.allowPostgres = options.usePostgres ?? true;
    this.challengeStore = new PasskeyChallengeStore(options.challengeTtlMs ?? PASSKEY_CHALLENGE_TTL_MS);
  }

  private isPgReady(): boolean {
    return this.allowPostgres && isPostgresConfigured() && isDbConnected();
  }

  private loadRecords(): StoredPasskey[] {
    if (this.recordsCache !== null) {
      return this.recordsCache;
    }
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.recordsCache = parsed.filter(
            (r): r is StoredPasskey =>
              Boolean(r && typeof r.id === 'string' && typeof r.userId === 'string' && typeof r.publicKey === 'string')
          );
          return this.recordsCache;
        }
      }
    } catch (err: any) {
      console.warn('[PasskeyService] Failed to load passkeys.json:', err?.message || err);
    }
    this.recordsCache = [];
    return this.recordsCache;
  }

  private persistJsonSync(records: StoredPasskey[]): void {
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
      console.error('[PasskeyService] Failed to persist passkeys.json:', err?.message || err);
    }
  }

  public async initializeFromPostgres(): Promise<boolean> {
    if (!this.isPgReady()) return false;
    try {
      const res = await query<any>(
        `SELECT id, user_id, name, public_key, counter, device_type, backed_up, transports, aaguid, created_at, last_used_at
         FROM user_passkeys
         ORDER BY created_at DESC`
      );
      if (res.rows.length > 0) {
        const loaded: StoredPasskey[] = res.rows.map((row) => ({
          id: String(row.id),
          userId: String(row.user_id),
          name: String(row.name || 'Passkey'),
          publicKey: String(row.public_key),
          counter: Number(row.counter || 0),
          deviceType: (row.device_type === 'multiDevice' ? 'multiDevice' : 'singleDevice') as CredentialDeviceType,
          backedUp: Boolean(row.backed_up),
          transports: normalizeTransports(row.transports),
          aaguid: String(row.aaguid || ''),
          createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
          lastUsedAt: row.last_used_at ? new Date(row.last_used_at).toISOString() : null,
        }));
        this.persistJsonSync(loaded);
      } else {
        // Migrate any existing local JSON passkeys into PostgreSQL
        const local = this.loadRecords();
        for (const rec of local) {
          await this.upsertRecordToPg(rec);
        }
      }
      this.pgSynced = true;
      return true;
    } catch (err: any) {
      console.warn('[PasskeyService] PostgreSQL sync notice:', err?.message || err);
      return false;
    }
  }

  private async upsertRecordToPg(rec: StoredPasskey): Promise<void> {
    if (!this.isPgReady()) return;
    await query(
      `INSERT INTO user_passkeys (id, user_id, name, public_key, counter, device_type, backed_up, transports, aaguid, created_at, last_used_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         counter = EXCLUDED.counter,
         device_type = EXCLUDED.device_type,
         backed_up = EXCLUDED.backed_up,
         transports = EXCLUDED.transports,
         last_used_at = EXCLUDED.last_used_at`,
      [
        rec.id,
        rec.userId,
        rec.name,
        rec.publicKey,
        rec.counter,
        rec.deviceType,
        rec.backedUp,
        JSON.stringify(rec.transports || []),
        rec.aaguid || '',
        rec.createdAt,
        rec.lastUsedAt || null,
      ]
    );
  }

  private async deleteRecordFromPg(userId: string, credentialId: string): Promise<void> {
    if (!this.isPgReady()) return;
    await query(`DELETE FROM user_passkeys WHERE id = $1 AND user_id = $2`, [credentialId, userId]);
  }

  public listForUser(userId: string): PublicPasskeyInfo[] {
    const records = this.loadRecords();
    return records
      .filter((r) => r.userId === userId)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .map(sanitizePasskeyRecord);
  }

  public findByCredentialId(credentialId: string): StoredPasskey | null {
    if (!credentialId || typeof credentialId !== 'string') return null;
    const records = this.loadRecords();
    return records.find((r) => r.id === credentialId) || null;
  }

  public async beginRegistration(params: {
    user: { id: string; email: string; name?: string };
    context: WebAuthnContext;
  }): Promise<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }> {
    const existing = this.loadRecords().filter((r) => r.userId === params.user.id);
    if (existing.length >= MAX_PASSKEYS_PER_USER) {
      throw new PasskeyError(
        `Достигнут лимит ключей доступа (${MAX_PASSKEYS_PER_USER}). Удалите неиспользуемый ключ перед добавлением нового.`,
        400,
        'PASSKEY_LIMIT_REACHED'
      );
    }

    const options = await generateRegistrationOptions({
      rpName: params.context.rpName,
      rpID: params.context.rpID,
      userID: toWebAuthnUserIdBytes(params.user.id),
      userName: params.user.email,
      userDisplayName: params.user.name || params.user.email,
      timeout: 60_000,
      attestationType: 'none',
      excludeCredentials: existing.map((cred) => ({
        id: cred.id,
        transports: cred.transports,
      })),
      authenticatorSelection: {
        residentKey: 'required',
        requireResidentKey: true,
        userVerification: 'required',
      },
    });

    const challengeRec = this.challengeStore.issue({
      type: 'registration',
      challenge: options.challenge,
      rpID: params.context.rpID,
      expectedOrigins: params.context.expectedOrigins,
      userId: params.user.id,
    });

    return {
      challengeId: challengeRec.id,
      options,
    };
  }

  public async finishRegistration(params: {
    user: { id: string; email: string };
    challengeId: string;
    response: RegistrationResponseJSON;
    deviceName?: string;
    userAgent?: string;
  }): Promise<PublicPasskeyInfo> {
    const challengeRec = this.challengeStore.consume(params.challengeId, 'registration', params.user.id);
    if (!challengeRec) {
      throw new PasskeyError(
        'Запрос на регистрацию Passkey истёк или уже был использован. Попробуйте снова.',
        400,
        'INVALID_CHALLENGE'
      );
    }

    if (!params.response || typeof params.response !== 'object' || typeof params.response.id !== 'string') {
      throw new PasskeyError('Некорректный ответ аутентификатора.', 400, 'INVALID_RESPONSE');
    }

    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: params.response,
        expectedChallenge: challengeRec.challenge,
        expectedOrigin: challengeRec.expectedOrigins,
        expectedRPID: challengeRec.rpID,
        requireUserPresence: true,
        requireUserVerification: true,
      });
    } catch (err: any) {
      throw new PasskeyError(
        err?.message ? `Проверка Passkey не пройдена: ${err.message}` : 'Проверка Passkey не пройдена.',
        400,
        'VERIFICATION_FAILED'
      );
    }

    if (!verification.verified || !verification.registrationInfo) {
      throw new PasskeyError('Не удалось подтвердить криптографическую подпись ключа доступа.', 400, 'VERIFICATION_FAILED');
    }

    const { credential, credentialDeviceType, credentialBackedUp, aaguid } = verification.registrationInfo;
    const existingAll = this.loadRecords();
    if (existingAll.some((r) => r.id === credential.id)) {
      throw new PasskeyError('Этот ключ доступа уже зарегистрирован в системе.', 409, 'PASSKEY_ALREADY_EXISTS');
    }

    const userPasskeysCount = existingAll.filter((r) => r.userId === params.user.id).length;
    if (userPasskeysCount >= MAX_PASSKEYS_PER_USER) {
      throw new PasskeyError(`Достигнут лимит ключей доступа (${MAX_PASSKEYS_PER_USER}).`, 400, 'PASSKEY_LIMIT_REACHED');
    }

    const fallbackName = inferDefaultPasskeyName(params.userAgent, userPasskeysCount);
    const record: StoredPasskey = {
      id: credential.id,
      userId: params.user.id,
      name: sanitizePasskeyName(params.deviceName, fallbackName),
      publicKey: uint8ArrayToBase64Url(credential.publicKey),
      counter: credential.counter,
      deviceType: credentialDeviceType,
      backedUp: Boolean(credentialBackedUp),
      transports: normalizeTransports(credential.transports || params.response.response?.transports),
      aaguid: aaguid || '',
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    };

    const next = [...existingAll, record];
    this.persistJsonSync(next);
    try {
      await this.upsertRecordToPg(record);
    } catch (err: any) {
      console.error('[PasskeyService] Failed to upsert passkey in PostgreSQL:', err?.message || err);
    }

    return sanitizePasskeyRecord(record);
  }

  public async beginAuthentication(params: {
    context: WebAuthnContext;
  }): Promise<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }> {
    // Discoverable passkey flow (empty allowCredentials):
    // Prevents email enumeration AND enables 1-tap login without typing email.
    const options = await generateAuthenticationOptions({
      rpID: params.context.rpID,
      timeout: 60_000,
      userVerification: 'required',
      allowCredentials: [],
    });

    const challengeRec = this.challengeStore.issue({
      type: 'authentication',
      challenge: options.challenge,
      rpID: params.context.rpID,
      expectedOrigins: params.context.expectedOrigins,
    });

    return {
      challengeId: challengeRec.id,
      options,
    };
  }

  public async finishAuthentication(params: {
    challengeId: string;
    response: AuthenticationResponseJSON;
  }): Promise<{ userId: string; credentialId: string; deviceName: string; deviceType: CredentialDeviceType }> {
    const challengeRec = this.challengeStore.consume(params.challengeId, 'authentication');
    if (!challengeRec) {
      throw new PasskeyError(
        'Сессия входа по Passkey истекла или уже была использована. Повторите попытку.',
        400,
        'INVALID_CHALLENGE'
      );
    }

    if (!params.response || typeof params.response !== 'object' || typeof params.response.id !== 'string') {
      throw new PasskeyError('Некорректный ответ ключа доступа.', 400, 'INVALID_RESPONSE');
    }

    const stored = this.findByCredentialId(params.response.id);
    if (!stored) {
      throw new PasskeyError('Ключ доступа не найден или был удалён из аккаунта.', 401, 'PASSKEY_NOT_FOUND');
    }

    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response: params.response,
        expectedChallenge: challengeRec.challenge,
        expectedOrigin: challengeRec.expectedOrigins,
        expectedRPID: challengeRec.rpID,
        requireUserVerification: true,
        credential: {
          id: stored.id,
          publicKey: base64UrlToUint8Array(stored.publicKey),
          counter: stored.counter,
          transports: stored.transports,
        },
      });
    } catch (err: any) {
      throw new PasskeyError(
        err?.message ? `Не удалось подтвердить Passkey: ${err.message}` : 'Не удалось подтвердить Passkey.',
        401,
        'VERIFICATION_FAILED'
      );
    }

    if (!verification.verified) {
      throw new PasskeyError('Подпись ключа доступа не прошла проверку.', 401, 'VERIFICATION_FAILED');
    }

    // Update signature counter & lastUsedAt atomically
    const all = this.loadRecords();
    const idx = all.findIndex((r) => r.id === stored.id);
    if (idx >= 0) {
      const updated: StoredPasskey = {
        ...all[idx],
        counter: verification.authenticationInfo.newCounter,
        deviceType: verification.authenticationInfo.credentialDeviceType || all[idx].deviceType,
        backedUp: Boolean(verification.authenticationInfo.credentialBackedUp),
        lastUsedAt: new Date().toISOString(),
      };
      all[idx] = updated;
      this.persistJsonSync(all);
      try {
        await this.upsertRecordToPg(updated);
      } catch (err: any) {
        console.warn('[PasskeyService] Failed to update passkey counter in PostgreSQL:', err?.message || err);
      }
    }

    return {
      userId: stored.userId,
      credentialId: stored.id,
      deviceName: stored.name,
      deviceType: stored.deviceType,
    };
  }

  public async renamePasskey(userId: string, credentialId: string, newName: string): Promise<PublicPasskeyInfo> {
    const cleanName = sanitizePasskeyName(newName, '');
    if (!cleanName) {
      throw new PasskeyError('Укажите название ключа доступа.', 400, 'INVALID_NAME');
    }

    const all = this.loadRecords();
    const idx = all.findIndex((r) => r.id === credentialId && r.userId === userId);
    if (idx < 0) {
      throw new PasskeyError('Ключ доступа не найден.', 404, 'PASSKEY_NOT_FOUND');
    }

    const updated: StoredPasskey = {
      ...all[idx],
      name: cleanName,
    };
    all[idx] = updated;
    this.persistJsonSync(all);
    try {
      await this.upsertRecordToPg(updated);
    } catch (err: any) {
      console.warn('[PasskeyService] Failed to rename passkey in PostgreSQL:', err?.message || err);
    }

    return sanitizePasskeyRecord(updated);
  }

  public async deletePasskey(userId: string, credentialId: string): Promise<PublicPasskeyInfo> {
    const all = this.loadRecords();
    const idx = all.findIndex((r) => r.id === credentialId && r.userId === userId);
    if (idx < 0) {
      throw new PasskeyError('Ключ доступа не найден.', 404, 'PASSKEY_NOT_FOUND');
    }

    const removed = all[idx];
    const next = all.filter((_, i) => i !== idx);
    this.persistJsonSync(next);
    try {
      await this.deleteRecordFromPg(userId, credentialId);
    } catch (err: any) {
      console.warn('[PasskeyService] Failed to delete passkey from PostgreSQL:', err?.message || err);
    }

    return sanitizePasskeyRecord(removed);
  }

  public getChallengeStoreForTesting(): PasskeyChallengeStore {
    return this.challengeStore;
  }

  public destroy(): void {
    this.challengeStore.destroy();
  }
}

export const passkeyService = new PasskeyService();
