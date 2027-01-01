import fs from 'fs';
import path from 'path';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { encryptSensitive, decryptSensitive, maskToken, isEncryptedPayload, needsReencryption, reencryptSensitive } from './cryptoService';
import { query, initPostgresSchema, isPostgresConfigured, isDbConnected } from './db';
import { UserNotificationPreferences, DEFAULT_NOTIFICATION_PREFERENCES } from './notifications/eventTypes';
import { isSameBroker } from '../utils/brokerAccountHelpers';
import {
  sanitizeBotConfigsForClient,
  sanitizeBrokerKeyForClient,
  sanitizePublicUser,
  safeMaskedTokenForClient,
} from './responseSanitizer';
import { twoFactorService } from './twoFactorService';

export interface BrokerApiKeyRecord {
  id: string;
  broker: 'bcs' | 'tinkoff' | 'finam' | 'alor';
  name: string;
  token: string;
  accountId?: string;
  isDefault?: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface StoredUser {
  id: string;
  email: string;
  name: string;
  avatar?: string;
  passwordHash: string;
  createdAt: string;
  role: 'trader' | 'plus' | 'pro' | 'admin';
  demoBalance: number;
  bonusBalance?: number;
  bcsConnected: boolean;
  emailVerified?: boolean;
  bots?: any[];
  globalRefreshToken?: string;
  brokerTokens?: Record<string, string>;
  brokerKeys?: BrokerApiKeyRecord[];
  customPresets?: any[];
  tokenVersion?: number;
  telegramChatId?: string;
  telegramUsername?: string;
  notificationPreferences?: UserNotificationPreferences;
  planExpiresAt?: string | null;
  planStartedAt?: string | null;
  subscriptionStatus?: 'active' | 'grace_period' | 'expired' | 'free';
}

export interface PendingRegistrationRecord {
  email: string;
  name: string;
  passwordHash: string;
  code: string;
  expiresAt: number;
  attempts: number;
}

export interface VerificationCodeRecord {
  key: string;
  email: string;
  code: string;
  type: string;
  expiresAt: number;
  attempts: number;
}

export const INITIAL_USER_BOTS = [
  {
    id: 'bot-sber-1',
    name: 'Сбербанк Лонг-1',
    ticker: 'SBER',
    E: 50000,
    C: 0.8,
    P: 1.5,
    Z: 0.8,
    orderType: 'market',
    color: '#10b981',
    notes: 'Основной рабочий экземпляр на акции Сбера',
    createdAt: '2026-01-15T10:00:00.000Z',
    updatedAt: '2026-01-15T10:00:00.000Z',
    autoRestart: true,
  },
  {
    id: 'bot-gazp-1',
    name: 'Газпром Осторожный',
    ticker: 'GAZP',
    E: 40000,
    C: 0.5,
    P: 2.0,
    Z: 1.0,
    orderType: 'limit',
    color: '#3b82f6',
    notes: 'Консервативный бот для диапазонной торговли Газпрома',
    createdAt: '2026-01-15T10:00:00.000Z',
    updatedAt: '2026-01-15T10:00:00.000Z',
    autoRestart: true,
  }
];

export class BotIdValidationError extends Error {
  public readonly status = 400;
}

/**
 * Exact allowlist of administrator emails configured via ADMIN_EMAILS env var (comma-separated).
 * Never matches prefixes like "admin@*" and never hardcodes personal emails in source code.
 */
export function getConfiguredAdminEmails(): Set<string> {
  const raw = process.env.ADMIN_EMAILS || '';
  const list = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.includes('@'));
  return new Set(list);
}

export function isConfiguredAdminEmail(email: string): boolean {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean) return false;
  return getConfiguredAdminEmails().has(clean);
}

export const MIN_PASSWORD_LENGTH = 10;

function cloneDefaultNotificationPreferences(): UserNotificationPreferences {
  return {
    telegram: {
      ...DEFAULT_NOTIFICATION_PREFERENCES.telegram,
      categories: { ...DEFAULT_NOTIFICATION_PREFERENCES.telegram.categories },
    },
    email: {
      ...DEFAULT_NOTIFICATION_PREFERENCES.email,
      categories: { ...DEFAULT_NOTIFICATION_PREFERENCES.email.categories },
    },
    inApp: {
      ...DEFAULT_NOTIFICATION_PREFERENCES.inApp,
    },
  };
}

/**
 * Generates a salted bcrypt hash for a plaintext password (sync — used for startup defaults & legacy callers)
 */
export function hashPassword(password: string): string {
  const salt = bcrypt.genSaltSync(10);
  return bcrypt.hashSync(password, salt);
}

/**
 * Generates a salted bcrypt hash asynchronously so the Node.js event loop stays responsive under auth load.
 */
export async function hashPasswordAsync(password: string): Promise<string> {
  const salt = await bcrypt.genSalt(10);
  return bcrypt.hash(password, salt);
}

/**
 * Validates plaintext password strictly against a bcrypt hash ($2a$ / $2b$ / $2y$).
 * Legacy unhashed plaintext entries are rejected to prevent accidental plaintext credential acceptance.
 */
export function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash || !password) return false;
  if (storedHash.startsWith('$2a$') || storedHash.startsWith('$2b$') || storedHash.startsWith('$2y$')) {
    try {
      return bcrypt.compareSync(password, storedHash);
    } catch (e) {
      console.error('[UserStore] bcrypt comparison error:', e);
      return false;
    }
  }
  return false;
}

/**
 * Non-blocking password verification against a bcrypt hash ($2a$ / $2b$ / $2y$).
 */
export async function verifyPasswordAsync(password: string, storedHash: string): Promise<boolean> {
  if (!storedHash || !password) return false;
  if (storedHash.startsWith('$2a$') || storedHash.startsWith('$2b$') || storedHash.startsWith('$2y$')) {
    try {
      return await bcrypt.compare(password, storedHash);
    } catch (e) {
      console.error('[UserStore] async bcrypt comparison error:', e);
      return false;
    }
  }
  return false;
}

const DEFAULT_USERS: StoredUser[] = [
  {
    id: 'user-admin-1',
    email: 'admin@botik.online',
    name: 'Главный Администратор',
    passwordHash: hashPassword('admin1234'),
    createdAt: '2026-01-01T00:00:00.000Z',
    role: 'admin',
    demoBalance: 500000,
    bcsConnected: true,
    bots: INITIAL_USER_BOTS,
    globalRefreshToken: '',
    tokenVersion: 0,
  },
  {
    id: 'user-demo-1',
    email: 'trader@botik.ru',
    name: 'Александр Трейдер',
    passwordHash: hashPassword('demo1234'),
    createdAt: '2026-01-15T10:00:00.000Z',
    role: 'pro',
    demoBalance: 100000,
    bcsConnected: true,
    bots: INITIAL_USER_BOTS,
    globalRefreshToken: '',
    tokenVersion: 0,
  },
  {
    id: 'user-demo-plus',
    email: 'plus@botik.ru',
    name: 'Plus Трейдер (Расширенный)',
    passwordHash: hashPassword('plus1234'),
    createdAt: '2026-02-10T10:00:00.000Z',
    role: 'plus',
    demoBalance: 200000,
    bcsConnected: true,
    bots: INITIAL_USER_BOTS,
    globalRefreshToken: '',
    tokenVersion: 0,
  },
  {
    id: 'user-demo-2',
    email: 'demo@bcs.ru',
    name: 'Инвестор БКС',
    passwordHash: hashPassword('bcs1234'),
    createdAt: '2026-02-01T12:30:00.000Z',
    role: 'trader',
    demoBalance: 50000,
    bcsConnected: false,
    bots: INITIAL_USER_BOTS,
    globalRefreshToken: '',
    tokenVersion: 0,
  }
];

class UserStore {
  private usersFilePath: string;
  private pendingRegFilePath: string;
  private verificationCodesFilePath: string;

  private usersCache: StoredUser[] | null = null;
  private isPgActive = false;

  private pendingRegistrations: Map<string, PendingRegistrationRecord> = new Map();
  private verificationCodes: Map<string, VerificationCodeRecord> = new Map();

  constructor() {
    const stateDir = path.join(process.cwd(), 'state');
    if (!fs.existsSync(stateDir)) {
      try {
        fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      } catch (e) {
        console.error('[UserStore] Failed to create state directory', e);
      }
    }
    try { fs.chmodSync(stateDir, 0o700); } catch (_) {}
    this.usersFilePath = path.join(stateDir, 'users.json');
    this.pendingRegFilePath = path.join(stateDir, 'pending_registrations.json');
    this.verificationCodesFilePath = path.join(stateDir, 'verification_codes.json');

    this.ensureInitialized();
    this.loadPendingRegistrations();
    this.loadVerificationCodes();

    if (isPostgresConfigured()) {
      this.initializePostgres().catch((e) => {
        console.warn('[UserStore] Async PostgreSQL bootstrap notice:', e.message);
      });
    }
  }

  /**
   * Sanitizes kravkin's bot list: keeps his 2 legitimate bots (LKOH, YDEX or initial starter bots)
   * and any bot actively running in Linux OS, while purging the 165 unowned test bots (BAZA, DATA, DELI, etc.).
   */
  public sanitizeKravkinBots(bots: any[], activeProcessBotIds = new Set<string>()): { kept: any[]; purgedIds: string[] } {
    if (!Array.isArray(bots)) return { kept: [], purgedIds: [] };

    const kept: any[] = [];
    const purgedIds: string[] = [];
    const keptTickers = new Set<string>();

    for (const b of bots) {
      if (!b || !b.id) continue;
      const bId = String(b.id);
      const ticker = String(b.ticker || '').toUpperCase();
      const name = String(b.name || '');
      const isRunning = activeProcessBotIds.has(bId);

      // Keep running bots
      if (isRunning) {
        kept.push(b);
        continue;
      }

      // Check if this is a known test bot from the historical disk scan
      const isTestBot =
        ticker === 'BAZA' ||
        ticker === 'DATA' ||
        name.includes('iБАЗИС') ||
        name.includes('iАрендата');

      if (isTestBot) {
        purgedIds.push(bId);
        continue;
      }

      // Always allow default starter bots
      if (bId === 'bot-sber-1' || bId === 'bot-gazp-1') {
        if (!kept.some((k: any) => k.id === bId)) {
          kept.push(b);
        }
        continue;
      }

      // Keep all legitimate bots
      kept.push(b);
    }

    // If kept is empty, fall back to INITIAL_USER_BOTS
    if (kept.length === 0) {
      return { kept: [...INITIAL_USER_BOTS], purgedIds };
    }

    return { kept, purgedIds };
  }

  /**
   * Atomically writes data to a target JSON file via a temporary file.
   * Crucial: NEVER swallows errors (EACCES, ENOSPC, etc.) so that failed
   * disk operations fail explicitly and never report false success.
   * Ensures secure permissions (0o600) so sensitive tokens and data cannot be read by other users.
   */
  private atomicWriteJsonSync(targetPath: string, data: any): void {
    const dir = path.dirname(targetPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    try { fs.chmodSync(dir, 0o700); } catch (_) {}

    const tempPath = `${targetPath}.tmp.${Date.now()}.${Math.random().toString(36).substring(2, 8)}`;
    try {
      fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tempPath, targetPath);
      try {
        fs.chmodSync(targetPath, 0o600);
      } catch (_) {}
    } catch (err: any) {
      try {
        if (fs.existsSync(tempPath)) {
          fs.unlinkSync(tempPath);
        }
      } catch (_) {}
      console.error(`[UserStore] Fatal write error on ${targetPath}:`, err);
      throw new Error(`Ошибка записи на диск (${path.basename(targetPath)}): ${err.message || String(err)}`);
    }
  }

  private ensureInitialized(): void {
    try {
      if (!fs.existsSync(this.usersFilePath)) {
        this.saveUsers(DEFAULT_USERS);
      } else {
        // Auto-migration: upgrade any existing plaintext passwords in users.json to bcrypt hashes
        const users = this.getUsers();
        let updated = false;
        for (const u of users) {
          if (u.passwordHash && !u.passwordHash.startsWith('$2')) {
            console.log(`[UserStore] Upgrading legacy plaintext password for ${u.email} to bcrypt...`);
            u.passwordHash = hashPassword(u.passwordHash);
            updated = true;
          }
          // Auto-migration: encrypt plaintext tokens and re-encrypt enc:v1 / previous-key / legacy .master.key tokens
          const reencryptedCount = this.reencryptUserBrokerSecrets(u);
          if (reencryptedCount > 0) {
            console.log(`[UserStore] Re-encrypted ${reencryptedCount} broker token(s) for ${u.email} under active master key.`);
            updated = true;
          }
          // Auto-migration: ensure tokenVersion is set for instant session revocation
          if (u.tokenVersion === undefined || typeof u.tokenVersion !== 'number') {
            u.tokenVersion = 0;
            updated = true;
          }
        }

        // Promote explicitly configured ADMIN_EMAILS from environment (no hardcoded personal emails)
        const configuredAdmins = getConfiguredAdminEmails();
        if (configuredAdmins.size > 0) {
          for (const u of users) {
            if (configuredAdmins.has(u.email.toLowerCase()) && u.role !== 'admin') {
              u.role = 'admin';
              updated = true;
            }
          }
        }

        // Only ensure default dev admin account exists outside production
        if (process.env.NODE_ENV !== 'production') {
          const hasAdminOnline = users.some((u) => u.email.toLowerCase() === 'admin@botik.online');
          if (!hasAdminOnline) {
            users.unshift(DEFAULT_USERS[0]);
            updated = true;
          }
        }

        if (updated) {
          this.saveUsers(users);
          console.log('[UserStore] Successfully verified and updated accounts and passwords.');
        }
      }
    } catch (e: any) {
      console.error('[UserStore] Error initializing users.json:', e);
      throw e;
    }
  }

  /**
   * Re-encrypts any plaintext, enc:v1:, previous-key, or legacy .master.key broker credentials
   * belonging to a user under the currently active master key. Returns count of updated tokens.
   */
  private reencryptUserBrokerSecrets(user: StoredUser, onBotUpdated?: (bot: any) => void): number {
    let count = 0;

    if (user.globalRefreshToken && needsReencryption(user.globalRefreshToken)) {
      const updated = reencryptSensitive(user.globalRefreshToken);
      if (updated && updated !== user.globalRefreshToken) {
        user.globalRefreshToken = updated;
        count++;
      }
    }

    if (user.brokerTokens && typeof user.brokerTokens === 'object') {
      for (const [broker, token] of Object.entries(user.brokerTokens)) {
        if (typeof token === 'string' && needsReencryption(token)) {
          const updated = reencryptSensitive(token);
          if (updated && updated !== token) {
            (user.brokerTokens as Record<string, string>)[broker] = updated;
            count++;
          }
        }
      }
    }

    if (Array.isArray(user.brokerKeys)) {
      for (const keyRec of user.brokerKeys) {
        if (keyRec && typeof keyRec.token === 'string' && needsReencryption(keyRec.token)) {
          const updated = reencryptSensitive(keyRec.token);
          if (updated && updated !== keyRec.token) {
            keyRec.token = updated;
            count++;
          }
        }
      }
    }

    if (Array.isArray(user.bots)) {
      for (const bot of user.bots) {
        if (bot && typeof bot.token === 'string' && needsReencryption(bot.token)) {
          const updated = reencryptSensitive(bot.token);
          if (updated && updated !== bot.token) {
            bot.token = updated;
            count++;
            if (onBotUpdated) onBotUpdated(bot);
          }
        }
      }
    }

    return count;
  }

  /**
   * Re-encrypts all users' broker tokens under the active APP_SECRET_KEY and persists changes.
   * Useful after migrating from state/.master.key to APP_SECRET_KEY or rotating APP_SECRET_KEY.
   */
  public reencryptAllBrokerSecrets(): { usersUpdated: number; tokensReencrypted: number } {
    const users = this.getUsers();
    let usersUpdated = 0;
    let tokensReencrypted = 0;

    for (const u of users) {
      const count = this.reencryptUserBrokerSecrets(u, (bot) => {
        if (this.isPgActive) {
          this.syncBotToPostgres(u.id, bot).catch(() => {});
        }
      });
      if (count > 0) {
        usersUpdated++;
        tokensReencrypted += count;
        if (this.isPgActive) {
          this.syncUserToPostgres(u).catch(() => {});
        }
      }
    }

    if (usersUpdated > 0) {
      this.saveUsers(users);
    }

    return { usersUpdated, tokensReencrypted };
  }

  /**
   * Load unexpired pending registrations from persistent disk storage
   */
  private loadPendingRegistrations(): void {
    try {
      if (fs.existsSync(this.pendingRegFilePath)) {
        const raw = fs.readFileSync(this.pendingRegFilePath, 'utf-8');
        const list: PendingRegistrationRecord[] = JSON.parse(raw);
        if (Array.isArray(list)) {
          const now = Date.now();
          let cleaned = false;
          for (const item of list) {
            if (item && item.email && item.expiresAt > now) {
              this.pendingRegistrations.set(item.email.toLowerCase(), item);
            } else {
              cleaned = true;
            }
          }
          if (cleaned) {
            this.savePendingRegistrations();
          }
          console.log(`[UserStore] Restored ${this.pendingRegistrations.size} active pending registration(s) from disk`);
        }
      }
    } catch (e) {
      console.error('[UserStore] Error loading pending_registrations.json:', e);
    }
  }

  /**
   * Persist active pending registrations to disk atomically
   */
  private savePendingRegistrations(): void {
    const now = Date.now();
    const active: PendingRegistrationRecord[] = [];
    for (const record of this.pendingRegistrations.values()) {
      if (record.expiresAt > now) {
        active.push(record);
      }
    }
    this.atomicWriteJsonSync(this.pendingRegFilePath, active);
  }

  /**
   * Load unexpired verification codes from persistent disk storage
   */
  private loadVerificationCodes(): void {
    try {
      if (fs.existsSync(this.verificationCodesFilePath)) {
        const raw = fs.readFileSync(this.verificationCodesFilePath, 'utf-8');
        const list: VerificationCodeRecord[] = JSON.parse(raw);
        if (Array.isArray(list)) {
          const now = Date.now();
          let cleaned = false;
          for (const item of list) {
            if (item && item.key && item.expiresAt > now) {
              this.verificationCodes.set(item.key, item);
            } else {
              cleaned = true;
            }
          }
          if (cleaned) {
            this.saveVerificationCodes();
          }
          console.log(`[UserStore] Restored ${this.verificationCodes.size} active verification code(s) from disk`);
        }
      }
    } catch (e) {
      console.error('[UserStore] Error loading verification_codes.json:', e);
    }
  }

  /**
   * Persist active verification codes to disk atomically
   */
  private saveVerificationCodes(): void {
    const now = Date.now();
    const active: VerificationCodeRecord[] = [];
    for (const record of this.verificationCodes.values()) {
      if (record.expiresAt > now) {
        active.push(record);
      }
    }
    this.atomicWriteJsonSync(this.verificationCodesFilePath, active);
  }

  public getUsers(): StoredUser[] {
    if (this.usersCache && Array.isArray(this.usersCache) && this.usersCache.length > 0) {
      return this.usersCache;
    }
    try {
      if (fs.existsSync(this.usersFilePath)) {
        const raw = fs.readFileSync(this.usersFilePath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          this.usersCache = parsed;
          return parsed;
        }
      }
    } catch (e) {
      console.error('[UserStore] Failed to read users.json', e);
    }
    this.usersCache = DEFAULT_USERS;
    return DEFAULT_USERS;
  }

  /**
   * Persist users to users.json and update memory cache.
   * Re-throws any filesystem error (e.g. EACCES) to prevent false success reports.
   */
  public saveUsers(users: StoredUser[]): void {
    this.usersCache = users;
    this.atomicWriteJsonSync(this.usersFilePath, users);
  }

  public async initializePostgres(): Promise<boolean> {
    if (!isPostgresConfigured()) {
      return false;
    }
    try {
      const ok = await initPostgresSchema();
      if (!ok) return false;

      // Check if postgres already has users
      const countRes = await query<{ count: string }>('SELECT COUNT(*) AS count FROM users');
      const count = parseInt(countRes.rows[0]?.count || '0', 10);

      if (count === 0) {
        // Auto-migrate from JSON file
        const currentUsers = this.getUsers();
        if (currentUsers.length > 0) {
          console.log(`[UserStore] PostgreSQL users table is empty. Auto-migrating ${currentUsers.length} users from JSON...`);
          for (const u of currentUsers) {
            await this.syncUserToPostgres(u);
            if (Array.isArray(u.bots)) {
              for (const b of u.bots) {
                if (b && b.id) {
                  await this.syncBotToPostgres(u.id, b);
                }
              }
            }
          }
          console.log(`[UserStore] Auto-migration to PostgreSQL completed successfully.`);
        }
      } else {
        // Load authoritative data from PostgreSQL into cache and sync to json
        const usersRes = await query<any>('SELECT * FROM users ORDER BY created_at ASC');
        const botsRes = await query<any>('SELECT * FROM bots ORDER BY created_at ASC');

        const currentInMemoryUsers = this.getUsers();
        const memoryUserMap = new Map<string, StoredUser>();
        for (const mu of currentInMemoryUsers) {
          memoryUserMap.set(mu.id, mu);
          if (mu.email) memoryUserMap.set(mu.email.toLowerCase(), mu);
        }

        // 1. Identify which bots actually have living Python processes in the operating system
        const activeProcessBotIds = new Set<string>();
        const botDataDir = path.join(process.cwd(), 'bot_data');
        if (fs.existsSync(botDataDir)) {
          try {
            const dirs = fs.readdirSync(botDataDir);
            for (const d of dirs) {
              const pidPath = path.join(botDataDir, d, 'bot.pid');
              if (fs.existsSync(pidPath)) {
                try {
                  const pidStr = fs.readFileSync(pidPath, 'utf-8').trim();
                  const p = parseInt(pidStr, 10);
                  if (p) {
                    process.kill(p, 0);
                    // On Linux verify cmdline belongs to trading bot
                    let isBotProcess = true;
                    if (process.platform === 'linux') {
                      const cmdPath = `/proc/${p}/cmdline`;
                      if (fs.existsSync(cmdPath)) {
                        const cmd = fs.readFileSync(cmdPath, 'utf-8');
                        isBotProcess = cmd.includes('multik_runner.py') || cmd.includes('futures_runner.py') || cmd.includes('martingale_v3.py') || cmd.includes('python');
                      }
                    }
                    if (isBotProcess) {
                      activeProcessBotIds.add(d);
                    }
                  }
                } catch (_) {
                  // Clean stale PID file of dead process
                  try { fs.unlinkSync(pidPath); } catch (_) {}
                }
              }
            }
          } catch (_) {}
        }

        // 2. Identify and purge unowned ghost test bots that were previously dumped to kravkin3
        const kravkinUser = usersRes.rows.find((r: any) => r.email.toLowerCase() === 'kravkin3@gmail.com');
        const ghostBotsToPurgeFromKravkin = new Set<string>();

        if (kravkinUser) {
          const allKravkinBots = botsRes.rows.filter((b: any) => b.user_id === kravkinUser.id);
          const mappedBots = allKravkinBots.map((b: any) => {
            const cfg = typeof b.config === 'object' && b.config !== null ? b.config : JSON.parse(b.config || '{}');
            return { ...cfg, id: b.id };
          });
          const { purgedIds } = this.sanitizeKravkinBots(mappedBots, activeProcessBotIds);

          for (const pid of purgedIds) {
            ghostBotsToPurgeFromKravkin.add(pid);
          }

          if (ghostBotsToPurgeFromKravkin.size > 0) {
            console.log(`[UserStore] Purging ${ghostBotsToPurgeFromKravkin.size} unowned ghost bots from kravkin3 in PostgreSQL...`);
            const pIds = Array.from(ghostBotsToPurgeFromKravkin);
            query('DELETE FROM bots WHERE id = ANY($1::text[]) AND user_id = $2', [pIds, kravkinUser.id]).catch(() => {});
          }
        }

        const botsByUserId = new Map<string, any[]>();
        for (const b of botsRes.rows) {
          if (ghostBotsToPurgeFromKravkin.has(b.id)) continue; // Skip purged ghost bots!
          const list = botsByUserId.get(b.user_id) || [];
          let cfg = typeof b.config === 'object' && b.config !== null ? b.config : JSON.parse(b.config || '{}');
          if (b.state) {
            cfg.state = typeof b.state === 'object' ? b.state : JSON.parse(b.state || '{}');
          }

          // Enrich any missing (undefined) Multik fields from bot_data/<id>/config.json or state.multik_state without overwriting user settings
          const beforeKeysCount = Object.keys(cfg).filter(k => cfg[k] !== undefined).length;
          cfg = this.mergeBotConfigPreservingDefined({}, cfg, b.id);
          const afterKeysCount = Object.keys(cfg).filter(k => cfg[k] !== undefined).length;

          // Ensure Multik bots have E = 0 so no phantom budget appears
          let needsSync = afterKeysCount > beforeKeysCount;
          if ((cfg.botType === 'multik' || cfg.botType === 'futures') && cfg.E !== 0) {
            cfg.E = 0;
            needsSync = true;
          }
          if (needsSync) {
            b.config = cfg;
            this.syncBotToPostgres(b.user_id, cfg).catch(() => {});
          }

          list.push(cfg);
          botsByUserId.set(b.user_id, list);
        }

        // 3. Auto-healing: ONLY discover bots from bot_data if they are ACTIVELY RUNNING in Linux
        // (like Vladimir's running bots) and have an explicit matching user.
        // We NEVER dump unowned dead directories to kravkin3 or any user.
        for (const d of activeProcessBotIds) {
          const cfgPath = path.join(botDataDir, d, 'config.json');
          let cfg: any = null;
          if (fs.existsSync(cfgPath)) {
            try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')); } catch (_) {}
          }
          if (!cfg) {
            // Check state.json
            const stPath = path.join(botDataDir, d, 'state.json');
            if (fs.existsSync(stPath)) {
              try {
                const st = JSON.parse(fs.readFileSync(stPath, 'utf-8'));
                if (st && st.bot_id) {
                  cfg = this.mergeBotConfigPreservingDefined({}, {
                    id: st.bot_id,
                    ticker: st.ticker || 'UNKNOWN',
                    name: st.name || `Робот ${st.ticker || st.bot_id}`,
                    botType: st.bot_type || (st.futures_state ? 'futures' : (st.multik_state ? 'multik' : 'antigeil'))
                  }, d);
                }
              } catch (_) {}
            }
          }

          if (cfg && cfg.id && !botsRes.rows.some((r: any) => r.id === cfg.id)) {
            let ownerId = cfg.userId;
            if (!ownerId && cfg.userEmail) {
              const u = usersRes.rows.find((r: any) => r.email.toLowerCase() === cfg.userEmail.toLowerCase());
              if (u) ownerId = u.id;
            }

            // Only auto-heal if owner is explicitly known (never fallback to kravkin3)
            if (ownerId) {
              console.log(`[UserStore] Auto-healing active bot ${cfg.id} (${cfg.name || cfg.ticker}) to user ${ownerId} in PostgreSQL...`);
              if ((cfg.botType === 'multik' || cfg.botType === 'futures') && cfg.E !== 0) {
                cfg.E = 0;
              }
              const list = botsByUserId.get(ownerId) || [];
              if (!list.some(existing => existing.id === cfg.id)) {
                list.push(cfg);
                botsByUserId.set(ownerId, list);
              }
              this.syncBotToPostgres(ownerId, cfg).catch(() => {});
            }
          }
        }

        // 4. Deduplicate bots: ensure kravkin3's bots are NOT cloned into admin@botik.online
        const adminUser = usersRes.rows.find((r: any) => r.email.toLowerCase() === 'admin@botik.online');
        if (adminUser && kravkinUser) {
          const adminBots = botsByUserId.get(adminUser.id) || [];
          const kravkinBots = botsByUserId.get(kravkinUser.id) || [];
          const kravkinBotIds = new Set(kravkinBots.map((b: any) => b.id));

          // Remove any bot from admin@botik.online that exists in kravkin3's bots or belongs to T / SGZH
          const cleanedAdminBots = adminBots.filter((b: any) => {
            if (kravkinBotIds.has(b.id)) return false;
            if (['SGZH', 'T'].includes(b.ticker?.toUpperCase()) && b.id !== 'bot-sber-1' && b.id !== 'bot-gazp-1') {
              if (!kravkinBotIds.has(b.id)) {
                kravkinBots.push(b);
                kravkinBotIds.add(b.id);
                this.syncBotToPostgres(kravkinUser.id, b).catch(() => {});
              }
              return false;
            }
            return true;
          });
          botsByUserId.set(adminUser.id, cleanedAdminBots);
          botsByUserId.set(kravkinUser.id, kravkinBots);

          // Update PostgreSQL bots table so user_id is kravkinUser.id for these bots
          for (const kb of kravkinBots) {
            query('UPDATE bots SET user_id = $1 WHERE id = $2', [kravkinUser.id, kb.id]).catch(() => {});
          }
        }

        const loadedUsers: StoredUser[] = usersRes.rows.map((row) => {
          const mem = memoryUserMap.get(row.id) || memoryUserMap.get(row.email.toLowerCase());
          const pgBrokerTokens = typeof row.broker_tokens === 'object' && row.broker_tokens !== null
            ? row.broker_tokens
            : JSON.parse(row.broker_tokens || '{}');
          // Preserve tokens from disk/memory if PostgreSQL lacked them
          const mergedTokens = { ...(mem?.brokerTokens || {}), ...pgBrokerTokens };

          const pgBrokerKeys = Array.isArray(row.broker_keys)
            ? row.broker_keys
            : (typeof row.broker_keys === 'string' ? JSON.parse(row.broker_keys || '[]') : []);
          const mergedKeys = (pgBrokerKeys && pgBrokerKeys.length > 0) ? pgBrokerKeys : (mem?.brokerKeys || []);

          let parsedNotificationPrefs: UserNotificationPreferences | undefined;
          if (typeof row.notification_preferences === 'object' && row.notification_preferences !== null) {
            parsedNotificationPrefs = row.notification_preferences;
          } else if (typeof row.notification_preferences === 'string' && row.notification_preferences.trim().length > 0) {
            try {
              parsedNotificationPrefs = JSON.parse(row.notification_preferences);
            } catch (_) {}
          }
          if (!parsedNotificationPrefs && mem?.notificationPreferences) {
            parsedNotificationPrefs = mem.notificationPreferences;
          }
          if (!parsedNotificationPrefs) {
            parsedNotificationPrefs = cloneDefaultNotificationPreferences();
          } else {
            const basePrefs = cloneDefaultNotificationPreferences();
            parsedNotificationPrefs = {
              telegram: {
                ...basePrefs.telegram,
                ...(parsedNotificationPrefs.telegram || {}),
                categories: {
                  ...basePrefs.telegram.categories,
                  ...(parsedNotificationPrefs.telegram?.categories || {}),
                },
              },
              email: {
                ...basePrefs.email,
                ...(parsedNotificationPrefs.email || {}),
                categories: {
                  ...basePrefs.email.categories,
                  ...(parsedNotificationPrefs.email?.categories || {}),
                },
              },
              inApp: {
                ...basePrefs.inApp,
                ...(parsedNotificationPrefs.inApp || {}),
              },
            };
          }

          const telegramChatId = row.telegram_chat_id || mem?.telegramChatId || parsedNotificationPrefs?.telegram?.chatId || undefined;
          const telegramUsername = row.telegram_username || mem?.telegramUsername || parsedNotificationPrefs?.telegram?.username || undefined;

          if (telegramChatId && parsedNotificationPrefs.telegram) {
            parsedNotificationPrefs.telegram.chatId = telegramChatId;
            parsedNotificationPrefs.telegram.enabled = true;
          }
          if (telegramUsername && parsedNotificationPrefs.telegram) {
            parsedNotificationPrefs.telegram.username = telegramUsername;
          }

          return {
            id: row.id,
            email: row.email,
            name: row.name,
            avatar: row.avatar || '',
            passwordHash: row.password_hash,
            createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
            role: row.role,
            demoBalance: parseFloat(row.demo_balance) || 0,
            bonusBalance: parseFloat(row.bonus_balance) || 0,
            bcsConnected: !!row.bcs_connected,
            emailVerified: !!row.email_verified,
            bots: botsByUserId.get(row.id) || [],
            globalRefreshToken: row.global_refresh_token || mem?.globalRefreshToken || '',
            brokerTokens: mergedTokens,
            brokerKeys: mergedKeys,
            customPresets: Array.isArray(row.custom_presets) ? row.custom_presets : (typeof row.custom_presets === 'string' ? JSON.parse(row.custom_presets) : []),
            tokenVersion: row.token_version || 0,
            telegramChatId,
            telegramUsername,
            notificationPreferences: parsedNotificationPrefs,
            planExpiresAt: row.plan_expires_at ? new Date(row.plan_expires_at).toISOString() : mem?.planExpiresAt || null,
            planStartedAt: row.plan_started_at ? new Date(row.plan_started_at).toISOString() : mem?.planStartedAt || null,
            subscriptionStatus: row.subscription_status || mem?.subscriptionStatus || (row.role === 'trader' ? 'free' : 'active')
          };
        });

        // Re-encrypt any legacy/previous/file-key broker tokens under the active APP_SECRET_KEY
        // and persist newly merged tokens or healed bots back to PostgreSQL
        let pgReencryptedTotal = 0;
        for (const lu of loadedUsers) {
          const count = this.reencryptUserBrokerSecrets(lu, (bot) => {
            this.syncBotToPostgres(lu.id, bot).catch(() => {});
          });
          pgReencryptedTotal += count;
          this.syncUserToPostgres(lu).catch(() => {});
        }
        if (pgReencryptedTotal > 0) {
          console.log(`[UserStore] Auto-migrated ${pgReencryptedTotal} broker token(s) under active master key.`);
        }

        this.usersCache = loadedUsers;
        this.atomicWriteJsonSync(this.usersFilePath, loadedUsers);
        console.log(`[UserStore] Authoritative state loaded from PostgreSQL: ${loadedUsers.length} user(s), ${botsRes.rows.length} bot(s).`);

        // Migrate any unmigrated states from disk to PostgreSQL
        this.syncDiskStatesToPostgres().catch(() => {});
      }

      this.isPgActive = true;
      return true;
    } catch (err: any) {
      console.error('[UserStore] Error initializing PostgreSQL sync:', err.message);
      return false;
    }
  }

  /**
   * Миграция существующих файлов state.json с диска в базу данных PostgreSQL
   */
  public async syncDiskStatesToPostgres(): Promise<void> {
    if (!isPostgresConfigured()) return;
    try {
      const botDataDir = path.join(process.cwd(), 'bot_data');
      if (fs.existsSync(botDataDir)) {
        const dirs = fs.readdirSync(botDataDir);
        for (const botId of dirs) {
          const statePath = path.join(botDataDir, botId, 'state.json');
          if (fs.existsSync(statePath)) {
            try {
              const state = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
              if (state && typeof state === 'object' && Object.keys(state).length > 0) {
                await query(
                  `UPDATE bots SET state = $1, updated_at = NOW() WHERE id = $2 AND (state = '{}'::jsonb OR state IS NULL)`,
                  [JSON.stringify(state), botId]
                );
              }
            } catch (_) {}
          }
        }
      }
    } catch (e: any) {
      console.warn('[UserStore] Disk states migration to PostgreSQL notice:', e.message);
    }
  }

  /**
   * Находит бота по его ID среди всех пользователей
   */
  public findBotById(botId: string): any | undefined {
    for (const u of this.getUsers()) {
      if (Array.isArray(u.bots)) {
        const b = u.bots.find((bot: any) => bot.id === botId);
        if (b) return b;
      }
    }
    return undefined;
  }

  /**
   * Обновляет и сохраняет состояние бота напрямую в PostgreSQL
   */
  public async updateBotStateInPostgres(botId: string, state: any): Promise<boolean> {
    if (!state || typeof state !== 'object') return false;

    // Обновляем в локальном кэше памяти
    for (const u of this.getUsers()) {
      if (Array.isArray(u.bots)) {
        const b = u.bots.find((bot: any) => bot.id === botId);
        if (b) {
          b.state = { ...(b.state || {}), ...state, updated_at: new Date().toISOString() };
          break;
        }
      }
    }

    if (isPostgresConfigured()) {
      try {
        await query(
          `UPDATE bots SET state = $1, updated_at = NOW() WHERE id = $2`,
          [JSON.stringify(state), botId]
        );
        return true;
      } catch (err: any) {
        console.error(`[UserStore] Ошибка сохранения состояния бота в PostgreSQL (${botId}):`, err.message);
      }
    }
    return false;
  }

  /**
   * Получает актуальное состояние бота из PostgreSQL
   */
  public async getBotStateFromPostgres(botId: string): Promise<any> {
    if (isPostgresConfigured()) {
      try {
        const res = await query<any>('SELECT state FROM bots WHERE id = $1', [botId]);
        if (res.rows.length > 0 && res.rows[0].state) {
          const s = res.rows[0].state;
          return typeof s === 'object' ? s : JSON.parse(s);
        }
      } catch (err: any) {
        console.error(`[UserStore] Ошибка чтения состояния бота из PostgreSQL (${botId}):`, err.message);
      }
    }
    const b = this.findBotById(botId);
    return b?.state || null;
  }

  /**
   * Обновляет статус выполнения и PID бота напрямую в PostgreSQL
   */
  public async updateBotStatusInPostgres(botId: string, status: 'running' | 'stopped', pid: number | null): Promise<void> {
    if (!isPostgresConfigured()) return;
    try {
      await query(
        `UPDATE bots SET status = $1, pid = $2, updated_at = NOW() WHERE id = $3`,
        [status, pid, botId]
      );
    } catch (err: any) {
      console.error(`[UserStore] Ошибка обновления статуса бота в PostgreSQL (${botId}):`, err.message);
    }
  }

  /**
   * Безопасно очищает устаревшие файлы сирот/призраков на диске и непривязанные тестовые боты
   */
  public async cleanGhostBots(): Promise<{ deletedCount: number; deletedIds: string[] }> {
    const users = this.getUsers();
    const deletedIds: string[] = [];
    const protectedIds = new Set(['bot-sber-1', 'bot-gazp-1']);
    const botDataDir = path.join(process.cwd(), 'bot_data');

    // 1. Очищаем ошибочно привязанные старые тестовые боты у kravkin3
    const kravkin = users.find((u) => u.email.toLowerCase() === 'kravkin3@gmail.com');
    if (kravkin && Array.isArray(kravkin.bots)) {
      const { kept, purgedIds } = this.sanitizeKravkinBots(kravkin.bots);
      if (purgedIds.length > 0) {
        kravkin.bots = kept;
        deletedIds.push(...purgedIds);
        this.saveUsers(users);
        if (isPostgresConfigured()) {
          query('DELETE FROM bots WHERE id = ANY($1::text[]) AND user_id = $2', [purgedIds, kravkin.id]).catch(() => {});
        }
      }
    }

    // 2. Собираем актуальные ID ботов всех пользователей
    const allKnownUserBotIds = new Set<string>(['bot-sber-1', 'bot-gazp-1']);
    for (const u of users) {
      if (Array.isArray(u.bots)) {
        for (const b of u.bots) {
          if (b && b.id) allKnownUserBotIds.add(b.id);
        }
      }
    }

    if (fs.existsSync(botDataDir)) {
      try {
        const dirs = fs.readdirSync(botDataDir);
        for (const d of dirs) {
          // Если папка не принадлежит ни одному известному боту пользователя
          if (!allKnownUserBotIds.has(d)) {
            const pidPath = path.join(botDataDir, d, 'bot.pid');
            let isAlive = false;
            if (fs.existsSync(pidPath)) {
              try {
                const pid = parseInt(fs.readFileSync(pidPath, 'utf-8').trim(), 10);
                if (pid) {
                  process.kill(pid, 0);
                  isAlive = true;
                }
              } catch (_) {}
            }

            // Если процесс мертв и папка безнадзорна — полностью удаляем мертвые сиротские данные и папку
            if (!isAlive) {
              deletedIds.push(d);
              try {
                const orphanDir = path.join(botDataDir, d);
                if (fs.existsSync(orphanDir)) {
                  fs.rmSync(orphanDir, { recursive: true, force: true });
                }
              } catch (_) {}
            }
          }
        }
      } catch (_) {}
    }

    if (isPostgresConfigured() && deletedIds.length > 0) {
      try {
        for (const botId of deletedIds) {
          // Удаляем только записи в таблице bots, которые не принадлежат ни одному зарегистрированному пользователю
          await query('DELETE FROM bots WHERE id = $1 AND user_id NOT IN (SELECT id FROM users)', [botId]);
        }
      } catch (err: any) {
        console.error('[UserStore] Error pruning orphan records from PostgreSQL:', err.message);
      }
    }

    console.log(`[UserStore] Очищено ${deletedIds.length} безнадзорных дисковых данных сирот.`);
    return { deletedCount: deletedIds.length, deletedIds };
  }

  public async syncUserToPostgres(user: StoredUser): Promise<void> {
    if (!isPostgresConfigured()) return;
    try {
      await query(
        `INSERT INTO users (
          id, email, name, avatar, password_hash, role, demo_balance,
          bcs_connected, email_verified, global_refresh_token, broker_tokens,
          broker_keys, custom_presets, token_version, telegram_chat_id, telegram_username, notification_preferences, bonus_balance,
          plan_expires_at, plan_started_at, subscription_status, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, NOW())
        ON CONFLICT (id) DO UPDATE SET
          email = EXCLUDED.email,
          name = EXCLUDED.name,
          avatar = EXCLUDED.avatar,
          password_hash = EXCLUDED.password_hash,
          role = EXCLUDED.role,
          demo_balance = EXCLUDED.demo_balance,
          bcs_connected = EXCLUDED.bcs_connected,
          email_verified = EXCLUDED.email_verified,
          global_refresh_token = EXCLUDED.global_refresh_token,
          broker_tokens = EXCLUDED.broker_tokens,
          broker_keys = EXCLUDED.broker_keys,
          custom_presets = EXCLUDED.custom_presets,
          token_version = EXCLUDED.token_version,
          telegram_chat_id = EXCLUDED.telegram_chat_id,
          telegram_username = EXCLUDED.telegram_username,
          notification_preferences = EXCLUDED.notification_preferences,
          bonus_balance = EXCLUDED.bonus_balance,
          plan_expires_at = EXCLUDED.plan_expires_at,
          plan_started_at = EXCLUDED.plan_started_at,
          subscription_status = EXCLUDED.subscription_status,
          updated_at = NOW()`,
        [
          user.id,
          user.email.trim().toLowerCase(),
          user.name || user.email.split('@')[0],
          user.avatar || '',
          user.passwordHash || '',
          user.role || 'trader',
          typeof user.demoBalance === 'number' ? user.demoBalance : 100000,
          !!user.bcsConnected,
          user.emailVerified !== false,
          user.globalRefreshToken || '',
          JSON.stringify(user.brokerTokens || {}),
          JSON.stringify(user.brokerKeys || []),
          JSON.stringify(user.customPresets || []),
          user.tokenVersion || 0,
          user.telegramChatId || null,
          user.telegramUsername || null,
          JSON.stringify(user.notificationPreferences || DEFAULT_NOTIFICATION_PREFERENCES),
          typeof user.bonusBalance === 'number' ? user.bonusBalance : 0,
          user.planExpiresAt ? new Date(user.planExpiresAt) : null,
          user.planStartedAt ? new Date(user.planStartedAt) : null,
          user.subscriptionStatus || (user.role === 'trader' ? 'free' : 'active'),
          user.createdAt ? new Date(user.createdAt) : new Date()
        ]
      );
    } catch (err: any) {
      console.error(`[UserStore] PostgreSQL sync error for user ${user.id}:`, err.message);
    }
  }

  public async syncBotToPostgres(userId: string, bot: any, forceReplaceState = false): Promise<void> {
    if (!isPostgresConfigured()) return;
    try {
      const botId = String(bot.id);
      const name = String(bot.name || `Робот ${bot.ticker || 'SBER'}`);
      const ticker = String(bot.ticker || 'SBER').toUpperCase();
      const createdAt = bot.createdAt ? new Date(bot.createdAt) : new Date();
      const updatedAt = bot.updatedAt ? new Date(bot.updatedAt) : new Date();

      const botState = bot.state || {};
      const stateUpdateSql = forceReplaceState
        ? 'state = EXCLUDED.state,'
        : "state = CASE WHEN EXCLUDED.state != '{}'::jsonb THEN EXCLUDED.state ELSE bots.state END,";

      await query(
        `INSERT INTO bots (id, user_id, name, ticker, config, state, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           ticker = EXCLUDED.ticker,
           config = EXCLUDED.config,
           ${stateUpdateSql}
           updated_at = EXCLUDED.updated_at
         WHERE bots.user_id = EXCLUDED.user_id`,
        [
          botId,
          userId,
          name,
          ticker,
          JSON.stringify(bot),
          JSON.stringify(botState),
          createdAt,
          updatedAt
        ]
      );
    } catch (err: any) {
      console.error(`[UserStore] PostgreSQL sync error for bot ${bot.id}:`, err.message);
    }
  }

  public async deleteBotFromPostgres(botId: string): Promise<void> {
    if (!isPostgresConfigured()) return;
    try {
      await query('DELETE FROM bots WHERE id = $1', [botId]);
    } catch (err: any) {
      console.error(`[UserStore] PostgreSQL delete error for bot ${botId}:`, err.message);
    }
  }

  public async deleteUserFromPostgres(userId: string): Promise<void> {
    if (!isPostgresConfigured()) return;
    try {
      await query('DELETE FROM users WHERE id = $1', [userId]);
    } catch (err: any) {
      console.error(`[UserStore] PostgreSQL delete error for user ${userId}:`, err.message);
    }
  }

  public verifyPassword(password: string, storedHash: string): boolean {
    return verifyPassword(password, storedHash);
  }

  public async verifyPasswordAsync(password: string, storedHash: string): Promise<boolean> {
    return verifyPasswordAsync(password, storedHash);
  }

  public findByEmail(email: string): StoredUser | undefined {
    const cleanEmail = email.trim().toLowerCase();
    const users = this.getUsers();
    return users.find((u) => u.email.toLowerCase() === cleanEmail);
  }

  public findById(id: string): StoredUser | undefined {
    if (!id) return undefined;
    const users = this.getUsers();
    return users.find((u) => u.id === id);
  }

  public findByEmailOrId(identifier: string): StoredUser | undefined {
    if (!identifier) return undefined;
    const clean = identifier.trim().toLowerCase();
    const users = this.getUsers();
    return users.find((u) => u.id === identifier || u.email.toLowerCase() === clean);
  }

  public createUser(params: { email: string; name: string; password?: string; passwordHash?: string }): StoredUser {
    const cleanEmail = params.email.trim().toLowerCase();
    const cleanName = params.name.trim() || cleanEmail.split('@')[0];

    const users = this.getUsers();
    const existing = users.find((u) => u.email.toLowerCase() === cleanEmail);
    if (existing) {
      throw new Error('Пользователь с таким email уже зарегистрирован.');
    }

    let finalPasswordHash = params.passwordHash;
    if (!finalPasswordHash) {
      const cleanPassword = (params.password || '').trim();
      if (cleanPassword.length < MIN_PASSWORD_LENGTH) {
        throw new Error(`Пароль должен содержать минимум ${MIN_PASSWORD_LENGTH} символов`);
      }
      finalPasswordHash = hashPassword(cleanPassword);
    }

    const isAdminEmail = isConfiguredAdminEmail(cleanEmail);

    const newUser: StoredUser = {
      id: `user-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      email: cleanEmail,
      name: cleanName,
      passwordHash: finalPasswordHash,
      createdAt: new Date().toISOString(),
      role: isAdminEmail ? 'admin' : 'trader',
      demoBalance: 100000,
      bcsConnected: false,
      emailVerified: true,
      bots: [],
      globalRefreshToken: '',
      customPresets: [],
      tokenVersion: 0,
    };

    users.push(newUser);
    // Crucial: saveUsers will throw if write fails (e.g. EACCES), propagating to the caller
    this.saveUsers(users);
    this.syncUserToPostgres(newUser).catch((err) => {
      console.error('[UserStore] Error syncing new user to Postgres:', err.message);
    });
    return newUser;
  }

  public getUserData(identifier: string): {
    bots: any[];
    globalRefreshToken: string;
    customPresets: any[];
    user?: any;
    hasToken: boolean;
    maskedToken: string;
    maskedBrokerTokens: Record<string, string>;
    brokerKeys: BrokerApiKeyRecord[];
  } | null {
    const user = this.findByEmailOrId(identifier);
    if (!user) {
      return null;
    }

    const bots = sanitizeBotConfigsForClient(user.bots);
    const storedGlobal = user.globalRefreshToken || '';
    const decryptedGlobal = storedGlobal
      ? (isEncryptedPayload(storedGlobal) ? (decryptSensitive(storedGlobal) || '') : storedGlobal)
      : '';
    const hasToken = decryptedGlobal.trim().length > 10 || isEncryptedPayload(storedGlobal);
    const masked = decryptedGlobal.trim().length > 0
      ? safeMaskedTokenForClient(decryptedGlobal, maskToken)
      : (isEncryptedPayload(storedGlobal) ? '••••••••' : '');

    const maskedBrokerTokens = this.getMaskedBrokerTokens(user.id);
    if (masked && !maskedBrokerTokens.bcs) {
      maskedBrokerTokens.bcs = masked;
    }

    const brokerKeys = this.getUserBrokerKeys(user.id);

    return {
      bots,
      // For security against XSS: NEVER return the raw plaintext or encrypted token over the API!
      globalRefreshToken: masked,
      hasToken,
      maskedToken: masked,
      maskedBrokerTokens,
      brokerKeys,
      customPresets: user.customPresets || [],
      user: this.sanitize(user)
    };
  }

  /**
   * Internal server-only method: gets the raw decrypted token for bot processes
   */
  public getDecryptedToken(identifier: string): string {
    const user = this.findByEmailOrId(identifier);
    if (!user || !user.globalRefreshToken) return '';
    const clean = user.globalRefreshToken.trim();
    return decryptSensitive(clean) || clean;
  }

  /**
   * Auto-migrates flat legacy broker tokens into named BrokerApiKeyRecord profiles
   */
  public ensureBrokerKeysMigrated(user: StoredUser): BrokerApiKeyRecord[] {
    if (Array.isArray(user.brokerKeys) && user.brokerKeys.length > 0) {
      return user.brokerKeys;
    }

    const keys: BrokerApiKeyRecord[] = [];
    const now = new Date().toISOString();

    // 1. BCS
    const bcsToken = user.brokerTokens?.bcs || user.globalRefreshToken;
    if (bcsToken && bcsToken.trim().length > 10) {
      keys.push({
        id: `key-bcs-${user.id.substring(0, 8)}`,
        broker: 'bcs',
        name: 'Основной БКС',
        token: bcsToken.trim(),
        isDefault: true,
        createdAt: user.createdAt || now,
        updatedAt: now
      });
    }

    // 2. Tinkoff
    if (user.brokerTokens?.tinkoff && user.brokerTokens.tinkoff.trim().length > 10) {
      keys.push({
        id: `key-tinkoff-${user.id.substring(0, 8)}`,
        broker: 'tinkoff',
        name: 'Основной Т-Банк',
        token: user.brokerTokens.tinkoff.trim(),
        isDefault: true,
        createdAt: user.createdAt || now,
        updatedAt: now
      });
    }

    // 3. Finam
    if (user.brokerTokens?.finam && user.brokerTokens.finam.trim().length > 10) {
      keys.push({
        id: `key-finam-${user.id.substring(0, 8)}`,
        broker: 'finam',
        name: 'Основной Финам',
        token: user.brokerTokens.finam.trim(),
        isDefault: true,
        createdAt: user.createdAt || now,
        updatedAt: now
      });
    }

    // 4. Alor
    if (user.brokerTokens?.alor && user.brokerTokens.alor.trim().length > 10) {
      keys.push({
        id: `key-alor-${user.id.substring(0, 8)}`,
        broker: 'alor',
        name: 'Основной Алор',
        token: user.brokerTokens.alor.trim(),
        isDefault: true,
        createdAt: user.createdAt || now,
        updatedAt: now
      });
    }

    user.brokerKeys = keys;
    return keys;
  }

  /**
   * Returns masked broker keys for client UI display
   */
  public getUserBrokerKeys(identifier: string): BrokerApiKeyRecord[] {
    const user = this.findByEmailOrId(identifier);
    if (!user) return [];
    const keys = this.ensureBrokerKeysMigrated(user);

    return keys.map((k) => {
      const stored = k.token || '';
      const dec = stored
        ? (isEncryptedPayload(stored) ? (decryptSensitive(stored) || '') : stored)
        : '';
      const masked = dec ? safeMaskedTokenForClient(dec, maskToken) : (isEncryptedPayload(stored) ? '••••••••' : '');
      return sanitizeBrokerKeyForClient(k, masked) as BrokerApiKeyRecord;
    });
  }

  /**
   * Internal server-only method: gets a specific key with decrypted token
   */
  public getDecryptedBrokerKey(identifier: string, keyId: string): { key: BrokerApiKeyRecord; decryptedToken: string } | null {
    const user = this.findByEmailOrId(identifier);
    if (!user) return null;
    const keys = this.ensureBrokerKeysMigrated(user);
    const found = keys.find((k) => k.id === keyId);
    if (!found) return null;

    const dec = decryptSensitive(found.token) || found.token;
    return {
      key: { ...found },
      decryptedToken: dec
    };
  }

  /**
   * Internal server-only method: gets raw decrypted broker token by broker or optional keyId
   */
  public getDecryptedBrokerToken(identifier: string, broker: string, keyId?: string): string {
    const user = this.findByEmailOrId(identifier);
    if (!user) return '';
    const bKey = (broker || 'bcs').toLowerCase().trim();

    // 1. If keyId specified explicitly, retrieve strictly by that keyId (never silently fall back to another key)
    if (keyId) {
      const resolved = this.getDecryptedBrokerKey(identifier, keyId);
      if (resolved && resolved.decryptedToken && isSameBroker(resolved.key?.broker, bKey)) {
        return resolved.decryptedToken;
      }
      return '';
    }

    // 2. Check brokerKeys: look for default key for this broker
    const keys = this.ensureBrokerKeysMigrated(user);
    const defaultKey = keys.find((k) => k.broker === bKey && k.isDefault) || keys.find((k) => k.broker === bKey);
    if (defaultKey && defaultKey.token) {
      const dec = decryptSensitive(defaultKey.token) || defaultKey.token;
      if (dec) return dec.trim();
    }

    // 3. Fallback to legacy
    if (bKey === 'bcs') {
      return this.getDecryptedToken(identifier);
    }
    if (user.brokerTokens && user.brokerTokens[bKey]) {
      const clean = user.brokerTokens[bKey].trim();
      return decryptSensitive(clean) || clean;
    }
    return '';
  }

  /**
   * Saves or updates a named broker key
   */
  public saveBrokerKey(identifier: string, data: {
    id?: string;
    broker: 'bcs' | 'tinkoff' | 'finam' | 'alor';
    name: string;
    token?: string;
    accountId?: string;
    isDefault?: boolean;
  }): { success: boolean; key?: BrokerApiKeyRecord; keys: BrokerApiKeyRecord[]; error?: string } {
    const users = this.getUsers();
    const idx = users.findIndex((u) => u.id === identifier || u.email.toLowerCase() === identifier.trim().toLowerCase());
    if (idx === -1) return { success: false, error: 'Пользователь не найден', keys: [] };

    const user = users[idx];
    this.ensureBrokerKeysMigrated(user);
    if (!user.brokerKeys) user.brokerKeys = [];

    const now = new Date().toISOString();
    const bKey = (data.broker || 'bcs').toLowerCase() as 'bcs' | 'tinkoff' | 'finam' | 'alor';
    const cleanName = (data.name || '').trim() || `Ключ ${bKey.toUpperCase()}`;
    const cleanAccountId = (data.accountId || '').trim();

    let targetId = data.id;
    let existingKey = targetId ? user.brokerKeys.find((k) => k.id === targetId) : undefined;

    let encryptedToken = existingKey ? existingKey.token : '';

    if (data.token) {
      const raw = data.token.trim();
      if (!raw.includes('••••') && !raw.includes('***') && raw.length > 5) {
        encryptedToken = encryptSensitive(raw);
      }
    }

    if (!encryptedToken) {
      return { success: false, error: 'Необходимо указать действующий токен', keys: this.getUserBrokerKeys(user.id) };
    }

    // Determine if this key should be default
    const brokerKeysForThisBroker = user.brokerKeys.filter((k) => k.broker === bKey);
    const shouldBeDefault = data.isDefault !== undefined
      ? Boolean(data.isDefault)
      : (brokerKeysForThisBroker.length === 0 || (existingKey && existingKey.isDefault));

    if (shouldBeDefault) {
      for (const k of user.brokerKeys) {
        if (k.broker === bKey) {
          k.isDefault = false;
        }
      }
    }

    let finalKey: BrokerApiKeyRecord;

    if (existingKey) {
      existingKey.name = cleanName;
      existingKey.broker = bKey;
      existingKey.token = encryptedToken;
      existingKey.accountId = cleanAccountId;
      existingKey.isDefault = shouldBeDefault;
      existingKey.updatedAt = now;
      finalKey = existingKey;
    } else {
      targetId = targetId || `key-${bKey}-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`;
      finalKey = {
        id: targetId,
        broker: bKey,
        name: cleanName,
        token: encryptedToken,
        accountId: cleanAccountId,
        isDefault: shouldBeDefault,
        createdAt: now,
        updatedAt: now
      };
      user.brokerKeys.push(finalKey);
    }

    // If this key is default, also sync to legacy brokerTokens/globalRefreshToken for backward compatibility
    if (shouldBeDefault) {
      if (!user.brokerTokens) user.brokerTokens = {};
      user.brokerTokens[bKey] = encryptedToken;
      if (bKey === 'bcs') {
        user.globalRefreshToken = encryptedToken;
        user.bcsConnected = true;
      }
    }

    this.saveUsers(users);
    this.syncUserToPostgres(user).catch((err) => {
      console.error(`[UserStore] Ошибка синхронизации ключей в PostgreSQL (${user.email}):`, err.message);
    });

    const storedFinalToken = typeof finalKey.token === 'string' ? finalKey.token.trim() : '';
    const decFinalToken = storedFinalToken ? decryptSensitive(storedFinalToken) : '';
    const maskedFinalToken = decFinalToken
      ? safeMaskedTokenForClient(decFinalToken, maskToken)
      : (isEncryptedPayload(storedFinalToken) ? '••••••••' : '');

    return {
      success: true,
      key: sanitizeBrokerKeyForClient(finalKey, maskedFinalToken) as BrokerApiKeyRecord,
      keys: this.getUserBrokerKeys(user.id)
    };
  }

  /**
   * Deletes a named broker key
   */
  public deleteBrokerKey(identifier: string, keyId: string): { success: boolean; keys: BrokerApiKeyRecord[]; error?: string } {
    const users = this.getUsers();
    const idx = users.findIndex((u) => u.id === identifier || u.email.toLowerCase() === identifier.trim().toLowerCase());
    if (idx === -1) return { success: false, error: 'Пользователь не найден', keys: [] };

    const user = users[idx];
    this.ensureBrokerKeysMigrated(user);
    if (!user.brokerKeys) user.brokerKeys = [];

    const keyIndex = user.brokerKeys.findIndex((k) => k.id === keyId);
    if (keyIndex === -1) {
      return { success: false, error: 'Ключ не найден', keys: this.getUserBrokerKeys(user.id) };
    }

    const deleted = user.brokerKeys.splice(keyIndex, 1)[0];

    // If deleted key was default, promote next key of same broker if exists
    if (deleted.isDefault) {
      const remainingForBroker = user.brokerKeys.filter((k) => k.broker === deleted.broker);
      if (remainingForBroker.length > 0) {
        remainingForBroker[0].isDefault = true;
        if (user.brokerTokens) {
          user.brokerTokens[deleted.broker] = remainingForBroker[0].token;
        }
        if (deleted.broker === 'bcs') {
          user.globalRefreshToken = remainingForBroker[0].token;
        }
      } else {
        if (user.brokerTokens) {
          delete user.brokerTokens[deleted.broker];
        }
        if (deleted.broker === 'bcs') {
          user.globalRefreshToken = '';
          user.bcsConnected = false;
        }
      }
    }

    this.saveUsers(users);
    this.syncUserToPostgres(user).catch(() => {});

    return {
      success: true,
      keys: this.getUserBrokerKeys(user.id)
    };
  }

  /**
   * Sets a key as default for its broker
   */
  public setDefaultBrokerKey(identifier: string, keyId: string): { success: boolean; keys: BrokerApiKeyRecord[]; error?: string } {
    const users = this.getUsers();
    const idx = users.findIndex((u) => u.id === identifier || u.email.toLowerCase() === identifier.trim().toLowerCase());
    if (idx === -1) return { success: false, error: 'Пользователь не найден', keys: [] };

    const user = users[idx];
    this.ensureBrokerKeysMigrated(user);
    if (!user.brokerKeys) return { success: false, error: 'Ключи отсутствуют', keys: [] };

    const target = user.brokerKeys.find((k) => k.id === keyId);
    if (!target) return { success: false, error: 'Ключ не найден', keys: this.getUserBrokerKeys(user.id) };

    for (const k of user.brokerKeys) {
      if (k.broker === target.broker) {
        k.isDefault = (k.id === keyId);
      }
    }

    if (!user.brokerTokens) user.brokerTokens = {};
    user.brokerTokens[target.broker] = target.token;
    if (target.broker === 'bcs') {
      user.globalRefreshToken = target.token;
      user.bcsConnected = true;
    }

    this.saveUsers(users);
    this.syncUserToPostgres(user).catch(() => {});

    return {
      success: true,
      keys: this.getUserBrokerKeys(user.id)
    };
  }

  /**
   * Gets masked broker tokens for secure display in client UI
   */
  public getMaskedBrokerTokens(identifier: string): Record<string, string> {
    const user = this.findByEmailOrId(identifier);
    if (!user || !user.brokerTokens) return {};
    const result: Record<string, string> = {};
    for (const [broker, encToken] of Object.entries(user.brokerTokens)) {
      if (encToken && typeof encToken === 'string') {
        const stored = encToken.trim();
        if (!stored) continue;
        const dec = decryptSensitive(stored);
        if (dec) {
          result[broker] = safeMaskedTokenForClient(dec, maskToken);
        } else if (isEncryptedPayload(stored)) {
          result[broker] = '••••••••';
        }
      }
    }
    return result;
  }

  /**
   * Stores broker token encrypted with AES-256-GCM
   */
  public saveBrokerToken(identifier: string, broker: string, rawToken: string): boolean {
    const users = this.getUsers();
    const idx = users.findIndex((u) => u.id === identifier || u.email.toLowerCase() === identifier.trim().toLowerCase());
    if (idx === -1) return false;

    const bKey = broker.toLowerCase().trim();
    const clean = (rawToken || '').trim();

    if (!users[idx].brokerTokens) {
      users[idx].brokerTokens = {};
    }

    if (!clean) {
      delete users[idx].brokerTokens[bKey];
      if (bKey === 'bcs') {
        users[idx].globalRefreshToken = '';
        users[idx].bcsConnected = false;
      }
    } else if (!clean.includes('••••') && !clean.includes('***')) {
      const enc = encryptSensitive(clean);
      users[idx].brokerTokens[bKey] = enc;
      if (bKey === 'bcs') {
        users[idx].globalRefreshToken = enc;
        users[idx].bcsConnected = true;
      }
      // Синхронизируем с brokerKeys, чтобы getDecryptedBrokerToken не перекрывал новый токен старым ключом
      this.ensureBrokerKeysMigrated(users[idx]);
      if (!users[idx].brokerKeys) users[idx].brokerKeys = [];
      const now = new Date().toISOString();
      const targetKey =
        users[idx].brokerKeys.find((k) => k.broker === bKey && k.isDefault) ||
        users[idx].brokerKeys.find((k) => k.broker === bKey);
      if (targetKey) {
        targetKey.token = enc;
        targetKey.updatedAt = now;
      } else if (bKey === 'bcs' || bKey === 'tinkoff' || bKey === 'finam' || bKey === 'alor') {
        users[idx].brokerKeys.push({
          id: `key-${bKey}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          broker: bKey,
          name: `Основной (${bKey.toUpperCase()})`,
          token: enc,
          accountId: '',
          isDefault: true,
          createdAt: now,
          updatedAt: now
        });
      }
    }

    this.saveUsers(users);
    this.syncUserToPostgres(users[idx]).catch((err) => {
      console.error(`[UserStore] Ошибка синхронизации токенов в PostgreSQL (${users[idx].email}):`, err.message);
    });
    return true;
  }

  /**
   * Безопасно объединяет конфигурацию бота (из диска, текущей БД и входящего обновления),
   * исключая затирание существующих настроек полями со значением undefined.
   */
  public mergeBotConfigPreservingDefined(existing: any, incoming: any, botId?: string): any {
    const resolvedId = botId || incoming?.id || existing?.id;
    let diskCfg: Record<string, any> = {};
    let fullStateFallback: Record<string, any> = {};
    let multikStateFallback: Record<string, any> = {};
    let futuresStateFallback: Record<string, any> = {};

    if (resolvedId) {
      const cfgPath = path.join(process.cwd(), 'bot_data', resolvedId, 'config.json');
      if (fs.existsSync(cfgPath)) {
        try {
          diskCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) || {};
        } catch (_) {}
      }

      const rawStateObj = (incoming?.state && typeof incoming.state === 'object')
        ? incoming.state
        : (existing?.state && typeof existing.state === 'object' ? existing.state : null);

      if (rawStateObj) {
        fullStateFallback = rawStateObj;
        if (rawStateObj.multik_state && typeof rawStateObj.multik_state === 'object') {
          multikStateFallback = rawStateObj.multik_state;
        }
        if (rawStateObj.futures_state && typeof rawStateObj.futures_state === 'object') {
          futuresStateFallback = rawStateObj.futures_state;
        }
      } else {
        const stPath = path.join(process.cwd(), 'bot_data', resolvedId, 'state.json');
        if (fs.existsSync(stPath)) {
          try {
            const st = JSON.parse(fs.readFileSync(stPath, 'utf-8'));
            if (st && typeof st === 'object') {
              fullStateFallback = st;
              if (st.multik_state && typeof st.multik_state === 'object') {
                multikStateFallback = st.multik_state;
              }
              if (st.futures_state && typeof st.futures_state === 'object') {
                futuresStateFallback = st.futures_state;
              }
            }
          } catch (_) {}
        }
      }
    }

    const stripUndefined = (obj: any): Record<string, any> => {
      if (!obj || typeof obj !== 'object') return {};
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined) {
          out[k] = v;
        }
      }
      return out;
    };

    // Map snake_case fields from live state.json (Antigeil & Multik) as lowest-priority fallback if config was previously stripped
    const stateRecovered: Record<string, any> = {};
    if (fullStateFallback && Object.keys(fullStateFallback).length > 0) {
      if (fullStateFallback.bot_type) stateRecovered.botType = fullStateFallback.bot_type;
      if (fullStateFallback.broker) stateRecovered.broker = fullStateFallback.broker;
      if (fullStateFallback.E !== undefined) stateRecovered.E = Number(fullStateFallback.E);
      if (fullStateFallback.P !== undefined) stateRecovered.P = Number(fullStateFallback.P);
      if (fullStateFallback.Z !== undefined) stateRecovered.Z = Number(fullStateFallback.Z);
      if (fullStateFallback.C !== undefined) stateRecovered.C = Number(fullStateFallback.C);
      if (fullStateFallback.risk_mode === 'high' || fullStateFallback.risk_mode === 'low') {
        stateRecovered.riskMode = fullStateFallback.risk_mode;
      }
      if (fullStateFallback.order_type) stateRecovered.orderType = fullStateFallback.order_type;
      if (fullStateFallback.start_amount !== undefined && Number(fullStateFallback.start_amount) > 0) {
        stateRecovered.startAmountM = Number(fullStateFallback.start_amount);
      }
      if (fullStateFallback.start_lots !== undefined && Number(fullStateFallback.start_lots) > 0) {
        stateRecovered.startLots = Number(fullStateFallback.start_lots);
      }
      if (fullStateFallback.account_id) stateRecovered.brokerAccountId = fullStateFallback.account_id;
      if (fullStateFallback.class_code) stateRecovered.classCode = fullStateFallback.class_code;
    }

    if (multikStateFallback && Object.keys(multikStateFallback).length > 0) {
      if (multikStateFallback.trade_mode !== undefined) stateRecovered.tradeMode = multikStateFallback.trade_mode;
      if (multikStateFallback.timeframe !== undefined) stateRecovered.timeframe = multikStateFallback.timeframe;
      if (Array.isArray(multikStateFallback.strategies)) stateRecovered.strategies = multikStateFallback.strategies;
      if (multikStateFallback.signal_combine_mode !== undefined) stateRecovered.signalCombineMode = multikStateFallback.signal_combine_mode;
      if (multikStateFallback.strategy_weights && Object.keys(multikStateFallback.strategy_weights).length > 0) {
        stateRecovered.strategyWeights = multikStateFallback.strategy_weights;
      }
      if (multikStateFallback.use_ma !== undefined) stateRecovered.useMa = multikStateFallback.use_ma;
      if (multikStateFallback.fast_period !== undefined) stateRecovered.fastPeriod = multikStateFallback.fast_period;
      if (multikStateFallback.slow_period !== undefined) stateRecovered.slowPeriod = multikStateFallback.slow_period;
      if (multikStateFallback.ma_strategy !== undefined) stateRecovered.maStrategy = multikStateFallback.ma_strategy;
      if (multikStateFallback.divergence_percent !== undefined) stateRecovered.divergencePercent = multikStateFallback.divergence_percent;
      if (multikStateFallback.divergence_entry_distance !== undefined) stateRecovered.divergenceEntryDistance = multikStateFallback.divergence_entry_distance;
      if (multikStateFallback.ma_hysteresis !== undefined) stateRecovered.maHysteresis = multikStateFallback.ma_hysteresis;
      if (multikStateFallback.use_macd !== undefined) stateRecovered.useMacd = multikStateFallback.use_macd;
      if (multikStateFallback.macd_fast !== undefined) stateRecovered.macdFast = multikStateFallback.macd_fast;
      if (multikStateFallback.macd_slow !== undefined) stateRecovered.macdSlow = multikStateFallback.macd_slow;
      if (multikStateFallback.macd_signal !== undefined) stateRecovered.macdSignal = multikStateFallback.macd_signal;
      if (multikStateFallback.macd_hysteresis !== undefined) stateRecovered.macdHysteresis = multikStateFallback.macd_hysteresis;
      if (multikStateFallback.use_macd_hist !== undefined) stateRecovered.useMacdHist = multikStateFallback.use_macd_hist;
      if (multikStateFallback.hist_bars_threshold !== undefined) stateRecovered.histBarsThreshold = multikStateFallback.hist_bars_threshold;
      if (multikStateFallback.use_rsi !== undefined) stateRecovered.useRsi = multikStateFallback.use_rsi;
      if (multikStateFallback.rsi_period !== undefined) stateRecovered.rsiPeriod = multikStateFallback.rsi_period;
      if (multikStateFallback.rsi_overbought !== undefined) stateRecovered.rsiOverbought = multikStateFallback.rsi_overbought;
      if (multikStateFallback.rsi_oversold !== undefined) stateRecovered.rsiOversold = multikStateFallback.rsi_oversold;
      if (multikStateFallback.max_position_percent !== undefined) stateRecovered.maxPositionPercent = multikStateFallback.max_position_percent;
      if (multikStateFallback.daily_loss_limit !== undefined) stateRecovered.dailyLossLimit = multikStateFallback.daily_loss_limit;
      if (multikStateFallback.adverse_exit_percent !== undefined) stateRecovered.adverseExitPercent = multikStateFallback.adverse_exit_percent;
      if (multikStateFallback.use_trailing_stop !== undefined) stateRecovered.useTrailingStop = Boolean(multikStateFallback.use_trailing_stop);
      if (multikStateFallback.use_breakeven !== undefined) stateRecovered.useBreakeven = Boolean(multikStateFallback.use_breakeven);
      if (multikStateFallback.breakeven_percent !== undefined) stateRecovered.breakevenPercent = multikStateFallback.breakeven_percent;
      if (multikStateFallback.use_bias !== undefined) stateRecovered.useBias = Boolean(multikStateFallback.use_bias);
      if (multikStateFallback.use_elliott !== undefined) stateRecovered.useElliott = Boolean(multikStateFallback.use_elliott);
      if (multikStateFallback.elliott_zigzag_pct !== undefined) stateRecovered.elliottZigzagPct = multikStateFallback.elliott_zigzag_pct;
      if (multikStateFallback.elliott_pivot_bars !== undefined) stateRecovered.elliottPivotBars = multikStateFallback.elliott_pivot_bars;
      if (multikStateFallback.elliott_cluster_tolerance_pct !== undefined) stateRecovered.elliottClusterTolerancePct = multikStateFallback.elliott_cluster_tolerance_pct;
      if (multikStateFallback.elliott_require_confirmation !== undefined) stateRecovered.elliottRequireConfirmation = Boolean(multikStateFallback.elliott_require_confirmation);
      if (multikStateFallback.use_tema !== undefined) stateRecovered.useTema = Boolean(multikStateFallback.use_tema);
      if (multikStateFallback.tema_period !== undefined) stateRecovered.temaPeriod = multikStateFallback.tema_period;
      if (multikStateFallback.tema_long_bars !== undefined) stateRecovered.temaLongBars = multikStateFallback.tema_long_bars;
      if (multikStateFallback.tema_short_bars !== undefined) stateRecovered.temaShortBars = multikStateFallback.tema_short_bars;
      if (multikStateFallback.tema_flat_exit_bars !== undefined) stateRecovered.temaFlatExitBars = multikStateFallback.tema_flat_exit_bars;
    }

    if (futuresStateFallback && Object.keys(futuresStateFallback).length > 0) {
      if (futuresStateFallback.class_code) stateRecovered.classCode = futuresStateFallback.class_code;
      if (futuresStateFallback.max_contracts !== undefined && futuresStateFallback.max_contracts !== null) {
        stateRecovered.maxContracts = Number(futuresStateFallback.max_contracts);
      }
      if (futuresStateFallback.close_before_expiration_days !== undefined) {
        stateRecovered.closeBeforeExpirationDays = Number(futuresStateFallback.close_before_expiration_days);
      }
      if (futuresStateFallback.auto_close_on_expiration !== undefined) {
        stateRecovered.autoCloseOnExpiration = Boolean(futuresStateFallback.auto_close_on_expiration);
      }
      if (futuresStateFallback.avoid_clearing_minutes !== undefined) {
        stateRecovered.avoidClearingMinutes = Number(futuresStateFallback.avoid_clearing_minutes);
      }
      if (futuresStateFallback.allow_min_one_contract !== undefined) {
        stateRecovered.allowMinOneContract = Boolean(futuresStateFallback.allow_min_one_contract);
      }
      if (futuresStateFallback.step_price !== undefined && Number(futuresStateFallback.step_price) > 0) {
        stateRecovered.stepPrice = Number(futuresStateFallback.step_price);
      }
      if (futuresStateFallback.initial_margin !== undefined && Number(futuresStateFallback.initial_margin) > 0) {
        stateRecovered.initialMargin = Number(futuresStateFallback.initial_margin);
      }
      if (futuresStateFallback.expiration_date) {
        stateRecovered.expirationDate = String(futuresStateFallback.expiration_date);
      }
      if (futuresStateFallback.basic_asset) {
        stateRecovered.basicAsset = String(futuresStateFallback.basic_asset);
      }
    }

    const targetBroker =
      (incoming?.broker ? String(incoming.broker) : '') ||
      (existing?.broker ? String(existing.broker) : '') ||
      (diskCfg?.broker ? String(diskCfg.broker) : '') ||
      (stateRecovered?.broker ? String(stateRecovered.broker) : '') ||
      'bcs';

    const incomingHasExplicitAccountId =
      Boolean(incoming && typeof incoming === 'object' && Object.prototype.hasOwnProperty.call(incoming, 'brokerAccountId') && incoming.brokerAccountId !== undefined);
    const prevKeyId = String(existing?.keyId || diskCfg?.keyId || '');
    const incomingSwitchedKey =
      Boolean(
        incoming &&
        typeof incoming === 'object' &&
        incoming.keyId !== undefined &&
        prevKeyId &&
        String(incoming.keyId || '') !== prevKeyId
      );

    const sanitizeLowerSource = (src: Record<string, any>): Record<string, any> => {
      const cleaned = stripUndefined(src);
      const srcBroker = cleaned.broker ? String(cleaned.broker) : '';
      const brokerDiffers = Boolean(srcBroker && !isSameBroker(srcBroker, targetBroker));
      if (brokerDiffers) {
        delete cleaned.brokerAccountId;
        delete cleaned.accountId;
        delete cleaned.keyId;
      } else if (incomingHasExplicitAccountId || incomingSwitchedKey) {
        delete cleaned.brokerAccountId;
        delete cleaned.accountId;
      }
      return cleaned;
    };

    const merged: Record<string, any> = {
      ...sanitizeLowerSource(stateRecovered),
      ...sanitizeLowerSource(diskCfg),
      ...sanitizeLowerSource(existing),
      ...stripUndefined(incoming)
    };

    if (merged.brokerAccountId !== undefined) {
      merged.brokerAccountId = String(merged.brokerAccountId || '').trim();
      if (!merged.brokerAccountId) {
        delete merged.accountId;
      }
    }

    // Ensure strategy boolean flags are consistent with strategies array if missing
    if ((merged.botType === 'multik' || merged.botType === 'futures') && Array.isArray(merged.strategies)) {
      if (merged.useRsi === undefined) {
        merged.useRsi = merged.strategies.includes('rsi');
      }
      if (merged.useMacd === undefined) {
        merged.useMacd = merged.strategies.includes('macd');
      }
      if (merged.useMacdHist === undefined) {
        merged.useMacdHist = merged.strategies.includes('macd_hist');
      }
      if (merged.useMa === undefined) {
        merged.useMa = merged.strategies.some((s: string) => s.startsWith('ma_'));
      }
      if (merged.useElliott === undefined) {
        merged.useElliott = merged.strategies.includes('elliott_wave');
      }
      if (merged.useTema === undefined) {
        merged.useTema = merged.strategies.includes('tema');
      }
    }

    return merged;
  }

  /**
   * Computes a deterministic JSON signature of all trading settings of a bot
   * (excluding UI metadata like name/notes/color/updatedAt/state/tokens).
   * Used to detect when a user changes ANY trading setting so state & logs are cleanly reset.
   */
  public computeBotTradingSettingsSignature(bot: any): string {
    if (!bot || typeof bot !== 'object') return '';
    const botType = String(bot.botType || 'antigeil').trim().toLowerCase();
    const strategies: string[] = Array.isArray(bot.strategies)
      ? Array.from(new Set<string>(bot.strategies.map((s: any) => String(s).trim().toLowerCase()).filter(Boolean))).sort()
      : [];
    const rawWeights = bot.strategyWeights && typeof bot.strategyWeights === 'object' ? bot.strategyWeights : {};
    const sortedWeights: Record<string, number> = {};
    for (const k of Object.keys(rawWeights).sort()) {
      const val = Number(rawWeights[k]);
      if (!isNaN(val)) sortedWeights[k] = val;
    }

    const num = (v: any, fallback: number | null = null): number | null => {
      if (v === undefined || v === null || v === '') return fallback;
      const n = Number(v);
      return isNaN(n) ? fallback : n;
    };

    const brokerNorm = String(bot.broker || 'bcs').trim().toLowerCase();
    const sigObj: Record<string, any> = {
      botType,
      ticker: String(bot.ticker || 'SBER').trim().toUpperCase(),
      broker: brokerNorm,
      // Смена просроченного API-ключа (keyId) и пользовательской метки ключа БКС не меняют торговые настройки
      // и не должны сбрасывать состояние робота / историю сделок / Bias.
      brokerAccountId: brokerNorm === 'bcs' ? '' : String(bot.brokerAccountId || bot.accountId || '').trim(),
      orderType: bot.orderType === 'limit' ? 'limit' : 'market',
    };

    if (botType === 'multik' || botType === 'futures') {
      Object.assign(sigObj, {
        tradeMode: String(bot.tradeMode || 'both').trim().toLowerCase(),
        timeframe: String(bot.timeframe || 'H1').trim().toUpperCase(),
        strategies,
        signalCombineMode: String(bot.signalCombineMode || 'any').trim().toLowerCase(),
        strategyWeights: sortedWeights,
        useMa: bot.useMa !== undefined ? Boolean(bot.useMa) : strategies.some((s) => s.startsWith('ma_')),
        fastPeriod: num(bot.fastPeriod, 5),
        slowPeriod: num(bot.slowPeriod, 13),
        maStrategy: String(bot.maStrategy || 'crossover').trim().toLowerCase(),
        divergencePercent: num(bot.divergencePercent, 2.0),
        divergenceEntryDistance: num(bot.divergenceEntryDistance, 0.5),
        maHysteresis: num(bot.maHysteresis, 0),
        useMacd: bot.useMacd !== undefined ? Boolean(bot.useMacd) : strategies.includes('macd'),
        macdFast: num(bot.macdFast, 8),
        macdSlow: num(bot.macdSlow, 18),
        macdSignal: num(bot.macdSignal, 5),
        macdHysteresis: num(bot.macdHysteresis, 0),
        useMacdHist: bot.useMacdHist !== undefined ? Boolean(bot.useMacdHist) : strategies.includes('macd_hist'),
        histBarsThreshold: num(bot.histBarsThreshold, 1),
        useRsi: bot.useRsi !== undefined ? Boolean(bot.useRsi) : strategies.includes('rsi'),
        rsiPeriod: num(bot.rsiPeriod, 14),
        rsiOverbought: num(bot.rsiOverbought, 70),
        rsiOversold: num(bot.rsiOversold, 30),
        maxPositionPercent: num(bot.maxPositionPercent, 90),
        dailyLossLimit: num(bot.dailyLossLimit, 5),
        adverseExitPercent: num(bot.adverseExitPercent, 0),
        useTrailingStop: Boolean(bot.useTrailingStop),
        useBreakeven: Boolean(bot.useBreakeven),
        breakevenPercent: num(bot.breakevenPercent, 1.5),
        useBias: Boolean(bot.useBias),
        useElliott: bot.useElliott !== undefined ? Boolean(bot.useElliott) : strategies.includes('elliott_wave'),
        elliottZigzagPct: num(bot.elliottZigzagPct, 0.8),
        elliottPivotBars: num(bot.elliottPivotBars, 3),
        elliottClusterTolerancePct: num(bot.elliottClusterTolerancePct, 0.45),
        elliottRequireConfirmation: bot.elliottRequireConfirmation === undefined ? true : Boolean(bot.elliottRequireConfirmation),
        useTema: bot.useTema !== undefined ? Boolean(bot.useTema) : strategies.includes('tema'),
        temaPeriod: num(bot.temaPeriod, 9),
        temaLongBars: num(bot.temaLongBars, 3),
        temaShortBars: num(bot.temaShortBars, 1),
        temaFlatExitBars: num(bot.temaFlatExitBars, 0),
      });
      if (botType === 'futures') {
        Object.assign(sigObj, {
          classCode: String(bot.classCode || 'SPBFUT').trim().toUpperCase(),
          maxContracts: num(bot.maxContracts, 0),
          closeBeforeExpirationDays: num(bot.closeBeforeExpirationDays, 1),
          autoCloseOnExpiration: bot.autoCloseOnExpiration === undefined ? true : Boolean(bot.autoCloseOnExpiration),
          avoidClearingMinutes: num(bot.avoidClearingMinutes, 2),
          allowMinOneContract: Boolean(bot.allowMinOneContract),
          fallbackStepPrice: num(bot.fallbackStepPrice, 0),
          fallbackInitialMargin: num(bot.fallbackInitialMargin, 0),
        });
      }
    } else {
      const riskMode = String(bot.riskMode || bot.risk_mode || 'low').trim().toLowerCase() === 'high' ? 'high' : 'low';
      Object.assign(sigObj, {
        riskMode,
        E: num(bot.E, 50000),
        C: riskMode === 'high' ? 1.0 : num(bot.C, 0.8),
        P: num(bot.P, riskMode === 'high' ? 5.0 : 1.5),
        Z: num(bot.Z, riskMode === 'high' ? 5.0 : 0.8),
        startAmountM: num(bot.startAmountM, 0),
        startLots: num(bot.startLots, 0),
      });
    }

    return JSON.stringify(sigObj);
  }

  /**
   * Resets bot disk state and log files when trading settings change.
   * If ticker/broker/account/botType did NOT change and an open position exists in state.json,
   * preserves only the open position tracking fields while wiping all signal/bar/adverse-bias flags.
   * Otherwise performs a full reset of state.json and auxiliary state files.
   * Always clears bot.log and legacy logs/bot_<id>.log.
   */
  public resetBotStateAndLogsOnConfigChange(botId: string, identityChanged: boolean): Record<string, any> {
    // id очищается так же, как в botProcessManager.getBotWorkdir: старые записи могли содержать «..» и «/»
    const safeId = String(botId || '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.\.+/g, '_') || '_';
    const workdir = path.join(process.cwd(), 'bot_data', safeId);
    const statePath = path.join(workdir, 'state.json');

    // 1. Always clear disk log files on any trading config change
    const logFiles = [
      path.join(workdir, 'bot.log'),
      path.join(process.cwd(), 'logs', `bot_${safeId}.log`),
    ];
    for (const lp of logFiles) {
      try {
        if (fs.existsSync(lp)) {
          fs.writeFileSync(lp, '', { encoding: 'utf-8', mode: 0o600 });
        }
      } catch (_) {}
    }

    // 2. Check if we should preserve an active open position (same ticker/broker/account/botType)
    if (!identityChanged && fs.existsSync(statePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
        if (parsed && typeof parsed === 'object' && Boolean(parsed.position_open) && Number(parsed.current_quantity || 0) > 0) {
          const preservedState: Record<string, any> = {
            bot_id: parsed.bot_id || botId,
            ticker: parsed.ticker,
            bot_type: parsed.bot_type,
            position_open: true,
            current_quantity: Number(parsed.current_quantity || 0),
            average_price: Number(parsed.average_price || 0),
            current_invested: Number(parsed.current_invested || 0),
            own_position_confirmed: Boolean(parsed.own_position_confirmed),
            position_side: parsed.position_side || parsed.multik_state?.position_side || 'LONG',
            deferred_order: null,
            post_adverse_bias_pending: false,
            adverse_exit_bar_key: null,
            adverse_exit_locked_side: null,
            peak_position_price: null,
            last_adverse_exit_ts: 0,
            ma_confirmed_side: null,
            ma_hyst_active: false,
            ma_hyst_origin_side: null,
            macd_confirmed_side: null,
            macd_hyst_active: false,
            macd_hyst_origin_side: null,
            config_signature: null,
            updated_at: new Date().toISOString(),
          };
          if (parsed.class_code) {
            preservedState.class_code = parsed.class_code;
          }
          if (parsed.multik_state && typeof parsed.multik_state === 'object') {
            preservedState.multik_state = {
              position_side: parsed.multik_state.position_side || parsed.position_side || 'LONG',
              own_position_confirmed: Boolean(parsed.multik_state.own_position_confirmed ?? parsed.own_position_confirmed),
              bias_entry_used: true,
              post_adverse_bias_pending: false,
              adverse_exit_bar_key: null,
              adverse_exit_locked_side: null,
              peak_position_price: null,
              last_adverse_exit_ts: 0,
              ma_confirmed_side: null,
              ma_hyst_active: false,
              ma_hyst_origin_side: null,
              macd_confirmed_side: null,
              macd_hyst_active: false,
              macd_hyst_origin_side: null,
            };
          }
          if (parsed.futures_state && typeof parsed.futures_state === 'object') {
            preservedState.futures_state = {
              ...parsed.futures_state,
            };
          }
          fs.writeFileSync(statePath, JSON.stringify(preservedState, null, 2), { encoding: 'utf-8', mode: 0o600 });
          console.log(`[UserStore] Config changed for ${botId} (open position preserved, signal flags & logs cleared).`);
          return preservedState;
        }
      } catch (_) {}
    }

    // 3. Full state reset (identity changed OR no open position)
    const stateFilesToRemove = [
      statePath,
      path.join(workdir, 'realized_pl_state.json'),
      path.join(workdir, 'daily_loss_limit_state.json'),
      path.join(workdir, 'total_pnl_state.json'),
      path.join(workdir, 'position_risk_state.json'),
      path.join(process.cwd(), 'state', `bot_${safeId}_state.json`),
    ];
    for (const sf of stateFilesToRemove) {
      try {
        if (fs.existsSync(sf)) {
          fs.unlinkSync(sf);
        }
      } catch (_) {}
    }

    console.log(`[UserStore] Config changed for ${botId} (identityChanged=${identityChanged}): state.json, aux states & logs cleared.`);
    return {};
  }

  /**
   * Проверка идентификаторов роботов перед сохранением.
   *
   * Идентификатор задаёт клиент, а по нему строятся пути (bot_data/<id>/bot.log, state.json) и
   * проверяется владение (`user.bots.some(b => b.id === id)`). Раньше можно было:
   *  - взять id чужого робота (виден, например, в fullPreset купленного шаблона) — и проверка владения
   *    проходила: чтение журналов/состояния чужого робота, его остановка, перезапись config в PG
   *    (`ON CONFLICT (id) DO UPDATE` без проверки user_id);
   *  - задать id вида `x/../<id>` (в URL как %2F) — обход пути в bot_data/ и logs/.
   * Уже существующие роботы пользователя не проверяются на формат, чтобы не сломать старые данные.
   */
  public static readonly BOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

  public validateBotIdsForUser(userId: string, botIds: string[]): string | null {
    const users = this.getUsers();
    const owner = users.find((u) => u.id === userId || u.email.toLowerCase() === String(userId || '').trim().toLowerCase());
    if (!owner) return 'Пользователь не найден';
    const own = new Set((Array.isArray(owner.bots) ? owner.bots : []).map((b: any) => String(b?.id || '')));
    for (const raw of botIds) {
      const id = String(raw || '');
      if (!id || own.has(id)) continue;
      if (!UserStore.BOT_ID_RE.test(id) || id.includes('..')) {
        return `Недопустимый идентификатор робота: допускаются латинские буквы, цифры, точка, дефис и подчёркивание (до 100 символов)`;
      }
      const foreign = users.find(
        (u) => u.id !== owner.id && Array.isArray(u.bots) && u.bots.some((b: any) => String(b?.id || '') === id)
      );
      if (foreign) {
        return 'Идентификатор робота уже занят. Создайте робота заново.';
      }
    }
    return null;
  }

  public addOrUpdateBot(identifier: string, botConfig: any): { success: boolean; bot?: any; bots: any[]; settingsChanged?: boolean; error?: string } {
    const cleanIdentifier = (identifier || '').trim();
    if (!cleanIdentifier) {
      return { success: false, error: 'Идентификатор пользователя не указан', bots: [] };
    }

    const users = this.getUsers();
    const idx = users.findIndex((u) => u.id === cleanIdentifier || u.email.toLowerCase() === cleanIdentifier.toLowerCase());
    if (idx === -1) {
      return { success: false, error: 'Только зарегистрированный пользователь может создавать или редактировать настройки роботов', bots: [] };
    }

    if (!botConfig || typeof botConfig !== 'object') {
      return { success: false, error: 'Некорректная конфигурация робота', bots: users[idx].bots || [] };
    }

    const botId = String(botConfig.id || `bot-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
    const botIdError = this.validateBotIdsForUser(users[idx].id, [botId]);
    if (botIdError) {
      return { success: false, error: botIdError, bots: users[idx].bots || [] };
    }
    const currentBots: any[] = Array.isArray(users[idx].bots) ? [...users[idx].bots] : [];

    const existingIdx = currentBots.findIndex((b) => b.id === botId);
    const existingBot = existingIdx !== -1 ? currentBots[existingIdx] : {};
    const beforeNormalized = existingIdx !== -1 ? this.mergeBotConfigPreservingDefined({}, existingBot, botId) : null;
    const mergedBot = this.mergeBotConfigPreservingDefined(existingBot, botConfig, botId);

    const isAntigeilBot = mergedBot.botType !== 'multik' && mergedBot.botType !== 'futures';
    const resolvedRiskMode: 'low' | 'high' =
      String(mergedBot.riskMode || (mergedBot as any).risk_mode || 'low').trim().toLowerCase() === 'high'
        ? 'high'
        : 'low';
    const rawC = Number(mergedBot.C);
    const rawP = Number(mergedBot.P);
    const rawZ = Number(mergedBot.Z);
    const sanitizedC =
      isAntigeilBot && resolvedRiskMode === 'high'
        ? 1.0
        : (Number.isFinite(rawC) && rawC > 0 ? rawC : 0.8);
    const sanitizedP =
      isAntigeilBot && resolvedRiskMode === 'high'
        ? Math.min(20, Math.max(5, Number.isFinite(rawP) ? rawP : 5))
        : (Number.isFinite(rawP) && rawP > 0 ? rawP : 1.5);
    const sanitizedZ =
      isAntigeilBot && resolvedRiskMode === 'high'
        ? Math.min(30, Math.max(5, Number.isFinite(rawZ) ? rawZ : 5))
        : (Number.isFinite(rawZ) && rawZ > 0 ? rawZ : 0.8);

    const sanitizedBot: Record<string, any> = {
      ...mergedBot,
      id: botId,
      userId: users[idx].id,
      userEmail: users[idx].email,
      name: String(mergedBot.name || `Робот ${mergedBot.ticker || 'SBER'}`).trim(),
      ticker: String(mergedBot.ticker || 'SBER').trim().toUpperCase(),
      ...(isAntigeilBot ? { riskMode: resolvedRiskMode } : {}),
      E: !isAntigeilBot ? 0 : (mergedBot.E !== undefined && !isNaN(Number(mergedBot.E)) ? Number(mergedBot.E) : 50000),
      C: sanitizedC,
      P: sanitizedP,
      Z: sanitizedZ,
      orderType: mergedBot.orderType === 'limit' ? 'limit' : 'market',
      color: mergedBot.color || '#10b981',
      notes: mergedBot.notes || '',
      updatedAt: new Date().toISOString(),
      createdAt: existingIdx !== -1 && currentBots[existingIdx].createdAt ? currentBots[existingIdx].createdAt : new Date().toISOString(),
      autoRestart: mergedBot.autoRestart !== false
    };

    if (sanitizedBot.botType === 'multik' || sanitizedBot.botType === 'futures') {
      if (sanitizedBot.useElliott !== undefined) {
        sanitizedBot.useElliott = Boolean(sanitizedBot.useElliott);
      }
      if (sanitizedBot.elliottZigzagPct !== undefined) {
        const zz = Number(sanitizedBot.elliottZigzagPct);
        sanitizedBot.elliottZigzagPct = Number.isFinite(zz) ? Math.min(20, Math.max(0.05, zz)) : 0.8;
      }
      if (sanitizedBot.elliottPivotBars !== undefined) {
        const pb = Number(sanitizedBot.elliottPivotBars);
        sanitizedBot.elliottPivotBars = Number.isFinite(pb) ? Math.min(20, Math.max(1, Math.round(pb))) : 3;
      }
      if (sanitizedBot.elliottClusterTolerancePct !== undefined) {
        const tol = Number(sanitizedBot.elliottClusterTolerancePct);
        sanitizedBot.elliottClusterTolerancePct = Number.isFinite(tol) ? Math.min(10, Math.max(0.05, tol)) : 0.45;
      }
      if (sanitizedBot.elliottRequireConfirmation !== undefined) {
        sanitizedBot.elliottRequireConfirmation = Boolean(sanitizedBot.elliottRequireConfirmation);
      }
      if (sanitizedBot.useTema !== undefined) {
        sanitizedBot.useTema = Boolean(sanitizedBot.useTema);
      }
      if (sanitizedBot.temaPeriod !== undefined) {
        const tp = Number(sanitizedBot.temaPeriod);
        sanitizedBot.temaPeriod = Number.isFinite(tp) ? Math.min(50, Math.max(1, Math.round(tp))) : 9;
      }
      if (sanitizedBot.temaLongBars !== undefined) {
        const tlb = Number(sanitizedBot.temaLongBars);
        sanitizedBot.temaLongBars = Number.isFinite(tlb) ? Math.min(10, Math.max(1, Math.round(tlb))) : 3;
      }
      if (sanitizedBot.temaShortBars !== undefined) {
        const tsb = Number(sanitizedBot.temaShortBars);
        sanitizedBot.temaShortBars = Number.isFinite(tsb) ? Math.min(10, Math.max(1, Math.round(tsb))) : 1;
      }
      if (sanitizedBot.temaFlatExitBars !== undefined) {
        const tfb = Number(sanitizedBot.temaFlatExitBars);
        sanitizedBot.temaFlatExitBars = Number.isFinite(tfb) ? Math.min(10, Math.max(0, Math.round(tfb))) : 0;
      }
    }

    let settingsChanged = false;
    if (existingIdx !== -1 && beforeNormalized) {
      const prevSig = this.computeBotTradingSettingsSignature(beforeNormalized);
      const nextSig = this.computeBotTradingSettingsSignature(sanitizedBot);
      if (prevSig !== nextSig) {
        settingsChanged = true;
        const prevClassCode = String(beforeNormalized.classCode || (beforeNormalized.botType === 'futures' ? 'SPBFUT' : 'TQBR')).trim().toUpperCase();
        const nextClassCode = String(sanitizedBot.classCode || (sanitizedBot.botType === 'futures' ? 'SPBFUT' : 'TQBR')).trim().toUpperCase();
        const prevBroker = String(beforeNormalized.broker || 'bcs').trim().toLowerCase();
        const nextBroker = String(sanitizedBot.broker || 'bcs').trim().toLowerCase();
        const prevAcc = prevBroker === 'bcs' ? '' : String(beforeNormalized.brokerAccountId || beforeNormalized.accountId || '').trim();
        const nextAcc = nextBroker === 'bcs' ? '' : String(sanitizedBot.brokerAccountId || sanitizedBot.accountId || '').trim();
        const identityChanged =
          String(beforeNormalized.ticker || '').trim().toUpperCase() !== sanitizedBot.ticker ||
          prevClassCode !== nextClassCode ||
          prevBroker !== nextBroker ||
          prevAcc !== nextAcc ||
          String(beforeNormalized.botType || 'antigeil').trim().toLowerCase() !== String(sanitizedBot.botType || 'antigeil').trim().toLowerCase();
        sanitizedBot.state = this.resetBotStateAndLogsOnConfigChange(botId, identityChanged);
      }
    }

    if (existingIdx !== -1) {
      currentBots[existingIdx] = sanitizedBot;
    } else {
      currentBots.unshift(sanitizedBot);
    }

    users[idx].bots = currentBots;
    this.saveUsers(users);

    // Sync to workdir config.json on disk so disk backup is always up to date with user's exact settings
    try {
      const workdir = path.join(process.cwd(), 'bot_data', botId);
      if (fs.existsSync(workdir)) {
        const diskCopy = { ...sanitizedBot };
        delete (diskCopy as any).token;
        delete (diskCopy as any).refreshToken;
        delete (diskCopy as any).state;
        fs.writeFileSync(path.join(workdir, 'config.json'), JSON.stringify(diskCopy, null, 2), { encoding: 'utf-8', mode: 0o600 });
      }
    } catch (_) {}

    // Direct PostgreSQL persistence
    this.syncBotToPostgres(users[idx].id, sanitizedBot, settingsChanged).catch((err) => {
      console.error(`[UserStore] Ошибка сохранения бота в PostgreSQL (${sanitizedBot.id}):`, err.message);
    });
    this.syncUserToPostgres(users[idx]).catch(() => {});

    return {
      success: true,
      bot: sanitizedBot,
      bots: currentBots,
      settingsChanged
    };
  }

  public deleteBot(identifier: string, botId: string): { success: boolean; bots: any[]; error?: string } {
    const cleanIdentifier = (identifier || '').trim();
    if (!cleanIdentifier) {
      return { success: false, error: 'Идентификатор пользователя не указан', bots: [] };
    }

    const users = this.getUsers();
    const idx = users.findIndex((u) => u.id === cleanIdentifier || u.email.toLowerCase() === cleanIdentifier.toLowerCase());
    if (idx === -1) {
      return { success: false, error: 'Только зарегистрированный пользователь может удалять настройки роботов', bots: [] };
    }

    const currentBots: any[] = Array.isArray(users[idx].bots) ? users[idx].bots : [];
    const nextBots = currentBots.filter((b) => b.id !== botId);

    users[idx].bots = nextBots;
    this.saveUsers(users);

    // Direct PostgreSQL deletion
    this.deleteBotFromPostgres(botId).catch((err) => {
      console.error(`[UserStore] Ошибка удаления бота из PostgreSQL (${botId}):`, err.message);
    });
    this.syncUserToPostgres(users[idx]).catch(() => {});

    // Полное удаление директории бота bot_data/<botId> с диска
    try {
      const workdir = path.join(process.cwd(), 'bot_data', botId);
      if (fs.existsSync(workdir)) {
        fs.rmSync(workdir, { recursive: true, force: true });
      }
    } catch (_) {}

    return {
      success: true,
      bots: nextBots
    };
  }

  public saveUserData(
    identifier: string,
    data: { bots?: any[]; globalRefreshToken?: string; brokerTokens?: Record<string, string>; customPresets?: any[] },
    options?: { onBotSettingsChanged?: (botId: string, identityChanged: boolean) => void }
  ): StoredUser | null {
    const users = this.getUsers();
    const idx = users.findIndex((u) => u.id === identifier || u.email.toLowerCase() === identifier.trim().toLowerCase());
    if (idx === -1) {
      return null;
    }

    const changedBotIds = new Set<string>();

    if (Array.isArray(data.bots)) {
      const botIdError = this.validateBotIdsForUser(
        users[idx].id,
        data.bots.filter((b: any) => b && typeof b === 'object').map((b: any) => String(b.id || ''))
      );
      if (botIdError) {
        throw new BotIdValidationError(botIdError);
      }
      const existingBotsList: any[] = Array.isArray(users[idx].bots) ? users[idx].bots : [];
      users[idx].bots = data.bots.map((b: any) => {
        if (!b || typeof b !== 'object') return b;
        const existingBot = existingBotsList.find((eb: any) => eb && eb.id === b.id);
        const beforeNormalized = existingBot ? this.mergeBotConfigPreservingDefined({}, existingBot, b.id) : null;
        const merged = this.mergeBotConfigPreservingDefined(existingBot || {}, b, b.id);
        if ((merged.botType === 'multik' || merged.botType === 'futures') && merged.E !== 0) {
          merged.E = 0;
        }
        merged.userId = users[idx].id;
        merged.userEmail = users[idx].email;

        if (existingBot && beforeNormalized && b.id) {
          const prevSig = this.computeBotTradingSettingsSignature(beforeNormalized);
          const nextSig = this.computeBotTradingSettingsSignature(merged);
          if (prevSig !== nextSig) {
            const prevClassCode = String(beforeNormalized.classCode || (beforeNormalized.botType === 'futures' ? 'SPBFUT' : 'TQBR')).trim().toUpperCase();
            const nextClassCode = String(merged.classCode || (merged.botType === 'futures' ? 'SPBFUT' : 'TQBR')).trim().toUpperCase();
            const prevBroker = String(beforeNormalized.broker || 'bcs').trim().toLowerCase();
            const nextBroker = String(merged.broker || 'bcs').trim().toLowerCase();
            const prevAcc = prevBroker === 'bcs' ? '' : String(beforeNormalized.brokerAccountId || beforeNormalized.accountId || '').trim();
            const nextAcc = nextBroker === 'bcs' ? '' : String(merged.brokerAccountId || merged.accountId || '').trim();
            const identityChanged =
              String(beforeNormalized.ticker || '').trim().toUpperCase() !== String(merged.ticker || '').trim().toUpperCase() ||
              prevClassCode !== nextClassCode ||
              prevBroker !== nextBroker ||
              prevAcc !== nextAcc ||
              String(beforeNormalized.botType || 'antigeil').trim().toLowerCase() !== String(merged.botType || 'antigeil').trim().toLowerCase();
            merged.state = this.resetBotStateAndLogsOnConfigChange(String(b.id), identityChanged);
            changedBotIds.add(String(b.id));
            if (options?.onBotSettingsChanged) {
              try {
                options.onBotSettingsChanged(String(b.id), identityChanged);
              } catch (_) {}
            }
          }
        }
        return merged;
      });

      // Stamp active workdirs on disk with user ownership and full merged config
      for (const b of users[idx].bots) {
        if (b && b.id) {
          const workdir = path.join(process.cwd(), 'bot_data', b.id);
          const cfgPath = path.join(workdir, 'config.json');
          if (fs.existsSync(workdir)) {
            try {
              const diskCopy = { ...b, userId: users[idx].id, userEmail: users[idx].email };
              delete (diskCopy as any).token;
              delete (diskCopy as any).refreshToken;
              delete (diskCopy as any).state;
              fs.writeFileSync(cfgPath, JSON.stringify(diskCopy, null, 2), { encoding: 'utf-8', mode: 0o600 });
            } catch (_) {}
          }
        }
      }
    }
    if (typeof data.globalRefreshToken === 'string') {
      const cleanToken = data.globalRefreshToken.trim();
      // If client sends back masked token (e.g., "••••••••abcd"), do not overwrite real secret!
      if (cleanToken.includes('••••') || cleanToken.includes('***')) {
        // Keep existing token
      } else if (cleanToken.length > 10) {
        users[idx].bcsConnected = true;
        // Always store securely encrypted with AES-256-GCM
        const enc = encryptSensitive(cleanToken) || cleanToken;
        users[idx].globalRefreshToken = enc;
        if (!users[idx].brokerTokens) users[idx].brokerTokens = {};
        users[idx].brokerTokens.bcs = enc;
      } else if (cleanToken.length === 0) {
        users[idx].globalRefreshToken = '';
        users[idx].bcsConnected = false;
        if (users[idx].brokerTokens) delete users[idx].brokerTokens.bcs;
      }
    }
    if (data.brokerTokens && typeof data.brokerTokens === 'object') {
      if (!users[idx].brokerTokens) users[idx].brokerTokens = {};
      for (const [broker, tokenVal] of Object.entries(data.brokerTokens)) {
        const bKey = broker.toLowerCase().trim();
        const clean = (tokenVal || '').trim();
        if (!clean) {
          delete users[idx].brokerTokens[bKey];
        } else if (!clean.includes('••••') && !clean.includes('***')) {
          const enc = encryptSensitive(clean);
          users[idx].brokerTokens[bKey] = enc;
          if (bKey === 'bcs') {
            users[idx].globalRefreshToken = enc;
            users[idx].bcsConnected = true;
          }
        }
      }
    }
    if (Array.isArray(data.customPresets)) {
      users[idx].customPresets = data.customPresets;
    }

    this.saveUsers(users);

    // Direct PostgreSQL sync
    this.syncUserToPostgres(users[idx]).catch((err) => {
      console.error(`[UserStore] Ошибка сохранения данных пользователя в PostgreSQL:`, err.message);
    });
    if (Array.isArray(users[idx].bots)) {
      for (const b of users[idx].bots) {
        if (b && b.id) {
          this.syncBotToPostgres(users[idx].id, b, changedBotIds.has(String(b.id))).catch(() => {});
        }
      }
    }

    return users[idx];
  }

  public sanitize(user: StoredUser) {
    const storedGlobal = user.globalRefreshToken || '';
    const decryptedGlobal = storedGlobal
      ? (isEncryptedPayload(storedGlobal) ? (decryptSensitive(storedGlobal) || '') : storedGlobal)
      : '';
    const hasToken = decryptedGlobal.trim().length > 10 || isEncryptedPayload(storedGlobal);
    const masked = decryptedGlobal.trim().length > 0
      ? safeMaskedTokenForClient(decryptedGlobal, maskToken)
      : (isEncryptedPayload(storedGlobal) ? '••••••••' : '');
    const twoFactorStatus = twoFactorService.getStatus(user.id);
    return sanitizePublicUser(user, {
      hasToken,
      maskedToken: masked,
      defaultNotificationPreferences: DEFAULT_NOTIFICATION_PREFERENCES,
      twoFactorEnabled: twoFactorStatus.enabled,
      twoFactorMethod: twoFactorStatus.method,
    });
  }

  /**
   * Updates user's bonus balance atomically
   */
  public updateUserBonusBalance(
    identifier: string,
    newBalance: number,
    options?: { skipPostgresSync?: boolean }
  ): number {
    const users = this.getUsers();
    const clean = (identifier || '').trim().toLowerCase();
    const idx = users.findIndex((u) => u.id === identifier || u.email.toLowerCase() === clean);
    if (idx === -1) return 0;

    const rounded = Math.round(newBalance * 100) / 100;
    users[idx].bonusBalance = rounded;
    this.saveUsers(users);
    if (!options?.skipPostgresSync) {
      this.syncUserToPostgres(users[idx]).catch((err) => {
        console.error(`[UserStore] Error syncing bonus balance for user ${users[idx].id}:`, err.message);
      });
    }
    return rounded;
  }

  public getUserNotificationPreferences(identifier: string): UserNotificationPreferences {
    const user = this.findByEmailOrId(identifier);
    const defaults = cloneDefaultNotificationPreferences();
    if (!user || !user.notificationPreferences) {
      return defaults;
    }
    return {
      telegram: {
        ...defaults.telegram,
        ...user.notificationPreferences.telegram,
        categories: {
          ...defaults.telegram.categories,
          ...(user.notificationPreferences.telegram?.categories || {}),
        },
      },
      email: {
        ...defaults.email,
        ...user.notificationPreferences.email,
        categories: {
          ...defaults.email.categories,
          ...(user.notificationPreferences.email?.categories || {}),
        },
      },
      inApp: { ...defaults.inApp, ...user.notificationPreferences.inApp },
    };
  }

  public updateUserNotificationPreferences(identifier: string, updates: Partial<UserNotificationPreferences>): UserNotificationPreferences {
    const users = this.getUsers();
    const idx = users.findIndex((u) => u.id === identifier || u.email.toLowerCase() === identifier.trim().toLowerCase());
    if (idx === -1) {
      return cloneDefaultNotificationPreferences();
    }

    const current = users[idx].notificationPreferences || cloneDefaultNotificationPreferences();
    const defaults = cloneDefaultNotificationPreferences();
    const merged: UserNotificationPreferences = {
      telegram: {
        ...defaults.telegram,
        ...(current.telegram || {}),
        ...(updates.telegram || {}),
        categories: {
          ...defaults.telegram.categories,
          ...(current.telegram?.categories || {}),
          ...(updates.telegram?.categories || {}),
        },
      },
      email: {
        ...defaults.email,
        ...(current.email || {}),
        ...(updates.email || {}),
        categories: {
          ...defaults.email.categories,
          ...(current.email?.categories || {}),
          ...(updates.email?.categories || {}),
        },
      },
      inApp: {
        ...defaults.inApp,
        ...(current.inApp || {}),
        ...(updates.inApp || {}),
      },
    };

    users[idx].notificationPreferences = merged;
    this.saveUsers(users);
    this.syncUserToPostgres(users[idx]).catch(() => {});
    return merged;
  }

  public bindTelegramToUser(identifier: string, chatId: string, username?: string): boolean {
    const users = this.getUsers();
    const idx = users.findIndex((u) => u.id === identifier || u.email.toLowerCase() === identifier.trim().toLowerCase());
    if (idx === -1) return false;

    users[idx].telegramChatId = chatId;
    if (username) {
      users[idx].telegramUsername = username;
    }
    const basePrefs = users[idx].notificationPreferences || cloneDefaultNotificationPreferences();
    const defaults = cloneDefaultNotificationPreferences();
    users[idx].notificationPreferences = {
      telegram: {
        ...defaults.telegram,
        ...(basePrefs.telegram || {}),
        enabled: true,
        chatId,
        ...(username ? { username } : {}),
        categories: {
          ...defaults.telegram.categories,
          ...(basePrefs.telegram?.categories || {}),
        },
      },
      email: {
        ...defaults.email,
        ...(basePrefs.email || {}),
        categories: {
          ...defaults.email.categories,
          ...(basePrefs.email?.categories || {}),
        },
      },
      inApp: {
        ...defaults.inApp,
        ...(basePrefs.inApp || {}),
      },
    };

    this.saveUsers(users);
    this.syncUserToPostgres(users[idx]).catch(() => {});
    console.log(`[UserStore] Bound Telegram chatId ${chatId} (${username || 'no username'}) to user ${users[idx].email}`);
    return true;
  }

  public unbindTelegram(identifier: string): boolean {
    const users = this.getUsers();
    const idx = users.findIndex((u) => u.id === identifier || u.email.toLowerCase() === identifier.trim().toLowerCase());
    if (idx === -1) return false;

    users[idx].telegramChatId = undefined;
    users[idx].telegramUsername = undefined;
    if (users[idx].notificationPreferences?.telegram) {
      users[idx].notificationPreferences!.telegram.enabled = false;
      users[idx].notificationPreferences!.telegram.chatId = undefined;
      users[idx].notificationPreferences!.telegram.username = undefined;
    }

    this.saveUsers(users);
    this.syncUserToPostgres(users[idx]).catch(() => {});
    return true;
  }

  public findUserByTelegramChatId(chatId: string): StoredUser | undefined {
    return this.getUsers().find((u) => u.telegramChatId === chatId);
  }

  /**
   * Admin: Get all registered users sanitized
   */
  public getAllUsers() {
    return this.getUsers().map((u) => {
      const safe = this.sanitize(u);
      const botCount = Array.isArray(u.bots) ? u.bots.length : 0;

      let totalRealizedProfit = 0;
      let totalUnrealizedProfit = 0;

      if (Array.isArray(u.bots)) {
        for (const b of u.bots) {
          if (!b || !b.id) continue;
          let state: any = null;
          const workdirState = path.join(process.cwd(), 'bot_data', b.id, 'state.json');
          const legacyState = path.join(process.cwd(), 'state', `bot_${b.id}_state.json`);

          const statePath = fs.existsSync(workdirState)
            ? workdirState
            : fs.existsSync(legacyState)
            ? legacyState
            : null;

          if (statePath) {
            try {
              state = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
            } catch (_) {}
          } else if (b.state) {
            state = b.state;
          }

          if (state) {
            const realized =
              typeof state.total_realized_profit === 'number'
                ? state.total_realized_profit
                : typeof state.totalPnlRub === 'number'
                ? state.totalPnlRub
                : 0;
            totalRealizedProfit += realized;

            const posOpen = Boolean(state.position_open || state.short_position_open);
            const posQty = Number(state.current_quantity || state.short_quantity || 0);
            const avgP = Number(state.average_price || state.short_average_price || 0);
            const lastP = Number(state.last_price || 0);
            if (posOpen && posQty > 0 && lastP > 0 && avgP > 0) {
              const isShortPos =
                String(state.position_side || '').toUpperCase() === 'SHORT' ||
                (!state.position_open && Boolean(state.short_position_open));
              const isFuturesState =
                state.bot_type === 'futures' ||
                Boolean(state.futures_state) ||
                b?.botType === 'futures';
              const stepPrice = Number(state.futures_state?.step_price || state.step_price || b?.stepPrice || b?.fallbackStepPrice || 0);
              const priceStep = Number(state.futures_state?.price_step || state.min_step || 0);
              const pointMultiplier = isFuturesState && stepPrice > 0 && priceStep > 0 ? stepPrice / priceStep : 1;
              const priceDelta = isShortPos ? avgP - lastP : lastP - avgP;
              const unrealized = priceDelta * posQty * pointMultiplier;
              totalUnrealizedProfit += unrealized;
            }
          }
        }
      }

      const totalPnlRub = Math.round((totalRealizedProfit + totalUnrealizedProfit) * 100) / 100;
      const realizedPnlRub = Math.round(totalRealizedProfit * 100) / 100;
      const unrealizedPnlRub = Math.round(totalUnrealizedProfit * 100) / 100;

      return {
        ...safe,
        botsCount: botCount,
        hasToken: !!(u.globalRefreshToken && u.globalRefreshToken.trim().length > 10),
        totalPnlRub,
        realizedPnlRub,
        unrealizedPnlRub
      };
    });
  }

  /**
   * Activates or extends paid subscription for 30 days (or custom duration)
   */
  public activateOrExtendSubscription(
    userId: string,
    targetRole: 'plus' | 'pro',
    durationDays: number = 30
  ): StoredUser {
    const users = this.getUsers();
    const idx = users.findIndex((u) => u.id === userId);
    if (idx === -1) throw new Error('Пользователь не найден');

    const user = users[idx];
    const now = Date.now();
    const durationMs = durationDays * 24 * 60 * 60 * 1000;

    // If user already on a paid plan and expiration date is in the future, extend from current expiration
    let baseTime = now;
    if (user.planExpiresAt) {
      const currentExpire = new Date(user.planExpiresAt).getTime();
      if (!isNaN(currentExpire) && currentExpire > now) {
        baseTime = currentExpire;
      }
    }

    user.role = targetRole;
    user.planStartedAt = new Date(now).toISOString();
    user.planExpiresAt = new Date(baseTime + durationMs).toISOString();
    user.subscriptionStatus = 'active';

    this.saveUsers(users);
    this.syncUserToPostgres(user).catch((err) => {
      console.error(`[UserStore] Error syncing activated subscription for ${user.email}:`, err.message);
    });

    console.log(`[UserStore] Subscription activated for ${user.email}: role=${targetRole}, expiresAt=${user.planExpiresAt}`);
    return user;
  }

  /**
   * Downgrades an expired subscription back to base 'trader' plan
   */
  public downgradeExpiredUser(userId: string): { downgraded: boolean; user?: StoredUser } {
    const users = this.getUsers();
    const idx = users.findIndex((u) => u.id === userId);
    if (idx === -1) return { downgraded: false };

    const user = users[idx];
    if (user.role === 'admin' || user.role === 'trader') {
      return { downgraded: false, user };
    }

    if (!user.planExpiresAt) {
      return { downgraded: false, user };
    }

    const expireTime = new Date(user.planExpiresAt).getTime();
    if (isNaN(expireTime) || expireTime > Date.now()) {
      return { downgraded: false, user };
    }

    const prevRole = user.role;
    user.role = 'trader';
    user.subscriptionStatus = 'expired';

    this.saveUsers(users);
    this.syncUserToPostgres(user).catch((err) => {
      console.error(`[UserStore] Error syncing downgraded user ${user.email}:`, err.message);
    });

    console.log(`[UserStore] Subscription EXPIRED for ${user.email} (was ${prevRole}). Downgraded to 'trader'.`);
    return { downgraded: true, user };
  }

  /**
   * Scans all users and downgrades any whose paid plan has expired
   */
  public async checkAndDowngradeExpiredUsers(
    onDowngradedUser?: (user: StoredUser, previousRole: string) => void | Promise<void>
  ): Promise<number> {
    const users = this.getUsers();
    const now = Date.now();
    let count = 0;

    for (const u of users) {
      if ((u.role === 'plus' || u.role === 'pro') && u.planExpiresAt) {
        const exp = new Date(u.planExpiresAt).getTime();
        if (!isNaN(exp) && exp < now) {
          const prevRole = u.role;
          u.role = 'trader';
          u.subscriptionStatus = 'expired';
          count++;
          this.syncUserToPostgres(u).catch(() => {});
          console.log(`[SubscriptionCron] User ${u.email} plan expired (${u.planExpiresAt}). Reverted to 'trader'.`);
          if (onDowngradedUser) {
            try {
              await onDowngradedUser(u, prevRole);
            } catch (_) {}
          }
        }
      }
    }

    if (count > 0) {
      this.saveUsers(users);
    }
    return count;
  }

  /**
   * Admin: Update user role ('trader' | 'plus' | 'pro' | 'admin')
   */
  public updateUserRole(userId: string, role: 'trader' | 'plus' | 'pro' | 'admin', durationDays: number = 30) {
    const users = this.getUsers();
    const idx = users.findIndex((u) => u.id === userId);
    if (idx === -1) throw new Error('Пользователь не найден');

    if (role === 'plus' || role === 'pro') {
      this.activateOrExtendSubscription(userId, role, durationDays);
    } else {
      users[idx].role = role;
      users[idx].planExpiresAt = null;
      users[idx].subscriptionStatus = role === 'admin' ? 'active' : 'free';
      this.saveUsers(users);
      this.syncUserToPostgres(users[idx]).catch(() => {});
    }

    return this.sanitize(users[idx]);
  }

  /**
   * Admin: Update user demo balance
   */
  public updateUserBalance(userId: string, demoBalance: number) {
    const users = this.getUsers();
    const idx = users.findIndex((u) => u.id === userId);
    if (idx === -1) throw new Error('Пользователь не найден');
    users[idx].demoBalance = demoBalance;
    this.saveUsers(users);
    return this.sanitize(users[idx]);
  }

  /**
   * Admin: Delete user account from memory, users.json, and PostgreSQL
   */
  public async deleteUser(userId: string): Promise<boolean> {
    const users = this.getUsers();
    const userToDelete = users.find((u) => u.id === userId);
    if (!userToDelete) return false;

    // Safety guard: prevent deleting the master owner account
    if (userToDelete.email.toLowerCase() === 'kravkin3@gmail.com') {
      throw new Error('Удаление основного аккаунта владельца запрещено');
    }

    const filtered = users.filter((u) => u.id !== userId);
    this.saveUsers(filtered);

    // Delete bots and user record from PostgreSQL
    if (isPostgresConfigured()) {
      try {
        await query('DELETE FROM bots WHERE user_id = $1', [userId]);
        await query('DELETE FROM users WHERE id = $1', [userId]);
        console.log(`[UserStore] Пользователь ${userToDelete.email} (ID: ${userId}) и его боты удалены из PostgreSQL.`);
      } catch (err: any) {
        console.error(`[UserStore] Ошибка удаления пользователя из PostgreSQL (${userId}):`, err.message);
      }
    }

    return true;
  }

  public updatePassword(email: string, newPassword: string): StoredUser {
    const cleanEmail = email.trim().toLowerCase();
    const cleanPassword = newPassword.trim();

    if (cleanPassword.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`Пароль должен содержать минимум ${MIN_PASSWORD_LENGTH} символов`);
    }

    const users = this.getUsers();
    const index = users.findIndex((u) => u.email.toLowerCase() === cleanEmail);
    if (index === -1) {
      throw new Error('Пользователь с таким email не найден');
    }

    // Always store as salted bcrypt hash
    users[index].passwordHash = hashPassword(cleanPassword);
    // Instant session revocation across all devices
    users[index].tokenVersion = (users[index].tokenVersion || 0) + 1;
    this.saveUsers(users);
    return users[index];
  }

  public async updatePasswordAsync(email: string, newPassword: string): Promise<StoredUser> {
    const cleanEmail = email.trim().toLowerCase();
    const cleanPassword = newPassword.trim();

    if (cleanPassword.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`Пароль должен содержать минимум ${MIN_PASSWORD_LENGTH} символов`);
    }

    const users = this.getUsers();
    const index = users.findIndex((u) => u.email.toLowerCase() === cleanEmail);
    if (index === -1) {
      throw new Error('Пользователь с таким email не найден');
    }

    const hashed = await hashPasswordAsync(cleanPassword);
    const freshUsers = this.getUsers();
    const freshIdx = freshUsers.findIndex((u) => u.email.toLowerCase() === cleanEmail);
    if (freshIdx === -1) {
      throw new Error('Пользователь с таким email не найден');
    }
    freshUsers[freshIdx].passwordHash = hashed;
    freshUsers[freshIdx].tokenVersion = (freshUsers[freshIdx].tokenVersion || 0) + 1;
    this.saveUsers(freshUsers);
    return freshUsers[freshIdx];
  }

  public updateProfile(userId: string, updates: { name?: string; avatar?: string }): StoredUser {
    const users = this.getUsers();
    const cleanId = (userId || '').trim();
    const index = users.findIndex((u) => u.id === cleanId || u.email.toLowerCase() === cleanId.toLowerCase());
    if (index === -1) {
      throw new Error('Пользователь не найден');
    }
    if (typeof updates.name === 'string' && updates.name.trim()) {
      users[index].name = updates.name.trim();
    }
    if (updates.avatar !== undefined) {
      users[index].avatar = updates.avatar || '';
    }
    this.saveUsers(users);
    return users[index];
  }

  public changePassword(userId: string, currentPassword: string, newPassword: string): StoredUser {
    const users = this.getUsers();
    const index = users.findIndex((u) => u.id === userId);
    if (index === -1) {
      throw new Error('Пользователь не найден');
    }
    if (!verifyPassword(currentPassword, users[index].passwordHash)) {
      throw new Error('Неверный текущий пароль');
    }
    const cleanNew = newPassword.trim();
    if (cleanNew.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`Новый пароль должен содержать минимум ${MIN_PASSWORD_LENGTH} символов`);
    }
    users[index].passwordHash = hashPassword(cleanNew);
    // Instant session revocation across all devices
    users[index].tokenVersion = (users[index].tokenVersion || 0) + 1;
    this.saveUsers(users);
    return users[index];
  }

  public async changePasswordAsync(userId: string, currentPassword: string, newPassword: string): Promise<StoredUser> {
    const users = this.getUsers();
    const index = users.findIndex((u) => u.id === userId);
    if (index === -1) {
      throw new Error('Пользователь не найден');
    }
    const validCurrent = await verifyPasswordAsync(currentPassword, users[index].passwordHash);
    if (!validCurrent) {
      throw new Error('Неверный текущий пароль');
    }
    const cleanNew = newPassword.trim();
    if (cleanNew.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`Новый пароль должен содержать минимум ${MIN_PASSWORD_LENGTH} символов`);
    }
    const hashed = await hashPasswordAsync(cleanNew);
    const freshUsers = this.getUsers();
    const freshIdx = freshUsers.findIndex((u) => u.id === userId);
    if (freshIdx === -1) {
      throw new Error('Пользователь не найден');
    }
    freshUsers[freshIdx].passwordHash = hashed;
    freshUsers[freshIdx].tokenVersion = (freshUsers[freshIdx].tokenVersion || 0) + 1;
    this.saveUsers(freshUsers);
    return freshUsers[freshIdx];
  }

  /**
   * Increments the user's tokenVersion to immediately revoke all active sessions across all devices
   */
  public incrementTokenVersion(identifier: string): number {
    const users = this.getUsers();
    const clean = (identifier || '').trim().toLowerCase();
    const index = users.findIndex((u) => u.id === identifier || u.email.toLowerCase() === clean);
    if (index === -1) return 0;
    users[index].tokenVersion = (users[index].tokenVersion || 0) + 1;
    this.saveUsers(users);
    this.syncUserToPostgres(users[index]).catch(() => {});
    return users[index].tokenVersion || 0;
  }

  // --- Verification Code Store (Email Confirmation) with Disk Persistence ---

  private enforcePendingRegistrationCap(now: number = Date.now()): void {
    const maxCap = Math.max(50, parseInt(process.env.MAX_PENDING_REGISTRATIONS || '5000', 10) || 5000);
    if (this.pendingRegistrations.size < maxCap) return;
    for (const [k, rec] of this.pendingRegistrations.entries()) {
      if (rec.expiresAt <= now) {
        this.pendingRegistrations.delete(k);
      }
    }
    while (this.pendingRegistrations.size >= maxCap) {
      const oldest = this.pendingRegistrations.keys().next().value;
      if (oldest === undefined) break;
      this.pendingRegistrations.delete(oldest);
    }
  }

  private enforceVerificationCodeCap(now: number = Date.now()): void {
    const maxCap = Math.max(50, parseInt(process.env.MAX_VERIFICATION_CODES || '5000', 10) || 5000);
    if (this.verificationCodes.size < maxCap) return;
    for (const [k, rec] of this.verificationCodes.entries()) {
      if (rec.expiresAt <= now) {
        this.verificationCodes.delete(k);
      }
    }
    while (this.verificationCodes.size >= maxCap) {
      const oldest = this.verificationCodes.keys().next().value;
      if (oldest === undefined) break;
      this.verificationCodes.delete(oldest);
    }
  }

  /**
   * Stage pending registration and create a 6-digit confirmation code.
   * Hashed password and code are persisted to disk to survive PM2 restarts.
   */
  public createPendingRegistration(params: { email: string; name: string; password: string }): { code: string; expiresAt: number } {
    const cleanEmail = params.email.trim().toLowerCase();
    const cleanName = params.name.trim() || cleanEmail.split('@')[0];
    const cleanPassword = params.password.trim();

    if (cleanPassword.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`Пароль должен содержать минимум ${MIN_PASSWORD_LENGTH} символов`);
    }

    const existing = this.findByEmail(cleanEmail);
    if (existing) {
      throw new Error('Пользователь с таким email уже зарегистрирован.');
    }

    const code = crypto.randomInt(100000, 1000000).toString();
    const expiresAt = Date.now() + 15 * 60 * 1000; // 15 minutes

    // Store securely hashed password even in pending registration on disk
    const passwordHash = hashPassword(cleanPassword);

    this.enforcePendingRegistrationCap();
    this.pendingRegistrations.set(cleanEmail, {
      email: cleanEmail,
      name: cleanName,
      passwordHash,
      code,
      expiresAt,
      attempts: 0,
    });

    this.savePendingRegistrations();

    console.log(`[UserStore] Pending registration staged for ${cleanEmail} (persisted to disk)`);
    return { code, expiresAt };
  }

  /**
   * Non-blocking variant of createPendingRegistration so bcrypt hashing does not block Node event loop.
   */
  public async createPendingRegistrationAsync(params: { email: string; name: string; password: string }): Promise<{ code: string; expiresAt: number }> {
    const cleanEmail = params.email.trim().toLowerCase();
    const cleanName = params.name.trim() || cleanEmail.split('@')[0];
    const cleanPassword = params.password.trim();

    if (cleanPassword.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`Пароль должен содержать минимум ${MIN_PASSWORD_LENGTH} символов`);
    }

    const existing = this.findByEmail(cleanEmail);
    if (existing) {
      throw new Error('Пользователь с таким email уже зарегистрирован.');
    }

    const code = crypto.randomInt(100000, 1000000).toString();
    const expiresAt = Date.now() + 15 * 60 * 1000; // 15 minutes

    const passwordHash = await hashPasswordAsync(cleanPassword);

    this.enforcePendingRegistrationCap();
    this.pendingRegistrations.set(cleanEmail, {
      email: cleanEmail,
      name: cleanName,
      passwordHash,
      code,
      expiresAt,
      attempts: 0,
    });

    this.savePendingRegistrations();

    console.log(`[UserStore] Pending registration staged for ${cleanEmail} (persisted to disk)`);
    return { code, expiresAt };
  }

  /**
   * Retrieve pending registration from persistent store
   */
  public getPendingRegistration(email: string) {
    const cleanEmail = email.trim().toLowerCase();
    return this.pendingRegistrations.get(cleanEmail);
  }

  /**
   * Resend verification code for pending registration and persist updated record
   */
  public resendRegistrationCode(email: string): { code: string; expiresAt: number; name: string } | null {
    const cleanEmail = email.trim().toLowerCase();
    const record = this.pendingRegistrations.get(cleanEmail);
    if (!record) {
      return null;
    }

    const newCode = crypto.randomInt(100000, 1000000).toString();
    const expiresAt = Date.now() + 15 * 60 * 1000;

    record.code = newCode;
    record.expiresAt = expiresAt;
    record.attempts = 0;
    this.pendingRegistrations.set(cleanEmail, record);
    this.savePendingRegistrations();

    return { code: newCode, expiresAt, name: record.name };
  }

  /**
   * Verify registration code and create active user in users.json.
   * Cleans up pending registration and persists state.
   */
  public verifyPendingRegistration(email: string, inputCode: string): StoredUser {
    const cleanEmail = email.trim().toLowerCase();
    const cleanCode = inputCode.trim();
    const record = this.pendingRegistrations.get(cleanEmail);

    if (!record) {
      throw new Error('Заявка на регистрацию не найдена или срок ее действия истек. Заполните форму заново.');
    }

    if (Date.now() > record.expiresAt) {
      this.pendingRegistrations.delete(cleanEmail);
      this.savePendingRegistrations();
      throw new Error('Срок действия кода подтверждения истек (15 минут). Запросите новый код.');
    }

    record.attempts += 1;
    if (record.attempts > 6) {
      this.pendingRegistrations.delete(cleanEmail);
      this.savePendingRegistrations();
      throw new Error('Превышено количество попыток ввода. Заполните форму регистрации повторно.');
    }

    if (record.code !== cleanCode) {
      this.savePendingRegistrations();
      throw new Error('Неверный код подтверждения. Проверьте письмо в почтовом ящике.');
    }

    // Success: create actual user in database with pre-computed bcrypt hash
    const newUser = this.createUser({
      email: record.email,
      name: record.name,
      passwordHash: record.passwordHash,
    });

    // Clean up pending registration and persist
    this.pendingRegistrations.delete(cleanEmail);
    this.savePendingRegistrations();

    return newUser;
  }

  /**
   * Create verification code for password reset or email verification, persisted to disk
   */
  public createVerificationCode(email: string, type: 'reset_password' | 'verify_email' = 'reset_password'): { code: string; expiresAt: number } {
    const cleanEmail = email.trim().toLowerCase();
    const code = crypto.randomInt(100000, 1000000).toString();
    const expiresAt = Date.now() + 10 * 60 * 1000; // 10 minutes expiry

    const key = `${cleanEmail}:${type}`;
    this.enforceVerificationCodeCap();
    this.verificationCodes.set(key, {
      key,
      email: cleanEmail,
      code,
      type,
      expiresAt,
      attempts: 0,
    });

    this.saveVerificationCodes();

    console.log(`[UserStore] Generated verification code for ${cleanEmail} (${type}) (persisted to disk)`);
    return { code, expiresAt };
  }

  /**
   * Verify confirmation code from persistent store
   */
  public verifyCode(email: string, inputCode: string, type: 'reset_password' | 'verify_email' = 'reset_password'): boolean {
    const cleanEmail = email.trim().toLowerCase();
    const key = `${cleanEmail}:${type}`;
    const record = this.verificationCodes.get(key);

    if (!record) {
      return false;
    }

    if (Date.now() > record.expiresAt) {
      this.verificationCodes.delete(key);
      this.saveVerificationCodes();
      return false;
    }

    record.attempts += 1;
    if (record.attempts > 5) {
      this.verificationCodes.delete(key);
      this.saveVerificationCodes();
      return false;
    }

    const matches = record.code === inputCode.trim();
    if (!matches) {
      this.saveVerificationCodes();
    }
    return matches;
  }

  /**
   * Consume verification code (validates and removes from disk store)
   */
  public consumeCode(email: string, inputCode: string, type: 'reset_password' | 'verify_email' = 'reset_password'): boolean {
    const isValid = this.verifyCode(email, inputCode, type);
    if (isValid) {
      const cleanEmail = email.trim().toLowerCase();
      this.verificationCodes.delete(`${cleanEmail}:${type}`);
      this.saveVerificationCodes();
    }
    return isValid;
  }
}

export const userStore = new UserStore();
