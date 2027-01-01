import crypto from 'crypto';

/**
 * Self-contained SHA-256 Proof-of-Work (PoW) anti-botnet engine.
 * Intentionally uses ZERO external packages and ZERO imports from src/server/*
 * so it can run inside the isolated DMZ BFF container as well as standalone Core.
 */

export type PowScope = 'auth' | 'login' | 'feedback' | 'general';

export interface PowChallenge {
  version: 1;
  algorithm: 'SHA-256';
  salt: string;
  difficulty: number; // Required number of leading zero bits in SHA-256(salt:nonce)
  expiresAt: number;
  scope: PowScope;
  signature: string;
}

export interface PowSolution {
  version: 1;
  salt: string;
  nonce: number;
  difficulty: number;
  expiresAt: number;
  scope: PowScope;
  signature: string;
}

export interface PowVerifyResult {
  valid: boolean;
  reason?: string;
}

export interface PowServiceOptions {
  /** HMAC signing key for stateless challenge integrity. Falls back to ephemeral 32-byte key. */
  secret?: string;
  /** Base leading zero bits (14..20). Default 15 (~32k hashes, ~80-150ms in browser). */
  baseDifficulty?: number;
  /** Maximum leading zero bits when adaptive escalation triggers. Default 19. */
  maxDifficulty?: number;
  /** Challenge validity TTL in ms. Default 120_000 (2 minutes). */
  ttlMs?: number;
  /** Max entries in replay-protection cache to prevent memory exhaustion. Default 50_000. */
  maxReplayEntries?: number;
  /** Protected request volume per minute before adaptive +2 bit difficulty bump. Default 40. */
  adaptiveSpikeThresholdPerMin?: number;
}

export const POW_HEADER_NAME = 'x-botik-pow';
export const BFF_POW_VERIFIED_HEADER = 'x-bff-pow-verified';

const VALID_SCOPES: ReadonlySet<string> = new Set<PowScope>(['auth', 'login', 'feedback', 'general']);

export function normalizePowScope(raw?: string): PowScope {
  const cleaned = String(raw || '').trim().toLowerCase();
  if (VALID_SCOPES.has(cleaned)) {
    return cleaned as PowScope;
  }
  return 'general';
}

/**
 * Resolves the required PoW scope for an HTTP method + normalized API path,
 * or null if the route does not require PoW verification.
 */
export function resolveRequiredPowScope(method: string, rawPath: string): PowScope | null {
  if (String(method || '').toUpperCase() !== 'POST') {
    return null;
  }
  const rawPathname = String(rawPath || '').split('?')[0];
  let decoded = rawPathname;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    // Keep rawPathname on malformed percent encoding (BFF policy will reject it as 403)
  }

  // Normalize slashes, backslashes, and dot segments so /api/auth//login or /api/auth/./login cannot bypass PoW
  const normalizedSegments: string[] = [];
  for (const seg of decoded.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      normalizedSegments.pop();
      continue;
    }
    normalizedSegments.push(seg.toLowerCase());
  }
  const pathname = `/${normalizedSegments.join('/')}`;

  // Support both full '/api/...' paths (BFF / server.ts) and router-relative '/...' paths
  const stripped = pathname.startsWith('/api/') ? pathname.slice(4) : pathname;

  if (
    stripped === '/auth/register-request' ||
    stripped === '/auth/resend-code' ||
    stripped === '/auth/forgot-password' ||
    stripped === '/auth/send-verification-email' ||
    stripped === '/auth/2fa/resend'
  ) {
    return 'auth';
  }
  if (
    stripped === '/auth/login' ||
    stripped === '/auth/passkey/login/verify' ||
    stripped === '/auth/pin/login' ||
    stripped === '/auth/2fa/verify'
  ) {
    return 'login';
  }
  if (stripped === '/feedback') {
    return 'feedback';
  }
  return null;
}

/**
 * Counts leading zero bits in a SHA-256 digest buffer.
 */
export function countLeadingZeroBits(digest: Buffer): number {
  let zeroBits = 0;
  for (let i = 0; i < digest.length; i += 1) {
    const byte = digest[i];
    if (byte === 0) {
      zeroBits += 8;
      continue;
    }
    for (let bit = 7; bit >= 0; bit -= 1) {
      if ((byte & (1 << bit)) === 0) {
        zeroBits += 1;
      } else {
        return zeroBits;
      }
    }
  }
  return zeroBits;
}

/**
 * Checks whether SHA-256(`${salt}:${nonce}`) has at least `difficulty` leading zero bits.
 */
export function hasRequiredLeadingZeros(salt: string, nonce: number, difficulty: number): boolean {
  if (!salt || !Number.isInteger(nonce) || nonce < 0 || !Number.isInteger(difficulty) || difficulty < 1 || difficulty > 32) {
    return false;
  }
  const digest = crypto.createHash('sha256').update(`${salt}:${nonce}`, 'utf8').digest();
  return countLeadingZeroBits(digest) >= difficulty;
}

/**
 * Encodes a PoW solution into a compact base64url header token.
 */
export function encodePowSolution(solution: PowSolution): string {
  return Buffer.from(JSON.stringify(solution), 'utf8').toString('base64url');
}

/**
 * Decodes a base64url X-Botik-Pow header token into a validated PowSolution shape.
 */
export function decodePowSolution(rawHeader: string | string[] | undefined): PowSolution | null {
  const token = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!token || typeof token !== 'string' || token.length > 1024) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(token.trim(), 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.version !== 1) return null;
    if (typeof parsed.salt !== 'string' || !/^[a-f0-9]{16,64}$/i.test(parsed.salt)) return null;
    if (typeof parsed.nonce !== 'number' || !Number.isInteger(parsed.nonce) || parsed.nonce < 0 || parsed.nonce > 50_000_000) {
      return null;
    }
    if (typeof parsed.difficulty !== 'number' || !Number.isInteger(parsed.difficulty) || parsed.difficulty < 1 || parsed.difficulty > 28) {
      return null;
    }
    if (typeof parsed.expiresAt !== 'number' || !Number.isFinite(parsed.expiresAt)) return null;
    if (typeof parsed.scope !== 'string' || !VALID_SCOPES.has(parsed.scope)) return null;
    if (typeof parsed.signature !== 'string' || !/^[a-f0-9]{64}$/i.test(parsed.signature)) return null;

    return {
      version: 1,
      salt: parsed.salt,
      nonce: parsed.nonce,
      difficulty: parsed.difficulty,
      expiresAt: parsed.expiresAt,
      scope: parsed.scope as PowScope,
      signature: parsed.signature,
    };
  } catch {
    return null;
  }
}

/**
 * Server-side solver helper (useful for deterministic unit tests and CLI tooling).
 */
export function solvePowChallengeSync(challenge: PowChallenge, maxIterations = 10_000_000): PowSolution {
  for (let nonce = 0; nonce < maxIterations; nonce += 1) {
    if (hasRequiredLeadingZeros(challenge.salt, nonce, challenge.difficulty)) {
      return {
        version: 1,
        salt: challenge.salt,
        nonce,
        difficulty: challenge.difficulty,
        expiresAt: challenge.expiresAt,
        scope: challenge.scope,
        signature: challenge.signature,
      };
    }
  }
  throw new Error('PoW challenge solution not found within maxIterations');
}

export class PowService {
  private readonly secret: Buffer;
  private readonly baseDifficulty: number;
  private readonly maxDifficulty: number;
  private readonly ttlMs: number;
  private readonly maxReplayEntries: number;
  private readonly adaptiveSpikeThresholdPerMin: number;

  // Bounded replay cache: salt -> expiresAt
  private readonly usedSalts = new Map<string, number>();
  // Recent challenge issuance/verification timestamps for adaptive spike escalation
  private recentActivityTimestamps: number[] = [];
  private cleanupTimer?: NodeJS.Timeout;

  constructor(options: PowServiceOptions = {}) {
    const rawSecret = (options.secret || '').trim();
    this.secret = rawSecret
      ? crypto.createHash('sha256').update(rawSecret, 'utf8').digest()
      : crypto.randomBytes(32);

    this.baseDifficulty = Math.min(24, Math.max(4, options.baseDifficulty ?? 15));
    this.maxDifficulty = Math.min(24, Math.max(this.baseDifficulty, options.maxDifficulty ?? Math.min(20, this.baseDifficulty + 4)));
    this.ttlMs = Math.max(10_000, Math.min(600_000, options.ttlMs ?? 120_000));
    this.maxReplayEntries = Math.max(100, options.maxReplayEntries ?? 50_000);
    this.adaptiveSpikeThresholdPerMin = Math.max(5, options.adaptiveSpikeThresholdPerMin ?? 40);

    this.cleanupTimer = setInterval(() => this.prune(), 60_000);
    if (typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref();
    }
  }

  private signPayload(salt: string, difficulty: number, expiresAt: number, scope: PowScope): string {
    const payload = `v1|${salt}|${difficulty}|${expiresAt}|${scope}`;
    return crypto.createHmac('sha256', this.secret).update(payload, 'utf8').digest('hex');
  }

  private recordActivity(now: number): number {
    const cutoff = now - 60_000;
    this.recentActivityTimestamps.push(now);
    if (this.recentActivityTimestamps.length > 5000) {
      this.recentActivityTimestamps = this.recentActivityTimestamps.filter((ts) => ts >= cutoff);
    } else {
      let idx = 0;
      while (idx < this.recentActivityTimestamps.length && this.recentActivityTimestamps[idx] < cutoff) {
        idx += 1;
      }
      if (idx > 0) {
        this.recentActivityTimestamps.splice(0, idx);
      }
    }
    return this.recentActivityTimestamps.length;
  }

  /**
   * Computes current difficulty with automatic spike escalation under distributed load.
   */
  public getCurrentDifficulty(now: number = Date.now()): number {
    const cutoff = now - 60_000;
    let recentCount = 0;
    for (let i = this.recentActivityTimestamps.length - 1; i >= 0; i -= 1) {
      if (this.recentActivityTimestamps[i] >= cutoff) {
        recentCount += 1;
      } else {
        break;
      }
    }

    if (recentCount >= this.adaptiveSpikeThresholdPerMin * 3) {
      return Math.min(this.maxDifficulty, this.baseDifficulty + 4);
    }
    if (recentCount >= this.adaptiveSpikeThresholdPerMin) {
      return Math.min(this.maxDifficulty, this.baseDifficulty + 2);
    }
    return this.baseDifficulty;
  }

  /**
   * Issues a newly signed SHA-256 PoW challenge for a given scope.
   */
  public issueChallenge(scope: PowScope = 'general', now: number = Date.now()): PowChallenge {
    const cleanScope = normalizePowScope(scope);
    this.recordActivity(now);
    const difficulty = this.getCurrentDifficulty(now);
    const salt = crypto.randomBytes(16).toString('hex');
    const expiresAt = now + this.ttlMs;
    const signature = this.signPayload(salt, difficulty, expiresAt, cleanScope);

    return {
      version: 1,
      algorithm: 'SHA-256',
      salt,
      difficulty,
      expiresAt,
      scope: cleanScope,
      signature,
    };
  }

  /**
   * Verifies a decoded PoW solution (or raw header string) for the expected scope.
   * Enforces HMAC integrity, scope match, TTL expiry, leading zero bits, and one-time replay prevention.
   */
  public verify(
    input: string | string[] | PowSolution | null | undefined,
    expectedScope: PowScope,
    now: number = Date.now()
  ): PowVerifyResult {
    const solution =
      input && typeof input === 'object' && !Array.isArray(input)
        ? input
        : decodePowSolution(input as string | string[] | undefined);

    if (!solution) {
      return { valid: false, reason: 'Отсутствует или некорректен заголовок подтверждения проверки (PoW).' };
    }

    if (solution.scope !== expectedScope) {
      return { valid: false, reason: 'Область действия проверки безопасности не совпадает с запросом.' };
    }

    if (now > solution.expiresAt) {
      return { valid: false, reason: 'Срок действия проверки безопасности истёк. Повторите отправку формы.' };
    }

    // Reject solutions claiming unreasonably far future expiration
    if (solution.expiresAt > now + this.ttlMs + 60_000) {
      return { valid: false, reason: 'Некорректное время жизни проверки безопасности.' };
    }

    if (solution.difficulty < this.baseDifficulty) {
      return { valid: false, reason: 'Сложность проверки безопасности ниже минимально допустимой.' };
    }

    const expectedSig = this.signPayload(solution.salt, solution.difficulty, solution.expiresAt, solution.scope);
    const providedBuf = Buffer.from(solution.signature, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
      return { valid: false, reason: 'Подпись проверки безопасности недействительна.' };
    }

    if (this.usedSalts.has(solution.salt)) {
      return { valid: false, reason: 'Токен проверки безопасности уже был использован. Повторите попытку.' };
    }

    if (!hasRequiredLeadingZeros(solution.salt, solution.nonce, solution.difficulty)) {
      return { valid: false, reason: 'Решение проверки безопасности не прошло криптографическую верификацию.' };
    }

    this.markSaltUsed(solution.salt, solution.expiresAt, now);
    return { valid: true };
  }

  private markSaltUsed(salt: string, expiresAt: number, now: number): void {
    if (this.usedSalts.size >= this.maxReplayEntries) {
      this.prune(now);
      while (this.usedSalts.size >= this.maxReplayEntries) {
        const oldestKey = this.usedSalts.keys().next().value;
        if (oldestKey === undefined) break;
        this.usedSalts.delete(oldestKey);
      }
    }
    this.usedSalts.set(salt, expiresAt);
  }

  public prune(now: number = Date.now()): void {
    for (const [salt, expiresAt] of this.usedSalts.entries()) {
      if (now > expiresAt) {
        this.usedSalts.delete(salt);
      }
    }
    const cutoff = now - 60_000;
    this.recentActivityTimestamps = this.recentActivityTimestamps.filter((ts) => ts >= cutoff);
  }

  public getReplayCacheSize(): number {
    return this.usedSalts.size;
  }

  public destroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
    this.usedSalts.clear();
    this.recentActivityTimestamps = [];
  }
}
