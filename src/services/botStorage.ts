import { BotConfig, BotState, PresetConfig, BrokerType, BrokerApiKeyProfile } from '../types/bot';
import { stripRawSecretsFromBotConfig } from '../utils/tokenSecurity';

export const DEFAULT_PRESETS: PresetConfig[] = [
  {
    id: 'conservative',
    name: 'Осторожный Слон',
    badge: 'Для новичков',
    description: 'Редкие покупки только при глубоких просадках. Максимальная безопасность кошелька.',
    icon: 'ShieldCheck',
    explanation: 'Робот докупает акцию только когда цена падает на 2.5% от прошлой покупки. Тратит бюджет очень бережно и выдерживает до 8–10 шагов падения.',
    recommendedWallet: 50000,
    C: 0.5,
    P: 2.5,
    Z: 1.2,
    orderType: 'limit',
    riskLevel: 'low',
    tags: ['Безопасно', 'Мало сделок', 'Лимитки']
  },
  {
    id: 'balanced',
    name: 'Сбалансированный',
    badge: 'Рекомендуемый',
    description: 'Оптимальный баланс между регулярной прибылью и защитой от затяжных просадок.',
    icon: 'Scale',
    explanation: 'Классическая проверенная конфигурация: шаг докупки 1.5%, цель по прибыли +0.8%. Робот быстро выходит в плюс при небольших отскоках цены.',
    recommendedWallet: 70000,
    C: 0.8,
    P: 1.5,
    Z: 0.8,
    orderType: 'market',
    riskLevel: 'medium',
    tags: ['Золотая середина', 'Частая прибыль', 'Популярный']
  },
  {
    id: 'scalper',
    name: 'Быстрый Скальпер',
    badge: 'Высокая частота',
    description: 'Частые быстрые сделки на небольших колебаниях цены для ликвидных акций.',
    icon: 'Zap',
    explanation: 'Минимальный шаг падения 0.8% и быстрая фиксация +0.4%. Требует достаточного кошелька и высокой ликвидности акции (например, SBER или YDEX).',
    recommendedWallet: 100000,
    C: 1.0,
    P: 0.8,
    Z: 0.4,
    orderType: 'market',
    riskLevel: 'high',
    tags: ['Высокая активность', 'Быстрый оборот', 'Нужен запас E']
  },
  {
    id: 'dip_hunter',
    name: 'Охотник за Дном',
    badge: 'Крупная цель',
    description: 'Большая дистанция усреднения и повышенная прибыль с каждого полного цикла.',
    icon: 'Target',
    explanation: 'Ждет значительного движения (-3.0%) и закрывает сделку только с солидным плюсом (+2.0%). Отлично подходит для долгосрочной автоматизации.',
    recommendedWallet: 80000,
    C: 0.6,
    P: 3.0,
    Z: 2.0,
    orderType: 'limit',
    riskLevel: 'low',
    tags: ['Тейк +2.0%', 'Редкие входы', 'Для волатильных бумаг']
  }
];

export const INITIAL_BOT_CONFIGS: BotConfig[] = [
  {
    id: 'bot-sber-1',
    name: 'Сбербанк Лонг-1',
    ticker: 'SBER',
    E: 50000,
    C: 0.8,
    P: 1.5,
    Z: 0.8,
    orderType: 'market',
    color: '#10b981',
    notes: 'Основной рабочий экземпляр на акции Сбера',
    createdAt: new Date(Date.now() - 86400000 * 2).toISOString(),
    updatedAt: new Date().toISOString(),
    autoRestart: true,
  },
  {
    id: 'bot-gazp-1',
    name: 'Газпром Осторожный',
    ticker: 'GAZP',
    E: 40000,
    C: 0.5,
    P: 2.0,
    Z: 1.0,
    orderType: 'limit',
    color: '#3b82f6',
    notes: 'Консервативный бот для диапазонной торговли Газпрома',
    createdAt: new Date(Date.now() - 86400000 * 5).toISOString(),
    updatedAt: new Date().toISOString(),
    autoRestart: true,
  }
];

const STORAGE_KEYS = {
  CONFIGS: 'botik_configs_v1',
  GLOBAL_TOKEN: 'botik_global_refresh_token_v1',
  PRESETS: 'botik_custom_presets_v1',
  BROKER_TOKENS: 'botik_broker_tokens_v1',
};

// Security: Permanently purge any legacy unencrypted tokens from browser localStorage
try {
  if (typeof window !== 'undefined' && window.localStorage) {
    localStorage.removeItem(STORAGE_KEYS.GLOBAL_TOKEN);
    localStorage.removeItem(STORAGE_KEYS.BROKER_TOKENS);
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && (k.startsWith(STORAGE_KEYS.GLOBAL_TOKEN) || k.startsWith(STORAGE_KEYS.BROKER_TOKENS))) {
        keysToRemove.push(k);
      }
    }
    keysToRemove.forEach((k) => localStorage.removeItem(k));
  }
} catch (_) {}

export function getUserStorageKey(baseKey: string, userId?: string): string {
  if (!userId) return baseKey;
  return `${baseKey}_user_${userId}`;
}

export function normalizeBotConfigs(configs: BotConfig[]): BotConfig[] {
  if (!Array.isArray(configs)) return [];
  return configs.map((c) => {
    if (!c) return c;
    const isTrendBot = c.botType === 'multik' || c.botType === 'futures';
    let updated = stripRawSecretsFromBotConfig(c);
    if (isTrendBot && updated.E !== 0) {
      updated = { ...updated, E: 0 };
    }
    if (updated.botType === 'futures' && !updated.classCode) {
      updated = { ...updated, classCode: 'SPBFUT' };
    }
    return updated;
  });
}

export function loadSavedConfigs(userId?: string): BotConfig[] {
  try {
    // 1. Try per-user key first for registered users
    if (userId) {
      const userKey = getUserStorageKey(STORAGE_KEYS.CONFIGS, userId);
      const rawUser = localStorage.getItem(userKey);
      if (rawUser !== null) {
        const parsed = JSON.parse(rawUser);
        if (Array.isArray(parsed)) return normalizeBotConfigs(parsed);
      }
      // A registered user with no cached settings starts with empty list []
      return [];
    }

    // 2. Unregistered guest preview fallback
    const raw = localStorage.getItem(STORAGE_KEYS.CONFIGS);
    if (raw !== null) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return normalizeBotConfigs(parsed);
    }
  } catch (e) {
    console.error('Failed to load configs from storage', e);
  }
  return [];
}

export function saveConfigs(configs: BotConfig[], userId?: string): void {
  try {
    const normalized = normalizeBotConfigs(configs || []);
    const raw = JSON.stringify(normalized);
    if (userId) {
      const userKey = getUserStorageKey(STORAGE_KEYS.CONFIGS, userId);
      localStorage.setItem(userKey, raw);
    } else {
      localStorage.setItem(STORAGE_KEYS.CONFIGS, raw);
    }
  } catch (e) {
    console.error('Failed to save configs to storage', e);
  }
}

export function loadCustomPresets(userId?: string): PresetConfig[] {
  try {
    if (userId) {
      const userKey = getUserStorageKey(STORAGE_KEYS.PRESETS, userId);
      const rawUser = localStorage.getItem(userKey);
      if (rawUser !== null) {
        const parsed = JSON.parse(rawUser);
        if (Array.isArray(parsed)) return parsed;
      }
      return [];
    }
    const raw = localStorage.getItem(STORAGE_KEYS.PRESETS);
    if (raw !== null) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (e) {
    console.error('Failed to load custom presets from storage', e);
  }
  return [];
}

export function saveCustomPresets(presets: PresetConfig[], userId?: string): void {
  try {
    const raw = JSON.stringify(presets || []);
    if (userId) {
      const userKey = getUserStorageKey(STORAGE_KEYS.PRESETS, userId);
      localStorage.setItem(userKey, raw);
    } else {
      localStorage.setItem(STORAGE_KEYS.PRESETS, raw);
    }
  } catch (e) {
    console.error('Failed to save custom presets to storage', e);
  }
}

// Ephemeral in-memory store for masked status during browser session (never writes raw tokens to disk)
const inMemoryMaskedTokens: Record<string, BrokerTokensMap> = {};

export function loadGlobalRefreshToken(_userId?: string): string {
  // Security Standard: Plaintext tokens are NEVER stored in or read from browser localStorage.
  // Masked token status is retrieved from the server vault via botApiService.getUserData().
  return '';
}

export function saveGlobalRefreshToken(_token: string, _userId?: string): void {
  // Security Standard: Raw broker tokens are strictly sent to the server vault via API and never stored in localStorage.
}

export type BrokerTokensMap = Partial<Record<BrokerType, string>>;

export function setBrokerTokensMap(tokens: BrokerTokensMap, userId?: string): void {
  const key = userId || 'default';
  if (!inMemoryMaskedTokens[key]) inMemoryMaskedTokens[key] = {};
  for (const [broker, token] of Object.entries(tokens)) {
    if (token) {
      inMemoryMaskedTokens[key]![broker as BrokerType] = token.includes('••••') ? token : (token.length > 4 ? `••••••••${token.slice(-4)}` : '••••••••');
    }
  }
}

export function loadBrokerTokens(userId?: string): BrokerTokensMap {
  const key = userId || 'default';
  return inMemoryMaskedTokens[key] || {};
}

export function saveBrokerToken(broker: BrokerType, token: string, userId?: string): void {
  // In-memory update for session UI only (only masked or empty state)
  const key = userId || 'default';
  if (!inMemoryMaskedTokens[key]) inMemoryMaskedTokens[key] = {};
  if (token) {
    inMemoryMaskedTokens[key]![broker] = token.includes('••••') ? token : (token.length > 4 ? `••••••••${token.slice(-4)}` : '••••••••');
  } else {
    delete inMemoryMaskedTokens[key]![broker];
  }
}

export function loadBrokerToken(broker: BrokerType, userId?: string): string {
  const map = loadBrokerTokens(userId);
  return map[broker] || '';
}

const inMemoryMaskedKeys: Record<string, BrokerApiKeyProfile[]> = {};

export function setBrokerKeysCache(keys: BrokerApiKeyProfile[], userId?: string): void {
  const key = userId || 'default';
  inMemoryMaskedKeys[key] = keys || [];
}

export function loadBrokerKeysCache(userId?: string): BrokerApiKeyProfile[] {
  const key = userId || 'default';
  return inMemoryMaskedKeys[key] || [];
}

export function createInitialBotState(config: BotConfig, initialPrice: number = 269.52): BotState {
  const isMultik = config.botType === 'multik';
  const isFutures = config.botType === 'futures';
  const isTrendBot = isMultik || isFutures;
  const targetTp = isTrendBot ? 0 : initialPrice * (1 + (config.Z ?? 0.8) / 100);
  const dropThresh = isTrendBot ? 0 : initialPrice * (1 - (config.P ?? 1.5) / 100);

  return {
    configId: config.id,
    botType: config.botType || 'antigeil',
    status: 'stopped',
    currentQuantity: 0,
    averagePrice: 0,
    currentInvested: 0,
    lastTradeCapital: 0,
    lastTradePrice: 0,
    currentPrice: initialPrice,
    dropThreshold: dropThresh,
    targetTakeProfitPrice: targetTp,
    freeCash: config.E || 50000,
    totalEquity: config.E || 50000,
    totalPnlRub: 0,
    totalPnlPct: 0,
    dailyPnlPct: 0,
    tradesCount: 0,
    cyclesCompleted: 0,
    currentAction: 'Готов к запуску',
    wsConnected: false,
    wsMode: 'full',
    multikState: isTrendBot ? {
      trade_mode: config.tradeMode || 'both',
      position_side: 'flat',
      strategies: config.strategies || ['ma_cross'],
      timeframe: config.timeframe || 'M5',
      fast_ma: null,
      slow_ma: null,
      ma_spread: null,
      macd_line: null,
      signal_line: null,
      histogram: null,
      rsi_value: null,
      use_elliott: Boolean(
        config.useElliott || config.strategies?.some((s) => String(s).toLowerCase().includes('elliott'))
      ),
      elliott_zigzag_pct: config.elliottZigzagPct ?? 1.5,
      elliott_pivot_bars: config.elliottPivotBars ?? 3,
      elliott_cluster_tolerance_pct: config.elliottClusterTolerancePct ?? 0.6,
      elliott_require_confirmation: config.elliottRequireConfirmation ?? true,
      elliott: null,
      use_tema: Boolean(
        config.useTema || config.strategies?.some((s) => String(s).toLowerCase() === 'tema')
      ),
      tema_period: config.temaPeriod ?? 9,
      tema_long_bars: config.temaLongBars ?? 3,
      tema_short_bars: config.temaShortBars ?? 1,
      tema_flat_exit_bars: config.temaFlatExitBars ?? 0,
      tema_value: null,
      tema_prev_value: null,
      tema_direction: null,
      tema_up_bars: 0,
      tema_down_bars: 0,
      tema_flat_bars: 0,
      tema_confirmed_trend: null,
      tema_bar_key: null,
    } : undefined,
    futuresState: isFutures ? {
      class_code: config.classCode || 'SPBFUT',
      step_price: config.stepPrice ?? config.fallbackStepPrice,
      effective_initial_margin: config.initialMargin ?? config.fallbackInitialMargin,
      expiration_date: config.expirationDate,
      basic_asset: config.basicAsset,
      max_contracts: config.maxContracts ?? 0,
      close_before_expiration_days: config.closeBeforeExpirationDays ?? 1,
      auto_close_on_expiration: config.autoCloseOnExpiration ?? true,
      avoid_clearing_minutes: config.avoidClearingMinutes ?? 2,
      allow_min_one_contract: config.allowMinOneContract ?? false,
      in_clearing_or_buffer: false,
      expiration_entry_blocked: false,
    } : undefined,
    lastUpdate: new Date().toISOString(),
    logs: [
      {
        id: 'init-1',
        timestamp: new Date().toLocaleTimeString(),
        level: 'info',
        message: isFutures
          ? `Робот Futures ${config.name} (${config.ticker}, ${config.classCode || 'SPBFUT'}) инициализирован: режим ${config.tradeMode?.toUpperCase() || 'BOTH'}, ТФ ${config.timeframe || 'M5'}`
          : isMultik
            ? `Робот Multik ${config.name} (${config.ticker}) инициализирован: режим ${config.tradeMode?.toUpperCase() || 'BOTH'}, ТФ ${config.timeframe || 'M5'}`
            : `Робот ${config.name} (${config.ticker}) инициализирован с бюджетом ${(config.E || 50000).toLocaleString('ru-RU')} ₽`
      }
    ]
  };
}
