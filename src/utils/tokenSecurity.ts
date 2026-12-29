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
 * Ensures raw plaintext tokens are never retained in React state or client memory.
 */
export function maskBrokerTokenForClient(token: string | null | undefined): string {
  if (!token || typeof token !== 'string') return '';
  const trimmed = token.trim();
  if (!trimmed) return '';
  if (trimmed.includes('••••') || trimmed.includes('***')) {
    return trimmed;
  }
  if (trimmed.length <= 4) {
    return '••••••••';
  }
  return `••••••••${trimmed.slice(-4)}`;
}

/**
 * Strips raw broker tokens from bot configs before storing in localStorage or React state.
 * Preserves keyId and brokerAccountId so the backend securely resolves credentials from the server vault.
 */
export function stripRawSecretsFromBotConfig<T extends Partial<BotConfig> & Record<string, any>>(cfg: T): T {
  if (!cfg || typeof cfg !== 'object') return cfg;
  const clone: Record<string, any> = { ...cfg };

  if (typeof clone.refreshToken === 'string' && !isMaskedOrEmptyToken(clone.refreshToken)) {
    delete clone.refreshToken;
  }
  if (typeof clone.token === 'string' && !isMaskedOrEmptyToken(clone.token)) {
    delete clone.token;
  }
  if (typeof clone.brokerToken === 'string' && !isMaskedOrEmptyToken(clone.brokerToken)) {
    delete clone.brokerToken;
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
