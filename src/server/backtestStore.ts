import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { query, isPostgresConfigured } from './db';
import { StoredUser, userStore } from './userStore';
import { backtestService, BacktestHttpError } from './backtestService';
import {
  BacktestCandlePoint,
  BacktestModeId,
  BacktestReport,
  BacktestRunRequest,
  BacktestStrategyType,
  SaveBacktestRequest,
  SavedBacktestDisplayParams,
  SavedBacktestMeta,
  SavedBacktestRecord,
  UpdateBacktestShareRequest,
} from '../types/backtest';

const MAX_SAVED_PER_USER = 30;
const MAX_REPORT_BYTES = 5 * 1024 * 1024; // 5 MB safety cap per saved record

const SENSITIVE_PARAM_KEYS = new Set([
  'brokerToken',
  'refreshToken',
  'token',
  'keyId',
  'accountId',
  'brokerAccountId',
  'alor_jwt_token',
  'alorJwtToken',
  'password',
  'passwordHash',
  'sessionToken',
]);

const SAFE_DISPLAY_PARAM_KEYS: (keyof SavedBacktestDisplayParams)[] = [
  'strategy',
  'mode',
  'ticker',
  'classCode',
  'tradeMode',
  'timeframe',
  'broker',
  'startDate',
  'endDate',
  'initialCash',
  'commissionPercent',
  'spreadSteps',
  'respectMoexSchedule',
  'name',
];

function isValidIdentifier(raw: unknown): raw is string {
  return typeof raw === 'string' && /^[a-zA-Z0-9_-]{4,80}$/.test(raw.trim());
}

const SNAKE_TO_CAMEL_PARAM_MAP: Record<string, string> = {
  bot_type: 'botType',
  class_code: 'classCode',
  trade_mode: 'tradeMode',
  initial_cash: 'initialCash',
  commission_percent: 'commissionPercent',
  spread_steps: 'spreadSteps',
  respect_moex_schedule: 'respectMoexSchedule',
  order_type: 'orderType',
  risk_mode: 'riskMode',
  start_lots: 'startLots',
  max_position_percent: 'maxPositionPercent',
  signal_combine_mode: 'signalCombineMode',
  strategy_weights: 'strategyWeights',
  use_ma: 'useMa',
  fast_period: 'fastPeriod',
  slow_period: 'slowPeriod',
  ma_strategy: 'maStrategy',
  divergence_percent: 'divergencePercent',
  divergence_entry_distance: 'divergenceEntryDistance',
  ma_hysteresis: 'maHysteresis',
  use_macd: 'useMacd',
  macd_fast: 'macdFast',
  macd_slow: 'macdSlow',
  macd_signal: 'macdSignal',
  macd_hysteresis: 'macdHysteresis',
  use_macd_hist: 'useMacdHist',
  hist_bars_threshold: 'histBarsThreshold',
  adverse_exit_percent: 'adverseExitPercent',
  use_trailing_stop: 'useTrailingStop',
  use_breakeven: 'useBreakeven',
  breakeven_percent: 'breakevenPercent',
  use_bias: 'useBias',
  use_rsi: 'useRsi',
  rsi_period: 'rsiPeriod',
  rsi_overbought: 'rsiOverbought',
  rsi_oversold: 'rsiOversold',
  use_elliott: 'useElliott',
  elliott_zigzag_pct: 'elliottZigzagPct',
  elliott_pivot_bars: 'elliottPivotBars',
  elliott_cluster_tolerance_pct: 'elliottClusterTolerancePct',
  elliott_require_confirmation: 'elliottRequireConfirmation',
  use_tema: 'useTema',
  tema_period: 'temaPeriod',
  tema_long_bars: 'temaLongBars',
  tema_short_bars: 'temaShortBars',
  tema_flat_exit_bars: 'temaFlatExitBars',
  max_contracts: 'maxContracts',
  close_before_expiration_days: 'closeBeforeExpirationDays',
  auto_close_on_expiration: 'autoCloseOnExpiration',
  avoid_clearing_minutes: 'avoidClearingMinutes',
  allow_min_one_contract: 'allowMinOneContract',
  fallback_step_price: 'fallbackStepPrice',
  fallback_initial_margin: 'fallbackInitialMargin',
  expiration_date: 'expirationDate',
  commission_mode: 'commissionMode',
  commission_per_contract: 'commissionPerContract',
  exchange_fee_per_contract: 'exchangeFeePerContract',
  commission_tariff: 'commissionTariff',
};

function sanitizeParams(
  rawParams: unknown,
  report: BacktestReport
): Partial<BacktestRunRequest> & SavedBacktestDisplayParams {
  const src = rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
    ? (rawParams as Record<string, any>)
    : {};

  const cleaned: Record<string, any> = {};
  for (const [k, v] of Object.entries(src)) {
    if (SENSITIVE_PARAM_KEYS.has(k)) continue;
    if (v === undefined || v === null || typeof v === 'function' || typeof v === 'symbol') continue;
    if (k === 'commission_rate') {
      if (cleaned.commissionPercent === undefined && typeof v === 'number' && Number.isFinite(v)) {
        cleaned.commissionPercent = Number((v * 100).toFixed(6));
      }
      continue;
    }
    const mappedKey = SNAKE_TO_CAMEL_PARAM_MAP[k] || k;
    if (SNAKE_TO_CAMEL_PARAM_MAP[k] && src[mappedKey] !== undefined && src[mappedKey] !== null) {
      continue;
    }
    cleaned[mappedKey] = v;
  }

  const rawStrat = cleaned.strategy ?? report.strategy;
  const strategy: BacktestStrategyType =
    rawStrat === 'futures' ? 'futures' : rawStrat === 'multik' ? 'multik' : 'antigeil';
  const allowedModes = new Set<BacktestModeId>(['tf_closed', 'm1_fast', 'm1_liquidity', 'ticks_real']);
  const mode: BacktestModeId = allowedModes.has(cleaned.mode)
    ? cleaned.mode
    : allowedModes.has(report.mode)
      ? report.mode
      : 'm1_fast';

  const ticker = String(cleaned.ticker || report.dataset?.ticker || 'SBER')
    .trim()
    .toUpperCase()
    .slice(0, 20);
  const rawCc = cleaned.classCode || report.dataset?.class_code || (strategy === 'futures' ? 'SPBFUT' : undefined);
  const classCode = rawCc ? String(rawCc).trim().toUpperCase().slice(0, 12) : undefined;
  const timeframe = String(cleaned.timeframe || report.dataset?.timeframe || 'M5')
    .trim()
    .toUpperCase()
    .slice(0, 12);

  const rawTm = cleaned.tradeMode;
  const tradeMode: 'long' | 'short' | 'both' | undefined =
    rawTm === 'long' || rawTm === 'short' || rawTm === 'both'
      ? rawTm
      : strategy === 'futures'
        ? 'both'
        : strategy === 'multik'
          ? 'long'
          : undefined;

  const startDate = String(
    cleaned.startDate || (report.dataset?.start_utc ? report.dataset.start_utc.slice(0, 10) : '')
  ).trim().slice(0, 32);
  const endDate = String(
    cleaned.endDate || (report.dataset?.end_utc ? report.dataset.end_utc.slice(0, 10) : '')
  ).trim().slice(0, 32);

  return {
    ...cleaned,
    strategy,
    mode,
    ticker,
    ...(classCode ? { classCode } : {}),
    ...(tradeMode ? { tradeMode } : {}),
    timeframe,
    broker: String(cleaned.broker || report.broker_profile || 'bcs').trim().toLowerCase().slice(0, 24),
    startDate,
    endDate,
  };
}

function stripStrategyFromParams(
  params: Partial<BacktestRunRequest> & SavedBacktestDisplayParams
): SavedBacktestDisplayParams {
  const safe: Record<string, any> = {};
  for (const key of SAFE_DISPLAY_PARAM_KEYS) {
    if (params[key] !== undefined) {
      safe[key] = params[key];
    }
  }
  return safe as SavedBacktestDisplayParams;
}

function stripIndicatorsFromReport(report: BacktestReport): BacktestReport {
  if (!report || !Array.isArray(report.candles)) return report;
  const { elliott: _ew, ...restReport } = report;
  return {
    ...restReport,
    candles: report.candles.map((c) => {
      const {
        fast_ma: _f,
        slow_ma: _s,
        tema: _t,
        macd: _m,
        macd_signal: _ms,
        macd_hist: _mh,
        rsi: _r,
        ...rest
      } = c;
      return rest;
    }),
  };
}

function downsampleChartCandles(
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
    if (typeof last.tema === 'number') agg.tema = last.tema;
    if (typeof last.macd === 'number') agg.macd = last.macd;
    if (typeof last.macd_signal === 'number') agg.macd_signal = last.macd_signal;
    if (typeof last.macd_hist === 'number') agg.macd_hist = last.macd_hist;
    if (typeof last.rsi === 'number') agg.rsi = last.rsi;
    compressedHead.push(agg);
  }
  return [...compressedHead, ...tail];
}

function compactReportForStorage(report: BacktestReport): BacktestReport {
  const candles = Array.isArray(report.candles) ? downsampleChartCandles(report.candles, 440, 120) : [];
  const fills = Array.isArray(report.fills) && report.fills.length > 1500
    ? report.fills.slice(-1500)
    : report.fills;
  return {
    ...report,
    candles,
    fills,
  };
}

function buildDefaultTitle(
  ticker: string,
  strategy: BacktestStrategyType,
  timeframe: string,
  report: BacktestReport
): string {
  const stratLabel =
    strategy === 'futures' ? 'Futures' : strategy === 'multik' ? 'Multik' : 'Antigeil';
  const pnl = Number(report.summary?.net_profit_pct ?? 0);
  const sign = pnl >= 0 ? '+' : '';
  return `${ticker} • ${stratLabel} (${timeframe}) • ${sign}${pnl.toFixed(2)}%`;
}

type SavedBacktestMetaInternal = Omit<SavedBacktestRecord, 'report'>;

const SAVED_BACKTEST_META_COLUMNS = `
  id, share_token, user_id, author_name, title, strategy, mode, ticker, timeframe,
  start_date, end_date, is_public, include_config, params, summary, dataset,
  views_count, created_at, updated_at
`;

function rowToMetaInternal(r: any): SavedBacktestMetaInternal {
  return {
    id: r.id,
    shareToken: r.share_token,
    userId: r.user_id,
    authorName: r.author_name || 'Трейдер',
    title: r.title,
    strategy: r.strategy,
    mode: r.mode,
    ticker: r.ticker,
    timeframe: r.timeframe,
    startDate: r.start_date,
    endDate: r.end_date,
    isPublic: Boolean(r.is_public),
    includeConfig: r.include_config !== false,
    params: typeof r.params === 'object' && r.params ? r.params : {},
    summary: typeof r.summary === 'object' && r.summary ? r.summary : {},
    dataset: typeof r.dataset === 'object' && r.dataset ? r.dataset : {},
    viewsCount: parseInt(r.views_count, 10) || 0,
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
    updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : new Date().toISOString(),
  };
}

function rowToFullRecord(r: any): SavedBacktestRecord {
  return {
    ...rowToMetaInternal(r),
    report: typeof r.report === 'object' && r.report ? r.report : ({} as BacktestReport),
  };
}

function toMeta(rec: SavedBacktestMetaInternal, callerUserId?: string): SavedBacktestMeta {
  const isOwner = Boolean(callerUserId && rec.userId === callerUserId);
  return {
    id: rec.id,
    shareToken: rec.shareToken,
    userId: isOwner ? rec.userId : '',
    authorName: rec.authorName,
    title: rec.title,
    strategy: rec.strategy,
    mode: rec.mode,
    ticker: rec.ticker,
    timeframe: rec.timeframe,
    startDate: rec.startDate,
    endDate: rec.endDate,
    isPublic: rec.isPublic,
    includeConfig: rec.includeConfig,
    params: isOwner || rec.includeConfig ? rec.params : stripStrategyFromParams(rec.params),
    summary: rec.summary,
    dataset: rec.dataset,
    viewsCount: rec.viewsCount,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    isOwner,
  };
}

export interface BacktestStoreDeps {
  stateDir?: string;
  isPostgresActive?: () => boolean;
  queryFn?: <T = any>(text: string, params?: any[]) => Promise<{ rows: T[] }>;
}

export class BacktestStore {
  private readonly filePath: string;
  private readonly isPostgresActiveFn: () => boolean;
  private readonly queryFn: <T = any>(text: string, params?: any[]) => Promise<{ rows: T[] }>;

  // Local-only fallback store (NEVER populated or written to disk when PostgreSQL is active)
  private readonly cache = new Map<string, SavedBacktestRecord>();
  private diskLoaded = false;
  private pgMigrationPromise: Promise<void> | null = null;

  constructor(deps?: BacktestStoreDeps) {
    const stateDir = deps?.stateDir || path.join(process.cwd(), 'state');
    this.isPostgresActiveFn = deps?.isPostgresActive || isPostgresConfigured;
    this.queryFn = deps?.queryFn || query;
    this.filePath = path.join(stateDir, 'saved_backtests.json');

    // Only touch local state dir & JSON file when running without PostgreSQL
    if (!this.usePostgres()) {
      this.ensureStateDir(stateDir);
      this.ensureLocalLoaded();
    }
  }

  private usePostgres(): boolean {
    return this.isPostgresActiveFn();
  }

  private ensureStateDir(dirPath: string): void {
    if (!fs.existsSync(dirPath)) {
      try {
        fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
      } catch {
        // ignore mkdir race
      }
    }
  }

  private ensureLocalLoaded(): void {
    if (this.diskLoaded) return;
    this.diskLoaded = true;
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        if (item && typeof item.id === 'string' && typeof item.shareToken === 'string') {
          this.cache.set(item.id, item as SavedBacktestRecord);
        }
      }
    } catch (err: any) {
      console.error('[BacktestStore] Error loading saved_backtests.json:', err?.message || err);
    }
  }

  /**
   * Safe idempotent merge from legacy `saved_backtests.json` into PostgreSQL using
   * `ON CONFLICT (id) DO NOTHING`, even if the table already contains rows.
   * Writes a `.pg-merged` marker (file size + mtime) only after all records merge cleanly,
   * so partial failures automatically retry on next start while completed merges are skipped.
   * Never populates RAM cache and never rewrites `saved_backtests.json`.
   */
  private async ensurePgReady(): Promise<void> {
    if (!this.usePostgres()) return;
    if (this.pgMigrationPromise) {
      await this.pgMigrationPromise;
      return;
    }

    this.pgMigrationPromise = (async () => {
      if (!fs.existsSync(this.filePath)) return;
      const markerPath = `${this.filePath}.pg-merged`;
      try {
        const stat = fs.statSync(this.filePath);
        const fileSize = stat.size;
        const fileMtimeMs = Math.trunc(stat.mtimeMs);

        if (fs.existsSync(markerPath)) {
          try {
            const marker = JSON.parse(fs.readFileSync(markerPath, 'utf-8'));
            if (marker && marker.size === fileSize && marker.mtimeMs === fileMtimeMs) {
              return;
            }
          } catch {
            // Invalid marker -> re-run safe idempotent merge
          }
        }

        const raw = fs.readFileSync(this.filePath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed) || parsed.length === 0) {
          this.atomicWriteJson(markerPath, {
            size: fileSize,
            mtimeMs: fileMtimeMs,
            mergedAt: new Date().toISOString(),
          });
          return;
        }

        let hadFailure = false;
        for (const item of parsed) {
          if (item && typeof item.id === 'string' && typeof item.shareToken === 'string') {
            try {
              await this.insertPostgresRecord(item as SavedBacktestRecord);
            } catch (itemErr: any) {
              hadFailure = true;
              console.warn(
                `[BacktestStore] PG legacy merge error for record ${item.id}:`,
                itemErr?.message || itemErr
              );
            }
          }
        }

        if (!hadFailure) {
          this.atomicWriteJson(markerPath, {
            size: fileSize,
            mtimeMs: fileMtimeMs,
            mergedAt: new Date().toISOString(),
          });
        }
      } catch (err: any) {
        console.warn('[BacktestStore] PG legacy migration skipped:', err?.message || err);
      }
    })();

    await this.pgMigrationPromise;
  }

  private atomicWriteJson(targetPath: string, data: unknown): void {
    this.ensureStateDir(path.dirname(targetPath));
    const tempPath = `${targetPath}.tmp.${Date.now()}.${crypto.randomBytes(3).toString('hex')}`;
    try {
      fs.writeFileSync(tempPath, JSON.stringify(data), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tempPath, targetPath);
    } catch (err: any) {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {
        // ignore cleanup error
      }
      console.error('[BacktestStore] Failed to write saved_backtests.json:', err?.message || err);
    }
  }

  private saveToDisk(): void {
    this.atomicWriteJson(this.filePath, Array.from(this.cache.values()));
  }

  private async insertPostgresRecord(rec: SavedBacktestRecord): Promise<void> {
    await this.queryFn(
      `INSERT INTO saved_backtests (
        id, share_token, user_id, author_name, title, strategy, mode, ticker, timeframe,
        start_date, end_date, is_public, include_config, params, summary, dataset, report,
        views_count, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
      ON CONFLICT (id) DO NOTHING`,
      [
        rec.id,
        rec.shareToken,
        rec.userId,
        rec.authorName,
        rec.title,
        rec.strategy,
        rec.mode,
        rec.ticker,
        rec.timeframe,
        rec.startDate,
        rec.endDate,
        rec.isPublic,
        rec.includeConfig,
        JSON.stringify(rec.params),
        JSON.stringify(rec.summary),
        JSON.stringify(rec.dataset),
        JSON.stringify(rec.report),
        rec.viewsCount,
        rec.createdAt,
        rec.updatedAt,
      ]
    );
  }

  public getMemoryCacheSize(): number {
    return this.cache.size;
  }

  public async listByUser(userId: string): Promise<SavedBacktestMeta[]> {
    if (this.usePostgres()) {
      await this.ensurePgReady();
      const res = await this.queryFn<any>(
        `SELECT ${SAVED_BACKTEST_META_COLUMNS}
         FROM saved_backtests
         WHERE user_id = $1
         ORDER BY created_at DESC`,
        [userId]
      );
      return res.rows.map((r) => toMeta(rowToMetaInternal(r), userId));
    }

    this.ensureLocalLoaded();
    return Array.from(this.cache.values())
      .filter((r) => r.userId === userId)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .map((r) => toMeta(r, userId));
  }

  public async saveBacktest(
    rawBody: unknown,
    callerUser: StoredUser
  ): Promise<SavedBacktestRecord> {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new BacktestHttpError(400, 'Тело запроса должно быть JSON-объектом.', 'INVALID_BODY');
    }

    const body = rawBody as SaveBacktestRequest;
    let rawReport: BacktestReport | undefined = body.report;
    let cachedParams: Record<string, any> | undefined;

    if ((!rawReport || typeof rawReport !== 'object') && typeof body.runId === 'string' && body.runId.trim()) {
      const cached = backtestService.getCachedRun(body.runId.trim(), callerUser.id);
      if (!cached) {
        throw new BacktestHttpError(
          409,
          'Кэш расчёта бэктеста истёк, выполняется повторная отправка отчёта.',
          'RUN_CACHE_MISS'
        );
      }
      rawReport = cached.report as BacktestReport;
      cachedParams = cached.params;
    }

    if (
      !rawReport ||
      typeof rawReport !== 'object' ||
      rawReport.ok !== true ||
      !rawReport.summary ||
      !rawReport.dataset ||
      !Array.isArray(rawReport.equity_curve)
    ) {
      throw new BacktestHttpError(
        400,
        'Передан некорректный отчёт бэктеста для сохранения.',
        'INVALID_BACKTEST_REPORT'
      );
    }

    const report = compactReportForStorage(rawReport);

    const serializedSize = Buffer.byteLength(JSON.stringify(report), 'utf-8');
    if (serializedSize > MAX_REPORT_BYTES) {
      throw new BacktestHttpError(
        413,
        'Размер отчёта бэктеста превышает допустимый лимит (5 МБ).',
        'REPORT_TOO_LARGE'
      );
    }

    let existingCount = 0;
    if (this.usePostgres()) {
      await this.ensurePgReady();
      const cntRes = await this.queryFn<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM saved_backtests WHERE user_id = $1`,
        [callerUser.id]
      );
      existingCount = Number(cntRes.rows[0]?.cnt ?? 0);
    } else {
      this.ensureLocalLoaded();
      existingCount = Array.from(this.cache.values()).filter((r) => r.userId === callerUser.id).length;
    }

    if (existingCount >= MAX_SAVED_PER_USER) {
      throw new BacktestHttpError(
        400,
        `Достигнут лимит в ${MAX_SAVED_PER_USER} сохранённых бэктестов. Удалите старые записи в истории.`,
        'SAVED_LIMIT_REACHED'
      );
    }

    const cleanParams = sanitizeParams(
      body.params && Object.keys(body.params).length > 0 ? body.params : cachedParams,
      report
    );
    const rawTitle = typeof body.title === 'string' ? body.title.trim() : '';
    const title = rawTitle
      ? rawTitle.slice(0, 120)
      : buildDefaultTitle(cleanParams.ticker, cleanParams.strategy, cleanParams.timeframe, report);

    const now = new Date().toISOString();
    const id = `bt_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const shareToken = crypto.randomBytes(8).toString('base64url');
    const authorName = (callerUser.name || 'Трейдер').trim().slice(0, 80);

    const rec: SavedBacktestRecord = {
      id,
      shareToken,
      userId: callerUser.id,
      authorName,
      title,
      strategy: cleanParams.strategy,
      mode: cleanParams.mode,
      ticker: cleanParams.ticker,
      timeframe: cleanParams.timeframe,
      startDate: cleanParams.startDate,
      endDate: cleanParams.endDate,
      isPublic: Boolean(body.isPublic),
      includeConfig: body.includeConfig !== false,
      params: cleanParams,
      summary: report.summary,
      dataset: report.dataset,
      report,
      viewsCount: 0,
      createdAt: now,
      updatedAt: now,
    };

    if (this.usePostgres()) {
      await this.insertPostgresRecord(rec);
    } else {
      this.cache.set(rec.id, rec);
      this.saveToDisk();
    }

    return {
      ...rec,
      isOwner: true,
    };
  }

  public async getByIdForUser(id: string, callerUser: StoredUser): Promise<SavedBacktestRecord> {
    if (!isValidIdentifier(id)) {
      throw new BacktestHttpError(400, 'Некорректный идентификатор бэктеста.', 'INVALID_ID');
    }

    const cleanId = id.trim();
    let rec: SavedBacktestRecord | null = null;

    if (this.usePostgres()) {
      await this.ensurePgReady();
      const res = await this.queryFn<any>(
        `SELECT ${SAVED_BACKTEST_META_COLUMNS}, report
         FROM saved_backtests
         WHERE id = $1
         LIMIT 1`,
        [cleanId]
      );
      rec = res.rows[0] ? rowToFullRecord(res.rows[0]) : null;
    } else {
      this.ensureLocalLoaded();
      rec = this.cache.get(cleanId) || null;
    }

    if (!rec) {
      throw new BacktestHttpError(404, 'Сохранённый бэктест не найден.', 'NOT_FOUND');
    }

    if (rec.userId !== callerUser.id && callerUser.role !== 'admin') {
      throw new BacktestHttpError(
        403,
        'Доступ запрещён: можно открывать только собственные сохранённые бэктесты.',
        'FORBIDDEN_BACKTEST_ACCESS'
      );
    }

    return {
      ...rec,
      isOwner: rec.userId === callerUser.id,
    };
  }

  public async updateShareSettings(
    id: string,
    callerUser: StoredUser,
    rawPatch: unknown
  ): Promise<SavedBacktestMeta> {
    if (!isValidIdentifier(id)) {
      throw new BacktestHttpError(400, 'Некорректный идентификатор бэктеста.', 'INVALID_ID');
    }

    if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
      throw new BacktestHttpError(400, 'Некорректные параметры обновления.', 'INVALID_BODY');
    }

    const cleanId = id.trim();
    const patch = rawPatch as UpdateBacktestShareRequest;

    if (this.usePostgres()) {
      await this.ensurePgReady();
      const existingRes = await this.queryFn<any>(
        `SELECT ${SAVED_BACKTEST_META_COLUMNS}
         FROM saved_backtests
         WHERE id = $1
         LIMIT 1`,
        [cleanId]
      );
      if (existingRes.rows.length === 0) {
        throw new BacktestHttpError(404, 'Сохранённый бэктест не найден.', 'NOT_FOUND');
      }

      const meta = rowToMetaInternal(existingRes.rows[0]);
      if (meta.userId !== callerUser.id && callerUser.role !== 'admin') {
        throw new BacktestHttpError(
          403,
          'Доступ запрещён: управлять настройками доступа может только автор.',
          'FORBIDDEN_BACKTEST_ACCESS'
        );
      }

      const nextIsPublic = typeof patch.isPublic === 'boolean' ? patch.isPublic : meta.isPublic;
      const nextIncludeConfig =
        typeof patch.includeConfig === 'boolean' ? patch.includeConfig : meta.includeConfig;
      let nextTitle = meta.title;
      if (typeof patch.title === 'string') {
        const cleanTitle = patch.title.trim().slice(0, 120);
        if (cleanTitle) {
          nextTitle = cleanTitle;
        }
      }
      const nextUpdatedAt = new Date().toISOString();

      const updatedRes = await this.queryFn<any>(
        `UPDATE saved_backtests
         SET title = $1, is_public = $2, include_config = $3, updated_at = $4
         WHERE id = $5
         RETURNING ${SAVED_BACKTEST_META_COLUMNS}`,
        [nextTitle, nextIsPublic, nextIncludeConfig, nextUpdatedAt, cleanId]
      );

      const updatedMeta = updatedRes.rows[0]
        ? rowToMetaInternal(updatedRes.rows[0])
        : {
            ...meta,
            title: nextTitle,
            isPublic: nextIsPublic,
            includeConfig: nextIncludeConfig,
            updatedAt: nextUpdatedAt,
          };

      return toMeta(updatedMeta, callerUser.id);
    }

    this.ensureLocalLoaded();
    const rec = this.cache.get(cleanId);
    if (!rec) {
      throw new BacktestHttpError(404, 'Сохранённый бэктест не найден.', 'NOT_FOUND');
    }

    if (rec.userId !== callerUser.id && callerUser.role !== 'admin') {
      throw new BacktestHttpError(
        403,
        'Доступ запрещён: управлять настройками доступа может только автор.',
        'FORBIDDEN_BACKTEST_ACCESS'
      );
    }

    if (typeof patch.isPublic === 'boolean') {
      rec.isPublic = patch.isPublic;
    }
    if (typeof patch.includeConfig === 'boolean') {
      rec.includeConfig = patch.includeConfig;
    }
    if (typeof patch.title === 'string') {
      const cleanTitle = patch.title.trim().slice(0, 120);
      if (cleanTitle) {
        rec.title = cleanTitle;
      }
    }
    rec.updatedAt = new Date().toISOString();

    this.cache.set(rec.id, rec);
    this.saveToDisk();

    return toMeta(rec, callerUser.id);
  }

  public async deleteById(id: string, callerUser: StoredUser): Promise<void> {
    if (!isValidIdentifier(id)) {
      throw new BacktestHttpError(400, 'Некорректный идентификатор бэктеста.', 'INVALID_ID');
    }

    const cleanId = id.trim();

    if (this.usePostgres()) {
      await this.ensurePgReady();
      const existingRes = await this.queryFn<{ id: string; user_id: string }>(
        `SELECT id, user_id FROM saved_backtests WHERE id = $1 LIMIT 1`,
        [cleanId]
      );
      if (existingRes.rows.length === 0) {
        throw new BacktestHttpError(404, 'Сохранённый бэктест не найден.', 'NOT_FOUND');
      }
      if (existingRes.rows[0].user_id !== callerUser.id && callerUser.role !== 'admin') {
        throw new BacktestHttpError(
          403,
          'Доступ запрещён: можно удалять только собственные бэктесты.',
          'FORBIDDEN_BACKTEST_ACCESS'
        );
      }

      await this.queryFn(`DELETE FROM saved_backtests WHERE id = $1`, [cleanId]);
      return;
    }

    this.ensureLocalLoaded();
    const rec = this.cache.get(cleanId);
    if (!rec) {
      throw new BacktestHttpError(404, 'Сохранённый бэктест не найден.', 'NOT_FOUND');
    }

    if (rec.userId !== callerUser.id && callerUser.role !== 'admin') {
      throw new BacktestHttpError(
        403,
        'Доступ запрещён: можно удалять только собственные бэктесты.',
        'FORBIDDEN_BACKTEST_ACCESS'
      );
    }

    this.cache.delete(rec.id);
    this.saveToDisk();
  }

  public async getSharedByToken(
    shareToken: string,
    callerUserId?: string
  ): Promise<SavedBacktestRecord> {
    if (!isValidIdentifier(shareToken)) {
      throw new BacktestHttpError(400, 'Некорректная ссылка на бэктест.', 'INVALID_SHARE_TOKEN');
    }

    const token = shareToken.trim();
    let rec: SavedBacktestRecord | null = null;

    if (this.usePostgres()) {
      await this.ensurePgReady();
      const res = await this.queryFn<any>(
        `SELECT ${SAVED_BACKTEST_META_COLUMNS}, report
         FROM saved_backtests
         WHERE share_token = $1
         LIMIT 1`,
        [token]
      );
      rec = res.rows[0] ? rowToFullRecord(res.rows[0]) : null;
    } else {
      this.ensureLocalLoaded();
      rec = Array.from(this.cache.values()).find((r) => r.shareToken === token) || null;
    }

    if (!rec) {
      throw new BacktestHttpError(404, 'Общий бэктест не найден или был удалён.', 'SHARED_NOT_FOUND');
    }

    const isOwner = Boolean(callerUserId && rec.userId === callerUserId);
    if (!rec.isPublic && !isOwner) {
      throw new BacktestHttpError(
        404,
        'Доступ к этому бэктесту закрыт автором.',
        'SHARED_NOT_FOUND'
      );
    }

    // Increment public view counter atomically for non-owners
    if (!isOwner) {
      if (this.usePostgres()) {
        try {
          const incRes = await this.queryFn<{ views_count: number }>(
            `UPDATE saved_backtests
             SET views_count = views_count + 1
             WHERE id = $1
             RETURNING views_count`,
            [rec.id]
          );
          if (incRes.rows[0] && typeof incRes.rows[0].views_count === 'number') {
            rec.viewsCount = incRes.rows[0].views_count;
          } else {
            rec.viewsCount = (rec.viewsCount || 0) + 1;
          }
        } catch {
          rec.viewsCount = (rec.viewsCount || 0) + 1;
        }
      } else {
        rec.viewsCount = (rec.viewsCount || 0) + 1;
        this.cache.set(rec.id, rec);
        this.saveToDisk();
      }
    }

    const author = userStore.findById(rec.userId);
    const resolvedAuthorName = author?.name || rec.authorName || 'Трейдер';
    const allowFullConfig = isOwner || rec.includeConfig;

    return {
      ...rec,
      userId: isOwner ? rec.userId : '',
      authorName: resolvedAuthorName,
      params: allowFullConfig ? rec.params : stripStrategyFromParams(rec.params),
      report: allowFullConfig ? rec.report : stripIndicatorsFromReport(rec.report),
      isOwner,
    };
  }

  public async getRecordByIdRaw(id: string): Promise<SavedBacktestRecord | null> {
    if (!isValidIdentifier(id)) return null;
    const cleanId = id.trim();

    if (this.usePostgres()) {
      await this.ensurePgReady();
      const res = await this.queryFn<any>(
        `SELECT ${SAVED_BACKTEST_META_COLUMNS}, report
         FROM saved_backtests
         WHERE id = $1
         LIMIT 1`,
        [cleanId]
      );
      return res.rows[0] ? rowToFullRecord(res.rows[0]) : null;
    }

    this.ensureLocalLoaded();
    return this.cache.get(cleanId) || null;
  }

  public async getMetaByIdRaw(id: string): Promise<SavedBacktestMetaInternal | null> {
    if (!isValidIdentifier(id)) return null;
    const cleanId = id.trim();

    if (this.usePostgres()) {
      await this.ensurePgReady();
      const res = await this.queryFn<any>(
        `SELECT ${SAVED_BACKTEST_META_COLUMNS}
         FROM saved_backtests
         WHERE id = $1
         LIMIT 1`,
        [cleanId]
      );
      return res.rows[0] ? rowToMetaInternal(res.rows[0]) : null;
    }

    this.ensureLocalLoaded();
    const rec = this.cache.get(cleanId);
    if (!rec) return null;
    const { report: _omit, ...meta } = rec;
    return meta;
  }

  public async getMetaIfOwned(
    id: string,
    ownerUserId: string
  ): Promise<SavedBacktestMetaInternal | null> {
    if (!isValidIdentifier(id) || !ownerUserId) return null;
    const cleanId = id.trim();

    if (this.usePostgres()) {
      await this.ensurePgReady();
      const res = await this.queryFn<any>(
        `SELECT ${SAVED_BACKTEST_META_COLUMNS}
         FROM saved_backtests
         WHERE id = $1 AND user_id = $2
         LIMIT 1`,
        [cleanId, ownerUserId]
      );
      return res.rows[0] ? rowToMetaInternal(res.rows[0]) : null;
    }

    this.ensureLocalLoaded();
    const rec = this.cache.get(cleanId);
    if (!rec || rec.userId !== ownerUserId) return null;
    const { report: _omit, ...meta } = rec;
    return meta;
  }

  public getRecordIfOwnedSync(id: string, ownerUserId: string): SavedBacktestRecord | null {
    if (this.usePostgres()) return null;
    this.ensureLocalLoaded();
    if (!isValidIdentifier(id) || !ownerUserId) return null;
    const rec = this.cache.get(id.trim());
    if (!rec || rec.userId !== ownerUserId) return null;
    return rec;
  }

  public toMarketplaceBacktestView(
    rec: SavedBacktestRecord,
    allowFullConfig: boolean,
    isOwner: boolean
  ): SavedBacktestRecord {
    const author = userStore.findById(rec.userId);
    const resolvedAuthorName = author?.name || rec.authorName || 'Трейдер';
    return {
      ...rec,
      shareToken: isOwner ? rec.shareToken : '',
      userId: isOwner ? rec.userId : '',
      authorName: resolvedAuthorName,
      includeConfig: allowFullConfig,
      params: allowFullConfig ? rec.params : stripStrategyFromParams(rec.params),
      report: allowFullConfig ? rec.report : stripIndicatorsFromReport(rec.report),
      isOwner,
    };
  }
}

export const backtestStore = new BacktestStore();
