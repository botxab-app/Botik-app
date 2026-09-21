import fs from 'fs';
import path from 'path';
import bcrypt from 'bcryptjs';

export interface StoredUser {
  id: string;
  email: string;
  name: string;
  avatar?: string;
  passwordHash: string;
  createdAt: string;
  role: 'trader' | 'plus' | 'pro' | 'admin';
  demoBalance: number;
  bcsConnected: boolean;
  emailVerified?: boolean;
  bots?: any[];
  globalRefreshToken?: string;
  customPresets?: any[];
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

/**
 * Generates a salted bcrypt hash for a plaintext password
 */
export function hashPassword(password: string): string {
  const salt = bcrypt.genSaltSync(10);
  return bcrypt.hashSync(password, salt);
}

/**
 * Validates plaintext password against stored hash with fallback support for legacy plaintext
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
  // Fallback for legacy un-hashed entries
  return storedHash === password;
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
  },
  {
    id: 'user-admin-kravkin',
    email: 'kravkin3@gmail.com',
    name: 'Администратор (Kravkin)',
    passwordHash: hashPassword('admin1234'),
    createdAt: '2026-01-01T00:00:00.000Z',
    role: 'admin',
    demoBalance: 500000,
    bcsConnected: true,
    bots: INITIAL_USER_BOTS,
    globalRefreshToken: '',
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
  }
];

class UserStore {
  private usersFilePath: string;
  private pendingRegFilePath: string;
  private verificationCodesFilePath: string;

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
        }

        // Ensure admin accounts exist
        const hasAdminOnline = users.some((u) => u.email.toLowerCase() === 'admin@botik.online');
        if (!hasAdminOnline) {
          users.unshift(DEFAULT_USERS[0]);
          updated = true;
        }

        const kravkinUser = users.find((u) => u.email.toLowerCase() === 'kravkin3@gmail.com');
        if (!kravkinUser) {
          users.unshift(DEFAULT_USERS[1]);
          updated = true;
        } else if (kravkinUser.role !== 'admin') {
          kravkinUser.role = 'admin';
          updated = true;
        }

        if (updated) {
          this.saveUsers(users);
          console.log('[UserStore] Successfully verified and updated admin accounts and passwords.');
        }
      }
    } catch (e: any) {
      console.error('[UserStore] Error initializing users.json:', e);
      throw e;
    }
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
    try {
      if (fs.existsSync(this.usersFilePath)) {
        const raw = fs.readFileSync(this.usersFilePath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      }
    } catch (e) {
      console.error('[UserStore] Failed to read users.json', e);
    }
    return DEFAULT_USERS;
  }

  /**
   * Persist users to users.json.
   * Re-throws any filesystem error (e.g. EACCES) to prevent false success reports.
   */
  public saveUsers(users: StoredUser[]): void {
    this.atomicWriteJsonSync(this.usersFilePath, users);
  }

  public verifyPassword(password: string, storedHash: string): boolean {
    return verifyPassword(password, storedHash);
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
      if (cleanPassword.length < 5) {
        throw new Error('Пароль должен содержать минимум 5 символов');
      }
      finalPasswordHash = hashPassword(cleanPassword);
    }

    const isAdminEmail = cleanEmail === 'kravkin3@gmail.com' || cleanEmail.startsWith('admin@');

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
    };

    users.push(newUser);
    // Crucial: saveUsers will throw if write fails (e.g. EACCES), propagating to the caller
    this.saveUsers(users);
    return newUser;
  }

  public getUserData(identifier: string): { bots: any[]; globalRefreshToken: string; customPresets: any[]; user?: any } | null {
    const user = this.findByEmailOrId(identifier);
    if (!user) {
      return null;
    }

    const bots = Array.isArray(user.bots) ? user.bots : [];

    return {
      bots,
      globalRefreshToken: user.globalRefreshToken || '',
      customPresets: user.customPresets || [],
      user: this.sanitize(user)
    };
  }

  public addOrUpdateBot(identifier: string, botConfig: any): { success: boolean; bot?: any; bots: any[]; error?: string } {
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

    const botId = String(botConfig.id || `bot-${Date.now()}`);
    const currentBots: any[] = Array.isArray(users[idx].bots) ? [...users[idx].bots] : [];

    const existingIdx = currentBots.findIndex((b) => b.id === botId);
    const sanitizedBot = {
      ...botConfig,
      id: botId,
      name: String(botConfig.name || `Робот ${botConfig.ticker || 'SBER'}`).trim(),
      ticker: String(botConfig.ticker || 'SBER').trim().toUpperCase(),
      E: Number(botConfig.E) || 50000,
      C: Number(botConfig.C) || 0.8,
      P: Number(botConfig.P) || 1.5,
      Z: Number(botConfig.Z) || 0.8,
      orderType: botConfig.orderType === 'limit' ? 'limit' : 'market',
      color: botConfig.color || '#10b981',
      notes: botConfig.notes || '',
      updatedAt: new Date().toISOString(),
      createdAt: existingIdx !== -1 && currentBots[existingIdx].createdAt ? currentBots[existingIdx].createdAt : new Date().toISOString(),
      autoRestart: botConfig.autoRestart !== false
    };

    if (existingIdx !== -1) {
      currentBots[existingIdx] = sanitizedBot;
    } else {
      currentBots.unshift(sanitizedBot);
    }

    users[idx].bots = currentBots;
    this.saveUsers(users);

    return {
      success: true,
      bot: sanitizedBot,
      bots: currentBots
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

    return {
      success: true,
      bots: nextBots
    };
  }

  public saveUserData(identifier: string, data: { bots?: any[]; globalRefreshToken?: string; customPresets?: any[] }): StoredUser | null {
    const users = this.getUsers();
    const idx = users.findIndex((u) => u.id === identifier || u.email.toLowerCase() === identifier.trim().toLowerCase());
    if (idx === -1) {
      return null;
    }

    if (Array.isArray(data.bots)) {
      users[idx].bots = data.bots;
    }
    if (typeof data.globalRefreshToken === 'string') {
      users[idx].globalRefreshToken = data.globalRefreshToken.trim();
      if (data.globalRefreshToken.trim().length > 10) {
        users[idx].bcsConnected = true;
      }
    }
    if (Array.isArray(data.customPresets)) {
      users[idx].customPresets = data.customPresets;
    }

    this.saveUsers(users);
    return users[idx];
  }

  public sanitize(user: StoredUser) {
    const { passwordHash, ...safeUser } = user;
    return safeUser;
  }

  /**
   * Admin: Get all registered users sanitized
   */
  public getAllUsers() {
    return this.getUsers().map((u) => {
      const { passwordHash, ...safe } = u;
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

            if (
              state.position_open &&
              state.current_quantity > 0 &&
              state.last_price > 0 &&
              state.average_price > 0
            ) {
              const unrealized = (state.last_price - state.average_price) * state.current_quantity;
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
   * Admin: Update user role ('trader' | 'plus' | 'pro' | 'admin')
   */
  public updateUserRole(userId: string, role: 'trader' | 'plus' | 'pro' | 'admin') {
    const users = this.getUsers();
    const idx = users.findIndex((u) => u.id === userId);
    if (idx === -1) throw new Error('Пользователь не найден');
    users[idx].role = role;
    this.saveUsers(users);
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
   * Admin: Delete user account
   */
  public deleteUser(userId: string): boolean {
    const users = this.getUsers();
    const filtered = users.filter((u) => u.id !== userId);
    if (filtered.length === users.length) return false;
    this.saveUsers(filtered);
    return true;
  }

  public updatePassword(email: string, newPassword: string): StoredUser {
    const cleanEmail = email.trim().toLowerCase();
    const cleanPassword = newPassword.trim();

    if (cleanPassword.length < 5) {
      throw new Error('Пароль должен содержать минимум 5 символов');
    }

    const users = this.getUsers();
    const index = users.findIndex((u) => u.email.toLowerCase() === cleanEmail);
    if (index === -1) {
      throw new Error('Пользователь с таким email не найден');
    }

    // Always store as salted bcrypt hash
    users[index].passwordHash = hashPassword(cleanPassword);
    this.saveUsers(users);
    return users[index];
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
    if (cleanNew.length < 5) {
      throw new Error('Новый пароль должен содержать минимум 5 символов');
    }
    users[index].passwordHash = hashPassword(cleanNew);
    this.saveUsers(users);
    return users[index];
  }

  // --- Verification Code Store (Email Confirmation) with Disk Persistence ---

  /**
   * Stage pending registration and create a 6-digit confirmation code.
   * Hashed password and code are persisted to disk to survive PM2 restarts.
   */
  public createPendingRegistration(params: { email: string; name: string; password: string }): { code: string; expiresAt: number } {
    const cleanEmail = params.email.trim().toLowerCase();
    const cleanName = params.name.trim() || cleanEmail.split('@')[0];
    const cleanPassword = params.password.trim();

    if (cleanPassword.length < 5) {
      throw new Error('Пароль должен содержать минимум 5 символов');
    }

    const existing = this.findByEmail(cleanEmail);
    if (existing) {
      throw new Error('Пользователь с таким email уже зарегистрирован.');
    }

    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = Date.now() + 15 * 60 * 1000; // 15 minutes

    // Store securely hashed password even in pending registration on disk
    const passwordHash = hashPassword(cleanPassword);

    this.pendingRegistrations.set(cleanEmail, {
      email: cleanEmail,
      name: cleanName,
      passwordHash,
      code,
      expiresAt,
      attempts: 0,
    });

    this.savePendingRegistrations();

    console.log(`[UserStore] Pending registration staged for ${cleanEmail} (persisted to disk), code: ${code}`);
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

    const newCode = Math.floor(100000 + Math.random() * 900000).toString();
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
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = Date.now() + 10 * 60 * 1000; // 10 minutes expiry

    const key = `${cleanEmail}:${type}`;
    this.verificationCodes.set(key, {
      key,
      email: cleanEmail,
      code,
      type,
      expiresAt,
      attempts: 0,
    });

    this.saveVerificationCodes();

    console.log(`[UserStore] Generated verification code for ${cleanEmail} (${type}): ${code} (persisted to disk)`);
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
