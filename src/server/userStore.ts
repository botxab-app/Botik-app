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
}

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
    };

    users.push(newUser);
    this.saveUsers(users);
    return newUser;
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
