import fs from 'fs';
import path from 'path';

export interface StoredUser {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  createdAt: string;
  role: 'trader' | 'pro' | 'admin';
  demoBalance: number;
  bcsConnected: boolean;
  emailVerified?: boolean;
  bots?: any[];
  globalRefreshToken?: string;
  customPresets?: any[];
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

const DEFAULT_USERS: StoredUser[] = [
  {
    id: 'user-demo-1',
    email: 'trader@botik.ru',
    name: 'Александр Трейдер',
    passwordHash: 'demo1234',
    createdAt: '2026-01-15T10:00:00.000Z',
    role: 'pro',
    demoBalance: 100000,
    bcsConnected: true,
    bots: INITIAL_USER_BOTS,
    globalRefreshToken: '',
  },
  {
    id: 'user-demo-2',
    email: 'demo@bcs.ru',
    name: 'Инвестор БКС',
    passwordHash: 'bcs1234',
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

  constructor() {
    const stateDir = path.join(process.cwd(), 'state');
    if (!fs.existsSync(stateDir)) {
      try {
        fs.mkdirSync(stateDir, { recursive: true });
      } catch (e) {
        console.error('[UserStore] Failed to create state directory', e);
      }
    }
    this.usersFilePath = path.join(stateDir, 'users.json');
    this.ensureInitialized();
  }

  private ensureInitialized(): void {
    try {
      if (!fs.existsSync(this.usersFilePath)) {
        fs.writeFileSync(this.usersFilePath, JSON.stringify(DEFAULT_USERS, null, 2), 'utf-8');
      }
    } catch (e) {
      console.error('[UserStore] Failed to initialize users.json', e);
    }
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

  private saveUsers(users: StoredUser[]): void {
    try {
      const stateDir = path.dirname(this.usersFilePath);
      if (!fs.existsSync(stateDir)) {
        fs.mkdirSync(stateDir, { recursive: true });
      }
      fs.writeFileSync(this.usersFilePath, JSON.stringify(users, null, 2), 'utf-8');
    } catch (e) {
      console.error('[UserStore] Failed to save users.json', e);
    }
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

  public createUser(params: { email: string; name: string; password: string }): StoredUser {
    const cleanEmail = params.email.trim().toLowerCase();
    const cleanPassword = params.password.trim();
    const cleanName = params.name.trim() || cleanEmail.split('@')[0];

    const users = this.getUsers();
    const existing = users.find((u) => u.email.toLowerCase() === cleanEmail);
    if (existing) {
      throw new Error('Пользователь с таким email уже зарегистрирован.');
    }

    const newUser: StoredUser = {
      id: `user-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      email: cleanEmail,
      name: cleanName,
      passwordHash: cleanPassword,
      createdAt: new Date().toISOString(),
      role: 'trader',
      demoBalance: 100000,
      bcsConnected: false,
      emailVerified: true,
      bots: INITIAL_USER_BOTS,
      globalRefreshToken: '',
      customPresets: [],
    };

    users.push(newUser);
    this.saveUsers(users);
    return newUser;
  }

  public getUserData(identifier: string): { bots: any[]; globalRefreshToken: string; customPresets: any[]; user?: any } {
    const user = this.findByEmailOrId(identifier);
    if (!user) {
      return { bots: INITIAL_USER_BOTS, globalRefreshToken: '', customPresets: [] };
    }

    // If bots is empty/undefined, initialize with default
    if (!user.bots || !Array.isArray(user.bots) || user.bots.length === 0) {
      user.bots = INITIAL_USER_BOTS;
      const users = this.getUsers();
      const idx = users.findIndex((u) => u.id === user.id);
      if (idx !== -1) {
        users[idx].bots = INITIAL_USER_BOTS;
        this.saveUsers(users);
      }
    }

    return {
      bots: user.bots,
      globalRefreshToken: user.globalRefreshToken || '',
      customPresets: user.customPresets || [],
      user: this.sanitize(user)
    };
  }

  public saveUserData(identifier: string, data: { bots?: any[]; globalRefreshToken?: string; customPresets?: any[] }): StoredUser | null {
    const users = this.getUsers();
    const idx = users.findIndex((u) => u.id === identifier || u.email.toLowerCase() === identifier.trim().toLowerCase());
    if (idx === -1) {
      return null;
    }

    if (data.bots && Array.isArray(data.bots)) {
      users[idx].bots = data.bots;
    }
    if (typeof data.globalRefreshToken === 'string') {
      users[idx].globalRefreshToken = data.globalRefreshToken.trim();
      if (data.globalRefreshToken.trim().length > 10) {
        users[idx].bcsConnected = true;
      }
    }
    if (data.customPresets && Array.isArray(data.customPresets)) {
      users[idx].customPresets = data.customPresets;
    }

    this.saveUsers(users);
    return users[idx];
  }

  public sanitize(user: StoredUser) {
    const { passwordHash, ...safeUser } = user;
    return safeUser;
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

    users[index].passwordHash = cleanPassword;
    this.saveUsers(users);
    return users[index];
  }

  // --- Verification Code Store (Email Confirmation) ---
  private verificationCodes: Map<string, { code: string; type: string; expiresAt: number; attempts: number }> = new Map();
  private pendingRegistrations: Map<string, { email: string; name: string; password: string; code: string; expiresAt: number; attempts: number }> = new Map();

  /**
   * Stage pending registration and create a 6-digit email confirmation code (expires in 15 minutes)
   */
  public createPendingRegistration(params: { email: string; name: string; password: string }): { code: string; expiresAt: number } {
    const cleanEmail = params.email.trim().toLowerCase();
    const cleanName = params.name.trim() || cleanEmail.split('@')[0];
    const cleanPassword = params.password.trim();

    const existing = this.findByEmail(cleanEmail);
    if (existing) {
      throw new Error('Пользователь с таким email уже зарегистрирован.');
    }

    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = Date.now() + 15 * 60 * 1000; // 15 minutes

    this.pendingRegistrations.set(cleanEmail, {
      email: cleanEmail,
      name: cleanName,
      password: cleanPassword,
      code,
      expiresAt,
      attempts: 0,
    });

    console.log(`[UserStore] Pending registration staged for ${cleanEmail}, code: ${code}`);
    return { code, expiresAt };
  }

  /**
   * Retrieve pending registration
   */
  public getPendingRegistration(email: string) {
    const cleanEmail = email.trim().toLowerCase();
    return this.pendingRegistrations.get(cleanEmail);
  }

  /**
   * Resend verification code for pending registration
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

    return { code: newCode, expiresAt, name: record.name };
  }

  /**
   * Verify registration code and create active user with emailVerified: true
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
      throw new Error('Срок действия кода подтверждения истек (15 минут). Запросите новый код.');
    }

    record.attempts += 1;
    if (record.attempts > 6) {
      this.pendingRegistrations.delete(cleanEmail);
      throw new Error('Превышено количество попыток ввода. Заполните форму регистрации повторно.');
    }

    if (record.code !== cleanCode) {
      throw new Error('Неверный код подтверждения. Проверьте письмо в почтовом ящике.');
    }

    // Success: create actual user in database
    const newUser = this.createUser({
      email: record.email,
      name: record.name,
      password: record.password,
    });

    // Clean up pending registration
    this.pendingRegistrations.delete(cleanEmail);

    return newUser;
  }

  public createVerificationCode(email: string, type: 'reset_password' | 'verify_email' = 'reset_password'): { code: string; expiresAt: number } {
    const cleanEmail = email.trim().toLowerCase();
    // Generate a 6-digit numeric verification code
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = Date.now() + 10 * 60 * 1000; // 10 minutes expiry

    const key = `${cleanEmail}:${type}`;
    this.verificationCodes.set(key, {
      code,
      type,
      expiresAt,
      attempts: 0,
    });

    console.log(`[UserStore] Generated verification code for ${cleanEmail} (${type}): ${code}`);
    return { code, expiresAt };
  }

  public verifyCode(email: string, inputCode: string, type: 'reset_password' | 'verify_email' = 'reset_password'): boolean {
    const cleanEmail = email.trim().toLowerCase();
    const key = `${cleanEmail}:${type}`;
    const record = this.verificationCodes.get(key);

    if (!record) {
      return false;
    }

    if (Date.now() > record.expiresAt) {
      this.verificationCodes.delete(key);
      return false;
    }

    record.attempts += 1;
    if (record.attempts > 5) {
      this.verificationCodes.delete(key);
      return false;
    }

    return record.code === inputCode.trim();
  }

  public consumeCode(email: string, inputCode: string, type: 'reset_password' | 'verify_email' = 'reset_password'): boolean {
    const isValid = this.verifyCode(email, inputCode, type);
    if (isValid) {
      const cleanEmail = email.trim().toLowerCase();
      this.verificationCodes.delete(`${cleanEmail}:${type}`);
    }
    return isValid;
  }
}

export const userStore = new UserStore();
