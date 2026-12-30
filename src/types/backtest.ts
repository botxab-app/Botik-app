import type { ElliottStateSnapshot } from './bot';

export type BacktestModeId = 'tf_closed' | 'm1_fast' | 'm1_liquidity' | 'ticks_real';
export type BacktestStrategyType = 'antigeil' | 'multik' | 'futures';
export type BacktestTimeframe = 'M1' | 'M5' | 'M10' | 'M15' | 'M30' | 'H1' | 'H4' | 'D' | 'W';

export interface BacktestModeMeta {
  id: BacktestModeId;
  label: string;
  description: string;
  maxRangeDays: number;
  defaultDays: number;
  speedHint: string;
}

export interface FuturesTariffPreset {
  id: string;
  label: string;
  mode: 'percent' | 'per_contract';
  commissionPercent?: number;
  commissionPerContract?: number;
  exchangeFeePerContract?: number;
}

export interface BacktestWarningItem {
  code: string;
  severity: 'info' | 'warn';
  title: string;
  message: string;
}

export interface BacktestCommissionInfo {
  mode: 'percent' | 'per_contract';
  rate: number;
  percent: number;
  per_contract_rub: number;
  exchange_fee_rub: number;
  tariff?: string;
}

export type BacktestJobLane = 'fast' | 'heavy';
export type BacktestJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface BacktestJobSnapshot {
  jobId: string;
  lane: BacktestJobLane;
  status: BacktestJobStatus;
  queuePosition: number | null;
  queuedAhead: number;
  stage: string;
  percent: number;
  enqueuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  waitMs: number | null;
  runId?: string;
  report?: BacktestReport;
  error?: string;
  errorCode?: string;
}

export interface BacktestCapabilities {
  modes: BacktestModeMeta[];
  timeframes: BacktestTimeframe[];
  brokerCommissions: Record<string, number>;
  brokerFuturesCommissions?: Record<string, number>;
  brokerFuturesTariffs?: Record<string, FuturesTariffPreset[]>;
  limits: {
    maxConcurrentGlobal: number;
    maxConcurrentPerUser: number;
    fastSlots?: number;
    heavySlots?: number;
    maxQueuedPerUser?: number;
    fastTimeoutSeconds?: number;
    heavyTimeoutSeconds?: number;
    rateLimitMaxRuns: number;
    rateLimitWindowSeconds: number;
  };
}

export interface BacktestEquityPoint {
  ts_ms: number;
  time: string;
  price: number;
  equity: number;
  cash: number;
  position_qty: number;
  drawdown_rub: number;
  drawdown_pct: number;
}

export interface BacktestCandlePoint {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  fast_ma?: number;
  slow_ma?: number;
  tema?: number;
  macd?: number;
  macd_signal?: number;
  macd_hist?: number;
  rsi?: number;
}

export interface BacktestFillRecord {
  ts_ms: number;
  time: string;
  order_id?: string;
  client_order_id?: string;
  ticker?: string;
  side: 'BUY' | 'SELL';
  order_type?: string;
  quantity: number;
  price: number;
  notional?: number;
  commission: number;
  realized_pnl?: number;
  position_after?: number;
  avg_price_after?: number;
  tradeType?: string;
  step?: number;
  createdAt?: string;
}

export interface BacktestClosedTrade {
  id: number;
  side: 'LONG' | 'SHORT';
  entry_time: string;
  exit_time: string;
  entry_ts_ms: number;
  exit_ts_ms: number;
  duration_minutes: number;
  duration_hours?: number;
  entry_price: number;
  exit_price: number;
  quantity: number;
  steps_used?: number;
  max_step?: number;
  pnl_rub: number;
  pnl_pct: number;
  commission: number;
  entry_reason?: string;
  entry_sources?: string[];
  exit_reason: string;
  exit_sources?: string[];
  is_partial?: boolean;
}

export interface BacktestDatasetMeta {
  ticker: string;
  timeframe: string;
  interval_minutes: number;
  sub_timeframe?: string;
  sub_interval_minutes?: number;
  start_utc: string;
  end_utc: string;
  first_main_candle_time?: string | null;
  last_main_candle_time?: string | null;
  first_sub_candle_time?: string | null;
  last_sub_candle_time?: string | null;
  warmup_m1_count: number;
  m1_count: number;
  warmup_tf_count: number;
  tf_count: number;
  sub_tf_count?: number;
  ticks_count: number;
  real_ticks_count: number;
  synthetic_ticks_count: number;
  ticks_source: string;
  lot_size: number;
  price_step: number;
  price_scale: number;
  class_code?: string;
  is_futures?: boolean;
  step_price?: number;
  initial_margin_buy?: number;
  initial_margin_sell?: number;
  expiration_date?: string | null;
  basic_asset?: string | null;
  cache_hits?: {
    m1_days_hit?: number;
    m1_days_miss?: number;
    main_tf_days_hit?: number;
    main_tf_days_miss?: number;
    sub_tf_days_hit?: number;
    sub_tf_days_miss?: number;
    ticks_days_hit?: number;
    ticks_days_miss?: number;
  };
}

export interface BacktestSummary {
  initial_cash: number;
  final_equity: number;
  net_profit_rub: number;
  net_profit_pct: number;
  realized_pnl_rub: number;
  unrealized_pnl_rub: number;
  total_commission_rub: number;
  max_drawdown_rub: number;
  max_drawdown_pct: number;
  buy_and_hold_pct: number;
  total_trades: number;
  win_trades: number;
  loss_trades: number;
  win_rate_pct: number;
  profit_factor: number | null;
  avg_win_rub: number;
  avg_loss_rub: number;
  total_fills: number;
  open_position_at_end: {
    side: 'long' | 'short';
    quantity: number;
    average_price: number;
    current_price: number;
    unrealized_pnl_rub: number;
    unrealized_pnl_pct: number;
    step?: number;
  } | null;
  // Antigeil specific
  cycles_completed?: number;
  max_step_reached?: number;
  avg_cycle_duration_hours?: number;
  max_cycle_duration_hours?: number;
  max_hold_duration_hours?: number;
  cycles_per_month?: number;
  budget_exhausted_count?: number;
  // Multik specific
  long_trades?: number;
  short_trades?: number;
  long_pnl_rub?: number;
  short_pnl_rub?: number;
  exit_reasons?: Record<string, number>;
  rsi_overbought?: number;
  rsi_oversold?: number;
  use_elliott?: boolean;
  elliott_zigzag_pct?: number;
  elliott_pivot_bars?: number;
  elliott_cluster_tolerance_pct?: number;
  elliott_require_confirmation?: boolean;
  elliott?: ElliottStateSnapshot | null;
  use_tema?: boolean;
  tema_period?: number;
  tema_long_bars?: number;
  tema_short_bars?: number;
  tema_flat_exit_bars?: number;
  // Two-level closed-candle stats
  sub_timeframe?: string;
  sub_tf_descents?: number;
  sub_bars_evaluated?: number;
  // Futures (FORTS) specific
  step_price?: number | null;
  price_step?: number | null;
  initial_margin?: number | null;
  expiration_date?: string | null;
  max_contracts?: number;
  clearing_settlements_count?: number;
  clearing_settled_vm_rub?: number;
  expiration_settled?: boolean;
  expiration_settlement_price?: number;
}

export interface BacktestReport {
  ok: boolean;
  runId?: string;
  strategy: BacktestStrategyType;
  mode: BacktestModeId;
  broker_profile: string;
  commission_rate: number;
  commission_info?: BacktestCommissionInfo;
  warnings?: BacktestWarningItem[];
  elapsed_ms: number;
  data_load_ms?: number;
  simulation_ms?: number;
  dataset: BacktestDatasetMeta;
  summary: BacktestSummary;
  trades: BacktestClosedTrade[];
  fills: BacktestFillRecord[];
  equity_curve: BacktestEquityPoint[];
  candles: BacktestCandlePoint[];
  elliott?: ElliottStateSnapshot | null;
  clearing_events?: Array<{
    ts_ms: number;
    time: string;
    clearing_type: string;
    clearing_key: string;
    settlement_price: number;
    prev_settlement_price: number;
    position_qty: number;
    variation_margin_rub: number;
    cash_after: number;
  }>;
}

export interface BacktestRunRequest {
  botId?: string;
  name?: string;
  strategy: BacktestStrategyType;
  botType?: BacktestStrategyType;
  mode: BacktestModeId;
  ticker: string;
  timeframe: string;
  broker?: string;
  startDate: string;
  endDate: string;
  initialCash?: number;
  commissionPercent?: number;
  commissionMode?: 'percent' | 'per_contract';
  commissionPerContract?: number;
  exchangeFeePerContract?: number;
  commissionTariff?: string;
  spreadSteps?: number;
  respectMoexSchedule?: boolean;
  // Antigeil
  riskMode?: 'low' | 'high';
  E?: number;
  P?: number;
  Z?: number;
  C?: number;
  orderType?: 'market' | 'limit';
  startAmountM?: number;
  startLots?: number;
  // Multik
  tradeMode?: 'long' | 'short' | 'both';
  maxPositionPercent?: number;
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
  adverseExitPercent?: number;
  useTrailingStop?: boolean;
  useBreakeven?: boolean;
  breakevenPercent?: number;
  useBias?: boolean;
  useRsi?: boolean;
  rsiPeriod?: number;
  rsiOverbought?: number;
  rsiOversold?: number;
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
  warmupBars?: number;
  // Futures (FORTS)
  classCode?: string;
  maxContracts?: number | null;
  closeBeforeExpirationDays?: number;
  autoCloseOnExpiration?: boolean;
  avoidClearingMinutes?: number;
  allowMinOneContract?: boolean;
  fallbackStepPrice?: number | null;
  fallbackInitialMargin?: number | null;
  expirationDate?: string;
}

export interface SavedBacktestDisplayParams {
  strategy: BacktestStrategyType;
  mode: BacktestModeId;
  ticker: string;
  classCode?: string;
  tradeMode?: 'long' | 'short' | 'both';
  timeframe: string;
  broker?: string;
  startDate: string;
  endDate: string;
  initialCash?: number;
  commissionPercent?: number;
  spreadSteps?: number;
  respectMoexSchedule?: boolean;
  name?: string;
}

export interface SavedBacktestMeta {
  id: string;
  shareToken: string;
  userId: string;
  authorName: string;
  title: string;
  strategy: BacktestStrategyType;
  mode: BacktestModeId;
  ticker: string;
  timeframe: string;
  startDate: string;
  endDate: string;
  isPublic: boolean;
  includeConfig: boolean;
  params: Partial<BacktestRunRequest> & SavedBacktestDisplayParams;
  summary: BacktestSummary;
  dataset: BacktestDatasetMeta;
  viewsCount: number;
  createdAt: string;
  updatedAt: string;
  isOwner?: boolean;
}

export interface SavedBacktestRecord extends SavedBacktestMeta {
  report: BacktestReport;
}

export interface SaveBacktestRequest {
  runId?: string;
  title?: string;
  params: Partial<BacktestRunRequest>;
  report?: BacktestReport;
  isPublic?: boolean;
  includeConfig?: boolean;
}

export interface UpdateBacktestShareRequest {
  isPublic?: boolean;
  includeConfig?: boolean;
  title?: string;
}

