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

function toMeta(rec: SavedBacktestRecord, callerUserId?: string): SavedBacktestMeta {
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

class BacktestStore {
  private readonly filePath: string;
  private readonly cache = new Map<string, SavedBacktestRecord>();
  private pgSyncPromise: Promise<void> | null = null;

  constructor() {
    const stateDir = path.join(process.cwd(), 'state');
    if (!fs.existsSync(stateDir)) {
      try {
        fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      } catch {
        // ignore mkdir race
      }
    }
    this.filePath = path.join(stateDir, 'saved_backtests.json');
    this.loadFromDisk();

    if (isPostgresConfigured()) {
      this.pgSyncPromise = this.syncFromPostgres().catch((err) => {
        console.warn('[BacktestStore] PG initial sync warning:', err?.message || err);
      });
    }
  }

  private async ensureSynced(): Promise<void> {
    if (this.pgSyncPromise) {
      await this.pgSyncPromise;
    }
  }

  private atomicWriteJson(targetPath: string, data: unknown): void {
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

  private loadFromDisk(): void {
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

  private saveToDisk(): void {
    this.atomicWriteJson(this.filePath, Array.from(this.cache.values()));
  }

  private async syncFromPostgres(): Promise<void> {
    if (!isPostgresConfigured()) return;
    try {
      const res = await query<any>(`SELECT * FROM saved_backtests ORDER BY created_at DESC`);
      if (res.rows.length === 0 && this.cache.size > 0) {
        for (const rec of Array.from(this.cache.values())) {
          await this.upsertPostgres(rec);
        }
        return;
      }

      for (const r of res.rows) {
        const rec: SavedBacktestRecord = {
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
          report: typeof r.report === 'object' && r.report ? r.report : {},
          viewsCount: parseInt(r.views_count, 10) || 0,
          createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
          updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : new Date().toISOString(),
        };
        this.cache.set(rec.id, rec);
      }
      this.saveToDisk();
    } catch (err: any) {
      console.warn('[BacktestStore] syncFromPostgres error:', err?.message || err);
    }
  }

  private async upsertPostgres(rec: SavedBacktestRecord): Promise<void> {
    if (!isPostgresConfigured()) return;
    try {
      await query(
        `INSERT INTO saved_backtests (
          id, share_token, user_id, author_name, title, strategy, mode, ticker, timeframe,
          start_date, end_date, is_public, include_config, params, summary, dataset, report,
          views_count, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
        ON CONFLICT (id) DO UPDATE SET
          author_name = EXCLUDED.author_name,
          title = EXCLUDED.title,
          is_public = EXCLUDED.is_public,
          include_config = EXCLUDED.include_config,
          views_count = EXCLUDED.views_count,
          updated_at = EXCLUDED.updated_at`,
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
    } catch (err: any) {
      console.error('[BacktestStore] upsertPostgres error:', err?.message || err);
    }
  }

  public async listByUser(userId: string): Promise<SavedBacktestMeta[]> {
    await this.ensureSynced();
    return Array.from(this.cache.values())
      .filter((r) => r.userId === userId)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .map((r) => toMeta(r, userId));
  }

  public async saveBacktest(
    rawBody: unknown,
    callerUser: StoredUser
  ): Promise<SavedBacktestRecord> {
    await this.ensureSynced();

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

    const userExisting = Array.from(this.cache.values()).filter((r) => r.userId === callerUser.id);
    if (userExisting.length >= MAX_SAVED_PER_USER) {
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

    this.cache.set(rec.id, rec);
    this.saveToDisk();
    await this.upsertPostgres(rec);

    return {
      ...rec,
      isOwner: true,
    };
  }

  public async getByIdForUser(id: string, callerUser: StoredUser): Promise<SavedBacktestRecord> {
    await this.ensureSynced();

    if (!isValidIdentifier(id)) {
      throw new BacktestHttpError(400, 'Некорректный идентификатор бэктеста.', 'INVALID_ID');
    }

    const rec = this.cache.get(id.trim());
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
    await this.ensureSynced();

    if (!isValidIdentifier(id)) {
      throw new BacktestHttpError(400, 'Некорректный идентификатор бэктеста.', 'INVALID_ID');
    }

    if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
      throw new BacktestHttpError(400, 'Некорректные параметры обновления.', 'INVALID_BODY');
    }

    const rec = this.cache.get(id.trim());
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

    const patch = rawPatch as UpdateBacktestShareRequest;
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
    await this.upsertPostgres(rec);

    return toMeta(rec, callerUser.id);
  }

  public async deleteById(id: string, callerUser: StoredUser): Promise<void> {
    await this.ensureSynced();

    if (!isValidIdentifier(id)) {
      throw new BacktestHttpError(400, 'Некорректный идентификатор бэктеста.', 'INVALID_ID');
    }

    const rec = this.cache.get(id.trim());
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

    if (isPostgresConfigured()) {
      try {
        await query(`DELETE FROM saved_backtests WHERE id = $1`, [rec.id]);
      } catch (err: any) {
        console.error('[BacktestStore] PG delete error:', err?.message || err);
      }
    }
  }

  public async getSharedByToken(
    shareToken: string,
    callerUserId?: string
  ): Promise<SavedBacktestRecord> {
    await this.ensureSynced();

    if (!isValidIdentifier(shareToken)) {
      throw new BacktestHttpError(400, 'Некорректная ссылка на бэктест.', 'INVALID_SHARE_TOKEN');
    }

    const token = shareToken.trim();
    const rec = Array.from(this.cache.values()).find((r) => r.shareToken === token);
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

    // Increment public view counter for non-owners
    if (!isOwner) {
      rec.viewsCount = (rec.viewsCount || 0) + 1;
      this.cache.set(rec.id, rec);
      this.saveToDisk();
      if (isPostgresConfigured()) {
        query(`UPDATE saved_backtests SET views_count = $1 WHERE id = $2`, [
          rec.viewsCount,
          rec.id,
        ]).catch(() => {});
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
    await this.ensureSynced();
    if (!isValidIdentifier(id)) return null;
    return this.cache.get(id.trim()) || null;
  }

  public getRecordIfOwnedSync(id: string, ownerUserId: string): SavedBacktestRecord | null {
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
