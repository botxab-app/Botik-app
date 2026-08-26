import { User, LoginCredentials, RegisterCredentials } from '../types/auth';

const STORAGE_USERS_KEY = 'botik_registered_users';
const STORAGE_SESSION_KEY = 'botik_current_session_user';

// Pre-seeded demo users if no accounts exist
const DEFAULT_USERS: Array<User & { passwordHash: string }> = [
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
        return JSON.parse(raw);
      }
    } catch (e) {
      console.error('Failed to get current user', e);
    }
    return null;
  },

  login(credentials: LoginCredentials): { success: boolean; user?: User; error?: string } {
    const email = credentials.email.trim().toLowerCase();
    const password = credentials.password.trim();

    if (!email) {
      return { success: false, error: 'Пожалуйста, укажите ваш email адрес' };
    }
    if (!password) {
      return { success: false, error: 'Пожалуйста, введите пароль' };
    }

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
      localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user)); // ensure persistence for applet
    }

    return { success: true, user };
  },

  register(credentials: RegisterCredentials): { success: boolean; user?: User; error?: string } {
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
    };

    localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));

    return { success: true, user };
  },

  quickDemoLogin(): User {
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

  logout(): void {
    localStorage.removeItem(STORAGE_SESSION_KEY);
    sessionStorage.removeItem(STORAGE_SESSION_KEY);
  }
};
