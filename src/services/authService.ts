import { User, LoginCredentials, RegisterCredentials } from '../types/auth';
import { saveConfigs, saveGlobalRefreshToken } from './botStorage';

const STORAGE_USERS_KEY = 'botik_registered_users';
const STORAGE_SESSION_KEY = 'botik_current_session_user';

// Pre-seeded demo & admin users
const DEFAULT_USERS: Array<User & { passwordHash: string }> = [
  {
    id: 'user-admin-kravkin',
    email: 'kravkin3@gmail.com',
    name: 'Администратор (Kravkin)',
    passwordHash: 'admin123',
    createdAt: '2026-01-01T00:00:00.000Z',
    role: 'admin',
    demoBalance: 500000,
    bcsConnected: true,
  },
  {
    id: 'user-admin-1',
    email: 'admin@botik.online',
    name: 'Главный Администратор',
    passwordHash: 'admin123',
    createdAt: '2026-01-01T00:00:00.000Z',
    role: 'admin',
    demoBalance: 500000,
    bcsConnected: true,
  },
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
    id: 'user-demo-plus',
    email: 'plus@botik.ru',
    name: 'Plus Трейдер (Расширенный)',
    passwordHash: 'plus1234',
    createdAt: '2026-02-10T10:00:00.000Z',
    role: 'plus',
    demoBalance: 200000,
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

function getStoredUsers(): Array<User & { passwordHash: string }> {
  try {
    const raw = localStorage.getItem(STORAGE_USERS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }
  } catch (e) {
    console.error('Failed to load users from localStorage', e);
  }
  // Initialize with defaults
  localStorage.setItem(STORAGE_USERS_KEY, JSON.stringify(DEFAULT_USERS));
  return DEFAULT_USERS;
}

function saveUsers(users: Array<User & { passwordHash: string }>) {
  try {
    localStorage.setItem(STORAGE_USERS_KEY, JSON.stringify(users));
  } catch (e) {
    console.error('Failed to save users to localStorage', e);
  }
}

export const authService = {
  getCurrentUser(): User | null {
    try {
      const raw = localStorage.getItem(STORAGE_SESSION_KEY) || sessionStorage.getItem(STORAGE_SESSION_KEY);
      if (raw) {
        const user: User = JSON.parse(raw);
        if (user && (user.email === 'kravkin3@gmail.com' || user.email === 'admin@botik.online')) {
          user.role = 'admin';
        }
        return user;
      }
    } catch (e) {
      console.error('Failed to get current user', e);
    }
    return null;
  },

  async login(credentials: LoginCredentials): Promise<{ success: boolean; user?: User; error?: string }> {
    const email = credentials.email.trim().toLowerCase();
    const password = credentials.password.trim();

    if (!email) {
      return { success: false, error: 'Пожалуйста, укажите ваш email адрес' };
    }
    if (!password) {
      return { success: false, error: 'Пожалуйста, введите пароль' };
    }

    // 1. Try server-side authentication first
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, rememberMe: credentials.rememberMe })
      });

      if (response.ok) {
        const json = await response.json();
        if (json.success && json.user) {
          const user: User = json.user;
          // Store session
          if (credentials.rememberMe) {
            localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));
          } else {
            sessionStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));
            localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));
          }

          // Cache user-specific bots & token returned by server
          if (Array.isArray(json.bots)) {
            saveConfigs(json.bots, user.id);
          }
          if (typeof json.globalRefreshToken === 'string') {
            saveGlobalRefreshToken(json.globalRefreshToken, user.id);
          }

          // Cache in local users as well
          const localUsers = getStoredUsers();
          if (!localUsers.some(u => u.email.toLowerCase() === user.email.toLowerCase())) {
            localUsers.push({ ...user, passwordHash: password });
            saveUsers(localUsers);
          }

          return { success: true, user };
        }
      } else {
        const errJson = await response.json().catch(() => null);
        if (errJson && errJson.error) {
          return { success: false, error: errJson.error };
        }
      }
    } catch (networkError) {
      console.warn('[authService] Server auth unreachable, checking local cache...', networkError);
    }

    // 2. Fallback to local storage if server is unavailable or offline
    const users = getStoredUsers();
    const found = users.find(u => u.email.toLowerCase() === email);

    if (!found) {
      return { 
        success: false, 
        error: 'Пользователь с таким email не найден. Проверьте адрес или зарегистрируйтесь.' 
      };
    }

    if (found.passwordHash !== password) {
      return { 
        success: false, 
        error: 'Неверный пароль. Попробуйте еще раз.' 
      };
    }

    const user: User = {
      id: found.id,
      email: found.email,
      name: found.name,
      createdAt: found.createdAt,
      role: found.role,
      demoBalance: found.demoBalance,
      bcsConnected: found.bcsConnected,
    };

    if (credentials.rememberMe) {
      localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));
    } else {
      sessionStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));
      localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));
    }

    return { success: true, user };
  },

  async register(credentials: RegisterCredentials): Promise<{ success: boolean; user?: User; error?: string }> {
    const email = credentials.email.trim().toLowerCase();
    const password = credentials.password.trim();
    const name = credentials.name.trim() || email.split('@')[0];

    if (!email) {
      return { success: false, error: 'Введите корректный email адрес' };
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return { success: false, error: 'Некорректный формат email (пример: user@mail.ru)' };
    }
    if (!password || password.length < 5) {
      return { success: false, error: 'Пароль должен содержать минимум 5 символов' };
    }

    // 1. Try server-side registration first
    try {
      const response = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, name })
      });

      if (response.ok) {
        const json = await response.json();
        if (json.success && json.user) {
          const user: User = json.user;
          localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));

          if (json.bots && Array.isArray(json.bots)) {
            saveConfigs(json.bots, user.id);
          }
          if (typeof json.globalRefreshToken === 'string') {
            saveGlobalRefreshToken(json.globalRefreshToken, user.id);
          }

          // Also save in local fallback
          const localUsers = getStoredUsers();
          if (!localUsers.some(u => u.email.toLowerCase() === user.email.toLowerCase())) {
            localUsers.push({ ...user, passwordHash: password });
            saveUsers(localUsers);
          }

          return { success: true, user };
        }
      } else {
        const errJson = await response.json().catch(() => null);
        if (errJson && errJson.error) {
          return { success: false, error: errJson.error };
        }
      }
    } catch (networkError) {
      console.warn('[authService] Server register unreachable, saving locally...', networkError);
    }

    // 2. Fallback to local registration
    const users = getStoredUsers();
    const existing = users.find(u => u.email.toLowerCase() === email);
    if (existing) {
      return { 
        success: false, 
        error: 'Пользователь с таким email уже зарегистрирован. Пожалуйста, выполните вход.' 
      };
    }

    const newUser: User & { passwordHash: string } = {
      id: `user-${Date.now()}`,
      email,
      name,
      passwordHash: password,
      createdAt: new Date().toISOString(),
      role: 'trader',
      demoBalance: 100000,
      bcsConnected: false,
    };

    users.push(newUser);
    saveUsers(users);

    const user: User = {
      id: newUser.id,
      email: newUser.email,
      name: newUser.name,
      createdAt: newUser.createdAt,
      role: newUser.role,
      demoBalance: newUser.demoBalance,
      bcsConnected: newUser.bcsConnected,
      emailVerified: true,
    };

    localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));

    return { success: true, user };
  },

  /**
   * Stage registration and send 6-digit confirmation code via Exim / SMTP server
   */
  async requestRegistration(credentials: RegisterCredentials): Promise<{
    success: boolean;
    message?: string;
    error?: string;
    devCode?: string;
    emailSent?: boolean;
    smtpError?: string;
  }> {
    const email = credentials.email.trim().toLowerCase();
    const password = credentials.password.trim();
    const name = credentials.name.trim() || email.split('@')[0];

    if (!email) {
      return { success: false, error: 'Введите корректный адрес электронной почты' };
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return { success: false, error: 'Некорректный формат email' };
    }
    if (!password || password.length < 5) {
      return { success: false, error: 'Пароль должен содержать минимум 5 символов' };
    }

    try {
      const response = await fetch('/api/auth/register-request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, name }),
      });

      const data = await response.json();
      if (response.ok && data.success) {
        return {
          success: true,
          message: data.message || `Код подтверждения отправлен на ${email}`,
          devCode: data.devCode,
          emailSent: data.emailSent,
          smtpError: data.smtpError,
        };
      } else {
        return {
          success: false,
          error: data.error || 'Ошибка при отправке кода подтверждения',
        };
      }
    } catch (networkError) {
      console.warn('[authService] Server register-request unreachable, using local fallback:', networkError);
      // Local fallback for offline mode
      const localCode = Math.floor(100000 + Math.random() * 900000).toString();
      sessionStorage.setItem(`pending_reg_${email}`, JSON.stringify({
        email,
        password,
        name,
        code: localCode,
        expiresAt: Date.now() + 15 * 60 * 1000,
      }));

      return {
        success: true,
        message: `Код подтверждения сгенерирован для ${email}`,
        devCode: localCode,
        emailSent: false,
        smtpError: 'Сервер недоступен, используется локальный генератор кодов',
      };
    }
  },

  /**
   * Verify email confirmation code and activate user account
   */
  async verifyRegistration(email: string, code: string): Promise<{ success: boolean; user?: User; error?: string }> {
    const cleanEmail = email.trim().toLowerCase();
    const cleanCode = code.trim();

    try {
      const response = await fetch('/api/auth/register-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail, code: cleanCode }),
      });

      const data = await response.json();
      if (response.ok && data.success && data.user) {
        const user: User = { ...data.user, emailVerified: true };
        localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));

        if (data.bots && Array.isArray(data.bots)) {
          saveConfigs(data.bots, user.id);
        }
        if (typeof data.globalRefreshToken === 'string') {
          saveGlobalRefreshToken(data.globalRefreshToken, user.id);
        }

        // Cache locally as well
        const localUsers = getStoredUsers();
        if (!localUsers.some(u => u.email.toLowerCase() === user.email.toLowerCase())) {
          localUsers.push({ ...user, passwordHash: '' });
          saveUsers(localUsers);
        }

        return { success: true, user };
      } else {
        return {
          success: false,
          error: data.error || 'Неверный код подтверждения',
        };
      }
    } catch (networkError) {
      console.warn('[authService] Server register-verify unreachable, checking local fallback:', networkError);
      const rawPending = sessionStorage.getItem(`pending_reg_${cleanEmail}`);
      if (rawPending) {
        try {
          const pending = JSON.parse(rawPending);
          if (pending.code === cleanCode) {
            sessionStorage.removeItem(`pending_reg_${cleanEmail}`);
            return this.register({
              name: pending.name,
              email: pending.email,
              password: pending.password,
            });
          }
        } catch (e) {
          // ignore
        }
      }
      return { success: false, error: 'Неверный код подтверждения' };
    }
  },

  /**
   * Resend verification code for pending registration
   */
  async resendRegistrationCode(email: string): Promise<{
    success: boolean;
    message?: string;
    error?: string;
    devCode?: string;
    emailSent?: boolean;
    smtpError?: string;
  }> {
    const cleanEmail = email.trim().toLowerCase();

    try {
      const response = await fetch('/api/auth/resend-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail }),
      });

      const data = await response.json();
      if (response.ok && data.success) {
        return {
          success: true,
          message: data.message || `Новый код отправлен на ${cleanEmail}`,
          devCode: data.devCode,
          emailSent: data.emailSent,
          smtpError: data.smtpError,
        };
      } else {
        return {
          success: false,
          error: data.error || 'Не удалось отправить код повторно',
        };
      }
    } catch (networkError) {
      const rawPending = sessionStorage.getItem(`pending_reg_${cleanEmail}`);
      if (rawPending) {
        const pending = JSON.parse(rawPending);
        const newCode = Math.floor(100000 + Math.random() * 900000).toString();
        pending.code = newCode;
        sessionStorage.setItem(`pending_reg_${cleanEmail}`, JSON.stringify(pending));
        return {
          success: true,
          message: `Новый проверочный код сгенерирован для ${cleanEmail}`,
          devCode: newCode,
          emailSent: false,
          smtpError: 'Сервер недоступен, используется локальный генератор кодов',
        };
      }
      return { success: false, error: 'Ошибка повторной отправки' };
    }
  },

  async quickDemoLogin(): Promise<User> {
    try {
      const response = await fetch('/api/auth/demo', {
        method: 'POST'
      });
      if (response.ok) {
        const json = await response.json();
        if (json.success && json.user) {
          localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(json.user));
          if (json.bots && Array.isArray(json.bots)) {
            saveConfigs(json.bots, json.user.id);
          }
          if (typeof json.globalRefreshToken === 'string') {
            saveGlobalRefreshToken(json.globalRefreshToken, json.user.id);
          }
          return json.user;
        }
      }
    } catch (e) {
      console.warn('[authService] Quick demo server fallback:', e);
    }

    const demoUser: User = {
      id: 'user-demo-instant',
      email: 'trader@botik.ru',
      name: 'Александр Трейдер',
      createdAt: new Date().toISOString(),
      role: 'pro',
      demoBalance: 100000,
      bcsConnected: true,
    };
    localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(demoUser));
    return demoUser;
  },

  async requestPasswordReset(email: string): Promise<{ success: boolean; message?: string; error?: string; devCode?: string }> {
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      return { success: false, error: 'Укажите корректный email адрес' };
    }

    try {
      const response = await fetch('/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail }),
      });

      const data = await response.json();
      if (response.ok && data.success) {
        return {
          success: true,
          message: data.message || `Код подтверждения отправлен на ${cleanEmail}`,
          devCode: data.devCode,
        };
      } else {
        return { success: false, error: data.error || 'Не удалось отправить код' };
      }
    } catch (networkError) {
      console.warn('[authService] Server forgot-password unreachable, using local fallback:', networkError);
      
      const users = getStoredUsers();
      const user = users.find(u => u.email.toLowerCase() === cleanEmail);
      if (!user) {
        return { success: false, error: 'Пользователь с таким email не найден' };
      }

      // Generate local code
      const localCode = Math.floor(100000 + Math.random() * 900000).toString();
      sessionStorage.setItem(`reset_code_${cleanEmail}`, JSON.stringify({
        code: localCode,
        expiresAt: Date.now() + 10 * 60 * 1000
      }));

      return {
        success: true,
        message: `Код подтверждения сгенерирован для ${cleanEmail}`,
        devCode: localCode,
      };
    }
  },

  async verifyResetCode(email: string, code: string): Promise<{ success: boolean; message?: string; error?: string }> {
    const cleanEmail = email.trim().toLowerCase();
    const cleanCode = code.trim();

    try {
      const response = await fetch('/api/auth/verify-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail, code: cleanCode, type: 'reset_password' }),
      });

      const data = await response.json();
      if (response.ok && data.success) {
        return { success: true, message: data.message };
      } else {
        return { success: false, error: data.error || 'Неверный код подтверждения' };
      }
    } catch (networkError) {
      console.warn('[authService] Server verify-code unreachable, checking local fallback:', networkError);
      const raw = sessionStorage.getItem(`reset_code_${cleanEmail}`);
      if (!raw) {
        return { success: false, error: 'Код подтверждения не найден или истек' };
      }
      try {
        const parsed = JSON.parse(raw);
        if (Date.now() > parsed.expiresAt) {
          sessionStorage.removeItem(`reset_code_${cleanEmail}`);
          return { success: false, error: 'Срок действия кода истек' };
        }
        if (parsed.code === cleanCode) {
          return { success: true, message: 'Код подтвержден' };
        }
      } catch (e) {
        // ignore
      }
      return { success: false, error: 'Неверный проверочный код' };
    }
  },

  async resetPassword(email: string, code: string, newPassword: string): Promise<{ success: boolean; user?: User; message?: string; error?: string }> {
    const cleanEmail = email.trim().toLowerCase();
    const cleanCode = code.trim();
    const cleanPassword = newPassword.trim();

    if (cleanPassword.length < 5) {
      return { success: false, error: 'Пароль должен содержать минимум 5 символов' };
    }

    try {
      const response = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail, code: cleanCode, newPassword: cleanPassword }),
      });

      const data = await response.json();
      if (response.ok && data.success) {
        const user = data.user;
        if (user) {
          localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));
        }
        // Update local users cache
        const localUsers = getStoredUsers();
        const index = localUsers.findIndex(u => u.email.toLowerCase() === cleanEmail);
        if (index !== -1) {
          localUsers[index].passwordHash = cleanPassword;
          saveUsers(localUsers);
        }
        return { success: true, user, message: data.message };
      } else {
        return { success: false, error: data.error || 'Не удалось обновить пароль' };
      }
    } catch (networkError) {
      console.warn('[authService] Server reset-password unreachable, using local fallback:', networkError);
      const users = getStoredUsers();
      const index = users.findIndex(u => u.email.toLowerCase() === cleanEmail);
      if (index === -1) {
        return { success: false, error: 'Пользователь не найден' };
      }
      users[index].passwordHash = cleanPassword;
      saveUsers(users);
      sessionStorage.removeItem(`reset_code_${cleanEmail}`);

      const user: User = {
        id: users[index].id,
        email: users[index].email,
        name: users[index].name,
        avatar: users[index].avatar,
        createdAt: users[index].createdAt,
        role: users[index].role,
        demoBalance: users[index].demoBalance,
        bcsConnected: users[index].bcsConnected,
      };
      localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));
      return { success: true, user, message: 'Пароль успешно обновлен' };
    }
  },

  async updateProfile(updates: { name?: string; avatar?: string }): Promise<{ success: boolean; user?: User; error?: string }> {
    const current = this.getCurrentUser();
    if (!current?.id) {
      return { success: false, error: 'Пользователь не авторизован' };
    }

    try {
      const res = await fetch('/api/user/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: current.id,
          name: updates.name,
          avatar: updates.avatar
        })
      });

      const data = await res.json();
      if (res.ok && data.success && data.user) {
        const updatedUser: User = data.user;
        localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(updatedUser));
        sessionStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(updatedUser));

        // Also update local users cache
        const users = getStoredUsers();
        const idx = users.findIndex(u => u.id === current.id || u.email.toLowerCase() === current.email.toLowerCase());
        if (idx !== -1) {
          users[idx] = { ...users[idx], ...updatedUser };
          saveUsers(users);
        }
        return { success: true, user: updatedUser };
      }
    } catch (e) {
      console.warn('[authService] Server update profile failed, fallback to local', e);
    }

    // Fallback: update local storage
    const updatedUser: User = {
      ...current,
      ...(updates.name ? { name: updates.name } : {}),
      ...(updates.avatar !== undefined ? { avatar: updates.avatar } : {})
    };
    localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(updatedUser));

    // Update local users array
    const users = getStoredUsers();
    const idx = users.findIndex(u => u.id === current.id);
    if (idx !== -1) {
      if (updates.name) users[idx].name = updates.name;
      if (updates.avatar !== undefined) users[idx].avatar = updates.avatar;
      saveUsers(users);
    }

    return { success: true, user: updatedUser };
  },

  async changePassword(currentPassword: string, newPassword: string): Promise<{ success: boolean; error?: string }> {
    const current = this.getCurrentUser();
    if (!current?.id) {
      return { success: false, error: 'Пользователь не авторизован' };
    }

    try {
      const res = await fetch('/api/user/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: current.id,
          currentPassword,
          newPassword
        })
      });

      const data = await res.json();
      if (res.ok && data.success) {
        return { success: true };
      } else {
        return { success: false, error: data.error || 'Ошибка смены пароля' };
      }
    } catch (e: any) {
      return { success: false, error: e.message || 'Ошибка сети при смене пароля' };
    }
  },

  logout(): void {
    localStorage.removeItem(STORAGE_SESSION_KEY);
    sessionStorage.removeItem(STORAGE_SESSION_KEY);
  }
};
