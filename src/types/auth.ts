export interface User {
  id: string;
  email: string;
  name: string;
  avatar?: string;
  createdAt: string;
  role?: 'trader' | 'pro' | 'admin';
  demoBalance?: number;
  bcsConnected?: boolean;
  emailVerified?: boolean;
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
