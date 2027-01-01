import {
  BotConfig,
  BrokerApiKeyProfile,
  BrokerType,
  MarketplaceAuthorProfile,
  PresetConfig,
  PresetFavoriteScope,
  PresetFavoritesState,
  PublicMarketplacePreset
} from '../types/bot';
import { createEmptyFavoritesState } from '../utils/presetFavorites';
import { isMaskedOrEmptyToken, stripRawSecretsFromBotConfig } from '../utils/tokenSecurity';
import { fetchWithPow } from './powClient';
import {
  BacktestCandlePoint,
  BacktestCapabilities,
  BacktestJobSnapshot,
  BacktestReport,
  BacktestRunRequest,
  SaveBacktestRequest,
  SavedBacktestMeta,
  SavedBacktestRecord,
  UpdateBacktestShareRequest,
} from '../types/backtest';

function downsampleCandlesForUpload(
  candles: BacktestCandlePoint[],
  maxTotal = 440,
  preserveTail = 120
): BacktestCandlePoint[] {
  if (!Array.isArray(candles)) return [];
  const n = candles.length;
  if (n <= maxTotal || maxTotal <= preserveTail) return candles;

  const headBudget = Math.max(1, maxTotal - preserveTail);
  const head = candles.slice(0, n - preserveTail);
  const tail = candles.slice(n - preserveTail);
  if (head.length <= headBudget) return candles;

  const stride = Math.max(1, Math.ceil(head.length / headBudget));
  const compressedHead: BacktestCandlePoint[] = [];
  for (let i = 0; i < head.length; i += stride) {
    const chunk = head.slice(i, i + stride);
    if (!chunk.length) continue;
    const first = chunk[0];
    const last = chunk[chunk.length - 1];
    let high = Number(first.high);
    let low = Number(first.low);
    let volume = 0;
    for (const c of chunk) {
      if (Number(c.high) > high) high = Number(c.high);
      if (Number(c.low) < low) low = Number(c.low);
      volume += Number(c.volume) || 0;
    }
    const agg: BacktestCandlePoint = {
      time: first.time,
      open: Number(first.open),
      high,
      low,
      close: Number(last.close),
      volume,
    };
    if (typeof last.fast_ma === 'number') agg.fast_ma = last.fast_ma;
    if (typeof last.slow_ma === 'number') agg.slow_ma = last.slow_ma;
    if (typeof last.macd === 'number') agg.macd = last.macd;
    if (typeof last.macd_signal === 'number') agg.macd_signal = last.macd_signal;
    if (typeof last.macd_hist === 'number') agg.macd_hist = last.macd_hist;
    if (typeof last.rsi === 'number') agg.rsi = last.rsi;
    compressedHead.push(agg);
  }
  return [...compressedHead, ...tail];
}

function compactReportForUpload(report: BacktestReport): BacktestReport {
  return {
    ...report,
    candles: Array.isArray(report.candles) ? downsampleCandlesForUpload(report.candles, 440, 120) : [],
    fills: Array.isArray(report.fills) && report.fills.length > 1500 ? report.fills.slice(-1500) : report.fills,
  };
}

export interface ServerSystemInfo {
  nodeVersion: string;
  platform: string;
  activeProcessesCount: number;
  serverUptime: number;
  hasPythonScript: boolean;
  hasConfigFile: boolean;
}

export interface BotProcessStatus {
  botId: string;
  ticker: string;
  name: string;
  pid: number | null;
  status: 'running' | 'stopped' | 'error';
  startedAt: string | null;
  uptimeSeconds: number;
  lastLog: string;
  logsCount: number;
  state?: {
    bot_type?: 'antigeil' | 'multik' | 'futures';
    position_open: boolean;
    current_step: number;
    current_quantity: number;
    average_price: number;
    current_invested: number;
    effective_capital?: number;
    last_trade_price: number;
    take_profit_price: number;
    next_drop_price: number;
    total_realized_profit: number;
    total_pnl_pct?: number;
    cycles_completed: number;
    trades_count?: number;
    last_price: number;
    scale?: number;
    updated_at: string;
    multik_state?: any;
    futures_state?: any;
  };
}

export interface ServerLogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'trade' | 'action';
  message: string;
  botId: string;
}

function getClientAuthHeaders(userId?: string): HeadersInit {
  let sessionToken = '';
  try {
    const raw = localStorage.getItem('botik_current_session_user') || sessionStorage.getItem('botik_current_session_user');
    if (raw) {
      const u = JSON.parse(raw);
      if (u && u.sessionToken) sessionToken = u.sessionToken;
    }
  } catch (_) {}

  return {
    'Content-Type': 'application/json',
    ...(userId ? { 'x-user-id': userId } : {}),
    ...(sessionToken ? {
      'Authorization': `Bearer ${sessionToken}`,
      'x-session-token': sessionToken
    } : {})
  };
}

export const botApiService = {
  // 1. Get system info (authenticated)
  async getSystemInfo(): Promise<ServerSystemInfo | null> {
    try {
      const res = await fetch('/api/system', {
        headers: getClientAuthHeaders(),
        credentials: 'include'
      });
      if (!res.ok) return null;
      const json = await res.json();
      return json.data;
    } catch (e) {
      console.warn('API /api/system not reachable:', e);
      return null;
    }
  },

  // 2. Get statuses of all bots
  async getAllBotStatuses(): Promise<BotProcessStatus[]> {
    try {
      const res = await fetch('/api/bots', {
        headers: getClientAuthHeaders(),
        credentials: 'include'
      });
      if (!res.ok) return [];
      const json = await res.json();
      return json.data || [];
    } catch (e) {
      console.warn('API /api/bots error:', e);
      return [];
    }
  },

  // 3. Start a bot process in background (server resolves encrypted token from vault)
  async startBot(config: BotConfig, token?: string, userId?: string): Promise<{ success: boolean; pid?: number; message: string }> {
    try {
      const cleanConfig = stripRawSecretsFromBotConfig(config);
      const effectiveToken = token && !isMaskedOrEmptyToken(token) ? token : undefined;
      const res = await fetch(`/api/bots/${config.id}/start`, {
        method: 'POST',
        headers: getClientAuthHeaders(userId),
        credentials: 'include',
        body: JSON.stringify({
          ...cleanConfig,
          ...(effectiveToken ? { token: effectiveToken } : {}),
          userId
        })
      });
      return await res.json();
    } catch (e: any) {
      return { success: false, message: e.message || 'Сетевая ошибка' };
    }
  },

  // 4. Stop a bot process
  async stopBot(botId: string): Promise<{ success: boolean; message: string }> {
    try {
      const res = await fetch(`/api/bots/${botId}/stop`, {
        method: 'POST',
        headers: getClientAuthHeaders(),
        credentials: 'include'
      });
      return await res.json();
    } catch (e: any) {
      return { success: false, message: e.message || 'Сетевая ошибка' };
    }
  },

  // 5. Start all bots (server resolves encrypted tokens from vault)
  async startAllBots(
    bots: BotConfig[], 
    token?: string, 
    userId?: string
  ): Promise<{ 
    success: boolean; 
    message?: string; 
    started?: number; 
    skipped?: number;
    skippedDueToLimit?: number;
    results?: Array<{ id?: string; success: boolean; pid?: number; message?: string }>;
  }> {
    try {
      const cleanBots = (bots || []).map((b) => stripRawSecretsFromBotConfig(b));
      const effectiveToken = token && !isMaskedOrEmptyToken(token) ? token : undefined;
      const res = await fetch('/api/bots/start-all', {
        method: 'POST',
        headers: getClientAuthHeaders(userId),
        credentials: 'include',
        body: JSON.stringify({
          bots: cleanBots,
          ...(effectiveToken ? { token: effectiveToken } : {}),
          userId
        })
      });
      return await res.json();
    } catch (e: any) {
      return { success: false, message: e.message || 'Сетевая ошибка' };
    }
  },

  // 6. Stop all bots
  async stopAllBots(): Promise<{ success: boolean; message?: string }> {
    try {
      const res = await fetch('/api/bots/stop-all', {
        method: 'POST',
        headers: getClientAuthHeaders(),
        credentials: 'include'
      });
      return await res.json();
    } catch (e: any) {
      return { success: false, message: e.message || 'Сетевая ошибка' };
    }
  },

  // 7. Get logs for specific bot
  async getLogs(botId: string, limit = 150): Promise<ServerLogEntry[]> {
    try {
      const res = await fetch(`/api/bots/${botId}/logs?limit=${limit}`, {
        headers: getClientAuthHeaders(),
        credentials: 'include'
      });
      if (!res.ok) return [];
      const json = await res.json();
      return json.data || [];
    } catch (e) {
      return [];
    }
  },

  // 7b. Download full log file for specific bot
  async downloadFullLogs(botId: string, ticker?: string): Promise<boolean> {
    try {
      const res = await fetch(`/api/bots/${botId}/logs/download`, {
        headers: getClientAuthHeaders(),
        credentials: 'include'
      });
      if (!res.ok) return false;
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      const prefix = ticker ? `long_bot_${ticker.toLowerCase()}` : `bot_${botId}`;
      link.download = `${prefix}.log`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      return true;
    } catch (e) {
      return false;
    }
  },

  // 8. Clear logs
  async clearLogs(botId: string): Promise<boolean> {
    try {
      const res = await fetch(`/api/bots/${botId}/clear-logs`, {
        method: 'POST',
        headers: getClientAuthHeaders(),
        credentials: 'include'
      });
      return res.ok;
    } catch (e) {
      return false;
    }
  },

  // 9. Sync configuration file to disk
  async syncConfig(configData: any): Promise<boolean> {
    try {
      const res = await fetch('/api/config/sync', {
        method: 'POST',
        headers: getClientAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify(configData)
      });
      return res.ok;
    } catch (e) {
      return false;
    }
  },

  // 9b. Read configuration file from disk
  async readConfig(): Promise<{ refresh_token?: string; bots?: any[] } | null> {
    try {
      const res = await fetch('/api/config/read', {
        headers: getClientAuthHeaders(),
        credentials: 'include'
      });
      if (!res.ok) return null;
      const json = await res.json();
      return json.success ? json.data : null;
    } catch (e) {
      return null;
    }
  },

  // 10. Verify token (authenticated)
  async verifyToken(token: string): Promise<{ valid: boolean; message: string }> {
    try {
      const res = await fetch('/api/token/verify', {
        method: 'POST',
        headers: getClientAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify({ token })
      });
      return await res.json();
    } catch (e: any) {
      return { valid: false, message: 'Ошибка связи с сервером' };
    }
  },

  // 11. Get user bots, token & presets from server (Cross-device sync)
  async getUserData(userIdOrEmail: string): Promise<{
    bots?: BotConfig[];
    globalRefreshToken?: string;
    hasToken?: boolean;
    maskedToken?: string;
    maskedBrokerTokens?: Record<string, string>;
    brokerKeys?: BrokerApiKeyProfile[];
    customPresets?: any[];
    user?: any;
  } | null> {
    if (!userIdOrEmail) return null;
    try {
      const res = await fetch(`/api/user/data?userId=${encodeURIComponent(userIdOrEmail)}`, {
        headers: getClientAuthHeaders(userIdOrEmail),
        credentials: 'include'
      });
      if (!res.ok) return null;
      const json = await res.json();
      if (json.success) {
        return {
          bots: json.bots || [],
          globalRefreshToken: json.globalRefreshToken || '',
          hasToken: json.hasToken || false,
          maskedToken: json.maskedToken || '',
          maskedBrokerTokens: json.maskedBrokerTokens || {},
          brokerKeys: json.brokerKeys || [],
          customPresets: json.customPresets || [],
          user: json.user
        };
      }
      return null;
    } catch (e) {
      console.warn('[botApiService] Failed to fetch user data from server:', e);
      return null;
    }
  },

  // 12. Save user bots, token & presets to server (Cross-device sync)
  async saveUserData(userIdOrEmail: string, data: { bots: BotConfig[]; globalRefreshToken?: string; brokerTokens?: Record<string, string>; customPresets?: any[] }): Promise<boolean> {
    if (!userIdOrEmail) return false;
    try {
      const res = await fetch('/api/user/data', {
        method: 'POST',
        headers: getClientAuthHeaders(userIdOrEmail),
        credentials: 'include',
        body: JSON.stringify({
          userId: userIdOrEmail,
          bots: data.bots,
          globalRefreshToken: data.globalRefreshToken,
          brokerTokens: data.brokerTokens,
          customPresets: data.customPresets
        })
      });
      return res.ok;
    } catch (e) {
      console.warn('[botApiService] Failed to save user data to server:', e);
      return false;
    }
  },

  // 12b. Get server-stored masked broker tokens
  async getBrokerTokens(userId: string): Promise<Record<string, string>> {
    if (!userId) return {};
    try {
      const res = await fetch(`/api/user/broker-tokens?userId=${encodeURIComponent(userId)}`, {
        headers: getClientAuthHeaders(userId),
        credentials: 'include'
      });
      if (!res.ok) return {};
      const json = await res.json();
      return json.success && json.data ? json.data : {};
    } catch (_) {
      return {};
    }
  },

  // 12c. Save server-stored encrypted broker token
  async saveBrokerToken(
    broker: string,
    token: string,
    userId: string,
    twoFactor?: { twoFactorCode?: string; twoFactorChallengeId?: string; stepUpToken?: string }
  ): Promise<boolean> {
    if (!userId || !broker) return false;
    try {
      const headers = new Headers(getClientAuthHeaders(userId));
      if (twoFactor?.stepUpToken) headers.set('X-2FA-Step-Up-Token', twoFactor.stepUpToken);
      if (twoFactor?.twoFactorCode) headers.set('X-2FA-Code', twoFactor.twoFactorCode);
      if (twoFactor?.twoFactorChallengeId) headers.set('X-2FA-Challenge-Id', twoFactor.twoFactorChallengeId);

      const res = await fetch('/api/user/broker-tokens', {
        method: 'POST',
        headers,
        credentials: 'include',
        body: JSON.stringify({ userId, broker, token, ...twoFactor })
      });
      return res.ok;
    } catch (_) {
      return false;
    }
  },

  // 12d. Get multiple named broker keys (masked)
  async getBrokerKeys(userId?: string): Promise<BrokerApiKeyProfile[]> {
    try {
      const url = userId ? `/api/user/broker-keys?userId=${encodeURIComponent(userId)}` : '/api/user/broker-keys';
      const res = await fetch(url, {
        headers: getClientAuthHeaders(userId),
        credentials: 'include'
      });
      if (!res.ok) return [];
      const json = await res.json();
      return json.success && Array.isArray(json.data) ? json.data : [];
    } catch (_) {
      return [];
    }
  },

  // 12e. Save or update named broker key
  async saveBrokerKey(
    key: Partial<BrokerApiKeyProfile> & { broker: BrokerType; name: string },
    userId?: string,
    twoFactor?: { twoFactorCode?: string; twoFactorChallengeId?: string; stepUpToken?: string }
  ): Promise<{
    success: boolean;
    key?: BrokerApiKeyProfile;
    data?: BrokerApiKeyProfile[];
    message?: string;
    requires2FA?: boolean;
    twoFactorMethod?: 'totp' | 'email' | 'telegram' | null;
    code?: string;
  }> {
    try {
      const headers = new Headers(getClientAuthHeaders(userId));
      if (twoFactor?.stepUpToken) headers.set('X-2FA-Step-Up-Token', twoFactor.stepUpToken);
      if (twoFactor?.twoFactorCode) headers.set('X-2FA-Code', twoFactor.twoFactorCode);
      if (twoFactor?.twoFactorChallengeId) headers.set('X-2FA-Challenge-Id', twoFactor.twoFactorChallengeId);

      const res = await fetch('/api/user/broker-keys', {
        method: 'POST',
        headers,
        credentials: 'include',
        body: JSON.stringify({
          ...key,
          userId,
          ...twoFactor,
        })
      });
      const json = await res.json().catch(() => ({}));
      return {
        success: res.ok && Boolean(json.success),
        key: json.key,
        data: json.data,
        message: json.message || json.error,
        requires2FA: Boolean(json.requires2FA),
        twoFactorMethod: json.twoFactorMethod ?? null,
        code: json.code,
      };
    } catch (e: any) {
      return { success: false, message: e.message || 'Ошибка сохранения ключа' };
    }
  },

  // 12f. Delete named broker key
  async deleteBrokerKey(
    keyId: string,
    userId?: string,
    twoFactor?: { twoFactorCode?: string; twoFactorChallengeId?: string; stepUpToken?: string }
  ): Promise<{
    success: boolean;
    data?: BrokerApiKeyProfile[];
    message?: string;
    requires2FA?: boolean;
    twoFactorMethod?: 'totp' | 'email' | 'telegram' | null;
    code?: string;
  }> {
    try {
      const headers = new Headers(getClientAuthHeaders(userId));
      if (twoFactor?.stepUpToken) headers.set('X-2FA-Step-Up-Token', twoFactor.stepUpToken);
      if (twoFactor?.twoFactorCode) headers.set('X-2FA-Code', twoFactor.twoFactorCode);
      if (twoFactor?.twoFactorChallengeId) headers.set('X-2FA-Challenge-Id', twoFactor.twoFactorChallengeId);

      const url = `/api/user/broker-keys/${encodeURIComponent(keyId)}${userId ? `?userId=${encodeURIComponent(userId)}` : ''}`;
      const res = await fetch(url, {
        method: 'DELETE',
        headers,
        credentials: 'include'
      });
      const json = await res.json().catch(() => ({}));
      return {
        success: res.ok && Boolean(json.success),
        data: json.data,
        message: json.message || json.error,
        requires2FA: Boolean(json.requires2FA),
        twoFactorMethod: json.twoFactorMethod ?? null,
        code: json.code,
      };
    } catch (e: any) {
      return { success: false, message: e.message || 'Ошибка удаления ключа' };
    }
  },

  // 12g. Set named broker key as default
  async setDefaultBrokerKey(
    keyId: string,
    userId?: string,
    twoFactor?: { twoFactorCode?: string; twoFactorChallengeId?: string; stepUpToken?: string }
  ): Promise<{
    success: boolean;
    data?: BrokerApiKeyProfile[];
    message?: string;
    requires2FA?: boolean;
    twoFactorMethod?: 'totp' | 'email' | 'telegram' | null;
    code?: string;
  }> {
    try {
      const headers = new Headers(getClientAuthHeaders(userId));
      if (twoFactor?.stepUpToken) headers.set('X-2FA-Step-Up-Token', twoFactor.stepUpToken);
      if (twoFactor?.twoFactorCode) headers.set('X-2FA-Code', twoFactor.twoFactorCode);
      if (twoFactor?.twoFactorChallengeId) headers.set('X-2FA-Challenge-Id', twoFactor.twoFactorChallengeId);

      const res = await fetch(`/api/user/broker-keys/${encodeURIComponent(keyId)}/default`, {
        method: 'POST',
        headers,
        credentials: 'include',
        body: JSON.stringify({ userId, ...twoFactor })
      });
      const json = await res.json().catch(() => ({}));
      return {
        success: res.ok && Boolean(json.success),
        data: json.data,
        message: json.message || json.error,
        requires2FA: Boolean(json.requires2FA),
        twoFactorMethod: json.twoFactorMethod ?? null,
        code: json.code,
      };
    } catch (e: any) {
      return { success: false, message: e.message || 'Ошибка назначения ключа по умолчанию' };
    }
  },

  // 13. Create or update single bot in database (Registered users only)
  async addOrUpdateBot(userId: string, bot: BotConfig): Promise<{ success: boolean; bot?: BotConfig; bots?: BotConfig[]; message?: string }> {
    if (!userId) {
      return { success: false, message: 'Только зарегистрированный пользователь может создавать настройки' };
    }
    try {
      const res = await fetch('/api/user/bots', {
        method: 'POST',
        headers: getClientAuthHeaders(userId),
        credentials: 'include',
        body: JSON.stringify({
          userId,
          bot
        })
      });
      const json = await res.json();
      return {
        success: res.ok && json.success,
        bot: json.bot,
        bots: json.bots,
        message: json.message || json.error
      };
    } catch (e: any) {
      return { success: false, message: e.message || 'Ошибка связи с сервером' };
    }
  },

  // 14. Delete single bot from database (Registered users only)
  async deleteBot(userId: string, botId: string): Promise<{ success: boolean; bots?: BotConfig[]; message?: string }> {
    if (!userId) {
      return { success: false, message: 'Только зарегистрированный пользователь может удалять настройки' };
    }
    try {
      const res = await fetch(`/api/user/bots/${encodeURIComponent(botId)}?userId=${encodeURIComponent(userId)}`, {
        method: 'DELETE',
        headers: getClientAuthHeaders(userId),
        credentials: 'include'
      });
      const json = await res.json();
      return {
        success: res.ok && json.success,
        bots: json.bots,
        message: json.message || json.error
      };
    } catch (e: any) {
      return { success: false, message: e.message || 'Ошибка связи с сервером' };
    }
  },

  // 15. Send support / feedback email to info@ralys.ru
  async sendFeedback(data: {
    email: string;
    name?: string;
    category?: string;
    subject?: string;
    message: string;
    systemDiagnostics?: any;
  }): Promise<{ success: boolean; message: string; simulated?: boolean; emailSent?: boolean }> {
    try {
      const res = await fetchWithPow('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(data)
      }, 'feedback');
      const json = await res.json();
      return {
        success: res.ok && json.success,
        message: json.message || json.error || 'Ошибка отправки обращения',
        simulated: json.simulated,
        emailSent: json.emailSent
      };
    } catch (e: any) {
      return {
        success: false,
        message: e.message || 'Ошибка сети при отправке обращения'
      };
    }
  },

  // 16. Get public marketplace presets (optionally filtered by authorId; secret strategy parameters omitted unless purchased/owned)
  async getMarketplacePresets(userId?: string, authorId?: string): Promise<PublicMarketplacePreset[]> {
    try {
      const cleanAuthorId = typeof authorId === 'string' ? authorId.trim() : '';
      const url = cleanAuthorId
        ? `/api/marketplace/presets?authorId=${encodeURIComponent(cleanAuthorId)}`
        : '/api/marketplace/presets';
      const res = await fetch(url, {
        headers: getClientAuthHeaders(userId),
        credentials: 'include'
      });
      if (!res.ok) return [];
      const json = await res.json();
      return Array.isArray(json.data) ? json.data : [];
    } catch (e) {
      console.warn('API /api/marketplace/presets error:', e);
      return [];
    }
  },

  // 16b. Get public showcase profile and published marketplace presets for a specific author
  async getMarketplaceAuthorProfile(
    authorId: string,
    userId?: string
  ): Promise<{ success: boolean; data?: MarketplaceAuthorProfile; error?: string; status?: number }> {
    const cleanAuthorId = typeof authorId === 'string' ? authorId.trim() : '';
    if (!cleanAuthorId) {
      return { success: false, status: 400, error: 'Некорректный идентификатор автора' };
    }
    try {
      const res = await fetch(`/api/marketplace/authors/${encodeURIComponent(cleanAuthorId)}`, {
        headers: getClientAuthHeaders(userId),
        credentials: 'include'
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        return {
          success: false,
          status: res.status,
          error: json?.error || `Автор не найден (${res.status})`
        };
      }
      return { success: true, data: json.data as MarketplaceAuthorProfile };
    } catch (e: any) {
      return { success: false, error: e?.message || 'Ошибка сети при загрузке витрины автора' };
    }
  },

  // 16c. Get caller's preset favorites (marketplace, custom, system) and public counts
  async getPresetFavorites(userId?: string): Promise<PresetFavoritesState> {
    try {
      const res = await fetch('/api/marketplace/favorites', {
        headers: getClientAuthHeaders(userId),
        credentials: 'include'
      });
      if (!res.ok) return createEmptyFavoritesState();
      const json = await res.json();
      if (json?.success && json?.data) {
        return {
          marketplace: Array.isArray(json.data.marketplace) ? json.data.marketplace : [],
          custom: Array.isArray(json.data.custom) ? json.data.custom : [],
          system: Array.isArray(json.data.system) ? json.data.system : [],
          counts: {
            marketplace: json.data.counts?.marketplace || {},
            system: json.data.counts?.system || {},
          },
        };
      }
      return createEmptyFavoritesState();
    } catch (e) {
      console.warn('API /api/marketplace/favorites error:', e);
      return createEmptyFavoritesState();
    }
  },

  // 16d. Toggle favorite status for a marketplace, custom, or system preset
  async togglePresetFavorite(
    scope: PresetFavoriteScope,
    presetId: string,
    userId?: string
  ): Promise<{
    success: boolean;
    status?: number;
    isFavorite?: boolean;
    favoritesCount?: number;
    data?: PresetFavoritesState;
    error?: string;
  }> {
    try {
      const res = await fetch('/api/marketplace/favorites/toggle', {
        method: 'POST',
        headers: getClientAuthHeaders(userId),
        credentials: 'include',
        body: JSON.stringify({ scope, presetId })
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        return {
          success: false,
          status: res.status,
          error: json?.error || `Ошибка обновления избранного (${res.status})`
        };
      }
      return {
        success: true,
        isFavorite: Boolean(json.isFavorite),
        favoritesCount: typeof json.favoritesCount === 'number' ? json.favoritesCount : 0,
        data: json.data as PresetFavoritesState,
      };
    } catch (e: any) {
      return {
        success: false,
        error: e?.message || 'Ошибка сети при обновлении избранного'
      };
    }
  },

  // 17. Publish a preset to Marketplace
  async publishPresetToMarketplace(
    preset: PresetConfig,
    priceBonus: number,
    liveMetrics?: { pnlPct?: number; tradesCount?: number; cyclesCompleted?: number },
    userId?: string
  ): Promise<{
    success: boolean;
    data?: PublicMarketplacePreset;
    customPresets?: PresetConfig[];
    marketplacePresets?: PublicMarketplacePreset[];
    error?: string;
  }> {
    try {
      const res = await fetch('/api/marketplace/publish', {
        method: 'POST',
        headers: getClientAuthHeaders(userId),
        credentials: 'include',
        body: JSON.stringify({ preset, priceBonus, liveMetrics })
      });
      return await res.json();
    } catch (e: any) {
      return { success: false, error: e.message || 'Ошибка сети при публикации в Маркетплейс' };
    }
  },

  // 18. Buy / Copy a preset from Marketplace for bonus points
  async buyMarketplacePreset(
    marketplaceId: string,
    userId?: string
  ): Promise<{
    success: boolean;
    preset?: PresetConfig;
    alreadyOwned?: boolean;
    balanceAfter?: number;
    message?: string;
    error?: string;
    user?: any;
    customPresets?: PresetConfig[];
    marketplacePresets?: PublicMarketplacePreset[];
  }> {
    try {
      const res = await fetch(`/api/marketplace/buy/${encodeURIComponent(marketplaceId)}`, {
        method: 'POST',
        headers: getClientAuthHeaders(userId),
        credentials: 'include'
      });
      return await res.json();
    } catch (e: any) {
      return { success: false, error: e.message || 'Ошибка сети при покупке шаблона' };
    }
  },

  // 19. Unpublish preset from Marketplace
  async unpublishMarketplacePreset(
    marketplaceId: string,
    userId?: string
  ): Promise<{
    success: boolean;
    customPresets?: PresetConfig[];
    marketplacePresets?: PublicMarketplacePreset[];
    error?: string;
  }> {
    try {
      const res = await fetch(`/api/marketplace/${encodeURIComponent(marketplaceId)}`, {
        method: 'DELETE',
        headers: getClientAuthHeaders(userId),
        credentials: 'include'
      });
      return await res.json();
    } catch (e: any) {
      return { success: false, error: e.message || 'Ошибка снятия с публикации' };
    }
  },

  // 20. Get detailed robot & trade statistics bundle
  async getStatistics(params?: {
    period?: 'today' | '7d' | '30d' | 'all';
    broker?: string;
    botType?: string;
    botId?: string;
    ticker?: string;
    tradeType?: string;
    userId?: string;
  }): Promise<StatisticsBundleClient | null> {
    try {
      const qs = new URLSearchParams();
      if (params?.period) qs.set('period', params.period);
      if (params?.broker) qs.set('broker', params.broker);
      if (params?.botType) qs.set('botType', params.botType);
      if (params?.botId) qs.set('botId', params.botId);
      if (params?.ticker) qs.set('ticker', params.ticker);
      if (params?.tradeType) qs.set('tradeType', params.tradeType);
      if (params?.userId) qs.set('userId', params.userId);

      const url = `/api/statistics${qs.toString() ? `?${qs.toString()}` : ''}`;
      const res = await fetch(url, {
        headers: getClientAuthHeaders(params?.userId),
        credentials: 'include'
      });
      if (!res.ok) return null;
      const json = await res.json();
      return json.data || null;
    } catch (e) {
      console.warn('API /api/statistics error:', e);
      return null;
    }
  },

  async getBacktestCapabilities(): Promise<BacktestCapabilities | null> {
    try {
      const res = await fetch('/api/backtest/capabilities', {
        headers: getClientAuthHeaders(),
        credentials: 'include'
      });
      if (!res.ok) return null;
      const json = await res.json();
      return json.success ? json.data : null;
    } catch (e) {
      console.warn('API /api/backtest/capabilities error:', e);
      return null;
    }
  },

  async runBacktest(
    payload: BacktestRunRequest,
    signal?: AbortSignal
  ): Promise<{ success: boolean; data?: BacktestReport; error?: string; code?: string }> {
    try {
      const res = await fetch('/api/backtest/run', {
        method: 'POST',
        headers: getClientAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify(payload),
        signal
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        return {
          success: false,
          error: json?.error || `Ошибка сервера (${res.status})`,
          code: json?.code
        };
      }
      return {
        success: true,
        data: json.data as BacktestReport
      };
    } catch (e: any) {
      if (e?.name === 'AbortError') {
        return { success: false, error: 'Расчёт бэктеста отменён', code: 'ABORTED' };
      }
      return { success: false, error: e?.message || 'Сетевая ошибка при запуске бэктеста' };
    }
  },

  async enqueueBacktestJob(
    payload: BacktestRunRequest,
    signal?: AbortSignal
  ): Promise<{ success: boolean; data?: BacktestJobSnapshot; error?: string; code?: string }> {
    try {
      const res = await fetch('/api/backtest/jobs', {
        method: 'POST',
        headers: getClientAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify(payload),
        signal,
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        return {
          success: false,
          error: json?.error || `Ошибка сервера (${res.status})`,
          code: json?.code,
        };
      }
      return {
        success: true,
        data: json.data as BacktestJobSnapshot,
      };
    } catch (e: any) {
      if (e?.name === 'AbortError') {
        return { success: false, error: 'Расчёт бэктеста отменён', code: 'ABORTED' };
      }
      return { success: false, error: e?.message || 'Сетевая ошибка при постановке бэктеста в очередь' };
    }
  },

  async getBacktestJob(
    jobId: string,
    signal?: AbortSignal
  ): Promise<{
    success: boolean;
    data?: BacktestJobSnapshot;
    error?: string;
    code?: string;
    status?: number;
  }> {
    try {
      const res = await fetch(`/api/backtest/jobs/${encodeURIComponent(jobId)}`, {
        method: 'GET',
        headers: getClientAuthHeaders(),
        credentials: 'include',
        signal,
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        return {
          success: false,
          status: res.status,
          error: json?.error || `Ошибка сервера (${res.status})`,
          code: json?.code,
        };
      }
      return {
        success: true,
        status: res.status,
        data: json.data as BacktestJobSnapshot,
      };
    } catch (e: any) {
      if (e?.name === 'AbortError') {
        return { success: false, error: 'Расчёт бэктеста отменён', code: 'ABORTED' };
      }
      return { success: false, error: e?.message || 'Сетевая ошибка при проверке статуса бэктеста' };
    }
  },

  async cancelBacktestJob(
    jobId: string
  ): Promise<{ success: boolean; data?: BacktestJobSnapshot; error?: string }> {
    try {
      const res = await fetch(`/api/backtest/jobs/${encodeURIComponent(jobId)}`, {
        method: 'DELETE',
        headers: getClientAuthHeaders(),
        credentials: 'include',
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        return {
          success: false,
          error: json?.error || `Ошибка сервера (${res.status})`,
        };
      }
      return { success: true, data: json.data as BacktestJobSnapshot };
    } catch (e: any) {
      return { success: false, error: e?.message || 'Ошибка отмены бэктеста' };
    }
  },

  async runBacktestWithProgress(
    payload: BacktestRunRequest,
    options: {
      signal?: AbortSignal;
      onJobCreated?: (jobId: string) => void;
      onProgress?: (snapshot: BacktestJobSnapshot) => void;
      onStreamNotice?: (notice: string | null) => void;
    } = {}
  ): Promise<{ success: boolean; data?: BacktestReport; error?: string; code?: string }> {
    const { signal, onJobCreated, onProgress, onStreamNotice } = options;

    const enqueueRes = await this.enqueueBacktestJob(payload, signal);
    if (!enqueueRes.success || !enqueueRes.data) {
      return {
        success: false,
        error: enqueueRes.error || 'Не удалось поставить бэктест в очередь',
        code: enqueueRes.code,
      };
    }

    const initial = enqueueRes.data;
    const jobId = initial.jobId;
    onJobCreated?.(jobId);
    onProgress?.(initial);

    const resolveTerminalSnapshot = async (
      snap: BacktestJobSnapshot
    ): Promise<{ success: boolean; data?: BacktestReport; error?: string; code?: string } | null> => {
      if (snap.status === 'completed') {
        if (snap.report) {
          return { success: true, data: snap.report };
        }
        const fullRes = await this.getBacktestJob(jobId, signal);
        if (fullRes.success && fullRes.data?.report) {
          return { success: true, data: fullRes.data.report };
        }
        return {
          success: false,
          error: fullRes.error || 'Отчёт бэктеста недоступен. Повторите запуск.',
          code: fullRes.code,
        };
      }
      if (snap.status === 'failed') {
        return {
          success: false,
          error: snap.error || 'Ошибка выполнения исторического расчёта.',
          code: snap.errorCode || 'ENGINE_FAILED',
        };
      }
      if (snap.status === 'cancelled') {
        return {
          success: false,
          error: snap.error || 'Расчёт бэктеста отменён',
          code: 'ABORTED',
        };
      }
      return null;
    };

    const initialTerminal = await resolveTerminalSnapshot(initial);
    if (initialTerminal) {
      return initialTerminal;
    }

    let cancelRequested = false;
    const triggerRemoteCancel = () => {
      if (cancelRequested) return;
      cancelRequested = true;
      void this.cancelBacktestJob(jobId);
    };

    if (signal) {
      if (signal.aborted) {
        triggerRemoteCancel();
        return { success: false, error: 'Расчёт бэктеста отменён', code: 'ABORTED' };
      }
      signal.addEventListener('abort', triggerRemoteCancel, { once: true });
    }

    const sleepWithAbort = (ms: number) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });

    try {
      // Primary path: authenticated SSE stream via fetch() (no token in query string)
      try {
        const streamRes = await fetch(`/api/backtest/jobs/${encodeURIComponent(jobId)}/stream`, {
          method: 'GET',
          headers: {
            ...getClientAuthHeaders(),
            Accept: 'text/event-stream',
          },
          credentials: 'include',
          signal,
        });

        if (streamRes.status === 404) {
          return {
            success: false,
            error: 'Задача бэктеста не найдена (возможно, сервер был перезапущен). Повторите запуск.',
            code: 'JOB_NOT_FOUND',
          };
        }

        if (streamRes.ok && streamRes.body) {
          const reader = streamRes.body.getReader();
          const decoder = new TextDecoder('utf-8');
          let buffer = '';

          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const frames = buffer.split(/\r?\n\r?\n/);
            buffer = frames.pop() ?? '';

            for (const frame of frames) {
              if (!frame.trim()) continue;
              const dataLines: string[] = [];
              for (const line of frame.split(/\r?\n/)) {
                if (line.startsWith('data:')) {
                  dataLines.push(line.slice(5).trimStart());
                }
              }
              if (dataLines.length === 0) continue;
              const rawData = dataLines.join('\n');
              let snap: BacktestJobSnapshot | null = null;
              try {
                snap = JSON.parse(rawData) as BacktestJobSnapshot;
              } catch {
                snap = null;
              }
              if (!snap || typeof snap !== 'object') continue;
              onStreamNotice?.(null);
              onProgress?.(snap);
              const terminal = await resolveTerminalSnapshot(snap);
              if (terminal) {
                try {
                  await reader.cancel();
                } catch {
                  // ignore
                }
                return terminal;
              }
            }
          }
        }
      } catch (e: any) {
        if (signal?.aborted || e?.name === 'AbortError') {
          return { success: false, error: 'Расчёт бэктеста отменён', code: 'ABORTED' };
        }
        // Fall through to resilient polling fallback below
      }

      if (signal?.aborted) {
        return { success: false, error: 'Расчёт бэктеста отменён', code: 'ABORTED' };
      }

      // Fallback path: poll GET /api/backtest/jobs/:id if SSE stream disconnected early
      onStreamNotice?.('Соединение с потоком прогресса прервано — опрашиваем статус расчёта...');
      let consecutiveErrors = 0;

      for (let attempt = 0; attempt < 360; attempt++) {
        if (signal?.aborted) {
          return { success: false, error: 'Расчёт бэктеста отменён', code: 'ABORTED' };
        }
        const pollRes = await this.getBacktestJob(jobId, signal);
        if (pollRes.code === 'ABORTED' || signal?.aborted) {
          return { success: false, error: 'Расчёт бэктеста отменён', code: 'ABORTED' };
        }
        if (pollRes.status === 404 || pollRes.code === 'JOB_NOT_FOUND') {
          return {
            success: false,
            error: 'Задача бэктеста не найдена (возможно, сервер был перезапущен). Повторите запуск.',
            code: 'JOB_NOT_FOUND',
          };
        }
        if (pollRes.success && pollRes.data) {
          consecutiveErrors = 0;
          onProgress?.(pollRes.data);
          const terminal = await resolveTerminalSnapshot(pollRes.data);
          if (terminal) {
            onStreamNotice?.(null);
            return terminal;
          }
        } else {
          consecutiveErrors += 1;
          if (consecutiveErrors >= 6) {
            return {
              success: false,
              error: pollRes.error || 'Потеряна связь с сервером во время бэктеста.',
              code: pollRes.code,
            };
          }
        }
        await sleepWithAbort(1200);
      }

      return {
        success: false,
        error: 'Превышено время ожидания статуса бэктеста.',
        code: 'TIMEOUT',
      };
    } finally {
      onStreamNotice?.(null);
      if (signal) {
        signal.removeEventListener('abort', triggerRemoteCancel);
      }
    }
  },

  async getSavedBacktests(): Promise<{ success: boolean; data?: SavedBacktestMeta[]; error?: string }> {
    try {
      const res = await fetch('/api/backtests/saved', {
        headers: getClientAuthHeaders(),
        credentials: 'include'
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        return { success: false, error: json?.error || `Ошибка сервера (${res.status})` };
      }
      return { success: true, data: json.data as SavedBacktestMeta[] };
    } catch (e: any) {
      return { success: false, error: e?.message || 'Сетевая ошибка при загрузке истории бэктестов' };
    }
  },

  async saveBacktest(
    payload: SaveBacktestRequest
  ): Promise<{ success: boolean; data?: SavedBacktestRecord; error?: string; code?: string }> {
    try {
      const effectiveRunId = payload.runId || payload.report?.runId;

      if (effectiveRunId) {
        const lightBody: SaveBacktestRequest = {
          runId: effectiveRunId,
          title: payload.title,
          params: payload.params,
          isPublic: payload.isPublic,
          includeConfig: payload.includeConfig,
        };
        const lightRes = await fetch('/api/backtests/saved', {
          method: 'POST',
          headers: getClientAuthHeaders(),
          credentials: 'include',
          body: JSON.stringify(lightBody),
        });
        const lightJson = await lightRes.json().catch(() => null);
        if (lightRes.ok && lightJson?.success) {
          return { success: true, data: lightJson.data as SavedBacktestRecord };
        }
        if (lightRes.status !== 409 && lightJson?.code !== 'RUN_CACHE_MISS') {
          return {
            success: false,
            error: lightJson?.error || `Ошибка сервера (${lightRes.status})`,
            code: lightJson?.code,
          };
        }
      }

      const compactPayload: SaveBacktestRequest = {
        ...payload,
        report: payload.report ? compactReportForUpload(payload.report) : undefined,
      };

      const res = await fetch('/api/backtests/saved', {
        method: 'POST',
        headers: getClientAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify(compactPayload)
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        return {
          success: false,
          error: json?.error || `Ошибка сервера (${res.status})`,
          code: json?.code
        };
      }
      return { success: true, data: json.data as SavedBacktestRecord };
    } catch (e: any) {
      return { success: false, error: e?.message || 'Сетевая ошибка при сохранении бэктеста' };
    }
  },

  async getSavedBacktestById(
    id: string
  ): Promise<{ success: boolean; data?: SavedBacktestRecord; error?: string }> {
    try {
      const res = await fetch(`/api/backtests/saved/${encodeURIComponent(id)}`, {
        headers: getClientAuthHeaders(),
        credentials: 'include'
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        return { success: false, error: json?.error || `Ошибка сервера (${res.status})` };
      }
      return { success: true, data: json.data as SavedBacktestRecord };
    } catch (e: any) {
      return { success: false, error: e?.message || 'Сетевая ошибка при загрузке бэктеста' };
    }
  },

  async updateBacktestShare(
    id: string,
    patch: UpdateBacktestShareRequest
  ): Promise<{ success: boolean; data?: SavedBacktestMeta; error?: string }> {
    try {
      const res = await fetch(`/api/backtests/saved/${encodeURIComponent(id)}/share`, {
        method: 'PATCH',
        headers: getClientAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify(patch)
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        return { success: false, error: json?.error || `Ошибка сервера (${res.status})` };
      }
      return { success: true, data: json.data as SavedBacktestMeta };
    } catch (e: any) {
      return { success: false, error: e?.message || 'Сетевая ошибка при обновлении настроек доступа' };
    }
  },

  async deleteSavedBacktest(id: string): Promise<{ success: boolean; error?: string }> {
    try {
      const res = await fetch(`/api/backtests/saved/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: getClientAuthHeaders(),
        credentials: 'include'
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        return { success: false, error: json?.error || `Ошибка сервера (${res.status})` };
      }
      return { success: true };
    } catch (e: any) {
      return { success: false, error: e?.message || 'Сетевая ошибка при удалении бэктеста' };
    }
  },

  async getSharedBacktest(
    shareToken: string
  ): Promise<{ success: boolean; data?: SavedBacktestRecord; error?: string }> {
    try {
      const res = await fetch(`/api/backtests/shared/${encodeURIComponent(shareToken)}`, {
        headers: getClientAuthHeaders(),
        credentials: 'include'
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        return { success: false, error: json?.error || `Ошибка сервера (${res.status})` };
      }
      return { success: true, data: json.data as SavedBacktestRecord };
    } catch (e: any) {
      return { success: false, error: e?.message || 'Сетевая ошибка при загрузке общего бэктеста' };
    }
  },

  async getMarketplaceBacktest(
    marketplaceId: string
  ): Promise<{ success: boolean; data?: SavedBacktestRecord; error?: string }> {
    try {
      const res = await fetch(`/api/marketplace/${encodeURIComponent(marketplaceId)}/backtest`, {
        headers: getClientAuthHeaders(),
        credentials: 'include'
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        return { success: false, error: json?.error || `Ошибка сервера (${res.status})` };
      }
      return { success: true, data: json.data as SavedBacktestRecord };
    } catch (e: any) {
      return { success: false, error: e?.message || 'Сетевая ошибка при загрузке бэктеста шаблона' };
    }
  }
};

export interface ClientBotTradeRecord {
  id: string;
  userId: string;
  botId: string;
  botName: string;
  botType: 'antigeil' | 'multik' | 'futures';
  broker: string;
  ticker: string;
  side: 'BUY' | 'SELL';
  tradeType: 'entry' | 'averaging' | 'take_profit' | 'close';
  step: number | null;
  quantity: number;
  price: number;
  volumeRub: number;
  entryPrice: number | null;
  realizedPnlRub: number;
  realizedPnlPct: number;
  commission: number;
  orderId?: string;
  createdAt: string;
}

export interface ClientBotDetailedStat {
  botId: string;
  name: string;
  ticker: string;
  botType: 'antigeil' | 'multik' | 'futures';
  broker: string;
  brokerName: string;
  status: 'running' | 'stopped' | 'error';
  uptimeSeconds: number;
  startedAt: string | null;
  allocatedBudgetRub: number;
  currentInvestedRub: number;
  capitalUtilizationPct: number;
  positionOpen: boolean;
  currentQuantity: number;
  averagePrice: number;
  lastPrice: number;
  unrealizedPnlRub: number;
  unrealizedPnlPct: number;
  takeProfitPrice: number;
  nextDropPrice: number;
  currentStep: number;
  maxStepReached: number;
  realizedPnlRub: number;
  realizedPnlPct: number;
  cyclesCompleted: number;
  tradesCount: number;
  buyTradesCount: number;
  averagingTradesCount: number;
  sellTradesCount: number;
  winRatePct: number;
  totalVolumeRub: number;
  avgCycleProfitRub: number;
  lastTradeAt: string | null;
  sparkline: number[];
  strategySummary: string;
  scale: number;
}

export interface StatisticsBundleClient {
  overview: {
    totalRealizedPnlRub: number;
    totalRealizedPnlPct: number;
    unrealizedPnlRub: number;
    unrealizedPnlPct: number;
    openPositionsCount: number;
    totalInvestedRub: number;
    totalAllocatedBudgetRub: number;
    totalTradesCount: number;
    closingTradesCount: number;
    winningTradesCount: number;
    losingTradesCount: number;
    winRatePct: number;
    profitFactor: number;
    avgProfitPerCycleRub: number;
    totalVolumeRub: number;
    totalCyclesCompleted: number;
    activeBotsCount: number;
    totalBotsCount: number;
    bestBot: {
      botId: string;
      name: string;
      ticker: string;
      pnlRub: number;
      pnlPct: number;
    } | null;
    bestTicker: {
      ticker: string;
      pnlRub: number;
      tradesCount: number;
      volumeRub: number;
    } | null;
    dailyTimeline: Array<{
      date: string;
      label: string;
      pnlRub: number;
      cumulativePnlRub: number;
      tradesCount: number;
      volumeRub: number;
    }>;
    tickerBreakdown: Array<{
      ticker: string;
      pnlRub: number;
      volumeRub: number;
      tradesCount: number;
      cyclesCompleted: number;
      winRatePct: number;
    }>;
  };
  botsStats: ClientBotDetailedStat[];
  trades: ClientBotTradeRecord[];
  tradesSummary: {
    totalFilteredTrades: number;
    totalFilteredVolumeRub: number;
    totalFilteredPnlRub: number;
    entryCount: number;
    averagingCount: number;
    takeProfitCount: number;
    closeCount: number;
  };
  availableTickers: string[];
  lastUpdated: string;
}

