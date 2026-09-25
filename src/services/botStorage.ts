import { BotConfig, BotState, PresetConfig, BrokerType } from '../types/bot';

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

export function getUserStorageKey(baseKey: string, userId?: string): string {
  if (!userId) return baseKey;
  return `${baseKey}_user_${userId}`;
}

export function loadSavedConfigs(userId?: string): BotConfig[] {
  try {
    // 1. Try per-user key first for registered users
    if (userId) {
      const userKey = getUserStorageKey(STORAGE_KEYS.CONFIGS, userId);
      const rawUser = localStorage.getItem(userKey);
      if (rawUser !== null) {
        const parsed = JSON.parse(rawUser);
        if (Array.isArray(parsed)) return parsed;
      }
      // A registered user with no cached settings starts with empty list []
      return [];
    }

    // 2. Unregistered guest preview fallback
    const raw = localStorage.getItem(STORAGE_KEYS.CONFIGS);
    if (raw !== null) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (e) {
    console.error('Failed to load configs from storage', e);
  }
  return [];
}

export function saveConfigs(configs: BotConfig[], userId?: string): void {
  try {
    const raw = JSON.stringify(configs || []);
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

export function loadGlobalRefreshToken(userId?: string): string {
  try {
    if (userId) {
      const userKey = getUserStorageKey(STORAGE_KEYS.GLOBAL_TOKEN, userId);
      const userToken = localStorage.getItem(userKey);
      if (userToken) return userToken;
    }
    return localStorage.getItem(STORAGE_KEYS.GLOBAL_TOKEN) || '';
  } catch {
    return '';
  }
}

export function saveGlobalRefreshToken(token: string, userId?: string): void {
  try {
    const clean = token.trim();
    if (userId) {
      const userKey = getUserStorageKey(STORAGE_KEYS.GLOBAL_TOKEN, userId);
      localStorage.setItem(userKey, clean);
    }
    localStorage.setItem(STORAGE_KEYS.GLOBAL_TOKEN, clean);
  } catch (e) {
    console.error('Failed to save refresh token to storage', e);
  }
}

export type BrokerTokensMap = Partial<Record<BrokerType, string>>;

export function loadBrokerTokens(userId?: string): BrokerTokensMap {
  try {
    let map: BrokerTokensMap = {};
    if (userId) {
      const userKey = getUserStorageKey(STORAGE_KEYS.BROKER_TOKENS, userId);
      const rawUser = localStorage.getItem(userKey);
      if (rawUser) {
        try {
          const parsed = JSON.parse(rawUser);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            map = parsed;
          }
        } catch (_) {}
      }
    }
    if (!map || typeof map !== 'object' || Object.keys(map).length === 0) {
      const raw = localStorage.getItem(STORAGE_KEYS.BROKER_TOKENS);
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            map = parsed;
          }
        } catch (_) {}
      }
    }
    if (!map || typeof map !== 'object') {
      map = {};
    }
    // Backward compatibility: If BCS token is not present in brokerTokens, check GLOBAL_TOKEN
    const globalBcs = loadGlobalRefreshToken(userId);
    if (globalBcs && !map.bcs) {
      map.bcs = globalBcs;
    }
    return map;
  } catch (e) {
    console.error('Failed to load broker tokens from storage', e);
    return {};
  }
}

export function saveBrokerToken(broker: BrokerType, token: string, userId?: string): void {
  try {
    const clean = token.trim();
    const current = loadBrokerTokens(userId);
    if (clean) {
      current[broker] = clean;
    } else {
      delete current[broker];
    }

    const raw = JSON.stringify(current);
    if (userId) {
      const userKey = getUserStorageKey(STORAGE_KEYS.BROKER_TOKENS, userId);
      localStorage.setItem(userKey, raw);
    }
    localStorage.setItem(STORAGE_KEYS.BROKER_TOKENS, raw);

    // If saving for BCS, maintain globalRefreshToken in sync
    if (broker === 'bcs') {
      saveGlobalRefreshToken(clean, userId);
    }
  } catch (e) {
    console.error(`Failed to save broker token for ${broker}`, e);
  }
}

export function loadBrokerToken(broker: BrokerType, userId?: string): string {
  const map = loadBrokerTokens(userId);
  if (map[broker]) return map[broker]!.trim();
  if (broker === 'bcs') return loadGlobalRefreshToken(userId);
  return '';
}

export function createInitialBotState(config: BotConfig, initialPrice: number = 269.52): BotState {
  const isMultik = config.botType === 'multik';
  const targetTp = isMultik ? 0 : initialPrice * (1 + (config.Z ?? 0.8) / 100);
  const dropThresh = isMultik ? 0 : initialPrice * (1 - (config.P ?? 1.5) / 100);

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
    multikState: isMultik ? {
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
    } : undefined,
    lastUpdate: new Date().toISOString(),
    logs: [
      {
        id: 'init-1',
        timestamp: new Date().toLocaleTimeString(),
        level: 'info',
        message: isMultik
          ? `Робот Multik ${config.name} (${config.ticker}) инициализирован: режим ${config.tradeMode?.toUpperCase() || 'BOTH'}, ТФ ${config.timeframe || 'M5'}`
          : `Робот ${config.name} (${config.ticker}) инициализирован с бюджетом ${(config.E || 50000).toLocaleString('ru-RU')} ₽`
      }
    ]
  };
}
