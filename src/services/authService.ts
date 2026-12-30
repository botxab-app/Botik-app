import { User, LoginCredentials, RegisterCredentials } from '../types/auth';
import { saveConfigs, saveGlobalRefreshToken } from './botStorage';
import { fetchWithPow } from './powClient';

const STORAGE_SESSION_KEY = 'botik_current_session_user';

// Security: permanently purge any legacy plaintext password or token cache from localStorage
try {
  if (typeof window !== 'undefined' && window.localStorage) {
    localStorage.removeItem('botik_registered_users');
    localStorage.removeItem('botik_global_refresh_token_v1');
    localStorage.removeItem('botik_broker_tokens_v1');
    const rawUser = localStorage.getItem(STORAGE_SESSION_KEY);
    if (rawUser) {
      try {
        const parsed = JSON.parse(rawUser);
        if (parsed && parsed.sessionToken) {
          delete parsed.sessionToken;
          localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(parsed));
        }
      } catch (_) {}
    }
  }
} catch (_) {}

export const authService = {
  getCurrentUser(): User | null {
    try {
      const raw = localStorage.getItem(STORAGE_SESSION_KEY) || sessionStorage.getItem(STORAGE_SESSION_KEY);
      if (raw) {
        return JSON.parse(raw);
      }
    } catch (e) {
      console.error('Failed to get current user session', e);
    }
    return null;
  },

  getSessionToken(): string {
    // Security Standard: Session authentication is strictly managed via HttpOnly cookies
    return '';
  },

  /**
   * Validates active session via server HttpOnly cookie and syncs user state
   */
  async verifySession(): Promise<User | null> {
    try {
      const res = await fetch('/api/auth/me', {
        method: 'GET',
        credentials: 'include'
      });
      if (res.ok) {
        const json = await res.json();
        if (json.success && json.user) {
          const user: User = json.user;
          localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));
          if (json.bots && Array.isArray(json.bots)) {
            saveConfigs(json.bots, user.id);
          }
          return user;
        }
      } else if (res.status === 401) {
        localStorage.removeItem(STORAGE_SESSION_KEY);
        sessionStorage.removeItem(STORAGE_SESSION_KEY);
        return null;
      }
    } catch (e) {
      console.warn('[authService] verifySession network error:', e);
    }
    return this.getCurrentUser();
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

    try {
      const response = await fetchWithPow('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email, password, rememberMe: credentials.rememberMe })
      }, 'login');

      const json = await response.json().catch(() => null);

      if (response.ok && json?.success && json.user) {
        // Security Standard: Only store public profile metadata; sessionToken is handled strictly by HttpOnly cookie
        const user: User = json.user;

        if (credentials.rememberMe) {
          localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));
        } else {
          sessionStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));
          localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));
        }

        if (Array.isArray(json.bots)) {
          saveConfigs(json.bots, user.id);
        }
        if (typeof json.globalRefreshToken === 'string') {
          saveGlobalRefreshToken(json.globalRefreshToken, user.id);
        }

        return { success: true, user };
      } else {
        return {
          success: false,
          error: json?.error || 'Неверный адрес электронной почты или пароль'
        };
      }
    } catch (networkError) {
      console.error('[authService] Network error during login:', networkError);
      return {
        success: false,
        error: 'Сервер авторизации временно недоступен. Проверьте интернет-соединение.'
      };
    }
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
    if (!password || password.length < 10) {
      return { success: false, error: 'Пароль должен содержать минимум 10 символов' };
    }

    try {
      const response = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email, password, name })
      });

      const json = await response.json().catch(() => null);

      if (response.ok && json?.success && json.user) {
        const user: User = json.user;
        localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));

        if (json.bots && Array.isArray(json.bots)) {
          saveConfigs(json.bots, user.id);
        }
        if (typeof json.globalRefreshToken === 'string') {
          saveGlobalRefreshToken(json.globalRefreshToken, user.id);
        }

        return { success: true, user };
      } else {
        return {
          success: false,
          error: json?.error || 'Ошибка при регистрации пользователя'
        };
      }
    } catch (networkError) {
      console.error('[authService] Network error during registration:', networkError);
      return {
        success: false,
        error: 'Сервер регистрации временно недоступен. Проверьте интернет-соединение.'
      };
    }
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
    if (!password || password.length < 10) {
      return { success: false, error: 'Пароль должен содержать минимум 10 символов' };
    }

    try {
      const response = await fetchWithPow('/api/auth/register-request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email, password, name }),
      }, 'auth');

      const data = await response.json().catch(() => null);
      if (response.ok && data?.success) {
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
          error: data?.error || 'Ошибка при отправке кода подтверждения',
        };
      }
    } catch (networkError) {
      console.error('[authService] Server register-request network error:', networkError);
      return {
        success: false,
        error: 'Сервер временно недоступен. Попробуйте еще раз через минуту.'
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
        credentials: 'include',
        body: JSON.stringify({ email: cleanEmail, code: cleanCode }),
      });

      const data = await response.json().catch(() => null);
      if (response.ok && data?.success && data.user) {
        const user: User = {
          ...data.user,
          emailVerified: true
        };
        localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));

        if (data.bots && Array.isArray(data.bots)) {
          saveConfigs(data.bots, user.id);
        }
        if (typeof data.globalRefreshToken === 'string') {
          saveGlobalRefreshToken(data.globalRefreshToken, user.id);
        }

        return { success: true, user };
      } else {
        return {
          success: false,
          error: data?.error || 'Неверный код подтверждения',
        };
      }
    } catch (networkError) {
      console.error('[authService] Network error during code verification:', networkError);
      return { success: false, error: 'Ошибка соединения с сервером при проверке кода' };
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
      const response = await fetchWithPow('/api/auth/resend-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email: cleanEmail }),
      }, 'auth');

      const data = await response.json().catch(() => null);
      if (response.ok && data?.success) {
        return {
          success: true,
          message: data.message || `Новый проверочный код отправлен на ${cleanEmail}`,
          devCode: data.devCode,
          emailSent: data.emailSent,
          smtpError: data.smtpError,
        };
      } else {
        return {
          success: false,
          error: data?.error || 'Не удалось отправить код повторно',
        };
      }
    } catch (networkError) {
      console.error('[authService] Network error during code resend:', networkError);
      return { success: false, error: 'Сервер временно недоступен' };
    }
  },

  async quickDemoLogin(): Promise<User> {
    try {
      const response = await fetch('/api/auth/demo', {
        method: 'POST',
        credentials: 'include'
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
          return user;
        }
      }
    } catch (e) {
      console.warn('[authService] Quick demo server fallback:', e);
    }

    const demoUser: User = {
      id: 'user-demo-1',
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
      const response = await fetchWithPow('/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email: cleanEmail }),
      }, 'auth');

      const data = await response.json().catch(() => null);
      if (response.ok && data?.success) {
        return {
          success: true,
          message: data.message || `Код подтверждения отправлен на ${cleanEmail}`,
          devCode: data.devCode,
        };
      } else {
        return { success: false, error: data?.error || 'Не удалось отправить код' };
      }
    } catch (networkError) {
      console.error('[authService] Server forgot-password network error:', networkError);
      return { success: false, error: 'Сервер временно недоступен. Проверьте интернет-соединение.' };
    }
  },

  async verifyResetCode(email: string, code: string): Promise<{ success: boolean; message?: string; error?: string }> {
    const cleanEmail = email.trim().toLowerCase();
    const cleanCode = code.trim();

    try {
      const response = await fetch('/api/auth/verify-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email: cleanEmail, code: cleanCode, type: 'reset_password' }),
      });

      const data = await response.json().catch(() => null);
      if (response.ok && data?.success) {
        return { success: true, message: data.message || 'Код подтвержден' };
      } else {
        return { success: false, error: data?.error || 'Неверный или просроченный код' };
      }
    } catch (networkError) {
      console.error('[authService] Network error during code verification:', networkError);
      return { success: false, error: 'Ошибка соединения с сервером' };
    }
  },

  async resetPassword(email: string, code: string, newPassword: string): Promise<{ success: boolean; user?: User; message?: string; error?: string }> {
    const cleanEmail = email.trim().toLowerCase();
    const cleanCode = code.trim();
    const cleanPassword = newPassword.trim();

    if (cleanPassword.length < 10) {
      return { success: false, error: 'Пароль должен содержать минимум 10 символов' };
    }

    try {
      const response = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email: cleanEmail, code: cleanCode, newPassword: cleanPassword }),
      });

      const data = await response.json().catch(() => null);
      if (response.ok && data?.success) {
        const user = data.user;
        if (user) {
          localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(user));
        }
        return { success: true, user, message: data.message };
      } else {
        return { success: false, error: data?.error || 'Не удалось обновить пароль' };
      }
    } catch (networkError) {
      console.error('[authService] Network error during password reset:', networkError);
      return { success: false, error: 'Сервер недоступен. Проверьте интернет-соединение.' };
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
        credentials: 'include',
        body: JSON.stringify({
          userId: current.id,
          name: updates.name,
          avatar: updates.avatar
        })
      });

      const data = await res.json().catch(() => null);
      if (res.ok && data?.success && data.user) {
        const updatedUser: User = {
          ...data.user,
          sessionToken: current.sessionToken
        };
        localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(updatedUser));
        sessionStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(updatedUser));
        return { success: true, user: updatedUser };
      }
    } catch (e) {
      console.error('[authService] Server update profile failed:', e);
    }

    // Fallback: update session in browser
    const updatedUser: User = {
      ...current,
      ...(updates.name ? { name: updates.name } : {}),
      ...(updates.avatar !== undefined ? { avatar: updates.avatar } : {})
    };
    localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(updatedUser));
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
        credentials: 'include',
        body: JSON.stringify({
          userId: current.id,
          currentPassword,
          newPassword
        })
      });

      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        return { success: true };
      } else {
        return { success: false, error: data?.error || 'Ошибка смены пароля' };
      }
    } catch (e: any) {
      return { success: false, error: e.message || 'Ошибка сети при смене пароля' };
    }
  },

  logout(): void {
    try {
      fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }).catch(() => {});
    } catch (_) {}
    try {
      localStorage.removeItem(STORAGE_SESSION_KEY);
      sessionStorage.removeItem(STORAGE_SESSION_KEY);
      localStorage.removeItem('botik_registered_users');
    } catch (e) {
      console.error('Failed to clear session', e);
    }
  }
};
