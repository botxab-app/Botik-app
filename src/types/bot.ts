/**
 * Core type definitions for Botik Martingale Manager
 */

export type BrokerType = 'bcs' | 'tinkoff' | 'finam' | 'alor' | 'paper';

export interface BrokerApiKeyProfile {
  id: string;
  broker: BrokerType;
  name: string;
  token: string; // masked in UI ('••••••••1234'), encrypted in DB
  accountId?: string;
  isDefault?: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface BrokerInfo {
  id: BrokerType;
  name: string;
  shortName: string;
  badgeColor: string;
  description: string;
  tokenPlaceholder: string;
  hasAccountId?: boolean;
  accountIdLabel?: string;
  isSimulated?: boolean;
}

export const SUPPORTED_BROKERS: Record<BrokerType, BrokerInfo> = {
  bcs: {
    id: 'bcs',
    name: 'БКС Мир Инвестиций',
    shortName: 'БКС',
    badgeColor: 'bg-blue-500/20 text-blue-400 border-blue-500/30',
    description: 'Официальный шлюз BCS Trade API (REST + WebSocket)',
    tokenPlaceholder: 'Refresh Token из личного кабинета БКС API',
  },
  tinkoff: {
    id: 'tinkoff',
    name: 'Т-Банк (Т-Инвестиции)',
    shortName: 'Т-Банк',
    badgeColor: 'bg-amber-500/20 text-amber-400 border-amber-500/30',
    description: 'Официальный шлюз Т-Банк Invest API v2',
    tokenPlaceholder: 't.xxxx токен доступа Т-Инвестиций',
    hasAccountId: true,
    accountIdLabel: 'ID счёта (необязательно, если один)',
  },
  finam: {
    id: 'finam',
    name: 'Финам',
    shortName: 'Финам',
    badgeColor: 'bg-emerald-500/20 text-emerald-400 border-emerald-500/30',
    description: 'Шлюз Finam Trade API v1 с автоматическим обновлением JWT',
    tokenPlaceholder: 'Secret Key (tapi_sk_...) или API-токен Финам',
    hasAccountId: true,
    accountIdLabel: 'Номер счёта (например, 123456)',
  },
  alor: {
    id: 'alor',
    name: 'Алор Брокер',
    shortName: 'Алор',
    badgeColor: 'bg-purple-500/20 text-purple-400 border-purple-500/30',
    description: 'Alor Open API v2 (OAuth JWT + Command API)',
    tokenPlaceholder: 'Refresh Token из кабинета Алор',
    hasAccountId: true,
    accountIdLabel: 'Номер портфеля (например, D12345)',
  },
  paper: {
    id: 'paper',
    name: 'Демо-симулятор (MOEX ISS)',
    shortName: 'Демо MOEX',
    badgeColor: 'bg-teal-500/20 text-teal-400 border-teal-500/30',
    description: 'Безопасное тестирование на реальных котировках MOEX без API-ключей',
    tokenPlaceholder: 'Ключи не требуются (режим симулятора)',
    isSimulated: true,
  },
};

export type AntigeilRiskMode = 'low' | 'high';

export interface BotConfig {
  id: string;
  name: string;
  ticker: string;
  broker?: BrokerType; // 'bcs' | 'tinkoff' | 'finam' | 'alor' | 'paper'
  keyId?: string; // ID привязанного именованного ключа (BrokerApiKeyProfile.id)
  brokerAccountId?: string;
  brokerToken?: string;
  botType?: 'antigeil' | 'multik' | 'futures'; // 'antigeil' (default), 'multik' (акции MA/MACD/RSI) или 'futures' (фьючерсы FORTS)
  riskMode?: AntigeilRiskMode; // Режим риска Antigeil: 'low' (по умолчанию) или 'high' (20% старт, C=1.0, до 4 усреднений)
  E: number; // Общий кошелек E (RUB)
  C: number; // Коэффициент мартингейла (0.1 - 1.0)
  P: number; // Процент падения для докупки (0.5 - 5% low / 5 - 20% high)
  Z: number; // Процент тейк-профита (0.2 - 5% low / 5 - 30% high)
  orderType: 'market' | 'limit';
  startAmountM?: number; // Стартовая сумма первого шага M (RUB)
  startLots?: number; // Стартовое количество лотов первой покупки
  refreshToken?: string;
  color?: string;
  notes?: string;
  createdAt: string;
  updatedAt: string;
  autoRestart?: boolean;
  // Специфичные настройки для робота "Multik":
  tradeMode?: 'long' | 'short' | 'both';
  timeframe?: 'M1' | 'M5' | 'M15' | 'M30' | 'H1' | 'H4' | 'D' | 'W';
  maxPositionPercent?: number;
  dailyLossLimit?: number;
  adverseExitPercent?: number; // Порог защитного выхода против тренда (% от цены для Multik; % от ГО / ROE для Futures)
  useTrailingStop?: boolean; // Подтягивание ADVERSE-EXIT за максимальной ценой в сделке (Трейлинг)
  useBreakeven?: boolean; // Защита накопленной прибыли внутри тренда (Breakeven / Тейк-профит)
  breakevenPercent?: number; // Порог закрытия в прибыль по Breakeven (% от цены 0.1–100 для Multik; % от ГО 0.1–1000 для Futures)
  strategies?: string[];
  signalCombineMode?: 'any' | 'all' | 'majority' | 'weighted';
  strategyWeights?: Record<string, number>;
  useMa?: boolean;
  fastPeriod?: number;
  slowPeriod?: number;
  maStrategy?: 'cross' | 'divergence' | 'divergence_v2_price';
  divergencePercent?: number;
  divergenceEntryDistance?: number;
  maHysteresis?: number;
  useMacd?: boolean;
  macdFast?: number;
  macdSlow?: number;
  macdSignal?: number;
  macdHysteresis?: number;
  useMacdHist?: boolean;
  histBarsThreshold?: number;
  useRsi?: boolean;
  rsiPeriod?: number;
  rsiOverbought?: number;
  rsiOversold?: number;
  useBias?: boolean;
  useElliott?: boolean;
  elliottZigzagPct?: number;
  elliottPivotBars?: number;
  elliottClusterTolerancePct?: number;
  elliottRequireConfirmation?: boolean;
  useTema?: boolean;
  temaPeriod?: number;
  temaLongBars?: number;
  temaShortBars?: number;
  temaFlatExitBars?: number;
  // Специфичные настройки для робота "Futures" (FORTS / SPBFUT):
  classCode?: string;
  maxContracts?: number;
  closeBeforeExpirationDays?: number;
  autoCloseOnExpiration?: boolean;
  avoidClearingMinutes?: number;
  allowMinOneContract?: boolean;
  fallbackStepPrice?: number;
  fallbackInitialMargin?: number;
  stepPrice?: number;
  initialMargin?: number;
  expirationDate?: string;
  basicAsset?: string;
}

export interface ElliottClusterZone {
  center_price: number;
  low_price: number;
  high_price: number;
  target_wave?: string | null;
  role?: 'entry' | 'exit' | string | null;
  ratios?: number[];
  distinct_sources_count?: number;
  levels_count?: number;
  total_weight?: number;
  summary?: string;
}

export interface ElliottWavePivotInfo {
  index?: number;
  idx?: number;
  bar_key?: string;
  ts_ms?: number | null;
  time?: string | null;
  price?: number;
  extremum_price?: number;
  orthodox_price?: number;
  close_price?: number;
  kind: 'high' | 'low' | string;
  wave_label?: string | null;
  is_orthodox?: boolean;
  is_truncated?: boolean;
  is_b_overshoot?: boolean;
  macd_val?: number | null;
  macd_hist?: number | null;
}

export interface ElliottStateSnapshot {
  pattern_type?: string | null;
  pattern_direction?: 'up' | 'down' | string | null;
  current_wave?: string | null;
  sub_type?: string | null;
  trend_state?: 'BUY' | 'SELL' | string | null;
  invalidation_price?: number | null;
  extended_wave?: string | null;
  alternation_expected?: string | null;
  in_cluster?: boolean;
  primary_cluster?: ElliottClusterZone | null;
  clusters?: ElliottClusterZone[];
  pivots?: ElliottWavePivotInfo[];
  divergence_detected?: boolean;
  divergence_reason?: string;
  price_action_confirmed?: boolean;
  wave3_max_macd_confirmed?: boolean;
  notes?: string[];
}

export interface LogMessage {
  id: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'action' | 'trade';
  message: string;
  dedupCount?: number;
}

export interface BotState {
  configId: string;
  status: 'stopped' | 'running' | 'paused' | 'take_profit' | 'error' | 'market_closed';
  currentQuantity: number;
  averagePrice: number;
  currentInvested: number;
  lastTradeCapital: number;
  lastTradePrice: number;
  currentPrice: number;
  dropThreshold: number;
  targetTakeProfitPrice: number;
  scale?: number;
  freeCash: number;
  totalEquity: number;
  totalPnlRub: number;
  totalPnlPct: number;
  dailyPnlPct: number;
  tradesCount: number;
  cyclesCompleted: number;
  currentAction: string;
  lastApiError?: string | null;
  wsConnected: boolean;
  wsMode: 'full' | 'price_only';
  lastUpdate: string;
  startedAt?: string;
  botType?: 'antigeil' | 'multik' | 'futures';
  broker?: BrokerType;
  brokerName?: string;
  classCode?: string;
  multikState?: any;
  futuresState?: any;
  logs: LogMessage[];
}

export interface MoexSecurity {
  ticker: string;
  shortName: string;
  fullName: string;
  lotSize: number;
  priceStep: number;
  scale?: number;
  decimals?: number;
  lastPrice: number;
  changePct: number;
  highPrice: number;
  lowPrice: number;
  volume: number;
  boardId?: string;
  classCode?: string;
  isPopular?: boolean;
  sector?: string;
  stepPrice?: number;
  initialMargin?: number;
  expirationDate?: string;
  basicAsset?: string;
  isFutures?: boolean;
}

export interface VerifiedBacktestSummary {
  backtestId: string;
  title: string;
  ticker: string;
  strategy: 'antigeil' | 'multik' | 'futures';
  timeframe: string;
  mode: string;
  startDate: string;
  endDate: string;
  netProfitPct: number;
  maxDrawdownPct: number;
  winRatePct: number;
  totalTrades: number;
  cyclesCompleted?: number;
}

export interface PresetConfig {
  id: string;
  name: string;
  badge: string;
  description: string;
  icon: string;
  explanation: string;
  recommendedWallet: number;
  C: number;
  P: number;
  Z: number;
  orderType: 'market' | 'limit';
  riskLevel: 'low' | 'medium' | 'high';
  tags: string[];
  isCustom?: boolean;
  ticker?: string;
  sourceBotId?: string;
  createdAt?: string;
  userId?: string;
  botType?: 'antigeil' | 'multik' | 'futures';
  riskMode?: AntigeilRiskMode;
  // Multik & Futures configuration properties
  tradeMode?: 'long' | 'short' | 'both';
  timeframe?: 'M1' | 'M5' | 'M15' | 'M30' | 'H1' | 'H4' | 'D' | 'W';
  maxPositionPercent?: number;
  dailyLossLimit?: number;
  adverseExitPercent?: number;
  useTrailingStop?: boolean;
  useBreakeven?: boolean;
  breakevenPercent?: number;
  strategies?: string[];
  signalCombineMode?: 'any' | 'all' | 'majority' | 'weighted';
  strategyWeights?: Record<string, number>;
  useMa?: boolean;
  fastPeriod?: number;
  slowPeriod?: number;
  maStrategy?: 'cross' | 'divergence' | 'divergence_v2_price';
  divergencePercent?: number;
  divergenceEntryDistance?: number;
  maHysteresis?: number;
  useMacd?: boolean;
  macdFast?: number;
  macdSlow?: number;
  macdSignal?: number;
  macdHysteresis?: number;
  useMacdHist?: boolean;
  histBarsThreshold?: number;
  useRsi?: boolean;
  rsiPeriod?: number;
  rsiOverbought?: number;
  rsiOversold?: number;
  useBias?: boolean;
  useElliott?: boolean;
  elliottZigzagPct?: number;
  elliottPivotBars?: number;
  elliottClusterTolerancePct?: number;
  elliottRequireConfirmation?: boolean;
  useTema?: boolean;
  temaPeriod?: number;
  temaLongBars?: number;
  temaShortBars?: number;
  temaFlatExitBars?: number;
  // Futures FORTS properties
  classCode?: string;
  maxContracts?: number;
  closeBeforeExpirationDays?: number;
  autoCloseOnExpiration?: boolean;
  avoidClearingMinutes?: number;
  allowMinOneContract?: boolean;
  fallbackStepPrice?: number;
  fallbackInitialMargin?: number;
  stepPrice?: number;
  initialMargin?: number;
  expirationDate?: string;
  basicAsset?: string;
  // Marketplace fields
  isMarketplace?: boolean;
  marketplaceId?: string;
  priceBonus?: number;
  authorId?: string;
  authorName?: string;
  authorAvatar?: string;
  purchasedFromId?: string;
  pnlPct?: number;
  tradesCount?: number;
  cyclesCompleted?: number;
  purchasesCount?: number;
  sparkline?: number[];
  // Verified historical backtest attachment
  verifiedBacktestId?: string;
  verifiedBacktestSummary?: VerifiedBacktestSummary;
}

export type PresetFavoriteScope = 'marketplace' | 'custom' | 'system';

export interface PresetFavoritesState {
  marketplace: string[];
  custom: string[];
  system: string[];
  counts: {
    marketplace: Record<string, number>;
    system: Record<string, number>;
  };
}

export type MarketplaceSourceBotStatus = 'running' | 'stopped' | 'archived' | 'unknown';

export interface PublicMarketplacePreset {
  id: string;
  name: string;
  icon: string;
  botType: 'antigeil' | 'multik' | 'futures';
  tradeMode: 'long' | 'short' | 'both';
  ticker: string;
  badge: string;
  description: string;
  authorId: string;
  authorName: string;
  authorAvatar?: string;
  priceBonus: number;
  pnlPct: number;
  tradesCount: number;
  cyclesCompleted: number;
  recommendedWallet: number;
  maxPositionPercent: number;
  purchasesCount: number;
  favoritesCount?: number;
  isFavorite?: boolean;
  sparkline: number[];
  sparklineIsEstimated?: boolean;
  sourceBotStatus?: MarketplaceSourceBotStatus;
  lastActivityAt?: string;
  lastTradeAt?: string;
  createdAt: string;
  isPurchased?: boolean;
  isAuthor?: boolean;
  verifiedBacktest?: VerifiedBacktestSummary;
  // Full preset config is ONLY attached when isPurchased === true or isAuthor === true
  fullPreset?: PresetConfig;
}

export interface MarketplaceAuthorStats {
  totalPresets: number;
  activePresets?: number;
  totalPurchases: number;
  bestPnlPct: number;
  avgPnlPct: number;
  botTypes: Array<'antigeil' | 'multik' | 'futures'>;
}

export interface MarketplaceAuthorProfile {
  authorId: string;
  authorName: string;
  authorAvatar?: string;
  memberSince?: string;
  isCurrentUser: boolean;
  stats: MarketplaceAuthorStats;
  presets: PublicMarketplacePreset[];
}

export interface GridProjectionStep {
  step: number;
  label: string;
  price: number;
  dropFromPrevPct: number;
  totalDropPct: number;
  buyLots: number;
  buyQuantity: number;
  buyCost: number;
  totalQuantity: number;
  totalInvested: number;
  averagePrice: number;
  takeProfitPrice: number;
  profitIfHit: number;
  walletUsedPct: number;
  isAffordable: boolean;
}

export interface SimulationResult {
  maxSteps: number;
  maxDropAllowedPct: number;
  initialM: number;
  firstQuantity: number;
  firstCost: number;
  steps: GridProjectionStep[];
  warning?: string;
  isViable: boolean;
}
