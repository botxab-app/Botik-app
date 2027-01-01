/**
 * Strict allowlist DTO sanitizers for all HTTP API responses leaving Core API.
 * Enforces data minimization: only fields needed by the visible UI are returned,
 * ensuring encrypted ciphertexts, credentials, internal session counters, OS PIDs,
 * server filesystem paths, and internal trading engine state never leak over the wire.
 */

const ENCRYPTED_VALUE_RE = /^enc:v\d+:/i;
const BCRYPT_HASH_RE = /^\$2[aby]\$\d{2}\$/i;
const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const UNIX_SERVER_PATH_RE = /(?:\/(?:home|root|var|etc|srv|opt|usr|app|tmp)\/[^\s"'`<>|;,)]+)/gi;
const WINDOWS_SERVER_PATH_RE = /(?:[A-Z]:\\[^\s"'`<>|;,)]+)/gi;
const INTERNAL_SUPERVISOR_PREFIX_RE = /\bServerSupervisor\s*\|\s*/gi;
const PID_FRAGMENT_RE = /\b(?:PID|pid)\s*[:=#]?\s*\d+\b/g;
const JWT_OR_BEARER_RE = /\b(?:Bearer\s+[A-Za-z0-9._~+/-]+=*|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,})\b/g;

export function isEncryptedOrHashValue(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return (
    ENCRYPTED_VALUE_RE.test(trimmed) ||
    BCRYPT_HASH_RE.test(trimmed) ||
    PRIVATE_KEY_RE.test(trimmed)
  );
}

/**
 * Safely masks a broker token for UI display.
 * Always returns the fixed placeholder "••••••••" for any non-empty string
 * (zero raw characters, zero trailing suffix, zero ciphertext fragments).
 */
export function safeMaskedTokenForClient(rawOrMasked: string | null | undefined, _maskFn?: (s: string) => string): string {
  if (!rawOrMasked || typeof rawOrMasked !== 'string') return '';
  const trimmed = rawOrMasked.trim();
  if (!trimmed) return '';
  return '••••••••';
}

export interface SanitizedPublicUser {
  id: string;
  email: string;
  name: string;
  avatar?: string;
  createdAt: string;
  role: 'trader' | 'plus' | 'pro' | 'admin';
  demoBalance: number;
  bonusBalance: number;
  bcsConnected: boolean;
  emailVerified: boolean;
  planExpiresAt: string | null;
  planStartedAt: string | null;
  subscriptionStatus: 'active' | 'grace_period' | 'expired' | 'free';
  hasToken: boolean;
  maskedToken: string;
  hasTelegram: boolean;
  telegramUsername: string;
  twoFactorEnabled: boolean;
  twoFactorMethod: 'totp' | 'email' | 'telegram' | null;
  notificationPreferences: any;
}

/**
 * Strict allowlist projection for public/authenticated user profile objects.
 * Explicitly omits passwordHash, globalRefreshToken, brokerTokens, brokerKeys,
 * bots, tokenVersion, telegramChatId, customPresets, and any unknown fields.
 */
export function sanitizePublicUser(
  user: Record<string, any>,
  computed: {
    hasToken: boolean;
    maskedToken: string;
    defaultNotificationPreferences: any;
    twoFactorEnabled?: boolean;
    twoFactorMethod?: 'totp' | 'email' | 'telegram' | null;
  }
): SanitizedPublicUser {
  const safe: SanitizedPublicUser = {
    id: String(user?.id || ''),
    email: String(user?.email || ''),
    name: String(user?.name || ''),
    createdAt: String(user?.createdAt || ''),
    role: user?.role === 'admin' || user?.role === 'pro' || user?.role === 'plus' ? user.role : 'trader',
    demoBalance: typeof user?.demoBalance === 'number' ? user.demoBalance : 0,
    bonusBalance: typeof user?.bonusBalance === 'number' ? user.bonusBalance : 0,
    bcsConnected: Boolean(user?.bcsConnected || computed.hasToken),
    emailVerified: Boolean(user?.emailVerified),
    planExpiresAt: user?.planExpiresAt || null,
    planStartedAt: user?.planStartedAt || null,
    subscriptionStatus: user?.subscriptionStatus || (user?.role === 'trader' ? 'free' : 'active'),
    hasToken: Boolean(computed.hasToken),
    maskedToken: safeMaskedTokenForClient(computed.maskedToken),
    hasTelegram: Boolean(typeof user?.telegramChatId === 'string' && user.telegramChatId.trim().length > 0),
    telegramUsername: typeof user?.telegramUsername === 'string' ? user.telegramUsername : '',
    twoFactorEnabled: Boolean(computed.twoFactorEnabled),
    twoFactorMethod: computed.twoFactorEnabled && (computed.twoFactorMethod === 'totp' || computed.twoFactorMethod === 'email' || computed.twoFactorMethod === 'telegram')
      ? computed.twoFactorMethod
      : null,
    notificationPreferences: user?.notificationPreferences || computed.defaultNotificationPreferences,
  };

  if (typeof user?.avatar === 'string' && user.avatar.length > 0) {
    safe.avatar = user.avatar;
  }

  return safe;
}

/**
 * Strict allowlist projection for a broker API key profile shown in TokenView.
 * Never returns raw or encrypted tokens.
 */
export function sanitizeBrokerKeyForClient(
  key: Record<string, any> | null | undefined,
  maskedTokenValue: string
): Record<string, any> | null {
  if (!key || typeof key !== 'object') return null;

  const out: Record<string, any> = {
    id: String(key.id || ''),
    broker: key.broker,
    name: String(key.name || ''),
    token: safeMaskedTokenForClient(maskedTokenValue),
    isDefault: Boolean(key.isDefault),
    createdAt: key.createdAt,
  };

  if (typeof key.accountId === 'string' && key.accountId.trim()) {
    out.accountId = key.accountId.trim();
  }
  if (key.updatedAt) {
    out.updatedAt = key.updatedAt;
  }

  return out;
}

const ALLOWED_ELLIOTT_KEYS = new Set([
  'pattern_type',
  'pattern_direction',
  'current_wave',
  'sub_type',
  'trend_state',
  'invalidation_price',
  'extended_wave',
  'alternation_expected',
  'in_cluster',
  'primary_cluster',
  'clusters',
  'pivots',
  'divergence_detected',
  'divergence_reason',
  'price_action_confirmed',
  'wave3_max_macd_confirmed',
  'notes',
]);

const ALLOWED_MULTIK_STATE_KEYS = new Set([
  'position_side',
  'trade_mode',
  'timeframe',
  'strategies',
  'trades_count',
  'daily_realized_pl',
  'daily_loss_limit',
  'daily_loss_exceeded',
  'fast_ma',
  'slow_ma',
  'ma_spread',
  'fast_period',
  'slow_period',
  'macd_line',
  'signal_line',
  'histogram',
  'macd_fast',
  'macd_slow',
  'macd_signal',
  'rsi_value',
  'rsi_period',
  'rsi_overbought',
  'rsi_oversold',
  'use_ma',
  'use_macd',
  'use_macd_hist',
  'use_rsi',
  'use_elliott',
  'use_tema',
  'use_bias',
  'use_trailing_stop',
  'use_breakeven',
  'breakeven_percent',
  'adverse_exit_percent',
  'max_position_percent',
  'tema_value',
  'tema_direction',
  'tema_up_bars',
  'tema_down_bars',
  'tema_flat_bars',
  'tema_confirmed_trend',
  'tema_period',
  'tema_long_bars',
  'tema_short_bars',
  'tema_flat_exit_bars',
  'elliott_zigzag_pct',
  'elliott_pivot_bars',
  'elliott_cluster_tolerance_pct',
]);

const ALLOWED_FUTURES_STATE_KEYS = new Set([
  'class_code',
  'step_price',
  'price_step',
  'effective_initial_margin',
  'initial_margin',
  'expiration_date',
  'days_to_expiration',
  'max_contracts',
  'in_clearing_or_buffer',
  'clearing_guard_reason',
  'expiration_entry_blocked',
  'contract_multiplier',
  'go_buy',
  'go_sell',
]);

const ALLOWED_BOT_STATE_KEYS = new Set([
  'position_open',
  'buy_count',
  'average_price',
  'last_trade_price',
  'current_quantity',
  'current_invested',
  'last_price',
  'scale',
  'total_realized_profit',
  'cycles_completed',
  'trades_count',
  'totalPnlRub',
  'realized_pnl',
  'unrealized_pnl',
  'price_source',
  'bcs_ws_connected',
  'ws_connected',
  'bot_type',
  'status',
  'updated_at',
  'last_update',
  'min_step',
  'lot_size',
  'step_price',
  'next_buy_price',
  'take_profit_price',
  'stop_loss_price',
  'trailing_stop_price',
  'averaging_prices',
  'levels',
  'grid_levels',
  'active_orders',
  'paper_balance',
  'demo_balance',
  'pnl_percent',
  'free_cash',
  'total_equity',
  'last_api_error',
]);

function pickAllowedKeys(source: Record<string, any>, allowed: Set<string>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined) {
      const val = source[key];
      if (typeof val === 'string' && isEncryptedOrHashValue(val)) continue;
      out[key] = val;
    }
  }
  return out;
}

/**
 * Strict allowlist projection for live bot runtime state.
 * Strips workdir, pid, tokens, config_signature, and internal Python engine bar keys.
 */
export function sanitizeBotStateForClient(state: Record<string, any> | null | undefined): Record<string, any> | null {
  if (!state || typeof state !== 'object') return null;

  const clean = pickAllowedKeys(state, ALLOWED_BOT_STATE_KEYS);

  if (typeof clean.last_api_error === 'string') {
    clean.last_api_error = sanitizePublicLogLine(clean.last_api_error);
  }

  if (state.multik_state && typeof state.multik_state === 'object') {
    const cleanMultik = pickAllowedKeys(state.multik_state, ALLOWED_MULTIK_STATE_KEYS);
    if (state.multik_state.elliott && typeof state.multik_state.elliott === 'object') {
      cleanMultik.elliott = pickAllowedKeys(state.multik_state.elliott, ALLOWED_ELLIOTT_KEYS);
    }
    clean.multik_state = cleanMultik;
  }

  if (state.futures_state && typeof state.futures_state === 'object') {
    clean.futures_state = pickAllowedKeys(state.futures_state, ALLOWED_FUTURES_STATE_KEYS);
  }

  return clean;
}

const ALLOWED_BOT_CONFIG_KEYS = new Set([
  'id',
  'name',
  'ticker',
  'broker',
  'keyId',
  'brokerAccountId',
  'botType',
  'riskMode',
  'E',
  'C',
  'P',
  'Z',
  'orderType',
  'startAmountM',
  'startLots',
  'color',
  'notes',
  'createdAt',
  'updatedAt',
  'autoRestart',
  'tradeMode',
  'timeframe',
  'maxPositionPercent',
  'dailyLossLimit',
  'adverseExitPercent',
  'useTrailingStop',
  'useBreakeven',
  'breakevenPercent',
  'strategies',
  'signalCombineMode',
  'strategyWeights',
  'useMa',
  'fastPeriod',
  'slowPeriod',
  'maStrategy',
  'divergencePercent',
  'divergenceEntryDistance',
  'maHysteresis',
  'useMacd',
  'macdFast',
  'macdSlow',
  'macdSignal',
  'macdHysteresis',
  'useMacdHist',
  'histBarsThreshold',
  'useRsi',
  'rsiPeriod',
  'rsiOverbought',
  'rsiOversold',
  'useBias',
  'useElliott',
  'elliottZigzagPct',
  'elliottPivotBars',
  'elliottClusterTolerancePct',
  'elliottRequireConfirmation',
  'useTema',
  'temaPeriod',
  'temaLongBars',
  'temaShortBars',
  'temaFlatExitBars',
  'classCode',
  'maxContracts',
  'closeBeforeExpirationDays',
  'autoCloseOnExpiration',
  'avoidClearingMinutes',
  'allowMinOneContract',
  'fallbackStepPrice',
  'fallbackInitialMargin',
  'stepPrice',
  'initialMargin',
  'expirationDate',
  'basicAsset',
]);

/**
 * Strict allowlist projection for BotConfig sent to client UI.
 * Never returns token, refreshToken, brokerToken, userId, userEmail, workdir, pid, or internal state.
 */
export function sanitizeBotConfigForClient(bot: Record<string, any> | null | undefined): Record<string, any> | null {
  if (!bot || typeof bot !== 'object') return null;
  const clean = pickAllowedKeys(bot, ALLOWED_BOT_CONFIG_KEYS);
  if (bot.state && typeof bot.state === 'object') {
    const cleanState = sanitizeBotStateForClient(bot.state);
    if (cleanState) {
      clean.state = cleanState;
    }
  }
  return clean;
}

export function sanitizeBotConfigsForClient(bots: any[] | null | undefined): Record<string, any>[] {
  if (!Array.isArray(bots)) return [];
  return bots
    .map((b) => sanitizeBotConfigForClient(b))
    .filter((b): b is Record<string, any> => b !== null);
}

/**
 * Sanitizes a user-visible log message by removing server filesystem paths,
 * encrypted blobs, bearer/JWT tokens, internal supervisor prefixes, and OS PIDs.
 */
export function sanitizePublicLogLine(raw: string | null | undefined): string {
  if (!raw || typeof raw !== 'string') return '';
  let text = raw
    .replace(INTERNAL_SUPERVISOR_PREFIX_RE, '')
    .replace(/enc:v\d+:[A-Za-z0-9+/=:-]+/gi, '[скрыто]')
    .replace(JWT_OR_BEARER_RE, '[скрыто]')
    .replace(UNIX_SERVER_PATH_RE, '[path]')
    .replace(WINDOWS_SERVER_PATH_RE, '[path]')
    .replace(PID_FRAGMENT_RE, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (text.length > 500) {
    text = `${text.slice(0, 497)}...`;
  }
  return text;
}

/**
 * Sanitizes a multi-line plain-text log file download for non-admin users,
 * scrubbing every line while preserving line breaks.
 */
export function sanitizePublicLogBlock(raw: string | null | undefined): string {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .split(/\r?\n/)
    .map((line) => {
      if (!line.trim()) return '';
      return line
        .replace(INTERNAL_SUPERVISOR_PREFIX_RE, '')
        .replace(/enc:v\d+:[A-Za-z0-9+/=:-]+/gi, '[скрыто]')
        .replace(JWT_OR_BEARER_RE, '[скрыто]')
        .replace(/--token\s+\S+/gi, '--token [скрыто]')
        .replace(/"(refresh_token|token|access_token|password)"\s*:\s*"[^"]*"/gi, '"$1": "[скрыто]"')
        .replace(UNIX_SERVER_PATH_RE, '[path]')
        .replace(WINDOWS_SERVER_PATH_RE, '[path]')
        .replace(PID_FRAGMENT_RE, '')
        .replace(/\(\s*\)/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
    })
    .join('\n');
}

/**
 * Strict allowlist projection for bot process status entries returned by GET /api/bots.
 * Non-admin callers never receive OS pid, shardIndex, executionMode, or state.workdir.
 */
export function sanitizeBotProcessStatusForClient(
  proc: Record<string, any> | null | undefined,
  options?: { isAdmin?: boolean }
): Record<string, any> | null {
  if (!proc || typeof proc !== 'object') return null;

  const clean: Record<string, any> = {
    botId: proc.botId,
    ticker: proc.ticker,
    name: proc.name,
    status: proc.status === 'running' ? 'running' : 'stopped',
    startedAt: proc.startedAt ?? null,
    uptimeSeconds: typeof proc.uptimeSeconds === 'number' ? proc.uptimeSeconds : 0,
    lastLog: sanitizePublicLogLine(proc.lastLog),
    logsCount: typeof proc.logsCount === 'number' ? proc.logsCount : 0,
    state: sanitizeBotStateForClient(proc.state),
  };

  if (options?.isAdmin) {
    clean.pid = proc.pid ?? null;
  }

  return clean;
}

/**
 * Sanitizes bot start/stop responses so OS PIDs and server paths are never leaked to regular users.
 */
export function sanitizeBotActionResponseForClient(
  result: Record<string, any> | null | undefined,
  options?: { isAdmin?: boolean }
): Record<string, any> {
  if (!result || typeof result !== 'object') {
    return { success: false, message: 'Неизвестная ошибка' };
  }
  const out: Record<string, any> = {
    success: Boolean(result.success),
  };
  if (typeof result.message === 'string') {
    out.message = sanitizePublicLogLine(result.message);
  }
  if (typeof result.error === 'string') {
    out.error = sanitizePublicLogLine(result.error);
  }
  if (typeof result.status === 'string') {
    out.status = result.status;
  }
  if (options?.isAdmin && result.pid !== undefined) {
    out.pid = result.pid;
  }
  return out;
}

/**
 * Public projection for GET /api/banners:
 * - Preserves exact PromoBannersConfig UI fields needed by PromoBannerCarousel
 * - Only enabled banners are returned
 * - Strips admin analytics (clicksCount), internal timestamps (createdAt/updatedAt),
 *   and unused external URLs on internal-action banners
 */
export function sanitizePublicBannersConfig(config: Record<string, any> | null | undefined): {
  carouselEnabled: boolean;
  autoplaySeconds: number;
  banners: Record<string, any>[];
} {
  if (!config || typeof config !== 'object') {
    return { carouselEnabled: false, autoplaySeconds: 6, banners: [] };
  }

  const rawBanners = Array.isArray(config.banners) ? config.banners : [];
  const publicBanners = rawBanners
    .filter((b: any) => b && typeof b === 'object' && b.enabled === true)
    .map((b: any, idx: number) => {
      const actionType = b.actionType === 'url' ? 'url' : 'internal';
      const item: Record<string, any> = {
        id: String(b.id || `banner-${idx + 1}`),
        titleLine1: typeof b.titleLine1 === 'string' ? b.titleLine1 : (typeof b.title === 'string' ? b.title : ''),
        titleLine2: typeof b.titleLine2 === 'string' ? b.titleLine2 : (typeof b.subtitle === 'string' ? b.subtitle : ''),
        badgeText: typeof b.badgeText === 'string' ? b.badgeText : (typeof b.badge === 'string' ? b.badge : ''),
        buttonText: typeof b.buttonText === 'string' ? b.buttonText : 'Подробнее',
        showButton: b.showButton !== false,
        actionType,
        actionUrl: actionType === 'url' && typeof b.actionUrl === 'string' ? b.actionUrl : '',
        internalTarget: actionType === 'internal' && typeof b.internalTarget === 'string' ? b.internalTarget : 'presets',
        colorTheme: typeof b.colorTheme === 'string' ? b.colorTheme : 'purple',
        illustration: typeof b.illustration === 'string' ? b.illustration : 'trophy',
        enabled: true,
        showOnDashboard: b.showOnDashboard !== false,
        showOnPresets: b.showOnPresets !== false,
        allowDismiss: Boolean(b.allowDismiss),
        order: typeof b.order === 'number' && Number.isFinite(b.order) ? b.order : idx,
      };
      return item;
    })
    .sort((a: Record<string, any>, b: Record<string, any>) => a.order - b.order);

  const carouselEnabled =
    typeof config.carouselEnabled === 'boolean'
      ? config.carouselEnabled
      : Boolean(config.enabled);

  const autoplaySeconds =
    typeof config.autoplaySeconds === 'number' && Number.isFinite(config.autoplaySeconds)
      ? config.autoplaySeconds
      : (typeof config.autoplayIntervalSec === 'number' && Number.isFinite(config.autoplayIntervalSec)
        ? config.autoplayIntervalSec
        : 6);

  return {
    carouselEnabled,
    autoplaySeconds,
    banners: publicBanners,
  };
}
