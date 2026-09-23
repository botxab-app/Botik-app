/**
 * Core type definitions for Botik Martingale Manager
 */

export interface BotConfig {
  id: string;
  name: string;
  ticker: string;
  botType?: 'antigeil' | 'multik'; // 'antigeil' (default) или 'multik' (мультистратегия MA/MACD/RSI)
  E: number; // Общий кошелек E (RUB)
  C: number; // Коэффициент мартингейла (0.1 - 1.0)
  P: number; // Процент падения для докупки (0.1 - 50.0%)
  Z: number; // Процент тейк-профита (0.1 - 100.0%)
  orderType: 'market' | 'limit';
  refreshToken?: string;
  color?: string;
  notes?: string;
  createdAt: string;
  updatedAt: string;
  autoRestart?: boolean;
  // Специфичные настройки для робота "Multik":
  tradeMode?: 'long' | 'short' | 'both';
  timeframe?: 'M1' | 'M5' | 'M15' | 'M30' | 'H1' | 'H4' | 'D';
  maxPositionPercent?: number;
  dailyLossLimit?: number;
  strategies?: string[];
  signalCombineMode?: 'any' | 'all' | 'majority' | 'weighted';
  fastPeriod?: number;
  slowPeriod?: number;
  maStrategy?: 'cross' | 'divergence' | 'divergence_v2_price';
  divergencePercent?: number;
  divergenceEntryDistance?: number;
  useMacd?: boolean;
  macdFast?: number;
  macdSlow?: number;
  macdSignal?: number;
  useMacdHist?: boolean;
  histBarsThreshold?: number;
  useRsi?: boolean;
  rsiPeriod?: number;
  rsiOverbought?: number;
  rsiOversold?: number;
  openTestPosition?: boolean;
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
  botType?: 'antigeil' | 'multik';
  multikState?: any;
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
  isPopular?: boolean;
  sector?: string;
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
