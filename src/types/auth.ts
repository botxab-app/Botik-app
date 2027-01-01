export type UserRole = 'trader' | 'plus' | 'pro' | 'admin';

export interface User {
  id: string;
  email: string;
  name: string;
  avatar?: string;
  createdAt: string;
  role?: UserRole;
  demoBalance?: number;
  bonusBalance?: number;
  bcsConnected?: boolean;
  emailVerified?: boolean;
  sessionToken?: string;
  hasToken?: boolean;
  maskedToken?: string;
  planExpiresAt?: string | null;
  planStartedAt?: string | null;
  subscriptionStatus?: 'active' | 'grace_period' | 'expired' | 'free';
  hasTelegram?: boolean;
  telegramUsername?: string;
  notificationPreferences?: Record<string, any>;
}

export interface AuthState {
  user: User | null;
  isAuthenticated: boolean;
  isLoading: boolean;
}

export interface LoginCredentials {
  email: string;
  password: string;
  rememberMe?: boolean;
}

export interface RegisterCredentials {
  name: string;
  email: string;
  password: string;
  confirmPassword?: string;
  agreeTerms?: boolean;
}

export interface PasskeyInfo {
  id: string;
  name: string;
  deviceType: 'singleDevice' | 'multiDevice';
  backedUp: boolean;
  transports: string[];
  createdAt: string;
  lastUsedAt?: string | null;
}

export interface TrustedDeviceInfo {
  id: string;
  deviceName: string;
  isCurrentDevice: boolean;
  failedAttempts: number;
  maxAttempts: number;
  createdAt: string;
  lastUsedAt?: string | null;
  expiresAt: string;
}

export interface DevicePinStatus {
  hasTrustedDevice: boolean;
  deviceName?: string;
  remainingAttempts?: number;
  maxAttempts?: number;
  expiresAt?: string;
}

