import {
  User,
  LoginCredentials,
  RegisterCredentials,
  PasskeyInfo,
  TrustedDeviceInfo,
  DevicePinStatus,
  TwoFactorMethod,
  TwoFactorActionPurpose,
  TwoFactorStatusInfo,
  TwoFactorLoginChallenge,
} from '../types/auth';
import { saveConfigs, saveGlobalRefreshToken } from './botStorage';
import { fetchWithPow } from './powClient';
import {
  browserSupportsWebAuthn,
  platformAuthenticatorIsAvailable,
  startAuthentication,
  startRegistration,
} from '@simplewebauthn/browser';
import {
  broadcastIdleLogout,
  clearLastActivityAt,
  recordUserActivity,
} from '../utils/idleSession';

function mapWebAuthnErrorMessage(err: any, mode: 'register' | 'login'): string {
  const name = String(err?.name || '');
  const code = String(err?.code || '');
  const msg = String(err?.message || '');

  if (name === 'NotAllowedError' || code === 'ERROR_CEREMONY_ABORTED' || /cancel|abort|not allowed/i.test(msg)) {
    return mode === 'register'
      ? 'Регистрация Passkey отменена или истекло время подтверждения на устройстве.'
      : 'Вход по Passkey отменён или на этом устройстве нет сохранённого ключа для BOTIK.';
  }
  if (name === 'InvalidStateError' || code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') {
    return 'Этот аутентификатор уже привязан к вашему аккаунту.';
  }
  if (name === 'SecurityError') {
    return 'Passkeys работают только по защищённому соединению HTTPS (или localhost).';
  }
  if (name === 'NotSupportedError') {
    return 'Ваш браузер или устройство не поддерживает выбранный способ аутентификации Passkey.';
  }
  return msg || (mode === 'register' ? 'Не удалось добавить Passkey' : 'Не удалось выполнить вход по Passkey');
}

const STORAGE_SESSION_KEY = 'botik_current_session_user';

/**
 * Strict allowlist for client browser storage (localStorage / sessionStorage).
 * Guarantees that bots, brokerKeys, brokerTokens, ciphertexts, tokenVersion,
 * telegramChatId, or sessionToken are NEVER persisted in browser storage.
 */
export function sanitizeUserForClientStorage(raw: any): User {
  const maskedToken =
    typeof raw?.maskedToken === 'string' &&
    !/^enc:v\d+:/i.test(raw.maskedToken.trim()) &&
    (raw.maskedToken.includes('••••') || raw.maskedToken.includes('***'))
      ? '••••••••'
      : '';

  const safe: User = {
    id: String(raw?.id || ''),
    email: String(raw?.email || ''),
    name: String(raw?.name || ''),
    createdAt: String(raw?.createdAt || new Date().toISOString()),
    role: raw?.role === 'admin' || raw?.role === 'pro' || raw?.role === 'plus' ? raw.role : 'trader',
    demoBalance: typeof raw?.demoBalance === 'number' ? raw.demoBalance : 0,
    bonusBalance: typeof raw?.bonusBalance === 'number' ? raw.bonusBalance : 0,
    bcsConnected: Boolean(raw?.bcsConnected),
    emailVerified: Boolean(raw?.emailVerified),
    planExpiresAt: raw?.planExpiresAt ?? null,
    planStartedAt: raw?.planStartedAt ?? null,
    subscriptionStatus: raw?.subscriptionStatus,
    hasToken: Boolean(raw?.hasToken),
    maskedToken,
    hasTelegram: Boolean(raw?.hasTelegram),
    telegramUsername: typeof raw?.telegramUsername === 'string' ? raw.telegramUsername : '',
    twoFactorEnabled: Boolean(raw?.twoFactorEnabled),
    twoFactorMethod:
      raw?.twoFactorEnabled && (raw?.twoFactorMethod === 'totp' || raw?.twoFactorMethod === 'email' || raw?.twoFactorMethod === 'telegram')
        ? raw.twoFactorMethod
        : null,
    notificationPreferences: raw?.notificationPreferences,
  };

  if (typeof raw?.avatar === 'string' && raw.avatar.length > 0) {
    safe.avatar = raw.avatar;
  }

  return safe;
}

// Security: permanently purge any legacy plaintext password, token cache, or oversized session fields from browser storage
try {
  if (typeof window !== 'undefined') {
    if (window.localStorage) {
      localStorage.removeItem('botik_registered_users');
      localStorage.removeItem('botik_global_refresh_token_v1');
      localStorage.removeItem('botik_broker_tokens_v1');
    }
    for (const storage of [window.localStorage, window.sessionStorage]) {
      if (!storage) continue;
      const rawUser = storage.getItem(STORAGE_SESSION_KEY);
      if (rawUser) {
        try {
          const parsed = JSON.parse(rawUser);
          if (parsed && typeof parsed === 'object') {
            storage.setItem(STORAGE_SESSION_KEY, JSON.stringify(sanitizeUserForClientStorage(parsed)));
          }
        } catch (_) {}
      }
    }
  }
} catch (_) {}

function persistUserProfileStorage(user: User, persistent?: boolean): void {
  try {
    const serialized = JSON.stringify(sanitizeUserForClientStorage(user));
    if (persistent === true) {
      localStorage.setItem(STORAGE_SESSION_KEY, serialized);
      sessionStorage.removeItem(STORAGE_SESSION_KEY);
      return;
    }
    if (persistent === false) {
      sessionStorage.setItem(STORAGE_SESSION_KEY, serialized);
      localStorage.removeItem(STORAGE_SESSION_KEY);
      return;
    }
    // Preserve whichever storage currently holds the active session
    const hasLocal = Boolean(localStorage.getItem(STORAGE_SESSION_KEY));
    const hasSession = Boolean(sessionStorage.getItem(STORAGE_SESSION_KEY));
    if (!hasLocal && hasSession) {
      sessionStorage.setItem(STORAGE_SESSION_KEY, serialized);
    } else {
      localStorage.setItem(STORAGE_SESSION_KEY, serialized);
    }
  } catch (_) {}
}

export const authService = {
  getCurrentUser(): User | null {
    try {
      const raw = localStorage.getItem(STORAGE_SESSION_KEY) || sessionStorage.getItem(STORAGE_SESSION_KEY);
      if (raw) {
        return sanitizeUserForClientStorage(JSON.parse(raw));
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
          persistUserProfileStorage(user);
          if (json.bots && Array.isArray(json.bots)) {
            saveConfigs(json.bots, user.id);
          }
          return user;
        }
      } else if (res.status === 401) {
        localStorage.removeItem(STORAGE_SESSION_KEY);
        sessionStorage.removeItem(STORAGE_SESSION_KEY);
        clearLastActivityAt();
        return null;
      }
    } catch (e) {
      console.warn('[authService] verifySession network error:', e);
    }
    return this.getCurrentUser();
  },

  async login(credentials: LoginCredentials): Promise<{
    success: boolean;
    user?: User;
    requires2FA?: boolean;
    twoFactorChallenge?: TwoFactorLoginChallenge;
    error?: string;
  }> {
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

      if (response.ok && json?.success && json.requires2FA && json.challengeToken) {
        return {
          success: true,
          requires2FA: true,
          twoFactorChallenge: {
            challengeToken: json.challengeToken,
            method: json.method,
            maskedDestination: json.maskedDestination || '',
            expiresInSeconds: Number(json.expiresInSeconds || 300),
            simulated: Boolean(json.simulated),
          },
        };
      }

      if (response.ok && json?.success && json.user) {
        // Security Standard: Only store public profile metadata; sessionToken is handled strictly by HttpOnly cookie
        const user: User = json.user;
        persistUserProfileStorage(user, credentials.rememberMe !== false);
        recordUserActivity();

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

  async verifyTwoFactorLogin(
    challengeToken: string,
    code: string,
    rememberMe: boolean = true
  ): Promise<{
    success: boolean;
    user?: User;
    usedRecoveryCode?: boolean;
    recoveryCodesRemaining?: number;
    remainingAttempts?: number;
    code?: string;
    error?: string;
  }> {
    try {
      const response = await fetchWithPow('/api/auth/2fa/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ challengeToken, code: code.trim() }),
      }, 'login');

      const json = await response.json().catch(() => null);
      if (response.ok && json?.success && json.user) {
        const user: User = json.user;
        persistUserProfileStorage(user, rememberMe);
        recordUserActivity();

        if (Array.isArray(json.bots)) {
          saveConfigs(json.bots, user.id);
        }
        if (typeof json.globalRefreshToken === 'string') {
          saveGlobalRefreshToken(json.globalRefreshToken, user.id);
        }
        return {
          success: true,
          user,
          usedRecoveryCode: Boolean(json.usedRecoveryCode),
          recoveryCodesRemaining: typeof json.recoveryCodesRemaining === 'number' ? json.recoveryCodesRemaining : undefined,
        };
      }

      return {
        success: false,
        code: json?.code,
        remainingAttempts: typeof json?.remainingAttempts === 'number' ? json.remainingAttempts : undefined,
        error: json?.error || 'Неверный код подтверждения 2FA',
      };
    } catch {
      return { success: false, error: 'Ошибка сети при проверке кода 2FA.' };
    }
  },

  async resendTwoFactorLoginCode(challengeToken: string): Promise<{
    success: boolean;
    cooldownSeconds?: number;
    message?: string;
    simulated?: boolean;
    error?: string;
  }> {
    try {
      const response = await fetchWithPow('/api/auth/2fa/resend', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ challengeToken }),
      }, 'auth');
      const json = await response.json().catch(() => null);
      if (response.ok && json?.success) {
        return {
          success: true,
          cooldownSeconds: Number(json.cooldownSeconds || 30),
          message: json.message,
          simulated: Boolean(json.simulated),
        };
      }
      return {
        success: false,
        cooldownSeconds: typeof json?.cooldownSeconds === 'number' ? json.cooldownSeconds : undefined,
        error: json?.error || 'Не удалось повторно отправить код',
      };
    } catch {
      return { success: false, error: 'Ошибка сети при повторной отправке кода.' };
    }
  },

  async getTwoFactorStatus(): Promise<{ success: boolean; status?: TwoFactorStatusInfo; error?: string }> {
    try {
      const res = await fetch('/api/auth/2fa/status', {
        method: 'GET',
        credentials: 'include',
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success && json.status) {
        return { success: true, status: json.status };
      }
      return { success: false, error: json?.error || 'Не удалось загрузить статус 2FA' };
    } catch {
      return { success: false, error: 'Ошибка сети при загрузке статуса 2FA' };
    }
  },

  async startTwoFactorSetup(
    method: TwoFactorMethod,
    currentPassword: string
  ): Promise<{
    success: boolean;
    setupToken?: string;
    method?: TwoFactorMethod;
    manualSecret?: string;
    otpauthUri?: string;
    qrDataUrl?: string;
    maskedDestination?: string;
    expiresInSeconds?: number;
    simulated?: boolean;
    error?: string;
  }> {
    try {
      const res = await fetch('/api/auth/2fa/setup/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ method, currentPassword }),
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success) {
        return {
          success: true,
          setupToken: json.setupToken,
          method: json.method,
          manualSecret: json.manualSecret,
          otpauthUri: json.otpauthUri,
          qrDataUrl: json.qrDataUrl,
          maskedDestination: json.maskedDestination,
          expiresInSeconds: json.expiresInSeconds,
          simulated: Boolean(json.simulated),
        };
      }
      return { success: false, error: json?.error || 'Не удалось начать настройку 2FA' };
    } catch {
      return { success: false, error: 'Ошибка сети при запуске настройки 2FA' };
    }
  },

  async resendTwoFactorSetupCode(setupToken: string): Promise<{
    success: boolean;
    cooldownSeconds?: number;
    simulated?: boolean;
    error?: string;
  }> {
    try {
      const res = await fetch('/api/auth/2fa/setup/resend', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ setupToken }),
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success) {
        return {
          success: true,
          cooldownSeconds: Number(json.cooldownSeconds || 30),
          simulated: Boolean(json.simulated),
        };
      }
      return {
        success: false,
        cooldownSeconds: typeof json?.cooldownSeconds === 'number' ? json.cooldownSeconds : undefined,
        error: json?.error || 'Не удалось отправить код повторно',
      };
    } catch {
      return { success: false, error: 'Ошибка сети при отправке кода' };
    }
  },

  async confirmTwoFactorSetup(
    setupToken: string,
    code: string
  ): Promise<{
    success: boolean;
    status?: TwoFactorStatusInfo;
    recoveryCodes?: string[];
    user?: User;
    message?: string;
    error?: string;
  }> {
    try {
      const res = await fetch('/api/auth/2fa/setup/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ setupToken, code: code.trim() }),
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success) {
        if (json.user) {
          persistUserProfileStorage(json.user);
        }
        return {
          success: true,
          status: json.status,
          recoveryCodes: Array.isArray(json.recoveryCodes) ? json.recoveryCodes : [],
          user: json.user,
          message: json.message,
        };
      }
      return { success: false, error: json?.error || 'Неверный код подтверждения' };
    } catch {
      return { success: false, error: 'Ошибка сети при подтверждении 2FA' };
    }
  },

  async requestTwoFactorActionChallenge(purpose: TwoFactorActionPurpose): Promise<{
    success: boolean;
    challengeId?: string;
    method?: TwoFactorMethod;
    maskedDestination?: string;
    expiresInSeconds?: number;
    cooldownSeconds?: number;
    simulated?: boolean;
    error?: string;
  }> {
    try {
      const res = await fetch('/api/auth/2fa/action-challenge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ purpose }),
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success) {
        return {
          success: true,
          challengeId: json.challengeId,
          method: json.method,
          maskedDestination: json.maskedDestination,
          expiresInSeconds: json.expiresInSeconds,
          simulated: Boolean(json.simulated),
        };
      }
      return {
        success: false,
        cooldownSeconds: typeof json?.cooldownSeconds === 'number' ? json.cooldownSeconds : undefined,
        error: json?.error || 'Не удалось запросить код подтверждения 2FA',
      };
    } catch {
      return { success: false, error: 'Ошибка сети при запросе кода 2FA' };
    }
  },

  async verifyTwoFactorActionCode(
    purpose: TwoFactorActionPurpose,
    code: string,
    challengeId?: string
  ): Promise<{
    success: boolean;
    stepUpToken?: string;
    expiresInSeconds?: number;
    usedRecoveryCode?: boolean;
    remainingAttempts?: number;
    error?: string;
  }> {
    try {
      const res = await fetch('/api/auth/2fa/action-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ purpose, code: code.trim(), challengeId }),
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success && json.stepUpToken) {
        return {
          success: true,
          stepUpToken: json.stepUpToken,
          expiresInSeconds: Number(json.expiresInSeconds || 300),
          usedRecoveryCode: Boolean(json.usedRecoveryCode),
        };
      }
      return {
        success: false,
        remainingAttempts: typeof json?.remainingAttempts === 'number' ? json.remainingAttempts : undefined,
        error: json?.error || 'Неверный код подтверждения 2FA',
      };
    } catch {
      return { success: false, error: 'Ошибка сети при проверке кода 2FA' };
    }
  },

  async disableTwoFactor(
    currentPassword: string,
    code: string,
    challengeId?: string
  ): Promise<{
    success: boolean;
    status?: TwoFactorStatusInfo;
    user?: User;
    message?: string;
    error?: string;
  }> {
    try {
      const res = await fetch('/api/auth/2fa/disable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ currentPassword, code: code.trim(), challengeId }),
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success) {
        if (json.user) {
          persistUserProfileStorage(json.user);
        }
        return {
          success: true,
          status: json.status,
          user: json.user,
          message: json.message,
        };
      }
      return { success: false, error: json?.error || 'Не удалось отключить 2FA' };
    } catch {
      return { success: false, error: 'Ошибка сети при отключении 2FA' };
    }
  },

  async regenerateTwoFactorRecoveryCodes(
    currentPassword: string,
    code: string,
    challengeId?: string
  ): Promise<{
    success: boolean;
    recoveryCodes?: string[];
    status?: TwoFactorStatusInfo;
    message?: string;
    error?: string;
  }> {
    try {
      const res = await fetch('/api/auth/2fa/recovery-codes/regenerate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ currentPassword, code: code.trim(), challengeId }),
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success) {
        return {
          success: true,
          recoveryCodes: Array.isArray(json.recoveryCodes) ? json.recoveryCodes : [],
          status: json.status,
          message: json.message,
        };
      }
      return { success: false, error: json?.error || 'Не удалось обновить резервные коды' };
    } catch {
      return { success: false, error: 'Ошибка сети при обновлении резервных кодов' };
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
        const user: User = sanitizeUserForClientStorage(json.user);
        persistUserProfileStorage(user, true);
        recordUserActivity();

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
        const user: User = sanitizeUserForClientStorage({
          ...data.user,
          emailVerified: true
        });
        persistUserProfileStorage(user, true);
        recordUserActivity();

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
          const user: User = sanitizeUserForClientStorage(json.user);
          persistUserProfileStorage(user, true);
          recordUserActivity();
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
    persistUserProfileStorage(demoUser, true);
    recordUserActivity();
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
        const user = data.user ? sanitizeUserForClientStorage(data.user) : undefined;
        if (user) {
          persistUserProfileStorage(user, true);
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
        persistUserProfileStorage(updatedUser);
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
    persistUserProfileStorage(updatedUser);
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

  isPasskeySupported(): boolean {
    try {
      return typeof window !== 'undefined' && browserSupportsWebAuthn();
    } catch {
      return false;
    }
  },

  async isPlatformAuthenticatorAvailable(): Promise<boolean> {
    if (!this.isPasskeySupported()) return false;
    try {
      return await platformAuthenticatorIsAvailable();
    } catch {
      return false;
    }
  },

  async listPasskeys(): Promise<{ success: boolean; passkeys: PasskeyInfo[]; error?: string }> {
    try {
      const res = await fetch('/api/auth/passkey/list', {
        method: 'GET',
        credentials: 'include',
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success && Array.isArray(json.passkeys)) {
        return { success: true, passkeys: json.passkeys };
      }
      return {
        success: false,
        passkeys: [],
        error: json?.error || 'Не удалось загрузить список ключей доступа',
      };
    } catch {
      return {
        success: false,
        passkeys: [],
        error: 'Ошибка сети при загрузке ключей доступа',
      };
    }
  },

  async registerPasskey(deviceName?: string): Promise<{ success: boolean; passkey?: PasskeyInfo; error?: string }> {
    if (!this.isPasskeySupported()) {
      return { success: false, error: 'Ваш браузер не поддерживает Passkeys (WebAuthn).' };
    }

    try {
      const optRes = await fetch('/api/auth/passkey/register/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({}),
      });
      const optJson = await optRes.json().catch(() => null);
      if (!optRes.ok || !optJson?.success || !optJson.options || !optJson.challengeId) {
        return {
          success: false,
          error: optJson?.error || 'Не удалось начать регистрацию Passkey',
        };
      }

      let attResp;
      try {
        attResp = await startRegistration({ optionsJSON: optJson.options });
      } catch (webAuthnErr: any) {
        return { success: false, error: mapWebAuthnErrorMessage(webAuthnErr, 'register') };
      }

      const verifyRes = await fetch('/api/auth/passkey/register/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          challengeId: optJson.challengeId,
          response: attResp,
          deviceName: deviceName?.trim() || undefined,
        }),
      });
      const verifyJson = await verifyRes.json().catch(() => null);
      if (verifyRes.ok && verifyJson?.success && verifyJson.passkey) {
        return { success: true, passkey: verifyJson.passkey };
      }
      return {
        success: false,
        error: verifyJson?.error || 'Не удалось подтвердить Passkey на сервере',
      };
    } catch (e: any) {
      return { success: false, error: e?.message || 'Ошибка сети при добавлении Passkey' };
    }
  },

  async renamePasskey(id: string, name: string): Promise<{ success: boolean; passkey?: PasskeyInfo; error?: string }> {
    const cleanName = name.trim();
    if (!cleanName) {
      return { success: false, error: 'Введите название ключа доступа' };
    }
    try {
      const res = await fetch(`/api/auth/passkey/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ name: cleanName }),
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success && json.passkey) {
        return { success: true, passkey: json.passkey };
      }
      return { success: false, error: json?.error || 'Не удалось переименовать ключ доступа' };
    } catch {
      return { success: false, error: 'Ошибка сети при переименовании ключа доступа' };
    }
  },

  async deletePasskey(id: string): Promise<{ success: boolean; error?: string }> {
    try {
      const res = await fetch(`/api/auth/passkey/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success) {
        return { success: true };
      }
      return { success: false, error: json?.error || 'Не удалось удалить ключ доступа' };
    } catch {
      return { success: false, error: 'Ошибка сети при удалении ключа доступа' };
    }
  },

  async loginWithPasskey(rememberMe: boolean = true): Promise<{ success: boolean; user?: User; error?: string }> {
    if (!this.isPasskeySupported()) {
      return { success: false, error: 'Ваш браузер не поддерживает вход по Passkey (WebAuthn).' };
    }

    try {
      // Keep options request immediate (no PoW delay) so Safari/iOS user gesture activation remains valid
      const optRes = await fetch('/api/auth/passkey/login/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({}),
      });
      const optJson = await optRes.json().catch(() => null);
      if (!optRes.ok || !optJson?.success || !optJson.options || !optJson.challengeId) {
        return {
          success: false,
          error: optJson?.error || 'Не удалось подготовить вход по Passkey',
        };
      }

      let assertionResp;
      try {
        assertionResp = await startAuthentication({ optionsJSON: optJson.options });
      } catch (webAuthnErr: any) {
        return { success: false, error: mapWebAuthnErrorMessage(webAuthnErr, 'login') };
      }

      // Verify assertion with PoW anti-botnet protection
      const verifyRes = await fetchWithPow('/api/auth/passkey/login/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          challengeId: optJson.challengeId,
          response: assertionResp,
          rememberMe,
        }),
      }, 'login');

      const json = await verifyRes.json().catch(() => null);
      if (verifyRes.ok && json?.success && json.user) {
        const user: User = json.user;
        persistUserProfileStorage(user, rememberMe);
        recordUserActivity();
        if (Array.isArray(json.bots)) {
          saveConfigs(json.bots, user.id);
        }
        if (typeof json.globalRefreshToken === 'string') {
          saveGlobalRefreshToken(json.globalRefreshToken, user.id);
        }
        return { success: true, user };
      }

      return {
        success: false,
        error: json?.error || 'Не удалось войти с помощью этого Passkey',
      };
    } catch (networkError) {
      console.error('[authService] Network error during passkey login:', networkError);
      return {
        success: false,
        error: 'Сервер авторизации временно недоступен. Проверьте интернет-соединение.',
      };
    }
  },

  async getDevicePinStatus(): Promise<DevicePinStatus> {
    try {
      const res = await fetch('/api/auth/pin/status', {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success && json.hasTrustedDevice) {
        return {
          hasTrustedDevice: true,
          deviceName: json.deviceName,
          remainingAttempts: typeof json.remainingAttempts === 'number' ? json.remainingAttempts : undefined,
          maxAttempts: typeof json.maxAttempts === 'number' ? json.maxAttempts : undefined,
          expiresAt: json.expiresAt,
        };
      }
      return { hasTrustedDevice: false };
    } catch {
      return { hasTrustedDevice: false };
    }
  },

  async listTrustedDevices(): Promise<{ success: boolean; devices: TrustedDeviceInfo[]; error?: string }> {
    try {
      const res = await fetch('/api/auth/pin/devices', {
        method: 'GET',
        credentials: 'include',
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success && Array.isArray(json.devices)) {
        return { success: true, devices: json.devices };
      }
      return {
        success: false,
        devices: [],
        error: json?.error || 'Не удалось загрузить список доверенных устройств',
      };
    } catch {
      return {
        success: false,
        devices: [],
        error: 'Ошибка сети при загрузке доверенных устройств',
      };
    }
  },

  async setupDevicePin(
    pin: string,
    deviceName?: string
  ): Promise<{ success: boolean; device?: TrustedDeviceInfo; replacedExisting?: boolean; error?: string }> {
    try {
      const res = await fetch('/api/auth/pin/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          pin: pin.trim(),
          deviceName: deviceName?.trim() || undefined,
        }),
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success && json.device) {
        return {
          success: true,
          device: json.device,
          replacedExisting: Boolean(json.replacedExisting),
        };
      }
      return {
        success: false,
        error: json?.error || 'Не удалось настроить PIN-код для устройства',
      };
    } catch {
      return {
        success: false,
        error: 'Ошибка сети при настройке PIN-кода',
      };
    }
  },

  async revokeTrustedDevice(id: string): Promise<{ success: boolean; wasCurrentDevice?: boolean; error?: string }> {
    try {
      const res = await fetch(`/api/auth/pin/devices/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success) {
        return { success: true, wasCurrentDevice: Boolean(json.wasCurrentDevice) };
      }
      return { success: false, error: json?.error || 'Не удалось отозвать устройство' };
    } catch {
      return { success: false, error: 'Ошибка сети при отзыве устройства' };
    }
  },

  async revokeAllTrustedDevices(): Promise<{ success: boolean; revokedCount?: number; error?: string }> {
    try {
      const res = await fetch('/api/auth/pin/devices', {
        method: 'DELETE',
        credentials: 'include',
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success) {
        return { success: true, revokedCount: Number(json.revokedCount || 0) };
      }
      return { success: false, error: json?.error || 'Не удалось отозвать устройства' };
    } catch {
      return { success: false, error: 'Ошибка сети при отзыве устройств' };
    }
  },

  async loginWithDevicePin(
    pin: string,
    rememberMe: boolean = true
  ): Promise<{ success: boolean; user?: User; error?: string; remainingAttempts?: number; revoked?: boolean }> {
    const cleanPin = pin.trim();
    if (!/^\d{4,6}$/.test(cleanPin)) {
      return { success: false, error: 'Введите PIN-код из 4–6 цифр' };
    }

    try {
      const response = await fetchWithPow('/api/auth/pin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ pin: cleanPin, rememberMe }),
      }, 'login');

      const json = await response.json().catch(() => null);
      if (response.ok && json?.success && json.user) {
        const user: User = json.user;
        persistUserProfileStorage(user, rememberMe);
        recordUserActivity();
        if (Array.isArray(json.bots)) {
          saveConfigs(json.bots, user.id);
        }
        if (typeof json.globalRefreshToken === 'string') {
          saveGlobalRefreshToken(json.globalRefreshToken, user.id);
        }
        return { success: true, user };
      }

      return {
        success: false,
        error: json?.error || 'Неверный PIN-код',
        remainingAttempts: typeof json?.remainingAttempts === 'number' ? json.remainingAttempts : undefined,
        revoked: Boolean(json?.revoked),
      };
    } catch (networkError) {
      console.error('[authService] Network error during PIN login:', networkError);
      return {
        success: false,
        error: 'Сервер авторизации временно недоступен. Проверьте интернет-соединение.',
      };
    }
  },

  logout(options?: { reason?: 'manual' | 'idle_timeout' }): void {
    const reason = options?.reason === 'idle_timeout' ? 'idle_timeout' : 'manual';
    try {
      fetch('/api/auth/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        keepalive: true,
        body: JSON.stringify({ reason }),
      }).catch(() => {});
    } catch (_) {}
    try {
      localStorage.removeItem(STORAGE_SESSION_KEY);
      sessionStorage.removeItem(STORAGE_SESSION_KEY);
      localStorage.removeItem('botik_registered_users');
      clearLastActivityAt();
      if (reason === 'idle_timeout') {
        broadcastIdleLogout();
      }
    } catch (e) {
      console.error('Failed to clear session', e);
    }
  }
};
