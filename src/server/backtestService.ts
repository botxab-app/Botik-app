import { ChildProcess, spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { userStore, StoredUser } from './userStore';
import {
  BacktestIsolationConfig,
  buildBacktestSpawnCommand,
  buildSystemdUserEnvPatch,
  isSystemdRunAvailable,
  resolveBacktestIsolationConfig,
  shouldUseSystemdUserBus,
} from './backtestIsolation';
import {
  BacktestLane,
  BacktestMetricsSnapshot,
  BacktestMetricsTracker,
  BacktestQueueConfig,
  classifyBacktestLane,
  FairLaneQueue,
  parsePythonProgressLine,
  resolveBacktestQueueConfig,
} from './backtestQueue';
import {
  BacktestCacheKeyResult,
  BacktestResultCache,
  backtestResultCache,
  buildBacktestCacheKey,
  computeEngineVersion,
} from './backtestResultCache';
import { BacktestWorkerPool, BacktestWorkerPoolStats } from './backtestWorkerPool';

export type BacktestStrategy = 'antigeil' | 'multik' | 'futures';
export type BacktestMode = 'tf_closed' | 'm1_fast' | 'm1_liquidity' | 'ticks_real';
export type BacktestTimeframe = 'M1' | 'M5' | 'M10' | 'M15' | 'M30' | 'H1' | 'H4' | 'D' | 'W';
export type BacktestBroker = 'bcs' | 'tinkoff' | 'tbank' | 'finam' | 'alor' | 'paper';

export interface BacktestModeMeta {
  id: BacktestMode;
  label: string;
  description: string;
  maxRangeDays: number;
  defaultDays: number;
  speedHint: string;
}

export const BACKTEST_MODES: Record<BacktestMode, BacktestModeMeta> = {
  tf_closed: {
    id: 'tf_closed',
    label: 'По закрытым свечам ТФ (до 1 года)',
    description:
      'Индикаторы по закрытым свечам выбранного ТФ; Breakeven, Adverse Exit и Тейк проверяются на младшем ТФ при выходе за пороги.',
    maxRangeDays: 365,
    defaultDays: 90,
    speedHint: '0.3–2 сек',
  },
  m1_fast: {
    id: 'm1_fast',
    label: 'По минутным свечам (быстрый)',
    description: 'Восстанавливает внутриминутный путь цены O → L/H → H/L → C. Подходит для длинных интервалов.',
    maxRangeDays: 90,
    defaultDays: 14,
    speedHint: '1–4 сек',
  },
  m1_liquidity: {
    id: 'm1_liquidity',
    label: 'Гибридный M1 + спред и ликвидность',
    description: 'Разворачивает M1 в микро-тики с моделированием спреда, проскальзывания и объёма бара.',
    maxRangeDays: 30,
    defaultDays: 7,
    speedHint: '2–8 сек',
  },
  ticks_real: {
    id: 'ticks_real',
    label: 'Тиковый (реальные сделки биржи)',
    description: 'Сводит лимитные заявки, стопы и тейки по реальным биржевым сделкам AllTrades (MOEX / Алор).',
    maxRangeDays: 7,
    defaultDays: 2,
    speedHint: '3–15 сек',
  },
};

export const SUPPORTED_BACKTEST_TIMEFRAMES: BacktestTimeframe[] = [
  'M1',
  'M5',
  'M10',
  'M15',
  'M30',
  'H1',
  'H4',
  'D',
  'W',
];

export const BROKER_COMMISSION_DEFAULTS: Record<BacktestBroker, number> = {
  bcs: 0.0003,
  tinkoff: 0.0004,
  tbank: 0.0004,
  finam: 0.00035,
  alor: 0.0003,
  paper: 0.0004,
};

export const BROKER_FUTURES_COMMISSION_DEFAULTS: Record<BacktestBroker, number> = {
  bcs: 0.00025,
  tinkoff: 0.0004,
  tbank: 0.0004,
  finam: 0.00025,
  alor: 0.0002,
  paper: 0.0004,
};

export interface FuturesTariffPresetMeta {
  id: string;
  label: string;
  mode: 'percent' | 'per_contract';
  commissionPercent?: number;
  commissionPerContract?: number;
  exchangeFeePerContract?: number;
}

export const BROKER_FUTURES_TARIFFS: Record<BacktestBroker, FuturesTariffPresetMeta[]> = {
  bcs: [
    { id: 'bcs_percent', label: 'БКС Процентный (0.025%)', mode: 'percent', commissionPercent: 0.025, exchangeFeePerContract: 0 },
    { id: 'bcs_per_contract', label: 'БКС За контракт (3 ₽ + сбор 1.5 ₽)', mode: 'per_contract', commissionPerContract: 3.0, exchangeFeePerContract: 1.5 },
  ],
  tinkoff: [
    { id: 'tbank_investor', label: 'Т-Банк Инвестор (0.04%)', mode: 'percent', commissionPercent: 0.04, exchangeFeePerContract: 0 },
    { id: 'tbank_trader', label: 'Т-Банк Трейдер (0.015%)', mode: 'percent', commissionPercent: 0.015, exchangeFeePerContract: 0 },
    { id: 'tbank_premium', label: 'Т-Банк Премиум (0.01%)', mode: 'percent', commissionPercent: 0.01, exchangeFeePerContract: 0 },
  ],
  tbank: [
    { id: 'tbank_investor', label: 'Т-Банк Инвестор (0.04%)', mode: 'percent', commissionPercent: 0.04, exchangeFeePerContract: 0 },
    { id: 'tbank_trader', label: 'Т-Банк Трейдер (0.015%)', mode: 'percent', commissionPercent: 0.015, exchangeFeePerContract: 0 },
    { id: 'tbank_premium', label: 'Т-Банк Премиум (0.01%)', mode: 'percent', commissionPercent: 0.01, exchangeFeePerContract: 0 },
  ],
  finam: [
    { id: 'finam_percent', label: 'Финам Процентный (0.025%)', mode: 'percent', commissionPercent: 0.025, exchangeFeePerContract: 0 },
    { id: 'finam_per_contract', label: 'Финам За контракт (1.77 ₽ + сбор 1.5 ₽)', mode: 'per_contract', commissionPerContract: 1.77, exchangeFeePerContract: 1.5 },
  ],
  alor: [
    { id: 'alor_percent', label: 'Алор Процентный (0.02%)', mode: 'percent', commissionPercent: 0.02, exchangeFeePerContract: 0 },
    { id: 'alor_per_contract', label: 'Алор За контракт (1.5 ₽ + сбор 1.5 ₽)', mode: 'per_contract', commissionPerContract: 1.5, exchangeFeePerContract: 1.5 },
  ],
  paper: [
    { id: 'paper_default', label: 'Симуляция (0.04%)', mode: 'percent', commissionPercent: 0.04, exchangeFeePerContract: 0 },
  ],
};

const TIMEFRAME_ALIASES: Record<string, BacktestTimeframe> = {
  M1: 'M1',
  '1M': 'M1',
  '1': 'M1',
  M5: 'M5',
  '5M': 'M5',
  '5': 'M5',
  M10: 'M10',
  '10M': 'M10',
  '10': 'M10',
  M15: 'M15',
  '15M': 'M15',
  '15': 'M15',
  M30: 'M30',
  '30M': 'M30',
  '30': 'M30',
  H1: 'H1',
  '1H': 'H1',
  '60': 'H1',
  H4: 'H4',
  '4H': 'H4',
  '240': 'H4',
  D: 'D',
  '1D': 'D',
  D1: 'D',
  '1440': 'D',
  W: 'W',
  '1W': 'W',
  W1: 'W',
  '10080': 'W',
};

const ALLOWED_STRATEGIES_LIST = new Set([
  'ma',
  'ma_cross',
  'ma_divergence',
  'ma_divergence_v2_price',
  'macd',
  'macd_hist',
  'rsi',
  'elliott_wave',
  'tema',
]);

function normalizeStrategyToken(raw: unknown): string {
  const s = String(raw).trim().toLowerCase();
  if (s === 'elliott' || s === 'elliottwave') return 'elliott_wave';
  return s;
}

const ALLOWED_COMBINE_MODES = new Set(['any', 'all', 'majority', 'weighted']);
const ALLOWED_MA_STRATEGIES = new Set(['cross', 'divergence', 'divergence_v2_price']);
const ALLOWED_TRADE_MODES = new Set(['long', 'short', 'both']);
const ALLOWED_ORDER_TYPES = new Set(['market', 'limit']);
const FUTURES_CLASS_CODES = new Set(['SPBFUT', 'RFUD', 'FORTS', 'FUT']);

const MAX_STDOUT_BYTES = 24 * 1024 * 1024;
const RATE_LIMIT_WINDOW_MS = 5 * 60_000;
const RATE_LIMIT_MAX_RUNS = 15;

export class BacktestHttpError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, message: string, code = 'BACKTEST_ERROR') {
    super(message);
    this.name = 'BacktestHttpError';
    this.status = status;
    this.code = code;
  }
}

export interface NormalizedBacktestPayload {
  strategy: BacktestStrategy;
  mode: BacktestMode;
  ticker: string;
  class_code: string;
  timeframe: BacktestTimeframe;
  broker: BacktestBroker;
  start_date: string;
  end_date: string;
  warmup_bars: number;
  use_cache: boolean;
  respect_moex_schedule: boolean;
  commission_rate?: number;
  commission_mode?: 'percent' | 'per_contract';
  commission_per_contract?: number;
  exchange_fee_per_contract?: number;
  commission_tariff?: string;
  spread_steps?: number;
  liquidity_factor?: number;
  initial_cash?: number;
  bot_id?: string;
  name?: string;
  // Antigeil parameters
  risk_mode: 'low' | 'high';
  E: number;
  P: number;
  Z: number;
  C: number;
  order_type: 'market' | 'limit';
  startAmountM: number;
  start_lots: number;
  max_start_price_deviation: number;
  start_order_timeout: number;
  // Multik parameters
  trade_mode: 'long' | 'short' | 'both';
  max_position_percent: number;
  strategies?: string[];
  signal_combine_mode: 'any' | 'all' | 'majority' | 'weighted';
  strategy_weights?: Record<string, number>;
  use_ma: boolean;
  fast_period: number;
  slow_period: number;
  ma_strategy: 'cross' | 'divergence' | 'divergence_v2_price';
  divergence_percent: number;
  divergence_entry_distance: number;
  ma_hysteresis: number;
  use_macd: boolean;
  macd_fast: number;
  macd_slow: number;
  macd_signal: number;
  macd_hysteresis: number;
  use_macd_hist: boolean;
  hist_bars_threshold: number;
  adverse_exit_percent: number;
  use_trailing_stop: boolean;
  use_breakeven: boolean;
  breakeven_percent: number;
  use_bias: boolean;
  use_rsi: boolean;
  rsi_period: number;
  rsi_overbought: number;
  rsi_oversold: number;
  use_elliott: boolean;
  elliott_zigzag_pct: number;
  elliott_pivot_bars: number;
  elliott_cluster_tolerance_pct: number;
  elliott_require_confirmation: boolean;
  use_tema: boolean;
  tema_period: number;
  tema_long_bars: number;
  tema_short_bars: number;
  tema_flat_exit_bars: number;
  // Futures (FORTS) parameters
  max_contracts?: number;
  close_before_expiration_days?: number;
  auto_close_on_expiration?: boolean;
  avoid_clearing_minutes?: number;
  allow_min_one_contract?: boolean;
  fallback_step_price?: number;
  fallback_initial_margin?: number;
  expiration_date?: string;
}

export interface RunBacktestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  pythonExecutable?: string;
  skipRateLimit?: boolean;
  bypassResultCache?: boolean;
  bypassSingleFlight?: boolean;
  onProgress?: (stage: string, percent: number) => void;
}

export type BacktestJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export type BacktestJobEventType = 'queued' | 'progress' | 'completed' | 'failed' | 'cancelled';

export interface BacktestJobSnapshot {
  jobId: string;
  lane: BacktestLane;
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
  report?: Record<string, any>;
  error?: string;
  errorCode?: string;
}

export type BacktestJobListener = (
  event: BacktestJobEventType,
  snapshot: BacktestJobSnapshot
) => void;

function pick(obj: Record<string, any>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) {
      return obj[key];
    }
  }
  return undefined;
}

function toFiniteNumber(raw: unknown, fieldName: string): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new BacktestHttpError(400, `Некорректное числовое значение параметра «${fieldName}».`, 'INVALID_NUMBER');
  }
  return num;
}

function toBoundedNumber(
  raw: unknown,
  fieldName: string,
  defaultValue: number,
  min: number,
  max: number,
  inclusiveMin = true
): number {
  const parsed = toFiniteNumber(raw, fieldName);
  if (parsed === undefined) return defaultValue;
  const tooSmall = inclusiveMin ? parsed < min : parsed <= min;
  if (tooSmall || parsed > max) {
    throw new BacktestHttpError(
      400,
      `Параметр «${fieldName}» должен быть в диапазоне ${inclusiveMin ? '[' : '('}${min}; ${max}].`,
      'OUT_OF_RANGE'
    );
  }
  return parsed;
}

function toBoundedInt(
  raw: unknown,
  fieldName: string,
  defaultValue: number,
  min: number,
  max: number
): number {
  const num = toBoundedNumber(raw, fieldName, defaultValue, min, max, true);
  return Math.round(num);
}

function toBoolean(raw: unknown, defaultValue: boolean): boolean {
  if (raw === undefined || raw === null) return defaultValue;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  const s = String(raw).trim().toLowerCase();
  if (['true', '1', 'yes', 'on', 'да'].includes(s)) return true;
  if (['false', '0', 'no', 'off', 'нет'].includes(s)) return false;
  return defaultValue;
}

function formatMskDate(date: Date): string {
  // MSK = UTC+3 (Moscow has no DST)
  const mskMs = date.getTime() + 3 * 3600 * 1000;
  const d = new Date(mskMs);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function parseDateInputToUtcMs(raw: string, fieldName: string): { normalizedDateStr: string; utcMs: number } {
  const s = raw.trim();
  const ymdMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (ymdMatch) {
    const y = Number(ymdMatch[1]);
    const m = Number(ymdMatch[2]);
    const d = Number(ymdMatch[3]);
    const dt = new Date(Date.UTC(y, m - 1, d, 0, 0, 0));
    if (
      Number.isNaN(dt.getTime()) ||
      dt.getUTCFullYear() !== y ||
      dt.getUTCMonth() !== m - 1 ||
      dt.getUTCDate() !== d
    ) {
      throw new BacktestHttpError(400, `Некорректная дата в параметре «${fieldName}».`, 'INVALID_DATE');
    }
    return { normalizedDateStr: s, utcMs: dt.getTime() };
  }
  const parsed = Date.parse(s);
  if (Number.isNaN(parsed)) {
    throw new BacktestHttpError(400, `Некорректный формат даты в параметре «${fieldName}».`, 'INVALID_DATE');
  }
  return { normalizedDateStr: s, utcMs: parsed };
}

function sanitizeBotConfigForMerge(rawBot: any): Record<string, any> {
  if (!rawBot || typeof rawBot !== 'object') return {};
  const clone: Record<string, any> = { ...rawBot };
  // Never propagate live credentials or private keys into backtest configuration
  delete clone.brokerToken;
  delete clone.refreshToken;
  delete clone.token;
  delete clone.keyId;
  delete clone.accountId;
  delete clone.brokerAccountId;
  delete clone.state;
  return clone;
}

function resolveOwnedBotConfig(callerUser: StoredUser, rawBotId: unknown): Record<string, any> | null {
  if (rawBotId === undefined || rawBotId === null || String(rawBotId).trim() === '') {
    return null;
  }
  const botId = String(rawBotId).trim();
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(botId)) {
    throw new BacktestHttpError(400, 'Некорректный идентификатор робота.', 'INVALID_BOT_ID');
  }

  const ownBot = Array.isArray(callerUser.bots)
    ? callerUser.bots.find((b: any) => b && b.id === botId)
    : undefined;

  if (ownBot) {
    return sanitizeBotConfigForMerge(ownBot);
  }

  if (callerUser.role === 'admin') {
    const allUsers = userStore.getUsers();
    for (const u of allUsers) {
      const found = Array.isArray(u.bots) ? u.bots.find((b: any) => b && b.id === botId) : undefined;
      if (found) {
        return sanitizeBotConfigForMerge(found);
      }
    }
    throw new BacktestHttpError(404, 'Указанный робот не найден.', 'BOT_NOT_FOUND');
  }

  throw new BacktestHttpError(
    403,
    'Доступ запрещён: можно запускать тестирование только по своим роботам.',
    'FORBIDDEN_BOT_ACCESS'
  );
}

export function validateAndNormalizeBacktestRequest(
  rawBody: unknown,
  callerUser: StoredUser
): NormalizedBacktestPayload {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new BacktestHttpError(400, 'Тело запроса должно быть JSON-объектом.', 'INVALID_BODY');
  }

  const body = rawBody as Record<string, unknown>;
  const rawBotId = pick(body, 'botId', 'bot_id');
  const baseBotCfg = resolveOwnedBotConfig(callerUser, rawBotId);

  // Saved bot defaults + explicit request overrides
  const sanitizedBase = baseBotCfg ? { ...baseBotCfg } : {};
  const clearKeysIfExplicitEmpty = (aliases: string[]) => {
    const hasExplicitClear = aliases.some(
      (k) => Object.prototype.hasOwnProperty.call(body, k) && (body[k] === null || body[k] === '')
    );
    if (hasExplicitClear) {
      for (const k of aliases) {
        delete sanitizedBase[k];
      }
    }
  };
  clearKeysIfExplicitEmpty(['maxContracts', 'max_contracts']);
  clearKeysIfExplicitEmpty(['fallbackStepPrice', 'fallback_step_price', 'stepPrice', 'step_price']);
  clearKeysIfExplicitEmpty([
    'fallbackInitialMargin',
    'fallback_initial_margin',
    'initialMargin',
    'initial_margin',
  ]);

  const merged: Record<string, any> = {
    ...sanitizedBase,
    ...body,
  };

  // 1. Strategy ('antigeil' | 'multik' | 'futures')
  const rawClassCodePre = pick(merged, 'classCode', 'class_code');
  const preClassCode = rawClassCodePre !== undefined ? String(rawClassCodePre).trim().toUpperCase() : '';
  const rawStrategy = pick(merged, 'strategy', 'botType', 'bot_type');
  let strategy: BacktestStrategy;
  if (rawStrategy === undefined || String(rawStrategy).trim() === '') {
    if (FUTURES_CLASS_CODES.has(preClassCode)) {
      strategy = 'futures';
    } else if (
      merged.strategies !== undefined ||
      merged.fastPeriod !== undefined ||
      merged.fast_period !== undefined ||
      merged.useElliott !== undefined ||
      merged.use_elliott !== undefined ||
      merged.useTema !== undefined ||
      merged.use_tema !== undefined
    ) {
      strategy = 'multik';
    } else {
      strategy = 'antigeil';
    }
  } else {
    const s = String(rawStrategy).trim().toLowerCase();
    if (['futures', 'forts', 'spbfut', 'futures_bot', 'rfud'].includes(s)) {
      strategy = 'futures';
    } else if (['multik', 'ma', 'ma_bot', 'indicators'].includes(s)) {
      strategy = 'multik';
    } else if (['antigeil', 'martingale', 'long', 'longbot'].includes(s)) {
      strategy = 'antigeil';
    } else {
      throw new BacktestHttpError(
        400,
        'Неподдерживаемая стратегия. Допустимы: antigeil, multik, futures.',
        'INVALID_STRATEGY'
      );
    }
  }

  // 2. Mode ('tf_closed' | 'm1_fast' | 'm1_liquidity' | 'ticks_real')
  const rawMode = pick(merged, 'mode', 'backtestMode', 'backtest_mode');
  let mode: BacktestMode = 'm1_fast';
  if (rawMode !== undefined && String(rawMode).trim() !== '') {
    const m = String(rawMode).trim().toLowerCase();
    if (m === 'tf_closed' || m === 'm1_fast' || m === 'm1_liquidity' || m === 'ticks_real') {
      mode = m;
    } else if (['simplified', 'closed_candles', 'tf_fast', 'candles_tf'].includes(m)) {
      mode = 'tf_closed';
    } else if (['fast', 'm1', 'candles'].includes(m)) {
      mode = 'm1_fast';
    } else if (['liquidity', 'hybrid', 'micro_ticks'].includes(m)) {
      mode = 'm1_liquidity';
    } else if (['ticks', 'real_ticks', 'alltrades'].includes(m)) {
      mode = 'ticks_real';
    } else {
      throw new BacktestHttpError(
        400,
        'Неподдерживаемый режим симуляции. Допустимы: tf_closed, m1_fast, m1_liquidity, ticks_real.',
        'INVALID_MODE'
      );
    }
  }

  // 3. Ticker & ClassCode
  const rawTicker = pick(merged, 'ticker');
  const ticker = (rawTicker !== undefined ? String(rawTicker) : 'SBER').trim().toUpperCase();
  if (!/^[A-Z0-9._-]{1,20}$/.test(ticker)) {
    throw new BacktestHttpError(400, 'Некорректный тикер инструмента.', 'INVALID_TICKER');
  }

  const rawClassCode = pick(merged, 'classCode', 'class_code');
  let classCode = (
    rawClassCode !== undefined && String(rawClassCode).trim() !== ''
      ? String(rawClassCode)
      : strategy === 'futures'
        ? 'SPBFUT'
        : 'TQBR'
  ).trim().toUpperCase();
  if (strategy === 'futures' && !FUTURES_CLASS_CODES.has(classCode)) {
    classCode = 'SPBFUT';
  }
  if (!/^[A-Z0-9]{2,12}$/.test(classCode)) {
    throw new BacktestHttpError(400, 'Некорректный код режима торгов (classCode).', 'INVALID_CLASS_CODE');
  }

  // 4. Timeframe (Antigeil в режиме tf_closed всегда идёт по лёгкому H1 OHLC без младшего ТФ)
  const rawTf = pick(merged, 'timeframe', 'candleTimeframe', 'candle_timeframe');
  const tfKey = (
    strategy === 'antigeil' && mode === 'tf_closed'
      ? 'H1'
      : rawTf !== undefined
        ? String(rawTf)
        : 'M5'
  ).trim().toUpperCase();
  const timeframe = TIMEFRAME_ALIASES[tfKey];
  if (!timeframe) {
    throw new BacktestHttpError(
      400,
      `Неподдерживаемый таймфрейм «${tfKey}». Допустимы: ${SUPPORTED_BACKTEST_TIMEFRAMES.join(', ')}.`,
      'INVALID_TIMEFRAME'
    );
  }

  // 5. Broker profile
  const rawBroker = pick(merged, 'broker', 'brokerProfile');
  let brokerRaw = (rawBroker !== undefined ? String(rawBroker) : 'bcs').trim().toLowerCase();
  if (brokerRaw === 'backtest') brokerRaw = 'bcs';
  if (!['bcs', 'tinkoff', 'tbank', 'finam', 'alor', 'paper'].includes(brokerRaw)) {
    throw new BacktestHttpError(400, 'Неподдерживаемый профиль брокера.', 'INVALID_BROKER');
  }
  const broker = brokerRaw as BacktestBroker;

  // 6. Date range & limits per mode
  const modeMeta = BACKTEST_MODES[mode];
  const now = new Date();
  const rawEnd = pick(merged, 'endDate', 'end_date', 'to');
  const rawStart = pick(merged, 'startDate', 'start_date', 'from');

  const endStr = rawEnd !== undefined && String(rawEnd).trim() !== ''
    ? String(rawEnd).trim()
    : formatMskDate(now);
  const parsedEnd = parseDateInputToUtcMs(endStr, 'endDate');

  let startStr: string;
  if (rawStart !== undefined && String(rawStart).trim() !== '') {
    startStr = String(rawStart).trim();
  } else {
    const defaultSpanDays =
      strategy === 'antigeil' && mode === 'tf_closed' ? 365 : modeMeta.defaultDays;
    const defaultStart = new Date(parsedEnd.utcMs - defaultSpanDays * 86400 * 1000);
    startStr = formatMskDate(defaultStart);
  }
  const parsedStart = parseDateInputToUtcMs(startStr, 'startDate');

  const minAllowedMs = Date.parse('2010-01-01T00:00:00Z');
  const maxAllowedMs = now.getTime() + 2 * 86400 * 1000;
  if (parsedStart.utcMs < minAllowedMs || parsedEnd.utcMs > maxAllowedMs) {
    throw new BacktestHttpError(
      400,
      'Указанный период выходит за допустимые исторические границы.',
      'DATE_OUT_OF_BOUNDS'
    );
  }
  if (parsedStart.utcMs > parsedEnd.utcMs) {
    throw new BacktestHttpError(
      400,
      'Дата начала бэктеста не может быть позже даты окончания.',
      'INVALID_DATE_RANGE'
    );
  }

  const effectiveMaxRangeDays =
    mode === 'tf_closed' && timeframe === 'W' ? 2920 : modeMeta.maxRangeDays;
  const spanDays = (parsedEnd.utcMs - parsedStart.utcMs) / 86400_000;
  if (spanDays > effectiveMaxRangeDays) {
    throw new BacktestHttpError(
      400,
      `Для режима «${modeMeta.label}»${timeframe === 'W' && mode === 'tf_closed' ? ' (таймфрейм W)' : ''} максимальный период составляет ${effectiveMaxRangeDays} дн. (выбрано ${Math.ceil(spanDays)} дн.).`,
      'RANGE_LIMIT_EXCEEDED'
    );
  }

  // 7. Numeric & strategy parameters
  const walletE = toBoundedNumber(pick(merged, 'E', 'wallet', 'budget'), 'E', 50000, 100, 1_000_000_000, true);
  const rawInitialCash = pick(merged, 'initialCash', 'initial_cash', 'initialCapital');
  const initialCash = rawInitialCash !== undefined && rawInitialCash !== ''
    ? toBoundedNumber(rawInitialCash, 'initialCash', walletE, 100, 1_000_000_000, true)
    : undefined;

  const rawCommRate = pick(merged, 'commissionRate', 'commission_rate');
  const rawCommPct = pick(merged, 'commissionPercent', 'commission_percent');
  let commissionRate: number | undefined;
  if (rawCommRate !== undefined && rawCommRate !== '') {
    commissionRate = toBoundedNumber(rawCommRate, 'commissionRate', 0.0004, 0, 0.05, true);
  } else if (rawCommPct !== undefined && rawCommPct !== '') {
    const pct = toBoundedNumber(rawCommPct, 'commissionPercent', 0.04, 0, 5, true);
    commissionRate = pct / 100.0;
  }

  const rawCommMode = String(pick(merged, 'commissionMode', 'commission_mode') ?? 'percent').trim().toLowerCase();
  const commissionMode: 'percent' | 'per_contract' | undefined =
    strategy === 'futures' && rawCommMode === 'per_contract' ? 'per_contract' : strategy === 'futures' ? 'percent' : undefined;

  const rawPerContract = pick(merged, 'commissionPerContract', 'commission_per_contract');
  const commissionPerContract =
    strategy === 'futures' && rawPerContract !== undefined && rawPerContract !== ''
      ? toBoundedNumber(rawPerContract, 'commissionPerContract', 0, 0, 10_000, true)
      : undefined;

  const rawExchangeFee = pick(merged, 'exchangeFeePerContract', 'exchange_fee_per_contract');
  const exchangeFeePerContract =
    strategy === 'futures' && rawExchangeFee !== undefined && rawExchangeFee !== ''
      ? toBoundedNumber(rawExchangeFee, 'exchangeFeePerContract', 0, 0, 10_000, true)
      : undefined;

  const rawTariff = pick(merged, 'commissionTariff', 'commission_tariff');
  const commissionTariff =
    strategy === 'futures' && typeof rawTariff === 'string' && rawTariff.trim() !== ''
      ? rawTariff.trim().slice(0, 48)
      : undefined;

  const rawSpread = pick(merged, 'spreadSteps', 'spread_steps');
  const spreadSteps = rawSpread !== undefined && rawSpread !== ''
    ? toBoundedInt(rawSpread, 'spreadSteps', 1, 0, 50)
    : undefined;

  const rawLiq = pick(merged, 'liquidityFactor', 'liquidity_factor');
  const liquidityFactor = rawLiq !== undefined && rawLiq !== ''
    ? toBoundedNumber(rawLiq, 'liquidityFactor', 0.25, 0, 10, false)
    : undefined;

  const rawOrderType = String(pick(merged, 'orderType', 'order_type') ?? 'market').trim().toLowerCase();
  if (!ALLOWED_ORDER_TYPES.has(rawOrderType)) {
    throw new BacktestHttpError(400, 'Некорректный тип заявки (допустимы market, limit).', 'INVALID_ORDER_TYPE');
  }

  const rawTradeMode = String(
    pick(merged, 'tradeMode', 'trade_mode') ?? (strategy === 'futures' ? 'both' : 'long')
  ).trim().toLowerCase();
  if (!ALLOWED_TRADE_MODES.has(rawTradeMode)) {
    throw new BacktestHttpError(400, 'Некорректное направление торговли (допустимы long, short, both).', 'INVALID_TRADE_MODE');
  }

  const rawCombineMode = String(pick(merged, 'signalCombineMode', 'signal_combine_mode') ?? 'any').trim().toLowerCase();
  if (!ALLOWED_COMBINE_MODES.has(rawCombineMode)) {
    throw new BacktestHttpError(400, 'Некорректный режим объединения сигналов.', 'INVALID_COMBINE_MODE');
  }

  const rawMaStrategy = String(pick(merged, 'maStrategy', 'ma_strategy') ?? 'cross').trim().toLowerCase();
  if (!ALLOWED_MA_STRATEGIES.has(rawMaStrategy)) {
    throw new BacktestHttpError(400, 'Некорректный режим стратегии MA.', 'INVALID_MA_STRATEGY');
  }

  let strategies: string[] | undefined;
  if (Array.isArray(merged.strategies)) {
    strategies = merged.strategies
      .map((item) => normalizeStrategyToken(item))
      .filter((s) => ALLOWED_STRATEGIES_LIST.has(s))
      .slice(0, 10);
  }

  let strategyWeights: Record<string, number> | undefined;
  const rawWeights = pick(merged, 'strategyWeights', 'strategy_weights');
  if (rawWeights && typeof rawWeights === 'object' && !Array.isArray(rawWeights)) {
    const cleanWeights: Record<string, number> = {};
    for (const [k, v] of Object.entries(rawWeights as Record<string, unknown>)) {
      const cleanKey = normalizeStrategyToken(k);
      if (ALLOWED_STRATEGIES_LIST.has(cleanKey)) {
        cleanWeights[cleanKey] = toBoundedNumber(v, `strategyWeights.${cleanKey}`, 1, 0, 100, true);
      }
    }
    if (Object.keys(cleanWeights).length > 0) {
      strategyWeights = cleanWeights;
    }
  }

  const hasElliottInStrategies = Boolean(strategies?.includes('elliott_wave'));
  const rawUseElliott = pick(merged, 'useElliott', 'use_elliott');
  const useElliott = rawUseElliott !== undefined ? toBoolean(rawUseElliott, false) || hasElliottInStrategies : hasElliottInStrategies;

  const hasTemaInStrategies = Boolean(strategies?.includes('tema'));
  const rawUseTema = pick(merged, 'useTema', 'use_tema');
  const useTema = rawUseTema !== undefined ? toBoolean(rawUseTema, false) || hasTemaInStrategies : hasTemaInStrategies;

  const rawUseMa = pick(merged, 'useMa', 'use_ma');
  const useMa = rawUseMa !== undefined
    ? toBoolean(rawUseMa, true)
    : strategies && strategies.length > 0
      ? strategies.some((s) => s.startsWith('ma_'))
      : true;

  const cleanName = typeof merged.name === 'string'
    ? merged.name.trim().slice(0, 80)
    : undefined;

  return {
    strategy,
    mode,
    ticker,
    class_code: classCode,
    timeframe,
    broker,
    start_date: parsedStart.normalizedDateStr,
    end_date: parsedEnd.normalizedDateStr,
    warmup_bars:
      strategy === 'antigeil'
        ? toBoundedInt(pick(merged, 'warmupBars', 'warmup_bars'), 'warmupBars', 0, 0, 1200)
        : toBoundedInt(pick(merged, 'warmupBars', 'warmup_bars'), 'warmupBars', 600, 20, 1200),
    use_cache: toBoolean(pick(merged, 'useCache', 'use_cache'), true),
    respect_moex_schedule: toBoolean(pick(merged, 'respectMoexSchedule', 'respect_moex_schedule'), true),
    ...(commissionRate !== undefined ? { commission_rate: commissionRate } : {}),
    ...(commissionMode !== undefined ? { commission_mode: commissionMode } : {}),
    ...(commissionPerContract !== undefined ? { commission_per_contract: commissionPerContract } : {}),
    ...(exchangeFeePerContract !== undefined ? { exchange_fee_per_contract: exchangeFeePerContract } : {}),
    ...(commissionTariff !== undefined ? { commission_tariff: commissionTariff } : {}),
    ...(spreadSteps !== undefined ? { spread_steps: spreadSteps } : {}),
    ...(liquidityFactor !== undefined ? { liquidity_factor: liquidityFactor } : {}),
    ...(initialCash !== undefined ? { initial_cash: initialCash } : {}),
    ...(rawBotId ? { bot_id: String(rawBotId).trim() } : {}),
    ...(cleanName ? { name: cleanName } : {}),
    // Antigeil
    ...(() => {
      const rawRiskMode = String(pick(merged, 'riskMode', 'risk_mode') ?? 'low').trim().toLowerCase();
      const risk_mode: 'low' | 'high' = rawRiskMode === 'high' ? 'high' : 'low';
      const parsedP = toBoundedNumber(
        pick(merged, 'P', 'drop', 'dropPercent'),
        'P',
        risk_mode === 'high' ? 5.0 : 1.0,
        0,
        99,
        false
      );
      const parsedZ = toBoundedNumber(
        pick(merged, 'Z', 'tp', 'takeProfit', 'tpPercent'),
        'Z',
        risk_mode === 'high' ? 5.0 : 0.8,
        0,
        500,
        false
      );
      const parsedC = toBoundedNumber(pick(merged, 'C', 'multiplier'), 'C', 0.8, 0.01, 10, true);
      return {
        risk_mode,
        E: walletE,
        P: strategy === 'antigeil' && risk_mode === 'high' ? Math.min(20, Math.max(5, parsedP)) : parsedP,
        Z: strategy === 'antigeil' && risk_mode === 'high' ? Math.min(30, Math.max(5, parsedZ)) : parsedZ,
        C: strategy === 'antigeil' && risk_mode === 'high' ? 1.0 : parsedC,
      };
    })(),
    order_type: rawOrderType as 'market' | 'limit',
    startAmountM: toBoundedNumber(pick(merged, 'startAmountM', 'startAmount', 'start_amount'), 'startAmountM', 0, 0, 1_000_000_000, true),
    start_lots: toBoundedInt(pick(merged, 'startLots', 'start_lots'), 'startLots', 0, 0, 1_000_000),
    max_start_price_deviation: toBoundedNumber(
      pick(merged, 'maxStartPriceDeviation', 'max_start_price_deviation'),
      'maxStartPriceDeviation',
      0.005,
      0,
      0.5,
      true
    ),
    start_order_timeout: toBoundedNumber(
      pick(merged, 'startOrderTimeout', 'start_order_timeout'),
      'startOrderTimeout',
      30,
      1,
      3600,
      true
    ),
    // Multik
    trade_mode: rawTradeMode as 'long' | 'short' | 'both',
    max_position_percent: toBoundedNumber(
      pick(merged, 'maxPositionPercent', 'max_position_percent'),
      'maxPositionPercent',
      50,
      0,
      100,
      false
    ),
    ...(strategies && strategies.length > 0 ? { strategies } : {}),
    signal_combine_mode: rawCombineMode as 'any' | 'all' | 'majority' | 'weighted',
    ...(strategyWeights ? { strategy_weights: strategyWeights } : {}),
    use_ma: useMa,
    fast_period: toBoundedInt(pick(merged, 'fastPeriod', 'fast_period'), 'fastPeriod', 9, 1, 200),
    slow_period: toBoundedInt(pick(merged, 'slowPeriod', 'slow_period'), 'slowPeriod', 21, 2, 500),
    ma_strategy: rawMaStrategy as 'cross' | 'divergence' | 'divergence_v2_price',
    divergence_percent: toBoundedNumber(
      pick(merged, 'divergencePercent', 'divergence_percent'),
      'divergencePercent',
      0.5,
      0.01,
      50,
      true
    ),
    divergence_entry_distance: toBoundedNumber(
      pick(merged, 'divergenceEntryDistance', 'divergence_entry_distance'),
      'divergenceEntryDistance',
      0.01,
      0,
      50,
      true
    ),
    ma_hysteresis: toBoundedNumber(
      pick(merged, 'maHysteresis', 'ma_hysteresis'),
      'maHysteresis',
      0,
      0,
      100000,
      true
    ),
    use_macd: toBoolean(pick(merged, 'useMacd', 'use_macd'), false),
    macd_fast: toBoundedInt(pick(merged, 'macdFast', 'macd_fast'), 'macdFast', 12, 1, 100),
    macd_slow: toBoundedInt(pick(merged, 'macdSlow', 'macd_slow'), 'macdSlow', 26, 2, 200),
    macd_signal: toBoundedInt(pick(merged, 'macdSignal', 'macd_signal'), 'macdSignal', 9, 1, 100),
    macd_hysteresis: toBoundedNumber(
      pick(merged, 'macdHysteresis', 'macd_hysteresis'),
      'macdHysteresis',
      0,
      0,
      100000,
      true
    ),
    use_macd_hist: toBoolean(pick(merged, 'useMacdHist', 'use_macd_hist'), false),
    hist_bars_threshold: toBoundedInt(
      pick(merged, 'histBarsThreshold', 'hist_bars_threshold'),
      'histBarsThreshold',
      3,
      1,
      50
    ),
    adverse_exit_percent: toBoundedNumber(
      pick(merged, 'adverseExitPercent', 'adverse_exit_percent'),
      'adverseExitPercent',
      0.7,
      0.05,
      strategy === 'futures' ? 1000 : 50,
      true
    ),
    use_trailing_stop: toBoolean(pick(merged, 'useTrailingStop', 'use_trailing_stop'), false),
    use_breakeven: toBoolean(pick(merged, 'useBreakeven', 'use_breakeven'), false),
    breakeven_percent: toBoundedNumber(
      pick(merged, 'breakevenPercent', 'breakeven_percent'),
      'breakevenPercent',
      1.5,
      0.05,
      strategy === 'futures' ? 1000 : 100,
      true
    ),
    use_bias: toBoolean(pick(merged, 'useBias', 'use_bias'), false),
    use_rsi: toBoolean(pick(merged, 'useRsi', 'use_rsi'), false),
    rsi_period: toBoundedInt(pick(merged, 'rsiPeriod', 'rsi_period'), 'rsiPeriod', 14, 2, 100),
    rsi_overbought: toBoundedNumber(
      pick(merged, 'rsiOverbought', 'rsi_overbought'),
      'rsiOverbought',
      70,
      50,
      99,
      true
    ),
    rsi_oversold: toBoundedNumber(
      pick(merged, 'rsiOversold', 'rsi_oversold'),
      'rsiOversold',
      30,
      1,
      50,
      true
    ),
    use_elliott: useElliott,
    elliott_zigzag_pct: toBoundedNumber(
      pick(merged, 'elliottZigzagPct', 'elliott_zigzag_pct'),
      'elliottZigzagPct',
      0.8,
      0.05,
      20,
      true
    ),
    elliott_pivot_bars: toBoundedInt(
      pick(merged, 'elliottPivotBars', 'elliott_pivot_bars'),
      'elliottPivotBars',
      3,
      1,
      20
    ),
    elliott_cluster_tolerance_pct: toBoundedNumber(
      pick(merged, 'elliottClusterTolerancePct', 'elliott_cluster_tolerance_pct'),
      'elliottClusterTolerancePct',
      0.45,
      0.05,
      10,
      true
    ),
    elliott_require_confirmation: toBoolean(
      pick(merged, 'elliottRequireConfirmation', 'elliott_require_confirmation'),
      true
    ),
    use_tema: useTema,
    tema_period: toBoundedInt(pick(merged, 'temaPeriod', 'tema_period'), 'temaPeriod', 9, 1, 50),
    tema_long_bars: toBoundedInt(pick(merged, 'temaLongBars', 'tema_long_bars'), 'temaLongBars', 3, 1, 10),
    tema_short_bars: toBoundedInt(pick(merged, 'temaShortBars', 'tema_short_bars'), 'temaShortBars', 1, 1, 10),
    tema_flat_exit_bars: toBoundedInt(
      pick(merged, 'temaFlatExitBars', 'tema_flat_exit_bars'),
      'temaFlatExitBars',
      0,
      0,
      10
    ),
    ...(strategy === 'futures'
      ? (() => {
          const out: Record<string, any> = {
            close_before_expiration_days: toBoundedInt(
              pick(merged, 'closeBeforeExpirationDays', 'close_before_expiration_days'),
              'closeBeforeExpirationDays',
              1,
              0,
              90
            ),
            auto_close_on_expiration: toBoolean(
              pick(merged, 'autoCloseOnExpiration', 'auto_close_on_expiration'),
              true
            ),
            allow_min_one_contract: toBoolean(
              pick(merged, 'allowMinOneContract', 'allow_min_one_contract'),
              false
            ),
            avoid_clearing_minutes: toBoundedInt(
              pick(merged, 'avoidClearingMinutes', 'avoid_clearing_minutes'),
              'avoidClearingMinutes',
              2,
              0,
              15
            ),
          };
          const rawMaxC = pick(merged, 'maxContracts', 'max_contracts');
          if (rawMaxC !== undefined && rawMaxC !== null && rawMaxC !== '') {
            out.max_contracts = toBoundedInt(rawMaxC, 'maxContracts', 1, 1, 100_000);
          }
          const rawFbStep = pick(merged, 'fallbackStepPrice', 'fallback_step_price', 'stepPrice', 'step_price');
          if (rawFbStep !== undefined && rawFbStep !== null && rawFbStep !== '') {
            out.fallback_step_price = toBoundedNumber(rawFbStep, 'fallbackStepPrice', 1, 0, 1_000_000, false);
          }
          const rawFbIm = pick(
            merged,
            'fallbackInitialMargin',
            'fallback_initial_margin',
            'initialMargin',
            'initial_margin'
          );
          if (rawFbIm !== undefined && rawFbIm !== null && rawFbIm !== '') {
            out.fallback_initial_margin = toBoundedNumber(rawFbIm, 'fallbackInitialMargin', 1000, 0, 100_000_000, false);
          }
          const rawExpDate = pick(merged, 'expirationDate', 'expiration_date');
          if (rawExpDate !== undefined && String(rawExpDate).trim() !== '') {
            out.expiration_date = parseDateInputToUtcMs(String(rawExpDate).trim(), 'expirationDate').normalizedDateStr;
          }
          return out;
        })()
      : {}),
  };
}

function buildSafePythonEnv(
  isolationCfg: BacktestIsolationConfig,
  timeoutMs: number,
  includeCpuRlimit = true
): Record<string, string> {
  const safeEnvKeys = [
    'PATH',
    'HOME',
    'USER',
    'LANG',
    'LC_ALL',
    'TZ',
    'TERM',
    'SYSTEMROOT',
    'TEMP',
    'TMP',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'GRPC_DEFAULT_SSL_ROOTS_FILE_PATH',
    'SSL_CERT_FILE',
    'REQUESTS_CA_BUNDLE',
    'DATABASE_URL',
    'DATABASE_SSL',
    'PGHOST',
    'PGPORT',
    'PGDATABASE',
    'PGUSER',
    'PGPASSWORD',
  ];
  const rootDir = process.cwd();
  const pythonPaths = [rootDir, path.join(rootDir, 'trading_bot')];
  if (process.env.PYTHONPATH) {
    pythonPaths.push(process.env.PYTHONPATH);
  }
  const defaultCaBundle = '/etc/ssl/certs/ca-certificates.crt';
  const rlimitCpuSec =
    isolationCfg.rlimitCpuSec ?? Math.max(20, Math.ceil(timeoutMs / 1000) + 15);
  const childEnv: Record<string, string> = {
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8',
    MALLOC_ARENA_MAX: process.env.MALLOC_ARENA_MAX || '2',
    PYTHONPATH: pythonPaths.join(path.delimiter),
    BACKTEST_PARENT_PID: String(process.pid),
    BACKTEST_OOM_SCORE_ADJ: isolationCfg.oomScoreAdj,
    ...(includeCpuRlimit ? { BACKTEST_RLIMIT_CPU_SEC: String(rlimitCpuSec) } : {}),
    ...(isolationCfg.cpuAffinity ? { BACKTEST_CPU_AFFINITY: isolationCfg.cpuAffinity } : {}),
    ...(isolationCfg.rlimitAsMb !== undefined
      ? { BACKTEST_RLIMIT_AS_MB: String(isolationCfg.rlimitAsMb) }
      : {}),
    ...(fs.existsSync(defaultCaBundle) ? { REQUESTS_CA_BUNDLE: defaultCaBundle } : {}),
  };

  for (const key of safeEnvKeys) {
    if (process.env[key]) {
      childEnv[key] = process.env[key]!;
    }
  }

  if (process.platform === 'linux' && shouldUseSystemdUserBus(isolationCfg)) {
    Object.assign(childEnv, buildSystemdUserEnvPatch(childEnv));
  }

  return childEnv;
}

const RECENT_RUN_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MAX_CACHED_RUNS = 60;
const JOB_RETENTION_TTL_MS = 15 * 60 * 1000; // 15 minutes
const MAX_TRACKED_JOBS = 120;
const JOB_ID_REGEX = /^btj_[a-f0-9]{16,32}$/;

interface CachedBacktestRun {
  runId: string;
  userId: string;
  report: Record<string, any>;
  params: Record<string, any>;
  expiresAt: number;
}

interface TrackedBacktestChild {
  child: ChildProcess;
  terminate: (reason: 'timeout' | 'abort' | 'overflow' | 'shutdown', graceMs?: number) => void;
}

interface SingleFlightGroup {
  cacheKey: string;
  leader: InternalBacktestJob;
  followers: Set<InternalBacktestJob>;
  leaderCancelledByCaller: boolean;
}

interface InternalBacktestJob {
  jobId: string;
  userId: string;
  lane: BacktestLane;
  slotLane: BacktestLane | null;
  normalized: NormalizedBacktestPayload;
  options: RunBacktestOptions;
  cacheKeyInfo: BacktestCacheKeyResult | null;
  singleFlightGroup: SingleFlightGroup | null;
  isFollower: boolean;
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
  report?: Record<string, any>;
  error?: string;
  errorCode?: string;
  abortController: AbortController;
  listeners: Set<BacktestJobListener>;
  completionPromise: Promise<Record<string, any>>;
  resolveCompletion: (report: Record<string, any>) => void;
  rejectCompletion: (err: Error) => void;
}

export class BacktestService {
  private readonly queueConfig: BacktestQueueConfig;
  private readonly resultCache: BacktestResultCache;
  private readonly workerPool: BacktestWorkerPool;
  private readonly engineVersion: string;
  private readonly fastQueue = new FairLaneQueue<InternalBacktestJob>();
  private readonly heavyQueue = new FairLaneQueue<InternalBacktestJob>();
  private readonly activeJobs = new Set<InternalBacktestJob>();
  private readonly activeFollowerJobs = new Set<InternalBacktestJob>();
  private readonly inFlightByCacheKey = new Map<string, SingleFlightGroup>();
  private readonly jobsById = new Map<string, InternalBacktestJob>();
  private activeFastSlotCount = 0;
  private activeHeavySlotCount = 0;
  private readonly activeChildren = new Set<TrackedBacktestChild>();
  private readonly rateWindowMap = new Map<string, { count: number; resetAt: number }>();
  private readonly recentRunsCache = new Map<string, CachedBacktestRun>();
  private readonly metrics = new BacktestMetricsTracker();
  private isShuttingDown = false;

  constructor(
    queueOverrides?: Partial<BacktestQueueConfig>,
    resultCacheOverride?: BacktestResultCache,
    workerPoolOverride?: BacktestWorkerPool
  ) {
    this.queueConfig = {
      ...resolveBacktestQueueConfig(),
      ...(queueOverrides || {}),
    };
    this.resultCache = resultCacheOverride || new BacktestResultCache();
    this.workerPool =
      workerPoolOverride ||
      new BacktestWorkerPool(undefined, {
        envBuilder: (isolationCfg) => buildSafePythonEnv(isolationCfg, 60_000, false),
        errorFactory: (status, message, code) => new BacktestHttpError(status, message, code),
      });
    this.engineVersion = computeEngineVersion();

    const timer = setInterval(() => {
      const now = Date.now();
      for (const [uid, entry] of this.rateWindowMap.entries()) {
        if (now > entry.resetAt) {
          this.rateWindowMap.delete(uid);
        }
      }
      for (const [rid, entry] of this.recentRunsCache.entries()) {
        if (now > entry.expiresAt) {
          this.recentRunsCache.delete(rid);
        }
      }
      this.pruneTerminalJobs(now);
    }, 300_000);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  public getEngineVersion(): string {
    return this.engineVersion;
  }

  private pruneTerminalJobs(now = Date.now()): void {
    for (const [jid, job] of this.jobsById.entries()) {
      if (
        job.status !== 'queued' &&
        job.status !== 'running' &&
        job.finishedAt !== null &&
        now - job.finishedAt > JOB_RETENTION_TTL_MS
      ) {
        this.jobsById.delete(jid);
      }
    }
    if (this.jobsById.size > MAX_TRACKED_JOBS) {
      for (const [jid, job] of this.jobsById.entries()) {
        if (this.jobsById.size <= MAX_TRACKED_JOBS) break;
        if (job.status !== 'queued' && job.status !== 'running') {
          this.jobsById.delete(jid);
        }
      }
    }
  }

  public getCachedRun(runId: string, userId: string): CachedBacktestRun | null {
    if (!runId || typeof runId !== 'string') return null;
    const entry = this.recentRunsCache.get(runId.trim());
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.recentRunsCache.delete(runId.trim());
      return null;
    }
    if (entry.userId !== userId) {
      return null;
    }
    return entry;
  }

  private rememberRunResult(
    userId: string,
    params: Record<string, any>,
    report: Record<string, any>
  ): string {
    const now = Date.now();
    for (const [rid, entry] of this.recentRunsCache.entries()) {
      if (now > entry.expiresAt) {
        this.recentRunsCache.delete(rid);
      }
    }
    while (this.recentRunsCache.size >= MAX_CACHED_RUNS) {
      const oldestKey = this.recentRunsCache.keys().next().value;
      if (!oldestKey) break;
      this.recentRunsCache.delete(oldestKey);
    }

    const runId = `run_${now}_${crypto.randomBytes(6).toString('hex')}`;
    const reportWithId = { ...report, runId };
    this.recentRunsCache.set(runId, {
      runId,
      userId,
      report: reportWithId,
      params: { ...params },
      expiresAt: now + RECENT_RUN_TTL_MS,
    });
    return runId;
  }

  public getCapabilities() {
    return {
      modes: Object.values(BACKTEST_MODES),
      timeframes: SUPPORTED_BACKTEST_TIMEFRAMES,
      brokerCommissions: BROKER_COMMISSION_DEFAULTS,
      brokerFuturesCommissions: BROKER_FUTURES_COMMISSION_DEFAULTS,
      brokerFuturesTariffs: BROKER_FUTURES_TARIFFS,
      limits: {
        maxConcurrentGlobal: this.queueConfig.fastSlots + this.queueConfig.heavySlots,
        maxConcurrentPerUser: this.queueConfig.maxQueuedPerUser,
        fastSlots: this.queueConfig.fastSlots,
        heavySlots: this.queueConfig.heavySlots,
        maxQueuedPerUser: this.queueConfig.maxQueuedPerUser,
        fastTimeoutSeconds: Math.round(this.queueConfig.fastTimeoutMs / 1000),
        heavyTimeoutSeconds: Math.round(this.queueConfig.heavyTimeoutMs / 1000),
        rateLimitMaxRuns: RATE_LIMIT_MAX_RUNS,
        rateLimitWindowSeconds: Math.round(RATE_LIMIT_WINDOW_MS / 1000),
      },
    };
  }

  public getWorkerPoolStats(): BacktestWorkerPoolStats {
    return this.workerPool.getStats();
  }

  public getMetrics(): BacktestMetricsSnapshot & { workerPool: BacktestWorkerPoolStats } {
    return {
      ...this.metrics.snapshot({
        activeFast: this.activeFastSlotCount,
        activeHeavy: this.activeHeavySlotCount,
        queuedFast: this.fastQueue.size(),
        queuedHeavy: this.heavyQueue.size(),
        fastSlots: this.queueConfig.fastSlots,
        heavySlots: this.queueConfig.heavySlots,
      }),
      workerPool: this.workerPool.getStats(),
    };
  }

  private checkUserRateLimit(userId: string): void {
    const now = Date.now();
    const rec = this.rateWindowMap.get(userId);
    if (!rec || now > rec.resetAt) {
      this.rateWindowMap.set(userId, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
      return;
    }
    if (rec.count >= RATE_LIMIT_MAX_RUNS) {
      throw new BacktestHttpError(
        429,
        'Превышен лимит запусков бэктеста. Пожалуйста, подождите несколько минут.',
        'RATE_LIMIT_EXCEEDED'
      );
    }
    rec.count += 1;
  }

  private countUserPendingJobs(userId: string): number {
    let activeForUser = 0;
    for (const job of this.activeJobs) {
      if (job.userId === userId && job.status === 'running') {
        activeForUser += 1;
      }
    }
    for (const f of this.activeFollowerJobs) {
      if (f.userId === userId && (f.status === 'queued' || f.status === 'running')) {
        activeForUser += 1;
      }
    }
    return activeForUser + this.fastQueue.countByUser(userId) + this.heavyQueue.countByUser(userId);
  }

  private buildJobSnapshot(job: InternalBacktestJob, includeReport = true): BacktestJobSnapshot {
    const snap: BacktestJobSnapshot = {
      jobId: job.jobId,
      lane: job.lane,
      status: job.status,
      queuePosition: job.status === 'queued' ? job.queuePosition : null,
      queuedAhead: job.status === 'queued' ? job.queuedAhead : 0,
      stage: job.stage,
      percent: job.percent,
      enqueuedAt: job.enqueuedAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      waitMs: job.waitMs,
    };
    if (job.runId) snap.runId = job.runId;
    if (includeReport && job.status === 'completed' && job.report) {
      snap.report = job.report;
    }
    if (job.error) snap.error = job.error;
    if (job.errorCode) snap.errorCode = job.errorCode;
    return snap;
  }

  private emitJobEvent(job: InternalBacktestJob, event: BacktestJobEventType): void {
    if (job.listeners.size === 0) return;
    const snap = this.buildJobSnapshot(job, event === 'completed');
    for (const listener of Array.from(job.listeners)) {
      try {
        listener(event, snap);
      } catch {
        // Never allow listener errors to disrupt queue execution
      }
    }
  }

  private lookupAuthorizedJob(jobId: string, callerUser: StoredUser): InternalBacktestJob {
    if (typeof jobId !== 'string' || !JOB_ID_REGEX.test(jobId.trim())) {
      throw new BacktestHttpError(404, 'Задача бэктеста не найдена.', 'JOB_NOT_FOUND');
    }
    const job = this.jobsById.get(jobId.trim());
    if (!job) {
      throw new BacktestHttpError(
        404,
        'Задача бэктеста не найдена или истекла (возможно, сервер был перезапущен).',
        'JOB_NOT_FOUND'
      );
    }
    const isAdmin = callerUser.role === 'admin';
    if (job.userId !== callerUser.id && !isAdmin) {
      // Return 404 instead of 403 to prevent job ID enumeration across users
      throw new BacktestHttpError(404, 'Задача бэктеста не найдена.', 'JOB_NOT_FOUND');
    }
    return job;
  }

  private refreshQueuePositions(emitChanges: boolean): void {
    const fastPositions = this.fastQueue.getPositions((j) => j.jobId);
    const heavyPositions = this.heavyQueue.getPositions((j) => j.jobId);

    for (const job of this.jobsById.values()) {
      if (job.isFollower) continue;
      if (job.status !== 'queued' && !job.singleFlightGroup?.leaderCancelledByCaller) continue;
      const pos =
        job.lane === 'fast'
          ? fastPositions.get(job.jobId) ?? null
          : heavyPositions.get(job.jobId) ?? null;
      if (pos === null && job.status !== 'queued') continue;
      const ahead = pos !== null ? Math.max(0, pos - 1) : 0;
      const changed = job.queuePosition !== pos || job.queuedAhead !== ahead;
      if (job.status === 'queued') {
        job.queuePosition = pos;
        job.queuedAhead = ahead;
        if (emitChanges && changed) {
          this.emitJobEvent(job, 'queued');
        }
      }
      if (job.singleFlightGroup && job.singleFlightGroup.followers.size > 0) {
        for (const follower of job.singleFlightGroup.followers) {
          if (follower.status !== 'queued') continue;
          const fChanged = follower.queuePosition !== pos || follower.queuedAhead !== ahead;
          follower.queuePosition = pos;
          follower.queuedAhead = ahead;
          if (emitChanges && fChanged) {
            this.emitJobEvent(follower, 'queued');
          }
        }
      }
    }
  }

  private pumpQueue(): void {
    while (!this.isShuttingDown) {
      let nextJob: InternalBacktestJob | undefined;
      let slotLane: BacktestLane | null = null;

      if (this.activeHeavySlotCount < this.queueConfig.heavySlots && this.heavyQueue.size() > 0) {
        nextJob = this.heavyQueue.dequeue();
        slotLane = 'heavy';
      } else if (
        this.activeFastSlotCount < this.queueConfig.fastSlots &&
        this.fastQueue.size() > 0
      ) {
        nextJob = this.fastQueue.dequeue();
        slotLane = 'fast';
      } else if (
        this.activeHeavySlotCount < this.queueConfig.heavySlots &&
        this.heavyQueue.size() === 0 &&
        this.fastQueue.size() > 0
      ) {
        // Work-conserving dispatch: fast jobs may borrow an idle heavy slot when heavy queue is empty.
        // Heavy jobs NEVER steal fast slots.
        nextJob = this.fastQueue.dequeue();
        slotLane = 'heavy';
      } else {
        break;
      }

      if (!nextJob || !slotLane) break;
      this.startJob(nextJob, slotLane);
    }

    this.refreshQueuePositions(true);
  }

  private startJob(job: InternalBacktestJob, slotLane: BacktestLane): void {
    const group = job.singleFlightGroup;
    const hasActiveFollowers = Boolean(group && group.followers.size > 0);
    if (job.status !== 'queued' && !hasActiveFollowers) return;

    if (slotLane === 'fast') {
      this.activeFastSlotCount += 1;
    } else {
      this.activeHeavySlotCount += 1;
    }
    this.activeJobs.add(job);

    const now = Date.now();
    job.slotLane = slotLane;
    if (job.status === 'queued') {
      job.status = 'running';
      job.startedAt = now;
      job.waitMs = Math.max(0, now - job.enqueuedAt);
      job.queuePosition = null;
      job.queuedAhead = 0;
      job.stage = 'Подготовка запуска...';
      job.percent = Math.max(job.percent, 2);
      this.emitJobEvent(job, 'progress');
    } else {
      // Leader caller cancelled while queued, but followers are still waiting
      job.startedAt = now;
      job.stage = 'Подготовка запуска...';
      job.percent = Math.max(job.percent, 2);
    }

    if (group && group.followers.size > 0) {
      for (const follower of group.followers) {
        if (follower.status !== 'queued') continue;
        follower.status = 'running';
        follower.startedAt = now;
        follower.waitMs = Math.max(0, now - follower.enqueuedAt);
        follower.queuePosition = null;
        follower.queuedAhead = 0;
        follower.stage = job.stage;
        follower.percent = Math.max(follower.percent, job.percent);
        this.emitJobEvent(follower, 'progress');
      }
    }

    void this.runQueuedJob(job, slotLane);
  }

  private detachSingleFlightGroup(job: InternalBacktestJob): void {
    const group = job.singleFlightGroup;
    if (!group) return;
    if (this.inFlightByCacheKey.get(group.cacheKey) === group) {
      this.inFlightByCacheKey.delete(group.cacheKey);
    }
  }

  private async runQueuedJob(job: InternalBacktestJob, slotLane: BacktestLane): Promise<void> {
    const group = job.singleFlightGroup;

    const isExecutionStillWanted = () =>
      !job.abortController.signal.aborted &&
      (job.status === 'running' || Boolean(group && group.followers.size > 0));

    try {
      const pythonPayload: Record<string, any> = { ...job.normalized };
      if (job.normalized.mode === 'ticks_real') {
        if (!isExecutionStillWanted()) {
          throw new BacktestHttpError(499, 'Запрос бэктеста отменён.', 'ABORTED');
        }
        const alorJwt = await this.resolveAlorJwtForTicks(job.userId);
        if (alorJwt) {
          pythonPayload.alor_jwt_token = alorJwt;
        }
      }

      if (!isExecutionStillWanted()) {
        throw new BacktestHttpError(499, 'Запрос бэктеста отменён.', 'ABORTED');
      }

      const executionTimeoutMs =
        job.options.timeoutMs ??
        (job.lane === 'fast'
          ? this.queueConfig.fastTimeoutMs
          : this.queueConfig.heavyTimeoutMs);

      const report = await this.executePythonBacktest(pythonPayload, {
        ...job.options,
        timeoutMs: executionTimeoutMs,
        signal: job.abortController.signal,
        onProgress: (stage, percent) => {
          if (!isExecutionStillWanted()) return;
          const clampedPercent = Math.max(job.percent, Math.min(99, percent));
          const nextStage = stage || job.stage;
          const changed = clampedPercent !== job.percent || nextStage !== job.stage;
          if (changed) {
            job.percent = clampedPercent;
            job.stage = nextStage;
            if (job.status === 'running') {
              this.emitJobEvent(job, 'progress');
            }
          }
          if (group && group.followers.size > 0) {
            for (const follower of group.followers) {
              if (follower.status !== 'running') continue;
              const fPct = Math.max(follower.percent, clampedPercent);
              if (fPct !== follower.percent || nextStage !== follower.stage) {
                follower.percent = fPct;
                follower.stage = nextStage;
                this.emitJobEvent(follower, 'progress');
              }
              follower.options.onProgress?.(follower.stage, follower.percent);
            }
          }
          if (job.status === 'running') {
            job.options.onProgress?.(job.stage, job.percent);
          }
        },
      });

      this.detachSingleFlightGroup(job);

      if (!isExecutionStillWanted()) {
        return;
      }

      // Persist to backtest_result_cache before resolving callers so immediate repeat runs hit cache
      if (job.cacheKeyInfo?.cacheable && !job.options.bypassResultCache) {
        try {
          await this.resultCache.set(
            {
              cacheKey: job.cacheKeyInfo.cacheKey,
              engineVersion: job.cacheKeyInfo.engineVersion,
              ticker: job.normalized.ticker,
              strategy: job.normalized.strategy,
              mode: job.normalized.mode,
              startDate: job.normalized.start_date,
              endDate: job.normalized.end_date,
              userScope: job.cacheKeyInfo.userScope,
              ttlMs: job.cacheKeyInfo.ttlMs,
            },
            report
          );
        } catch {
          // Cache write failures are non-fatal
        }
      }

      const nowFinished = Date.now();
      const dataLoadMs =
        typeof report.data_load_ms === 'number' && Number.isFinite(report.data_load_ms)
          ? report.data_load_ms
          : 0;
      const simulationMs =
        typeof report.simulation_ms === 'number' && Number.isFinite(report.simulation_ms)
          ? report.simulation_ms
          : 0;
      const totalMs = Math.max(0, nowFinished - (job.startedAt ?? job.enqueuedAt));

      this.metrics.recordCompleted({
        waitMs: job.waitMs ?? 0,
        dataLoadMs,
        simulationMs,
        totalMs,
      });

      if (job.status === 'running') {
        const runId = this.rememberRunResult(job.userId, job.normalized, report);
        const reportWithRunId = { ...report, runId };
        job.status = 'completed';
        job.finishedAt = nowFinished;
        job.percent = 100;
        job.stage = 'Расчёт завершён';
        job.runId = runId;
        job.report = reportWithRunId;
        this.emitJobEvent(job, 'completed');
        job.listeners.clear();
        job.resolveCompletion(reportWithRunId);
      }

      if (group && group.followers.size > 0) {
        for (const follower of Array.from(group.followers)) {
          this.activeFollowerJobs.delete(follower);
          if (follower.status !== 'running' && follower.status !== 'queued') continue;
          const fRunId = this.rememberRunResult(follower.userId, follower.normalized, report);
          const fReport = { ...report, runId: fRunId };
          follower.status = 'completed';
          follower.finishedAt = nowFinished;
          follower.queuePosition = null;
          follower.queuedAhead = 0;
          follower.percent = 100;
          follower.stage = 'Расчёт завершён';
          follower.runId = fRunId;
          follower.report = fReport;
          this.metrics.cacheHitsTotal += 1;
          this.emitJobEvent(follower, 'completed');
          follower.listeners.clear();
          follower.resolveCompletion(fReport);
        }
        group.followers.clear();
      }
    } catch (err: any) {
      this.detachSingleFlightGroup(job);

      const btErr =
        err instanceof BacktestHttpError
          ? err
          : new BacktestHttpError(
              500,
              err?.message || 'Ошибка выполнения бэктеста.',
              'BACKTEST_ERROR'
            );

      const nowFinished = Date.now();

      if (job.status === 'running') {
        job.finishedAt = nowFinished;
        job.error = btErr.message;
        job.errorCode = btErr.code;

        if (btErr.code === 'ABORTED' || btErr.status === 499) {
          job.status = 'cancelled';
          this.metrics.cancelledTotal += 1;
          this.emitJobEvent(job, 'cancelled');
        } else {
          job.status = 'failed';
          if (btErr.code === 'TIMEOUT') {
            this.metrics.timedOutTotal += 1;
          } else {
            this.metrics.failedTotal += 1;
          }
          this.emitJobEvent(job, 'failed');
        }
        job.listeners.clear();
        job.rejectCompletion(btErr);
      }

      if (group && group.followers.size > 0) {
        for (const follower of Array.from(group.followers)) {
          this.activeFollowerJobs.delete(follower);
          if (follower.status !== 'running' && follower.status !== 'queued') continue;
          follower.finishedAt = nowFinished;
          follower.queuePosition = null;
          follower.queuedAhead = 0;
          follower.error = btErr.message;
          follower.errorCode = btErr.code;
          if (btErr.code === 'ABORTED' || btErr.status === 499) {
            follower.status = 'cancelled';
            this.metrics.cancelledTotal += 1;
            this.emitJobEvent(follower, 'cancelled');
          } else {
            follower.status = 'failed';
            this.metrics.failedTotal += 1;
            this.emitJobEvent(follower, 'failed');
          }
          follower.listeners.clear();
          follower.rejectCompletion(btErr);
        }
        group.followers.clear();
      }
    } finally {
      this.detachSingleFlightGroup(job);
      this.activeJobs.delete(job);
      if (slotLane === 'fast') {
        this.activeFastSlotCount = Math.max(0, this.activeFastSlotCount - 1);
      } else {
        this.activeHeavySlotCount = Math.max(0, this.activeHeavySlotCount - 1);
      }
      this.pumpQueue();
    }
  }

  private cancelJobInternal(job: InternalBacktestJob): BacktestJobSnapshot {
    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
      return this.buildJobSnapshot(job);
    }

    const cancelErr = new BacktestHttpError(499, 'Запрос бэктеста отменён.', 'ABORTED');
    const group = job.singleFlightGroup;

    // Follower cancellation never aborts the shared leader unless nobody else is waiting
    if (job.isFollower) {
      this.activeFollowerJobs.delete(job);
      if (group) {
        group.followers.delete(job);
      }
      job.status = 'cancelled';
      job.finishedAt = Date.now();
      job.queuePosition = null;
      job.queuedAhead = 0;
      job.stage = 'Отменено';
      job.error = cancelErr.message;
      job.errorCode = cancelErr.code;
      this.metrics.cancelledTotal += 1;
      this.emitJobEvent(job, 'cancelled');
      job.listeners.clear();
      job.rejectCompletion(cancelErr);

      if (group && group.leaderCancelledByCaller && group.followers.size === 0) {
        this.detachSingleFlightGroup(group.leader);
        if (group.leader.lane === 'fast') {
          this.fastQueue.remove((item) => item.jobId === group.leader.jobId);
        } else {
          this.heavyQueue.remove((item) => item.jobId === group.leader.jobId);
        }
        group.leader.abortController.abort();
        this.refreshQueuePositions(true);
      }
      return this.buildJobSnapshot(job);
    }

    // Leader cancellation while active followers remain: detach caller cleanly, keep shared work alive
    if (group && group.followers.size > 0) {
      group.leaderCancelledByCaller = true;
      job.status = 'cancelled';
      job.finishedAt = Date.now();
      job.queuePosition = null;
      job.queuedAhead = 0;
      job.stage = 'Отменено';
      job.error = cancelErr.message;
      job.errorCode = cancelErr.code;
      this.metrics.cancelledTotal += 1;
      this.emitJobEvent(job, 'cancelled');
      job.listeners.clear();
      job.rejectCompletion(cancelErr);
      return this.buildJobSnapshot(job);
    }

    this.detachSingleFlightGroup(job);

    if (job.status === 'queued') {
      if (job.lane === 'fast') {
        this.fastQueue.remove((item) => item.jobId === job.jobId);
      } else {
        this.heavyQueue.remove((item) => item.jobId === job.jobId);
      }
      job.status = 'cancelled';
      job.finishedAt = Date.now();
      job.queuePosition = null;
      job.queuedAhead = 0;
      job.stage = 'Отменено';
      job.error = cancelErr.message;
      job.errorCode = cancelErr.code;
      this.metrics.cancelledTotal += 1;
      this.emitJobEvent(job, 'cancelled');
      job.listeners.clear();
      job.rejectCompletion(cancelErr);
      this.refreshQueuePositions(true);
      return this.buildJobSnapshot(job);
    }

    // Running leader with no followers
    job.status = 'cancelled';
    job.finishedAt = Date.now();
    job.stage = 'Отменено';
    job.error = cancelErr.message;
    job.errorCode = cancelErr.code;
    this.metrics.cancelledTotal += 1;
    this.emitJobEvent(job, 'cancelled');
    job.listeners.clear();
    job.rejectCompletion(cancelErr);
    job.abortController.abort();
    return this.buildJobSnapshot(job);
  }

  private hasAlorBrokerToken(userId: string): boolean {
    try {
      return Boolean(userStore.getDecryptedBrokerToken(userId, 'alor'));
    } catch {
      return false;
    }
  }

  private createJobShell(
    userId: string,
    lane: BacktestLane,
    normalized: NormalizedBacktestPayload,
    options: RunBacktestOptions,
    cacheKeyInfo: BacktestCacheKeyResult | null
  ): InternalBacktestJob {
    const jobId = `btj_${crypto.randomBytes(12).toString('hex')}`;
    let resolveCompletion!: (report: Record<string, any>) => void;
    let rejectCompletion!: (err: Error) => void;
    const completionPromise = new Promise<Record<string, any>>((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });
    // Prevent UnhandledPromiseRejection when job is consumed asynchronously via /api/backtest/jobs
    completionPromise.catch(() => {});

    return {
      jobId,
      userId,
      lane,
      slotLane: null,
      normalized,
      options,
      cacheKeyInfo,
      singleFlightGroup: null,
      isFollower: false,
      status: 'queued',
      queuePosition: null,
      queuedAhead: 0,
      stage: 'В очереди на расчёт',
      percent: 0,
      enqueuedAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      waitMs: null,
      abortController: new AbortController(),
      listeners: new Set(),
      completionPromise,
      resolveCompletion,
      rejectCompletion,
    };
  }

  private attachFollowerToSingleFlight(
    group: SingleFlightGroup,
    callerUser: StoredUser,
    lane: BacktestLane,
    normalized: NormalizedBacktestPayload,
    options: RunBacktestOptions,
    cacheKeyInfo: BacktestCacheKeyResult
  ): InternalBacktestJob {
    const follower = this.createJobShell(callerUser.id, lane, normalized, options, cacheKeyInfo);
    follower.singleFlightGroup = group;
    follower.isFollower = true;

    const leader = group.leader;
    const leaderIsRunning = this.activeJobs.has(leader) || leader.status === 'running';
    if (leaderIsRunning) {
      follower.status = 'running';
      follower.startedAt = Date.now();
      follower.waitMs = 0;
      follower.queuePosition = null;
      follower.queuedAhead = 0;
      follower.stage = leader.stage || 'Выполнение симуляции...';
      follower.percent = leader.percent;
    } else {
      follower.status = 'queued';
      follower.queuePosition = leader.queuePosition;
      follower.queuedAhead = leader.queuedAhead;
      follower.stage = leader.stage || 'В очереди на расчёт';
      follower.percent = leader.percent;
    }

    group.followers.add(follower);
    this.activeFollowerJobs.add(follower);
    this.jobsById.set(follower.jobId, follower);
    this.metrics.enqueuedTotal += 1;
    return follower;
  }

  private async createAndEnqueueJob(
    rawBody: unknown,
    callerUser: StoredUser,
    options: RunBacktestOptions = {}
  ): Promise<InternalBacktestJob> {
    if (this.isShuttingDown) {
      throw new BacktestHttpError(
        503,
        'Сервер перезапускается. Повторите запуск бэктеста через пару секунд.',
        'SERVICE_SHUTTING_DOWN'
      );
    }

    const normalized = validateAndNormalizeBacktestRequest(rawBody, callerUser);

    if (this.countUserPendingJobs(callerUser.id) >= this.queueConfig.maxQueuedPerUser) {
      throw new BacktestHttpError(
        429,
        `У вас уже запущено или ожидает максимум бэктестов (${this.queueConfig.maxQueuedPerUser}). Дождитесь завершения или отмените один из них.`,
        'USER_QUEUE_LIMIT'
      );
    }
    if (!options.skipRateLimit) {
      this.checkUserRateLimit(callerUser.id);
    }
    if (options.signal?.aborted) {
      throw new BacktestHttpError(499, 'Запрос бэктеста отменён клиентом.', 'ABORTED');
    }

    this.pruneTerminalJobs();

    const lane = classifyBacktestLane(normalized.mode, normalized.start_date, normalized.end_date);
    const hasAlorToken =
      normalized.mode === 'ticks_real' ? this.hasAlorBrokerToken(callerUser.id) : false;
    const cacheKeyInfo = buildBacktestCacheKey(normalized, {
      engineVersion: this.engineVersion,
      userId: callerUser.id,
      hasAlorToken,
    });
    const allowSingleFlight = normalized.use_cache !== false && !options.bypassSingleFlight;

    // 1. Fast-path single-flight check (identical job already in-flight)
    if (allowSingleFlight) {
      const existing = this.inFlightByCacheKey.get(cacheKeyInfo.cacheKey);
      if (existing && existing.leader.options.pythonExecutable === options.pythonExecutable) {
        return this.attachFollowerToSingleFlight(
          existing,
          callerUser,
          lane,
          normalized,
          options,
          cacheKeyInfo
        );
      }
    }

    // 2. Persistent result cache check (PG gzip / local LRU fallback)
    if (cacheKeyInfo.cacheable && !options.bypassResultCache) {
      const cachedReport = await this.resultCache.get(cacheKeyInfo.cacheKey);
      if (this.isShuttingDown) {
        throw new BacktestHttpError(
          503,
          'Сервер перезапускается. Повторите запуск бэктеста через пару секунд.',
          'SERVICE_SHUTTING_DOWN'
        );
      }
      if (options.signal?.aborted) {
        throw new BacktestHttpError(499, 'Запрос бэктеста отменён клиентом.', 'ABORTED');
      }
      if (cachedReport) {
        const now = Date.now();
        const runId = this.rememberRunResult(callerUser.id, normalized, cachedReport);
        const reportWithRunId = { ...cachedReport, runId };
        const cachedJob = this.createJobShell(
          callerUser.id,
          lane,
          normalized,
          options,
          cacheKeyInfo
        );
        cachedJob.status = 'completed';
        cachedJob.startedAt = now;
        cachedJob.finishedAt = now;
        cachedJob.waitMs = 0;
        cachedJob.percent = 100;
        cachedJob.stage = 'Загружено из кэша результатов';
        cachedJob.runId = runId;
        cachedJob.report = reportWithRunId;
        this.jobsById.set(cachedJob.jobId, cachedJob);
        this.metrics.enqueuedTotal += 1;
        this.metrics.cacheHitsTotal += 1;
        cachedJob.resolveCompletion(reportWithRunId);
        return cachedJob;
      }

      // Re-check single-flight after async cache lookup to catch simultaneous cold-cache arrivals
      if (allowSingleFlight) {
        const existingAfterLookup = this.inFlightByCacheKey.get(cacheKeyInfo.cacheKey);
        if (
          existingAfterLookup &&
          existingAfterLookup.leader.options.pythonExecutable === options.pythonExecutable
        ) {
          return this.attachFollowerToSingleFlight(
            existingAfterLookup,
            callerUser,
            lane,
            normalized,
            options,
            cacheKeyInfo
          );
        }
      }
    }

    if (this.fastQueue.size() + this.heavyQueue.size() >= this.queueConfig.maxGlobalQueued) {
      throw new BacktestHttpError(
        429,
        'Очередь бэктестов временно переполнена. Повторите попытку через пару секунд.',
        'QUEUE_FULL'
      );
    }

    const job = this.createJobShell(callerUser.id, lane, normalized, options, cacheKeyInfo);

    if (allowSingleFlight) {
      const group: SingleFlightGroup = {
        cacheKey: cacheKeyInfo.cacheKey,
        leader: job,
        followers: new Set(),
        leaderCancelledByCaller: false,
      };
      job.singleFlightGroup = group;
      this.inFlightByCacheKey.set(cacheKeyInfo.cacheKey, group);
    }

    this.jobsById.set(job.jobId, job);
    this.metrics.enqueuedTotal += 1;

    if (lane === 'fast') {
      this.fastQueue.enqueue(job);
    } else {
      this.heavyQueue.enqueue(job);
    }

    this.refreshQueuePositions(false);
    this.pumpQueue();
    return job;
  }

  public async enqueueBacktestJob(
    rawBody: unknown,
    callerUser: StoredUser,
    options: RunBacktestOptions = {}
  ): Promise<BacktestJobSnapshot> {
    const job = await this.createAndEnqueueJob(rawBody, callerUser, options);
    return this.buildJobSnapshot(job);
  }

  public getJobSnapshot(jobId: string, callerUser: StoredUser): BacktestJobSnapshot {
    const job = this.lookupAuthorizedJob(jobId, callerUser);
    return this.buildJobSnapshot(job);
  }

  public subscribeToJob(
    jobId: string,
    callerUser: StoredUser,
    listener: BacktestJobListener
  ): { initialEvent: BacktestJobEventType; snapshot: BacktestJobSnapshot; unsubscribe: () => void } {
    const job = this.lookupAuthorizedJob(jobId, callerUser);
    const initialEvent: BacktestJobEventType =
      job.status === 'running' ? 'progress' : job.status;
    const snapshot = this.buildJobSnapshot(job, job.status === 'completed');

    if (job.status === 'queued' || job.status === 'running') {
      job.listeners.add(listener);
    }

    return {
      initialEvent,
      snapshot,
      unsubscribe: () => {
        job.listeners.delete(listener);
      },
    };
  }

  public cancelBacktestJob(jobId: string, callerUser: StoredUser): BacktestJobSnapshot {
    const job = this.lookupAuthorizedJob(jobId, callerUser);
    return this.cancelJobInternal(job);
  }

  private async resolveAlorJwtForTicks(userId: string): Promise<string | undefined> {
    try {
      const refreshToken = userStore.getDecryptedBrokerToken(userId, 'alor');
      if (!refreshToken) return undefined;

      const resp = await fetch(
        `https://oauth.alor.ru/refresh?token=${encodeURIComponent(refreshToken)}`,
        {
          method: 'POST',
          signal: AbortSignal.timeout(5000),
        }
      );
      if (!resp.ok) return undefined;
      const json = (await resp.json()) as { AccessToken?: string };
      return typeof json?.AccessToken === 'string' && json.AccessToken.trim()
        ? json.AccessToken.trim()
        : undefined;
    } catch {
      return undefined;
    }
  }

  public getActiveProcessCount(): number {
    return this.activeChildren.size + this.workerPool.getActiveProcessCount();
  }

  public async shutdown(graceMs = 3000): Promise<void> {
    this.isShuttingDown = true;

    const shutdownErr = new BacktestHttpError(
      503,
      'Сервер перезапускается, расчёт бэктеста был остановлен. Повторите запуск через пару секунд.',
      'SERVICE_SHUTTING_DOWN'
    );

    // Drain and fail all queued jobs (plus any single-flight followers) immediately
    const drained = [...this.fastQueue.drainAll(), ...this.heavyQueue.drainAll()];
    const now = Date.now();
    for (const job of drained) {
      this.detachSingleFlightGroup(job);
      if (job.status === 'queued') {
        job.status = 'failed';
        job.finishedAt = now;
        job.queuePosition = null;
        job.queuedAhead = 0;
        job.error = shutdownErr.message;
        job.errorCode = shutdownErr.code;
        this.metrics.failedTotal += 1;
        this.emitJobEvent(job, 'failed');
        job.listeners.clear();
        job.rejectCompletion(shutdownErr);
      }
      if (job.singleFlightGroup && job.singleFlightGroup.followers.size > 0) {
        for (const follower of Array.from(job.singleFlightGroup.followers)) {
          this.activeFollowerJobs.delete(follower);
          if (follower.status !== 'queued' && follower.status !== 'running') continue;
          follower.status = 'failed';
          follower.finishedAt = now;
          follower.queuePosition = null;
          follower.queuedAhead = 0;
          follower.error = shutdownErr.message;
          follower.errorCode = shutdownErr.code;
          this.metrics.failedTotal += 1;
          this.emitJobEvent(follower, 'failed');
          follower.listeners.clear();
          follower.rejectCompletion(shutdownErr);
        }
        job.singleFlightGroup.followers.clear();
      }
    }
    this.inFlightByCacheKey.clear();

    const entries = Array.from(this.activeChildren);
    const poolShutdownPromise = this.workerPool.shutdown(graceMs);

    if (entries.length === 0) {
      await poolShutdownPromise;
      return;
    }

    const waitPromises = entries.map(
      (entry) =>
        new Promise<void>((resolve) => {
          if (entry.child.exitCode !== null || entry.child.signalCode !== null) {
            this.activeChildren.delete(entry);
            resolve();
            return;
          }
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            this.activeChildren.delete(entry);
            resolve();
          };
          entry.child.once('close', finish);
          entry.child.once('exit', finish);
          entry.terminate('shutdown', graceMs);
        })
    );

    await Promise.race([
      Promise.all([poolShutdownPromise, ...waitPromises]),
      new Promise<void>((resolve) => {
        const hardTimer = setTimeout(resolve, graceMs + 600);
        if (typeof hardTimer.unref === 'function') {
          hardTimer.unref();
        }
      }),
    ]);
  }

  public async runBacktest(
    rawBody: unknown,
    callerUser: StoredUser,
    options: RunBacktestOptions = {}
  ): Promise<Record<string, any>> {
    const job = await this.createAndEnqueueJob(rawBody, callerUser, options);

    const onExternalAbort = () => {
      this.cancelJobInternal(job);
    };

    if (options.signal) {
      if (options.signal.aborted) {
        this.cancelJobInternal(job);
      } else {
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    try {
      return await job.completionPromise;
    } finally {
      if (options.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  private executePythonBacktest(
    pythonPayload: Record<string, any>,
    options: RunBacktestOptions
  ): Promise<Record<string, any>> {
    const timeoutMs = options.timeoutMs ?? this.queueConfig.fastTimeoutMs;

    const hasSensitiveCredentials = Boolean(
      typeof pythonPayload?.alor_jwt_token === 'string' &&
        pythonPayload.alor_jwt_token.trim().length > 0
    );

    if (this.workerPool.isEnabled() && !options.pythonExecutable && !hasSensitiveCredentials) {
      return this.workerPool.runJob(pythonPayload, {
        timeoutMs,
        maxOutputBytes: MAX_STDOUT_BYTES,
        signal: options.signal,
        onProgress: options.onProgress,
      });
    }

    return this.runOneShotPythonBacktest(pythonPayload, options, timeoutMs);
  }

  private runOneShotPythonBacktest(
    pythonPayload: Record<string, any>,
    options: RunBacktestOptions,
    timeoutMs: number
  ): Promise<Record<string, any>> {
    const pythonExe = options.pythonExecutable || 'python3';
    const isolationCfg = resolveBacktestIsolationConfig();
    const childEnv = buildSafePythonEnv(isolationCfg, timeoutMs);
    const useSystemd = isSystemdRunAvailable(isolationCfg, childEnv);
    const spawnCmd = buildBacktestSpawnCommand(
      pythonExe,
      ['-m', 'trading_bot.backtest_engine', '--json'],
      isolationCfg,
      useSystemd
    );
    const serializedInput = JSON.stringify(pythonPayload);

    return new Promise((resolve, reject) => {
      let settled = false;
      let killedReason: 'timeout' | 'abort' | 'overflow' | 'shutdown' | null = null;
      let killTimer: NodeJS.Timeout | null = null;

      const child = spawn(spawnCmd.command, spawnCmd.args, {
        cwd: process.cwd(),
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
      });

      if (child.pid) {
        try {
          os.setPriority(child.pid, isolationCfg.nice);
        } catch {
          // Ignore EPERM/ESRCH if container restricts priority changes
        }
      }

      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      const stderrChunks: Buffer[] = [];
      let stderrBytes = 0;
      let stderrLineBuf = '';

      const handleStderrLine = (line: string) => {
        if (!line) return;
        const progress = parsePythonProgressLine(line);
        if (progress) {
          options.onProgress?.(progress.stage, progress.percent);
          return;
        }
        if (stderrBytes < 65_536) {
          const buf = Buffer.from(`${line}\n`, 'utf-8');
          stderrChunks.push(buf);
          stderrBytes += buf.length;
        }
      };

      const terminateChild = (
        reason: 'timeout' | 'abort' | 'overflow' | 'shutdown',
        graceMs = 2000
      ) => {
        if (killedReason) return;
        killedReason = reason;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, graceMs);
        if (typeof killTimer.unref === 'function') {
          killTimer.unref();
        }
      };

      const trackedEntry: TrackedBacktestChild = {
        child,
        terminate: terminateChild,
      };
      this.activeChildren.add(trackedEntry);
      child.once('exit', () => {
        this.activeChildren.delete(trackedEntry);
      });

      const cleanupListeners = () => {
        this.activeChildren.delete(trackedEntry);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        if (options.signal) {
          options.signal.removeEventListener('abort', onAbort);
        }
      };

      const onAbort = () => {
        terminateChild('abort');
      };

      if (options.signal) {
        if (options.signal.aborted) {
          terminateChild('abort');
        } else {
          options.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      if (this.isShuttingDown) {
        terminateChild('shutdown');
      }

      const timeoutTimer = setTimeout(() => {
        terminateChild('timeout');
      }, timeoutMs);
      if (typeof timeoutTimer.unref === 'function') {
        timeoutTimer.unref();
      }

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_STDOUT_BYTES) {
          terminateChild('overflow');
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrLineBuf += chunk.toString('utf-8');
        const lines = stderrLineBuf.split(/\r?\n/);
        stderrLineBuf = lines.pop() ?? '';
        for (const line of lines) {
          handleStderrLine(line);
        }
        // Guard against unbounded single-line stderr without newlines
        if (stderrLineBuf.length > 65_536) {
          handleStderrLine(stderrLineBuf.slice(0, 65_536));
          stderrLineBuf = '';
        }
      });

      child.stdin.on('error', () => {
        // Child may exit before consuming full stdin
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        reject(
          new BacktestHttpError(
            500,
            `Не удалось запустить движок бэктеста: ${err.message}`,
            'SPAWN_ERROR'
          )
        );
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanupListeners();

        if (stderrLineBuf) {
          handleStderrLine(stderrLineBuf);
          stderrLineBuf = '';
        }

        if (killedReason === 'shutdown') {
          reject(
            new BacktestHttpError(
              503,
              'Сервер перезапускается, расчёт бэктеста был остановлен. Повторите запуск через пару секунд.',
              'SERVICE_SHUTTING_DOWN'
            )
          );
          return;
        }
        if (killedReason === 'abort') {
          reject(new BacktestHttpError(499, 'Запрос бэктеста отменён.', 'ABORTED'));
          return;
        }
        if (killedReason === 'timeout') {
          reject(
            new BacktestHttpError(
              504,
              'Превышено время ожидания расчёта бэктеста. Попробуйте уменьшить период или выбрать режим по свечам.',
              'TIMEOUT'
            )
          );
          return;
        }
        if (killedReason === 'overflow') {
          reject(
            new BacktestHttpError(
              422,
              'Объём результатов бэктеста слишком велик. Уменьшите период тестирования.',
              'OUTPUT_TOO_LARGE'
            )
          );
          return;
        }

        const rawStdout = Buffer.concat(stdoutChunks).toString('utf-8').trim();
        const rawStderr = Buffer.concat(stderrChunks).toString('utf-8').trim();

        let parsed: Record<string, any> | null = null;
        if (rawStdout) {
          try {
            parsed = JSON.parse(rawStdout);
          } catch {
            // Try parsing the last non-empty JSON line as fallback
            const lines = rawStdout.split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
            if (lines.length > 0) {
              try {
                parsed = JSON.parse(lines[lines.length - 1]);
              } catch {
                parsed = null;
              }
            }
          }
        }

        if (!parsed || typeof parsed !== 'object') {
          const detail = rawStderr ? ` (${rawStderr.slice(0, 240)})` : '';
          reject(
            new BacktestHttpError(
              500,
              `Движок бэктеста вернул некорректный ответ${detail}.`,
              'INVALID_ENGINE_OUTPUT'
            )
          );
          return;
        }

        if (code !== 0 || parsed.ok === false) {
          const errMsg =
            typeof parsed.error === 'string' && parsed.error.trim()
              ? parsed.error.trim()
              : 'Ошибка выполнения исторического расчёта.';
          const isDataIssue =
            errMsg.includes('Нет исторических') ||
            errMsg.includes('Не удалось') ||
            errMsg.includes('не найден');
          reject(
            new BacktestHttpError(
              isDataIssue ? 422 : 500,
              errMsg,
              isDataIssue ? 'NO_HISTORICAL_DATA' : 'ENGINE_FAILED'
            )
          );
          return;
        }

        resolve(parsed);
      });

      try {
        child.stdin.write(serializedInput, 'utf-8');
        child.stdin.end();
      } catch {
        // Handled via close/error
      }
    });
  }
}

export const backtestService = new BacktestService(undefined, backtestResultCache);
