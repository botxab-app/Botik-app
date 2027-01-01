import type { BotConfig } from '../types/bot';

/**
 * Checks whether a token string is empty or already masked (e.g. "••••••••abcd" or "***").
 */
export function isMaskedOrEmptyToken(token: string | null | undefined): boolean {
  if (!token || typeof token !== 'string') return true;
  const trimmed = token.trim();
  if (!trimmed) return true;
  return trimmed.includes('••••') || trimmed.includes('***');
}

/**
 * Immediately masks a broker token for safe client-side UI display.
 * Always returns fixed "••••••••" (zero raw/trailing characters) for any non-empty string.
 */
export function maskBrokerTokenForClient(token: string | null | undefined): string {
  if (!token || typeof token !== 'string') return '';
  const trimmed = token.trim();
  if (!trimmed) return '';
  return '••••••••';
}

const ENCRYPTED_TOKEN_RE = /^enc:v\d+:/i;

/**
 * Strips raw/encrypted broker tokens and internal server metadata from bot configs
 * before storing in localStorage or React state.
 * Preserves keyId and brokerAccountId so the backend securely resolves credentials from the server vault.
 */
export function stripRawSecretsFromBotConfig<T extends Partial<BotConfig> & Record<string, any>>(cfg: T): T {
  if (!cfg || typeof cfg !== 'object') return cfg;
  const clone: Record<string, any> = { ...cfg };

  const shouldDropToken = (val: unknown) =>
    typeof val === 'string' && (ENCRYPTED_TOKEN_RE.test(val.trim()) || !isMaskedOrEmptyToken(val));

  if (shouldDropToken(clone.refreshToken)) {
    delete clone.refreshToken;
  }
  if (shouldDropToken(clone.token)) {
    delete clone.token;
  }
  if (shouldDropToken(clone.brokerToken)) {
    delete clone.brokerToken;
  }
  if (shouldDropToken(clone.globalRefreshToken)) {
    delete clone.globalRefreshToken;
  }

  delete clone.workdir;
  delete clone.pid;
  delete clone.shardIndex;
  delete clone.executionMode;
  delete clone.userEmail;
  delete clone.userId;

  if (clone.state && typeof clone.state === 'object') {
    const cleanState: Record<string, any> = { ...clone.state };
    delete cleanState.workdir;
    delete cleanState.pid;
    delete cleanState.token;
    delete cleanState.refresh_token;
    delete cleanState.refreshToken;
    if (cleanState.multik_state && typeof cleanState.multik_state === 'object') {
      const cleanMultik: Record<string, any> = { ...cleanState.multik_state };
      delete cleanMultik.config_signature;
      delete cleanMultik.tema_startup_bar_key;
      delete cleanMultik.tema_flat_exit_consumed_bar_key;
      delete cleanMultik.adverse_exit_bar_key;
      cleanState.multik_state = cleanMultik;
    }
    clone.state = cleanState;
  }

  return clone as T;
}

/**
 * Strips raw secrets from an array of bot configs.
 */
export function stripRawSecretsFromBotConfigs<T extends Partial<BotConfig> & Record<string, any>>(configs: T[]): T[] {
  if (!Array.isArray(configs)) return [];
  return configs.map((c) => stripRawSecretsFromBotConfig(c));
}
