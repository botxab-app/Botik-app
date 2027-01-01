import fs from 'fs';
import path from 'path';
import { query, isPostgresConfigured } from './db';
import { userStore } from './userStore';
import { bonusService } from './bonusService';
import { botProcessManager } from './botProcessManager';
import { notificationDispatcher } from './notifications/notificationDispatcher';
import { backtestStore } from './backtestStore';
import { SavedBacktestMeta, SavedBacktestRecord } from '../types/backtest';
import {
  MarketplaceAuthorProfile,
  MarketplaceSourceBotStatus,
  PresetConfig,
  PublicMarketplacePreset,
  VerifiedBacktestSummary
} from '../types/bot';
import { resolvePresetTradeMode } from '../utils/presetTradeMode';
import {
  buildMarketplaceSparkline,
  countExternalPurchases,
  getSourceBotStatusSortWeight,
  isLegacySyntheticSparkline,
} from '../utils/marketplaceActivity';
import { presetFavoritesService } from './presetFavoritesService';

function buildVerifiedBacktestSummary(
  rec: Pick<
    SavedBacktestMeta,
    'id' | 'title' | 'ticker' | 'strategy' | 'timeframe' | 'mode' | 'startDate' | 'endDate' | 'summary'
  >
): VerifiedBacktestSummary {
  return {
    backtestId: rec.id,
    title: rec.title,
    ticker: rec.ticker,
    strategy: rec.strategy,
    timeframe: rec.timeframe,
    mode: rec.mode,
    startDate: rec.startDate,
    endDate: rec.endDate,
    netProfitPct: Number(rec.summary?.net_profit_pct ?? 0),
    maxDrawdownPct: Number(rec.summary?.max_drawdown_pct ?? 0),
    winRatePct: Number(rec.summary?.win_rate_pct ?? 0),
    totalTrades: Number(rec.summary?.total_trades ?? 0),
    cyclesCompleted:
      typeof rec.summary?.cycles_completed === 'number'
        ? rec.summary.cycles_completed
        : undefined,
  };
}

export interface MarketplacePresetRecord {
  id: string;
  authorId: string;
  authorName: string;
  priceBonus: number;
  pnlPct: number;
  tradesCount: number;
  cyclesCompleted: number;
  purchasesCount: number;
  sparkline: number[];
  sparklineIsEstimated?: boolean;
  lastTradeAt?: string;
  lastActivityAt?: string;
  presetConfig: PresetConfig;
  purchasedBy: string[];
  createdAt: string;
  updatedAt: string;
}

const SEED_MARKETPLACE_PRESETS: MarketplacePresetRecord[] = [];

function normalizeIsoTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}/.test(trimmed)
    ? trimmed.replace(/\s+UTC$/i, '').replace(' ', 'T') + 'Z'
    : trimmed;
  const ms = Date.parse(normalized);
  if (Number.isNaN(ms)) return undefined;
  return new Date(ms).toISOString();
}

function pickLatestIso(...candidates: Array<string | undefined>): string | undefined {
  let bestIso: string | undefined;
  let bestMs = -Infinity;
  for (const c of candidates) {
    const iso = normalizeIsoTimestamp(c);
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (ms > bestMs) {
      bestMs = ms;
      bestIso = iso;
    }
  }
  return bestIso;
}

function readTailText(filePath: string, maxBytes = 256 * 1024): string {
  const stat = fs.statSync(filePath);
  if (!stat.size) return '';
  if (stat.size <= maxBytes) {
    return fs.readFileSync(filePath, 'utf-8');
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
    return buf.toString('utf-8');
  } finally {
    fs.closeSync(fd);
  }
}

function parseRuNumber(raw: string): number {
  const cleaned = raw.replace(/\s+/g, '').replace(/,/g, '');
  const val = Number(cleaned);
  return Number.isFinite(val) ? val : NaN;
}

class MarketplaceService {
  private filePath: string;
  private cache: Map<string, MarketplacePresetRecord> = new Map();
  private presetLocks: Map<string, Promise<void>> = new Map();

  private async withPresetLock<T>(marketplaceId: string, fn: () => Promise<T>): Promise<T> {
    const key = String(marketplaceId || '').trim() || 'default';
    const prev = this.presetLocks.get(key) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current, () => current);
    this.presetLocks.set(key, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.presetLocks.get(key) === tail) {
        this.presetLocks.delete(key);
      }
    }
  }

  constructor() {
    const stateDir = path.join(process.cwd(), 'state');
    if (!fs.existsSync(stateDir)) {
      try {
        fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      } catch (_) {}
    }
    this.filePath = path.join(stateDir, 'marketplace_presets.json');
    this.loadFromDisk();
    this.syncUserMarketplacePresets();
    if (isPostgresConfigured()) {
      this.syncFromPostgres()
        .then(() => {
          this.syncUserMarketplacePresets();
        })
        .catch((err) => {
          console.warn('[MarketplaceService] PG initial sync warning:', err.message);
        });
    }
  }

  private atomicWriteJson(targetPath: string, data: any): void {
    const tempPath = `${targetPath}.tmp.${Date.now()}.${Math.random().toString(36).substring(2, 6)}`;
    try {
      fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tempPath, targetPath);
    } catch (err: any) {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch (_) {}
      console.error(`[MarketplaceService] Failed to write ${targetPath}:`, err.message);
    }
  }

  private loadFromDisk(): void {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8');
        const list: MarketplacePresetRecord[] = JSON.parse(raw);
        if (Array.isArray(list)) {
          let removedSeed = false;
          for (const item of list) {
            if (!item || typeof item.id !== 'string') continue;
            if (item.id.startsWith('mkt-seed-')) {
              removedSeed = true;
              continue;
            }
            this.cache.set(item.id, item);
          }
          if (removedSeed) {
            this.saveToDisk();
          }
          return;
        }
      }
    } catch (e) {
      console.error('[MarketplaceService] Error loading marketplace_presets.json:', e);
    }

    for (const seed of SEED_MARKETPLACE_PRESETS) {
      this.cache.set(seed.id, { ...seed });
    }
    this.saveToDisk();
  }

  private saveToDisk(): void {
    const list = Array.from(this.cache.values());
    this.atomicWriteJson(this.filePath, list);
  }

  private async syncFromPostgres(): Promise<void> {
    if (!isPostgresConfigured()) return;
    try {
      await query(`DELETE FROM marketplace_presets WHERE id LIKE 'mkt-seed-%'`);
      const res = await query<any>(`SELECT * FROM marketplace_presets ORDER BY created_at DESC`);
      if (res.rows.length === 0 && this.cache.size > 0) {
        for (const item of Array.from(this.cache.values())) {
          if (!item.id.startsWith('mkt-seed-')) {
            await this.upsertPostgres(item);
          }
        }
      } else {
        for (const r of res.rows) {
          if (typeof r.id === 'string' && r.id.startsWith('mkt-seed-')) continue;
          const rec: MarketplacePresetRecord = {
            id: r.id,
            authorId: r.author_id,
            authorName: r.author_name,
            priceBonus: parseFloat(r.price_bonus) || 0,
            pnlPct: parseFloat(r.pnl_pct) || 0,
            tradesCount: parseInt(r.trades_count, 10) || 0,
            cyclesCompleted: parseInt(r.cycles_completed, 10) || 0,
            purchasesCount: parseInt(r.purchases_count, 10) || 0,
            sparkline: Array.isArray(r.sparkline) ? r.sparkline : [],
            presetConfig: typeof r.preset_config === 'object' ? r.preset_config : JSON.parse(r.preset_config || '{}'),
            purchasedBy: Array.isArray(r.purchased_by) ? r.purchased_by : [],
            createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
            updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : new Date().toISOString()
          };
          this.cache.set(rec.id, rec);
        }
        this.saveToDisk();
      }
    } catch (err: any) {
      console.warn('[MarketplaceService] syncFromPostgres error:', err.message);
    }
  }

  private async upsertPostgres(rec: MarketplacePresetRecord): Promise<void> {
    if (!isPostgresConfigured()) return;
    try {
      await query(
        `INSERT INTO marketplace_presets (
          id, author_id, author_name, price_bonus, pnl_pct, trades_count, cycles_completed,
          purchases_count, sparkline, preset_config, purchased_by, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        ON CONFLICT (id) DO UPDATE SET
          price_bonus = EXCLUDED.price_bonus,
          pnl_pct = EXCLUDED.pnl_pct,
          trades_count = EXCLUDED.trades_count,
          cycles_completed = EXCLUDED.cycles_completed,
          purchases_count = EXCLUDED.purchases_count,
          sparkline = EXCLUDED.sparkline,
          preset_config = EXCLUDED.preset_config,
          purchased_by = EXCLUDED.purchased_by,
          updated_at = EXCLUDED.updated_at`,
        [
          rec.id,
          rec.authorId,
          rec.authorName,
          rec.priceBonus,
          rec.pnlPct,
          rec.tradesCount,
          rec.cyclesCompleted,
          rec.purchasesCount,
          JSON.stringify(rec.sparkline || []),
          JSON.stringify(rec.presetConfig || {}),
          JSON.stringify(rec.purchasedBy || []),
          rec.createdAt,
          rec.updatedAt
        ]
      );
    } catch (err: any) {
      console.error('[MarketplaceService] upsertPostgres error:', err.message);
    }
  }

  private hashCode(str: string): number {
    let h = 0;
    for (let i = 0; i < str.length; i++) {
      h = (Math.imul(31, h) + str.charCodeAt(i)) | 0;
    }
    return h;
  }

  /**
   * Detects whether stored metrics were generated by the legacy hash fallback formula
   */
  private isLegacySyntheticMetrics(
    sourceBotId?: string,
    pnlPct?: number,
    tradesCount?: number,
    cyclesCompleted?: number
  ): boolean {
    const legacyPnl = Number((18.4 + (Math.abs(this.hashCode(sourceBotId || 'bot')) % 650) / 10).toFixed(2));
    const legacyTrades = Math.max(5, (Math.abs(this.hashCode(sourceBotId || 'trades')) % 28) + 5);
    const legacyCycles = Math.max(3, (Math.abs(this.hashCode(sourceBotId || 'cycles')) % 14) + 3);

    if (typeof pnlPct === 'number' && Math.abs(pnlPct - legacyPnl) < 0.001) {
      if (tradesCount === legacyTrades || cyclesCompleted === legacyCycles) {
        return true;
      }
    }
    return false;
  }

  /**
   * Real trading verification: Bots with at least 1 completed trade/cycle
   * can be published to the Marketplace showcase (both positive and negative real PnL).
   */
  public hasVerifiedPerformance(
    botType: string | undefined,
    metrics: { pnlPct: number; tradesCount: number; cyclesCompleted: number }
  ): boolean {
    if (typeof metrics.pnlPct !== 'number' || Number.isNaN(metrics.pnlPct)) {
      return false;
    }
    if (botType === 'multik' || botType === 'futures') {
      return (metrics.tradesCount || 0) >= 1;
    }
    return (metrics.cyclesCompleted || 0) >= 1 || (metrics.tradesCount || 0) >= 1;
  }

  /**
   * Resolves the current runtime status of the author's source bot without exposing private bot IDs.
   */
  private resolveSourceBotStatus(
    authorId: string,
    sourceBotId?: string
  ): MarketplaceSourceBotStatus {
    const cleanBotId = typeof sourceBotId === 'string' ? sourceBotId.trim() : '';
    if (!cleanBotId) {
      return 'unknown';
    }

    try {
      const proc = botProcessManager.getBotProcessStatusCached(cleanBotId, '', '', 2000);
      if (proc?.status === 'running') {
        return 'running';
      }
    } catch (_) {}

    const authorUser = userStore.findById(authorId);
    if (authorUser && Array.isArray(authorUser.bots)) {
      const existsOnAuthor = authorUser.bots.some(
        (b: any) => b && String(b.id) === cleanBotId
      );
      return existsOnAuthor ? 'stopped' : 'archived';
    }

    const foundBot = userStore.findBotById(cleanBotId);
    if (foundBot) {
      return 'stopped';
    }

    return 'unknown';
  }

  /**
   * Reads strictly real live or disk metrics from the source bot without synthetic fallbacks
   */
  private resolveBotMetrics(
    sourceBotId?: string,
    walletE = 0,
    fallbackPnl?: number,
    fallbackTrades?: number,
    fallbackCycles?: number
  ): {
    pnlPct: number;
    tradesCount: number;
    cyclesCompleted: number;
    sparklineSeries?: number[];
    lastTradeAt?: string;
    stateUpdatedAt?: string;
  } {
    const isSyntheticFallback = this.isLegacySyntheticMetrics(
      sourceBotId,
      fallbackPnl,
      fallbackTrades,
      fallbackCycles
    );

    let pnlPct = !isSyntheticFallback && typeof fallbackPnl === 'number' ? Number(fallbackPnl.toFixed(2)) : 0;
    let tradesCount = !isSyntheticFallback && typeof fallbackTrades === 'number' && fallbackTrades >= 0 ? Math.floor(fallbackTrades) : 0;
    let cyclesCompleted = !isSyntheticFallback && typeof fallbackCycles === 'number' && fallbackCycles >= 0 ? Math.floor(fallbackCycles) : 0;
    let sparklineSeries: number[] | undefined = undefined;
    let lastTradeAt: string | undefined = undefined;
    let stateUpdatedAt: string | undefined = undefined;

    if (sourceBotId) {
      try {
        const statePath = botProcessManager.getBotStatePath(sourceBotId);
        const workdir = path.dirname(statePath);
        let st: any = undefined;
        if (fs.existsSync(statePath)) {
          const raw = fs.readFileSync(statePath, 'utf-8');
          st = JSON.parse(raw);
        } else {
          const storedBot = userStore.findBotById(sourceBotId);
          if (storedBot?.state && typeof storedBot.state === 'object') {
            st = storedBot.state;
          }
        }

        if (st && typeof st === 'object') {
          stateUpdatedAt = normalizeIsoTimestamp(st.updated_at || st.updatedAt);

          const isFuturesBot = st.bot_type === 'futures' || Boolean(st.futures_state);
          const isMultikBot = st.bot_type === 'multik' || isFuturesBot || Boolean(st.multik_state);
          const stateMarginPerContract = Number(st.futures_state?.initial_margin || st.initial_margin || 0);
          const realizedRub = parseFloat(st.total_realized_profit ?? st.totalPnlRub ?? 0) || 0;
          const investedRub = parseFloat(st.current_invested ?? st.currentInvested ?? 0) || 0;
          const effectiveCapRub = parseFloat(st.effective_capital ?? st.effectiveCapital ?? 0) || 0;

          // 1. Check execution_history in realized_pl_state.json (Multik / Futures exact trade-by-trade PnL%)
          let histPnlPct: number | undefined = undefined;
          let histAvgCap = 0;
          const plPath = path.join(workdir, 'realized_pl_state.json');
          if (fs.existsSync(plPath)) {
            try {
              const plData = JSON.parse(fs.readFileSync(plPath, 'utf-8'));
              const hist = Array.isArray(plData?.execution_history) ? plData.execution_history : [];
              if (hist.length > 0) {
                let sumPct = 0;
                let sumRub = 0;
                let validCnt = 0;
                const caps: number[] = [];
                const cumulativeSeries: number[] = [];
                for (const item of hist) {
                  lastTradeAt = pickLatestIso(lastTradeAt, item?.timestamp || item?.createdAt || item?.time);
                  const q = Number(item?.quantity || 0);
                  const ep = Number(item?.entry_price || item?.price || 0);
                  const plVal = Number(item?.pl || 0);
                  const itemCap = Number(item?.capital || 0);
                  const itemMargin = Number(item?.initial_margin || stateMarginPerContract || 0);
                  const cap = itemCap > 0 ? itemCap : (isFuturesBot && itemMargin > 0 ? q * itemMargin : q * ep);
                  sumRub += plVal;
                  if (!isMultikBot && walletE > 0) {
                    cumulativeSeries.push(Number(((sumRub / walletE) * 100).toFixed(2)));
                    validCnt++;
                  } else if (cap > 0) {
                    sumPct += (plVal / cap) * 100;
                    caps.push(cap);
                    cumulativeSeries.push(Number(sumPct.toFixed(2)));
                    validCnt++;
                  }
                }
                if (validCnt > 0) {
                  if (caps.length > 0) {
                    histPnlPct = Number(sumPct.toFixed(2));
                    histAvgCap = caps.reduce((a, b) => a + b, 0) / caps.length;
                  }
                  if (cumulativeSeries.length >= 1) {
                    sparklineSeries = [0, ...cumulativeSeries];
                  }
                }
              }
            } catch (_) {}
          }

          // 2. Check trades_history.json (Antigeil & synced closed trades)
          const tradesHistPath = path.join(workdir, 'trades_history.json');
          if ((!sparklineSeries || !lastTradeAt) && fs.existsSync(tradesHistPath)) {
            try {
              const list = JSON.parse(fs.readFileSync(tradesHistPath, 'utf-8'));
              if (Array.isArray(list) && list.length > 0) {
                const sorted = [...list].sort((a, b) => {
                  const ta = Date.parse(normalizeIsoTimestamp(a?.createdAt || a?.timestamp) || '') || 0;
                  const tb = Date.parse(normalizeIsoTimestamp(b?.createdAt || b?.timestamp) || '') || 0;
                  return ta - tb;
                });

                let sumRub = 0;
                let sumPct = 0;
                const cumulativeSeries: number[] = [];
                for (const item of sorted) {
                  const itemTs = normalizeIsoTimestamp(item?.createdAt || item?.timestamp);
                  const pnlRub = Number(item?.realizedPnlRub ?? item?.realized_pnl_rub ?? 0);
                  const pnlPctVal = Number(item?.realizedPnlPct ?? item?.realized_pnl_pct ?? 0);
                  const isCloseTrade =
                    item?.side === 'SELL' ||
                    item?.tradeType === 'take_profit' ||
                    item?.trade_type === 'take_profit' ||
                    Math.abs(pnlRub) > 0.0001 ||
                    Math.abs(pnlPctVal) > 0.0001;

                  if (itemTs) {
                    lastTradeAt = pickLatestIso(lastTradeAt, itemTs);
                  }
                  if (!isCloseTrade) continue;

                  if (!isMultikBot && walletE > 0 && Math.abs(pnlRub) > 0.0001) {
                    sumRub += pnlRub;
                    cumulativeSeries.push(Number(((sumRub / walletE) * 100).toFixed(2)));
                  } else if (Math.abs(pnlPctVal) > 0.0001) {
                    sumPct += pnlPctVal;
                    cumulativeSeries.push(Number(sumPct.toFixed(2)));
                  } else if (effectiveCapRub > 0 && Math.abs(pnlRub) > 0.0001) {
                    sumRub += pnlRub;
                    cumulativeSeries.push(Number(((sumRub / effectiveCapRub) * 100).toFixed(2)));
                  }
                }

                if (!sparklineSeries && cumulativeSeries.length >= 1) {
                  sparklineSeries = [0, ...cumulativeSeries];
                }
              }
            } catch (_) {}
          }

          // 3. Fallback for Antigeil bots: extract real closed cycles & timestamps from tail of bot.log
          const botLogPath = path.join(workdir, 'bot.log');
          if ((!sparklineSeries || !lastTradeAt) && fs.existsSync(botLogPath)) {
            try {
              const tail = readTailText(botLogPath, 256 * 1024);
              const lines = tail.split(/\r?\n/);
              const cumulativeSeries: number[] = [];
              let runningRub = 0;
              const baseCapForLog = walletE > 0 ? walletE : effectiveCapRub > 0 ? effectiveCapRub : investedRub;

              for (const line of lines) {
                if (!line.includes('ТЕЙК-ПРОФИТ ВЫПОЛНЕН') && !line.includes('Всего накоплено:')) {
                  continue;
                }
                const tsMatch = line.match(/(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})/);
                if (tsMatch) {
                  lastTradeAt = pickLatestIso(lastTradeAt, tsMatch[1]);
                }

                const totalMatch = line.match(/Всего накоплено:\s*([+-]?[\d\s,.]+)\s*₽/i);
                if (totalMatch && baseCapForLog > 0) {
                  const totalRub = parseRuNumber(totalMatch[1]);
                  if (Number.isFinite(totalRub)) {
                    cumulativeSeries.push(Number(((totalRub / baseCapForLog) * 100).toFixed(2)));
                    continue;
                  }
                }

                const cycleMatch = line.match(/Профит(?:\s+цикла)?:\s*([+-]?[\d\s,.]+)\s*₽/i);
                if (cycleMatch && baseCapForLog > 0) {
                  const deltaRub = parseRuNumber(cycleMatch[1]);
                  if (Number.isFinite(deltaRub)) {
                    runningRub += deltaRub;
                    cumulativeSeries.push(Number(((runningRub / baseCapForLog) * 100).toFixed(2)));
                  }
                }
              }

              if (!sparklineSeries && cumulativeSeries.length >= 1) {
                sparklineSeries = [0, ...cumulativeSeries];
              }
            } catch (_) {}
          }

          if (!isMultikBot && walletE > 0 && realizedRub !== 0) {
            // Classic Antigeil with fixed budget E
            pnlPct = Number(((realizedRub / walletE) * 100).toFixed(2));
          } else if (typeof st.total_pnl_pct === 'number' && st.total_pnl_pct !== 0) {
            // Exact PnL % computed by Python bot from trade history
            pnlPct = Number(st.total_pnl_pct.toFixed(2));
          } else if (histPnlPct !== undefined && histPnlPct !== 0) {
            // Retroactively computed exact PnL % from realized_pl_state.json execution_history
            pnlPct = histPnlPct;
          } else if (realizedRub !== 0) {
            const baseCap =
              walletE > 0
                ? walletE
                : effectiveCapRub > 0
                  ? effectiveCapRub
                  : histAvgCap > 0
                    ? histAvgCap
                    : investedRub > 0
                      ? investedRub
                      : 0;
            if (baseCap > 0) {
              pnlPct = Number(((realizedRub / baseCap) * 100).toFixed(2));
            } else if (typeof st.totalPnlPct === 'number') {
              pnlPct = Number(st.totalPnlPct.toFixed(2));
            }
          } else if (typeof st.totalPnlPct === 'number') {
            pnlPct = Number(st.totalPnlPct.toFixed(2));
          } else {
            pnlPct = 0;
          }

          if (typeof st.cycles_completed === 'number') {
            cyclesCompleted = Math.max(0, Math.floor(st.cycles_completed));
          } else {
            cyclesCompleted = 0;
          }

          if (typeof st.trades_count === 'number') {
            tradesCount = Math.max(0, Math.floor(st.trades_count));
          } else if (st.multik_state && typeof st.multik_state.trades_count === 'number') {
            tradesCount = Math.max(0, Math.floor(st.multik_state.trades_count));
          } else if (typeof st.cycles_completed === 'number') {
            tradesCount = Math.max(0, Math.floor(st.cycles_completed));
          } else {
            tradesCount = 0;
          }
        }
      } catch (_) {}
    }

    return { pnlPct, tradesCount, cyclesCompleted, sparklineSeries, lastTradeAt, stateUpdatedAt };
  }

  /**
   * Reconciles user customPresets and existing showcase records:
   * - Cleans up accidental purchased clones
   * - Removes any user showcase presets that had synthetic/zero-activity metrics
   * - Syncs real bot metrics (both positive and negative PnL) for active presets
   */
  public syncUserMarketplacePresets(userId?: string): void {
    try {
      let cacheChanged = false;

      // 1. Clean up accidental purchased clones AND unverified/synthetic user showcase entries
      for (const [id, rec] of Array.from(this.cache.entries())) {
        if (id.startsWith('mkt-seed-')) {
          this.cache.delete(id);
          cacheChanged = true;
          if (isPostgresConfigured()) {
            query(`DELETE FROM marketplace_presets WHERE id = $1`, [id]).catch(() => {});
          }
          continue;
        }

        const cfg = rec.presetConfig;
        const isAccidentalPurchasedClone =
          Boolean(cfg?.purchasedFromId) ||
          Boolean(cfg?.id && cfg.id.startsWith('purchased-'));

        const realMetrics = this.resolveBotMetrics(
          cfg?.sourceBotId,
          cfg?.recommendedWallet,
          rec.pnlPct,
          rec.tradesCount,
          rec.cyclesCompleted
        );
        const isVerified = this.hasVerifiedPerformance(cfg?.botType, realMetrics);

        if (isAccidentalPurchasedClone || !isVerified) {
          this.cache.delete(id);
          cacheChanged = true;
          if (isPostgresConfigured()) {
            query(`DELETE FROM marketplace_presets WHERE id = $1`, [id]).catch(() => {});
          }
          continue;
        }

        const existingHasRealSeries =
          Array.isArray(rec.sparkline) &&
          rec.sparkline.length > 2 &&
          !rec.sparklineIsEstimated &&
          !isLegacySyntheticSparkline(rec.sparkline, rec.pnlPct);

        const sparklineRes = realMetrics.sparklineSeries
          ? buildMarketplaceSparkline(realMetrics.pnlPct, realMetrics.sparklineSeries)
          : existingHasRealSeries
            ? { points: rec.sparkline, isEstimated: false }
            : buildMarketplaceSparkline(realMetrics.pnlPct);

        const normalizedPurchasesCount = countExternalPurchases(
          rec.purchasedBy,
          rec.authorId,
          rec.purchasesCount
        );
        const nextLastTradeAt = pickLatestIso(rec.lastTradeAt, realMetrics.lastTradeAt);
        const nextLastActivityAt = pickLatestIso(
          rec.lastActivityAt,
          nextLastTradeAt,
          realMetrics.stateUpdatedAt
        );

        const sparklineOutdated =
          JSON.stringify(rec.sparkline) !== JSON.stringify(sparklineRes.points) ||
          Boolean(rec.sparklineIsEstimated) !== sparklineRes.isEstimated;

        // Update showcase record if real bot metrics, sparkline, activity date, or copy counter changed
        if (
          rec.pnlPct !== realMetrics.pnlPct ||
          rec.tradesCount !== realMetrics.tradesCount ||
          rec.cyclesCompleted !== realMetrics.cyclesCompleted ||
          rec.purchasesCount !== normalizedPurchasesCount ||
          rec.lastTradeAt !== nextLastTradeAt ||
          rec.lastActivityAt !== nextLastActivityAt ||
          sparklineOutdated
        ) {
          rec.pnlPct = realMetrics.pnlPct;
          rec.tradesCount = realMetrics.tradesCount;
          rec.cyclesCompleted = realMetrics.cyclesCompleted;
          rec.purchasesCount = normalizedPurchasesCount;
          rec.sparkline = sparklineRes.points;
          rec.sparklineIsEstimated = sparklineRes.isEstimated;
          rec.lastTradeAt = nextLastTradeAt;
          rec.lastActivityAt = nextLastActivityAt;
          rec.presetConfig = {
            ...rec.presetConfig,
            pnlPct: realMetrics.pnlPct,
            tradesCount: realMetrics.tradesCount,
            cyclesCompleted: realMetrics.cyclesCompleted,
          };
          this.cache.set(id, rec);
          this.upsertPostgres(rec).catch(() => {});
          cacheChanged = true;
        }
      }

      const users = userId ? [userStore.findById(userId)].filter(Boolean) : userStore.getUsers();

      for (const u of users) {
        if (!u || !Array.isArray(u.customPresets)) continue;
        let userPresetsChanged = false;

        const updatedCustomPresets = u.customPresets.map((preset) => {
          if (!preset) return preset;

          const isPurchasedCopy =
            Boolean(preset.purchasedFromId) ||
            Boolean(preset.id && preset.id.startsWith('purchased-')) ||
            Boolean(preset.authorId && preset.authorId !== u.id);

          // Fix any purchased preset that mistakenly inherited isMarketplace: true
          if (isPurchasedCopy) {
            if (preset.isMarketplace || preset.marketplaceId) {
              userPresetsChanged = true;
              const { marketplaceId, ...rest } = preset;
              return {
                ...rest,
                isMarketplace: false,
              };
            }
            return preset;
          }

          // Reconcile real metrics for user's own preset
          const metrics = this.resolveBotMetrics(
            preset.sourceBotId,
            preset.recommendedWallet,
            preset.pnlPct,
            preset.tradesCount,
            preset.cyclesCompleted
          );
          const isVerified = this.hasVerifiedPerformance(preset.botType, metrics);

          // If preset had legacy synthetic metrics or 0 completed trades, clean it up
          if (preset.isMarketplace && !isVerified) {
            userPresetsChanged = true;
            const { marketplaceId, ...rest } = preset;
            return {
              ...rest,
              isMarketplace: false,
              pnlPct: metrics.pnlPct,
              tradesCount: metrics.tradesCount,
              cyclesCompleted: metrics.cyclesCompleted,
            };
          }

          if (
            preset.pnlPct !== metrics.pnlPct ||
            preset.tradesCount !== metrics.tradesCount ||
            preset.cyclesCompleted !== metrics.cyclesCompleted
          ) {
            userPresetsChanged = true;
            preset = {
              ...preset,
              pnlPct: metrics.pnlPct,
              tradesCount: metrics.tradesCount,
              cyclesCompleted: metrics.cyclesCompleted,
            };
          }

          if (!preset.isMarketplace) return preset;

          const alreadyExists = Array.from(this.cache.values()).some(
            (r) =>
              r.id === preset.marketplaceId ||
              (r.authorId === u.id && r.presetConfig.id === preset.id)
          );

          if (!alreadyExists && isVerified) {
            const now = preset.createdAt || new Date().toISOString();
            const mktId = preset.marketplaceId || `mkt-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
            const cleanPrice = Math.max(0, Math.round(Number(preset.priceBonus) || 0));
            const ownedBt = preset.verifiedBacktestId
              ? backtestStore.getRecordIfOwnedSync(preset.verifiedBacktestId, u.id)
              : null;

            const enrichedPreset: PresetConfig = {
              ...preset,
              isCustom: true,
              isMarketplace: true,
              marketplaceId: mktId,
              priceBonus: cleanPrice,
              authorId: u.id,
              authorName: u.name || 'Трейдер',
              authorAvatar: u.avatar || preset.authorAvatar,
              pnlPct: metrics.pnlPct,
              tradesCount: metrics.tradesCount,
              cyclesCompleted: metrics.cyclesCompleted,
              verifiedBacktestId: ownedBt ? ownedBt.id : undefined,
              verifiedBacktestSummary: ownedBt ? buildVerifiedBacktestSummary(ownedBt) : undefined,
            };

            const initialSparkline = buildMarketplaceSparkline(metrics.pnlPct, metrics.sparklineSeries);
            const rec: MarketplacePresetRecord = {
              id: mktId,
              authorId: u.id,
              authorName: u.name || 'Трейдер',
              priceBonus: cleanPrice,
              pnlPct: metrics.pnlPct,
              tradesCount: metrics.tradesCount,
              cyclesCompleted: metrics.cyclesCompleted,
              purchasesCount: 0,
              sparkline: initialSparkline.points,
              sparklineIsEstimated: initialSparkline.isEstimated,
              lastTradeAt: metrics.lastTradeAt,
              lastActivityAt: pickLatestIso(metrics.lastTradeAt, metrics.stateUpdatedAt, now),
              presetConfig: enrichedPreset,
              purchasedBy: [],
              createdAt: now,
              updatedAt: new Date().toISOString(),
            };

            this.cache.set(mktId, rec);
            this.upsertPostgres(rec).catch(() => {});
            cacheChanged = true;

            // In PG-only BacktestStore mode (no RAM cache), hydrate verified backtest metadata asynchronously
            if (!ownedBt && preset.verifiedBacktestId) {
              const targetBtId = preset.verifiedBacktestId;
              const targetUserId = u.id;
              void backtestStore
                .getMetaIfOwned(targetBtId, targetUserId)
                .then((btMeta) => {
                  if (!btMeta) return;
                  const existingRec = this.cache.get(mktId);
                  if (!existingRec) return;
                  existingRec.presetConfig = {
                    ...existingRec.presetConfig,
                    verifiedBacktestId: btMeta.id,
                    verifiedBacktestSummary: buildVerifiedBacktestSummary(btMeta),
                  };
                  existingRec.updatedAt = new Date().toISOString();
                  this.cache.set(mktId, existingRec);
                  this.upsertPostgres(existingRec).catch(() => {});
                })
                .catch(() => {});
            }
          }

          return preset;
        });

        if (userPresetsChanged) {
          userStore.saveUserData(u.id, { customPresets: updatedCustomPresets });
        }
      }

      if (cacheChanged) {
        this.saveToDisk();
      }
    } catch (e) {
      console.warn('[MarketplaceService] syncUserMarketplacePresets warning:', e);
    }
  }

  public hasPreset(marketplaceId: string): boolean {
    if (!marketplaceId || typeof marketplaceId !== 'string') return false;
    return this.cache.has(marketplaceId.trim());
  }

  public getExistingMarketplaceIds(): Set<string> {
    return new Set(this.cache.keys());
  }

  /**
   * Returns public marketplace presets with sensitive parameters stripped for unpurchased items.
   * Optionally filtered by exact authorId.
   */
  public getPublicPresets(callerUserId?: string, authorId?: string): PublicMarketplacePreset[] {
    this.syncUserMarketplacePresets();

    const normalizedAuthorId =
      typeof authorId === 'string' && authorId.trim().length > 0 && authorId.trim().length <= 128
        ? authorId.trim()
        : undefined;

    const rawList = Array.from(this.cache.values());
    const filteredList = normalizedAuthorId
      ? rawList.filter((rec) => rec.authorId === normalizedAuthorId)
      : rawList;

    const enriched = filteredList.map((rec) => {
      const isAuthor = Boolean(callerUserId && rec.authorId === callerUserId);
      const isPurchased = Boolean(callerUserId && (isAuthor || rec.purchasedBy.includes(callerUserId)));
      const cfg = rec.presetConfig;
      const authorUser = userStore.findById(rec.authorId);
      const resolvedAvatar = authorUser?.avatar || cfg.authorAvatar;

      const resolvedBotType =
        cfg.botType === 'futures' ? 'futures' : cfg.botType === 'multik' ? 'multik' : 'antigeil';

      const sourceBotStatus = this.resolveSourceBotStatus(rec.authorId, cfg.sourceBotId);
      const externalPurchasesCount = countExternalPurchases(
        rec.purchasedBy,
        rec.authorId,
        rec.purchasesCount
      );

      const legacySynthetic = isLegacySyntheticSparkline(rec.sparkline, rec.pnlPct);
      const resolvedSparkline =
        !legacySynthetic && Array.isArray(rec.sparkline) && rec.sparkline.length >= 2
          ? {
              points: rec.sparkline,
              isEstimated:
                rec.sparklineIsEstimated !== undefined
                  ? rec.sparklineIsEstimated
                  : rec.sparkline.length <= 2,
            }
          : buildMarketplaceSparkline(rec.pnlPct);

      let liveStateUpdatedAt: string | undefined = undefined;
      if (cfg.sourceBotId) {
        try {
          const proc = botProcessManager.getBotProcessStatusCached(cfg.sourceBotId, '', '', 2000);
          liveStateUpdatedAt = normalizeIsoTimestamp(proc?.state?.updated_at);
        } catch (_) {}
      }

      const lastTradeAt = normalizeIsoTimestamp(rec.lastTradeAt);
      const lastActivityAt = pickLatestIso(
        lastTradeAt,
        liveStateUpdatedAt,
        rec.lastActivityAt,
        rec.updatedAt,
        rec.createdAt
      );

      const pub: PublicMarketplacePreset = {
        id: rec.id,
        name: cfg.name || 'Торговый сетап',
        icon: cfg.icon || (resolvedBotType === 'futures' ? 'Activity' : resolvedBotType === 'multik' ? 'Zap' : 'UserAvatar'),
        botType: resolvedBotType,
        tradeMode: resolvePresetTradeMode(resolvedBotType, cfg.tradeMode),
        ticker: cfg.ticker || 'SBER',
        badge: cfg.badge || (resolvedBotType === 'futures' ? 'FUTURES' : resolvedBotType === 'multik' ? 'MULTIK' : 'ANTIGEIL'),
        description: cfg.description || '',
        authorId: rec.authorId,
        authorName: authorUser?.name || rec.authorName,
        authorAvatar: resolvedAvatar,
        priceBonus: rec.priceBonus,
        pnlPct: rec.pnlPct,
        tradesCount: rec.tradesCount,
        cyclesCompleted: rec.cyclesCompleted,
        recommendedWallet: cfg.recommendedWallet || 50000,
        maxPositionPercent: cfg.maxPositionPercent || 50,
        purchasesCount: externalPurchasesCount,
        favoritesCount: presetFavoritesService.getFavoritesCount('marketplace', rec.id),
        isFavorite: presetFavoritesService.isFavorite(callerUserId, 'marketplace', rec.id),
        sparkline: resolvedSparkline.points,
        sparklineIsEstimated: resolvedSparkline.isEstimated,
        sourceBotStatus,
        lastActivityAt,
        ...(lastTradeAt ? { lastTradeAt } : {}),
        createdAt: rec.createdAt,
        isPurchased,
        isAuthor,
        ...(cfg.verifiedBacktestSummary && cfg.verifiedBacktestId
          ? { verifiedBacktest: cfg.verifiedBacktestSummary }
          : {}),
        // SECURITY: Only attach secret strategy parameters if purchased or owned by author!
        // sourceBotId (id робота автора) покупателю не нужен: по нему раньше можно было «присвоить» чужого
        // робота (создать своего с тем же id) и читать его журналы/останавливать его.
        ...(isPurchased
          ? {
              fullPreset: (() => {
                const { sourceBotId: _omitSourceBotId, ...rest } = cfg as any;
                return isAuthor ? { ...cfg, authorAvatar: resolvedAvatar } : { ...rest, authorAvatar: resolvedAvatar };
              })()
            }
          : {})
      };

      return pub;
    });

    return enriched.sort(
      (a, b) =>
        getSourceBotStatusSortWeight(b.sourceBotStatus) - getSourceBotStatusSortWeight(a.sourceBotStatus) ||
        b.purchasesCount - a.purchasesCount ||
        b.pnlPct - a.pnlPct ||
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
  }

  /**
   * Returns a strictly public Marketplace showcase profile for a specific author.
   * To prevent account enumeration and private data leakage, returns 404 when the author
   * has no currently published marketplace presets (regardless of whether the user account exists).
   */
  public getPublicAuthorProfile(
    authorId: string,
    callerUserId?: string
  ): {
    success: boolean;
    data?: MarketplaceAuthorProfile;
    error?: string;
    status?: number;
  } {
    const cleanAuthorId = typeof authorId === 'string' ? authorId.trim() : '';
    if (!cleanAuthorId || cleanAuthorId.length > 128) {
      return { success: false, status: 400, error: 'Некорректный идентификатор автора' };
    }

    const presets = this.getPublicPresets(callerUserId, cleanAuthorId);
    if (presets.length === 0) {
      return {
        success: false,
        status: 404,
        error: 'Автор не найден на витрине Маркетплейса'
      };
    }

    const authorUser = userStore.findById(cleanAuthorId);
    const primary = presets[0];

    const totalPurchases = presets.reduce((sum, p) => sum + (Number(p.purchasesCount) || 0), 0);
    const activePresets = presets.filter((p) => p.sourceBotStatus === 'running').length;
    const pnlValues = presets.map((p) => Number(p.pnlPct) || 0);
    const bestPnlPct = Number(Math.max(...pnlValues).toFixed(2));
    const avgPnlPct = Number((pnlValues.reduce((s, v) => s + v, 0) / pnlValues.length).toFixed(2));

    const botTypeSet = new Set<'antigeil' | 'multik' | 'futures'>();
    for (const p of presets) {
      botTypeSet.add(p.botType);
    }
    const botTypesOrder: Array<'multik' | 'futures' | 'antigeil'> = ['multik', 'futures', 'antigeil'];
    const botTypes = botTypesOrder.filter((t) => botTypeSet.has(t));

    // Only expose safe public profile fields (never email, role, bonusBalance, bots, or unpublished presets)
    const profile: MarketplaceAuthorProfile = {
      authorId: cleanAuthorId,
      authorName: authorUser?.name || primary.authorName || 'Трейдер',
      authorAvatar: authorUser?.avatar || primary.authorAvatar,
      memberSince: authorUser?.createdAt || primary.createdAt,
      isCurrentUser: Boolean(callerUserId && callerUserId === cleanAuthorId),
      stats: {
        totalPresets: presets.length,
        activePresets,
        totalPurchases,
        bestPnlPct,
        avgPnlPct,
        botTypes,
      },
      presets,
    };

    return { success: true, data: profile };
  }

  /**
   * Publishes a user's preset to the Marketplace
   */
  public async publishPreset(
    userId: string,
    preset: PresetConfig,
    priceBonus: number,
    liveMetrics?: { pnlPct?: number; tradesCount?: number; cyclesCompleted?: number }
  ): Promise<{ success: boolean; item?: PublicMarketplacePreset; error?: string; status?: number }> {
    const user = userStore.findById(userId);
    if (!user) {
      return { success: false, status: 401, error: 'Пользователь не найден' };
    }

    if (
      preset.purchasedFromId ||
      (preset.id && preset.id.startsWith('purchased-')) ||
      (preset.authorId && preset.authorId !== userId)
    ) {
      return {
        success: false,
        status: 403,
        error: 'Купленный в Маркетплейсе шаблон нельзя повторно выставить на продажу'
      };
    }

    // Verify optional attached backtest ownership (BOLA protection & server-computed summary)
    let verifiedBacktestId: string | undefined = undefined;
    let verifiedBacktestSummary: VerifiedBacktestSummary | undefined = undefined;
    const requestedBtId =
      typeof preset.verifiedBacktestId === 'string' ? preset.verifiedBacktestId.trim() : '';

    if (requestedBtId) {
      const btMeta = await backtestStore.getMetaByIdRaw(requestedBtId);
      if (!btMeta) {
        return {
          success: false,
          status: 404,
          error: 'Выбранный сохранённый бэктест не найден. Выберите другой отчёт или снимите привязку.'
        };
      }
      if (btMeta.userId !== userId) {
        return {
          success: false,
          status: 403,
          error: 'Доступ запрещён: к шаблону можно прикрепить только собственный бэктест.'
        };
      }
      verifiedBacktestId = btMeta.id;
      verifiedBacktestSummary = buildVerifiedBacktestSummary(btMeta);
    }

    // Источник метрик должен быть роботом самого автора. Раньше sourceBotId не проверялся: можно было
    // опубликовать шаблон с реальной доходностью чужого робота (и прочитать его state.json).
    if (preset.sourceBotId) {
      const ownsSource = Array.isArray(user.bots) && user.bots.some((b: any) => b && String(b.id) === String(preset.sourceBotId));
      if (!ownsSource) {
        return {
          success: false,
          status: 403,
          error: 'Доступ запрещён: в шаблон можно передать метрики только своего робота.'
        };
      }
    }

    const cleanPrice = Math.max(0, Math.round(Number(priceBonus) || 0));
    const metrics = this.resolveBotMetrics(
      preset.sourceBotId,
      preset.recommendedWallet,
      liveMetrics?.pnlPct ?? preset.pnlPct,
      liveMetrics?.tradesCount ?? preset.tradesCount,
      liveMetrics?.cyclesCompleted ?? preset.cyclesCompleted
    );

    if (!this.hasVerifiedPerformance(preset.botType, metrics)) {
      const reqAction = (preset.botType === 'multik' || preset.botType === 'futures') ? 'минимум 1 исполненную сделку' : 'минимум 1 завершенный цикл или сделку';
      return {
        success: false,
        status: 400,
        error: `Для публикации в Маркетплейсе робот должен иметь реальную торговую историю (${reqAction}). Сейчас у робота: сделок ${metrics.tradesCount}, циклов ${metrics.cyclesCompleted}.`
      };
    }

    const existingRecord = Array.from(this.cache.values()).find(
      (r) => r.authorId === userId && (r.presetConfig.id === preset.id || r.id === preset.marketplaceId)
    );

    const now = new Date().toISOString();
    const mktId = existingRecord ? existingRecord.id : `mkt-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;

    const enrichedPreset: PresetConfig = {
      ...preset,
      isCustom: true,
      isMarketplace: true,
      marketplaceId: mktId,
      priceBonus: cleanPrice,
      authorId: userId,
      authorName: user.name || 'Трейдер',
      authorAvatar: user.avatar || preset.authorAvatar,
      pnlPct: metrics.pnlPct,
      tradesCount: metrics.tradesCount,
      cyclesCompleted: metrics.cyclesCompleted,
      verifiedBacktestId,
      verifiedBacktestSummary,
    };

    const publishSparkline = buildMarketplaceSparkline(metrics.pnlPct, metrics.sparklineSeries);
    const existingPurchasedBy = existingRecord ? existingRecord.purchasedBy : [];
    const rec: MarketplacePresetRecord = {
      id: mktId,
      authorId: userId,
      authorName: user.name || 'Трейдер',
      priceBonus: cleanPrice,
      pnlPct: metrics.pnlPct,
      tradesCount: metrics.tradesCount,
      cyclesCompleted: metrics.cyclesCompleted,
      purchasesCount: countExternalPurchases(existingPurchasedBy, userId),
      sparkline: publishSparkline.points,
      sparklineIsEstimated: publishSparkline.isEstimated,
      lastTradeAt: pickLatestIso(existingRecord?.lastTradeAt, metrics.lastTradeAt),
      lastActivityAt: pickLatestIso(existingRecord?.lastActivityAt, metrics.lastTradeAt, metrics.stateUpdatedAt, now),
      presetConfig: enrichedPreset,
      purchasedBy: existingPurchasedBy,
      createdAt: existingRecord ? existingRecord.createdAt : now,
      updatedAt: now
    };

    this.cache.set(mktId, rec);
    this.saveToDisk();
    await this.upsertPostgres(rec);

    // Also update user's customPresets so they see it marked as published
    const currentCustom = Array.isArray(user.customPresets) ? [...user.customPresets] : [];
    const idx = currentCustom.findIndex((p: any) => p.id === preset.id);
    if (idx !== -1) {
      currentCustom[idx] = enrichedPreset;
    } else {
      currentCustom.unshift(enrichedPreset);
    }
    userStore.saveUserData(userId, { customPresets: currentCustom });

    const pubList = this.getPublicPresets(userId);
    const createdPub = pubList.find((p) => p.id === mktId);

    return {
      success: true,
      item: createdPub
    };
  }

  /**
   * Purchases/copies a Marketplace preset using bonus points, credits the seller, and adds to buyer's customPresets.
   * Serialized per preset with deterministic idempotency keys so concurrent requests cannot double-spend or double-credit.
   */
  public async buyPreset(
    buyerUserId: string,
    marketplaceId: string
  ): Promise<{
    success: boolean;
    preset?: PresetConfig;
    balanceAfter?: number;
    alreadyOwned?: boolean;
    message?: string;
    error?: string;
  }> {
    return this.withPresetLock(marketplaceId, async () => {
      const buyer = userStore.findById(buyerUserId);
      if (!buyer) {
        return { success: false, error: 'Необходима авторизация для копирования шаблона' };
      }

      const rec = this.cache.get(marketplaceId);
      if (!rec) {
        return { success: false, error: 'Шаблон не найден в Маркетплейсе' };
      }

      const isAuthor = rec.authorId === buyerUserId;
      const alreadyPurchased = isAuthor || rec.purchasedBy.includes(buyerUserId);

      if (alreadyPurchased) {
        const { sourceBotId: _hiddenSourceBotId, ...ownedPresetView } = rec.presetConfig as any;
        return {
          success: true,
          alreadyOwned: true,
          preset: isAuthor ? rec.presetConfig : ownedPresetView,
          balanceAfter: buyer.bonusBalance || 0,
          message: 'Этот шаблон уже доступен в вашей коллекции. Открываем настройки в Мастере!'
        };
      }

      const price = Math.max(0, Number(rec.priceBonus) || 0);

      // 1. Spend buyer's bonus points if price > 0 (idempotent per buyer+preset)
      let balanceAfter = buyer.bonusBalance || 0;
      if (price > 0) {
        const buyIdemKey = `mkt_buy:${rec.id}:${buyerUserId}`;
        const spendRes = await bonusService.spendBonusPoints(
          buyerUserId,
          price,
          'marketplace_purchase',
          `Покупка шаблона «${rec.presetConfig.name}» (${rec.presetConfig.ticker || 'MOEX'}) в Маркетплейсе`,
          {
            marketplaceId: rec.id,
            presetName: rec.presetConfig.name,
            authorId: rec.authorId,
            authorName: rec.authorName
          },
          buyIdemKey
        );

        if (!spendRes.success) {
          return {
            success: false,
            balanceAfter: spendRes.balanceAfter,
            error: spendRes.error || `Недостаточно бонусов для покупки (требуется ${price})`
          };
        }
        balanceAfter = spendRes.balanceAfter;

        // 2. Credit seller's bonus wallet (100% of price goes to creator, idempotent per buyer+preset)
        const seller = userStore.findById(rec.authorId);
        if (seller && seller.id !== buyerUserId) {
          const saleIdemKey = `mkt_sale:${rec.id}:${buyerUserId}`;
          const creditRes = await bonusService.creditBonusPoints(
            seller.id,
            price,
            'marketplace_sale',
            `Продажа вашего шаблона «${rec.presetConfig.name}» участнику ${buyer.name} (+${price})`,
            {
              marketplaceId: rec.id,
              presetName: rec.presetConfig.name,
              buyerId: buyerUserId,
              buyerName: buyer.name
            },
            saleIdemKey
          );

          const projectedExternalCopies = countExternalPurchases(
            [...rec.purchasedBy, buyerUserId],
            rec.authorId
          );

          if (!creditRes.deduplicated) {
            notificationDispatcher.emitEvent({
              botId: `mkt-${rec.id}`,
              userId: seller.id,
              botName: rec.presetConfig.name,
              ticker: rec.presetConfig.ticker || 'SBER',
              category: 'system',
              severity: 'info',
              title: `💎 Ваш шаблон «${rec.presetConfig.name}» купили!`,
              message: `Участник скопировал вашу стратегию в Маркетплейсе. Вам начислено +${price} бонусных баллов!`,
              details: {
                'Шаблон': rec.presetConfig.name,
                'Тикер': rec.presetConfig.ticker || 'SBER',
                'Начислено': `+${price} бонусов`,
                'Всего покупок': String(projectedExternalCopies)
              }
            }).catch(() => {});
          }
        }
      }

      // 3. Record purchase and recalculate external buyers counter (deduplicated, excludes author)
      if (!rec.purchasedBy.includes(buyerUserId)) {
        rec.purchasedBy.push(buyerUserId);
        rec.purchasesCount = countExternalPurchases(rec.purchasedBy, rec.authorId);
        rec.updatedAt = new Date().toISOString();
        this.cache.set(rec.id, rec);
        this.saveToDisk();
        await this.upsertPostgres(rec);
      }

      // 4. Add unlocked preset to buyer's customPresets (explicitly resetting marketplace publication flags)
      const freshBuyer = userStore.findById(buyerUserId) || buyer;
      const authorUser = userStore.findById(rec.authorId);
      const { marketplaceId: _ignoredMktId, sourceBotId: _ignoredSourceBotId, ...cleanPresetConfig } = rec.presetConfig as any;
      const unlockedCopy: PresetConfig = {
        ...cleanPresetConfig,
        id: `purchased-${rec.id}-${Date.now()}`,
        isCustom: true,
        isMarketplace: false,
        purchasedFromId: rec.id,
        authorId: rec.authorId,
        authorName: authorUser?.name || rec.authorName,
        authorAvatar: authorUser?.avatar || rec.presetConfig.authorAvatar,
        pnlPct: rec.pnlPct,
        tradesCount: rec.tradesCount,
        cyclesCompleted: rec.cyclesCompleted,
        purchasesCount: rec.purchasesCount,
        createdAt: new Date().toISOString()
      };

      const buyerPresets = Array.isArray(freshBuyer.customPresets) ? [...freshBuyer.customPresets] : [];
      const alreadyInCustom = buyerPresets.some((p: any) => p.purchasedFromId === rec.id || p.marketplaceId === rec.id);
      if (!alreadyInCustom) {
        buyerPresets.unshift(unlockedCopy);
        userStore.saveUserData(buyerUserId, { customPresets: buyerPresets });
      }

      return {
        success: true,
        preset: unlockedCopy,
        balanceAfter,
        message: price > 0
          ? `Шаблон «${rec.presetConfig.name}» успешно разблокирован за ${price} бонусов и добавлен в «Мои шаблоны»!`
          : `Шаблон «${rec.presetConfig.name}» успешно скопирован в «Мои шаблоны»!`
      };
    });
  }

  /**
   * Unpublishes/removes a preset from the Marketplace (Author or Admin only)
   */
  public async unpublishPreset(callerUserId: string, marketplaceId: string): Promise<{ success: boolean; error?: string }> {
    const caller = userStore.findById(callerUserId);
    if (!caller) {
      return { success: false, error: 'Требуется авторизация' };
    }

    const rec = this.cache.get(marketplaceId);
    if (!rec) {
      return { success: false, error: 'Шаблон не найден' };
    }

    if (rec.authorId !== callerUserId && caller.role !== 'admin') {
      return { success: false, error: 'Вы можете снять с публикации только собственный шаблон' };
    }

    this.cache.delete(marketplaceId);
    this.saveToDisk();
    await presetFavoritesService.removeTargetFavorites('marketplace', marketplaceId);

    if (isPostgresConfigured()) {
      try {
        await query(`DELETE FROM marketplace_presets WHERE id = $1`, [marketplaceId]);
      } catch (err: any) {
        console.error('[MarketplaceService] PG delete error:', err.message);
      }
    }

    // Update author's customPresets flag
    const author = userStore.findById(rec.authorId);
    if (author && Array.isArray(author.customPresets)) {
      const updated = author.customPresets.map((p: any) =>
        p.marketplaceId === marketplaceId ? { ...p, isMarketplace: false, marketplaceId: undefined } : p
      );
      userStore.saveUserData(author.id, { customPresets: updated });
    }

    return { success: true };
  }

  /**
   * Returns the verified backtest attached to a Marketplace preset.
   * Secret strategy parameters and indicator overlays are stripped unless caller is author or has purchased the preset.
   */
  public async getAttachedBacktest(
    marketplaceId: string,
    callerUserId?: string
  ): Promise<{
    success: boolean;
    data?: SavedBacktestRecord;
    error?: string;
    status?: number;
  }> {
    if (!marketplaceId || typeof marketplaceId !== 'string') {
      return { success: false, status: 400, error: 'Некорректный идентификатор шаблона' };
    }

    const rec = this.cache.get(marketplaceId.trim());
    if (!rec) {
      return { success: false, status: 404, error: 'Шаблон не найден в Маркетплейсе' };
    }

    const btId = rec.presetConfig?.verifiedBacktestId;
    if (!btId) {
      return { success: false, status: 404, error: 'К этому шаблону не прикреплён исторический бэктест' };
    }

    const btRec = await backtestStore.getRecordByIdRaw(btId);
    if (!btRec || btRec.userId !== rec.authorId) {
      return {
        success: false,
        status: 404,
        error: 'Прикреплённый бэктест недоступен или был удалён автором'
      };
    }

    const isAuthor = Boolean(callerUserId && rec.authorId === callerUserId);
    const isPurchased = Boolean(callerUserId && (isAuthor || rec.purchasedBy.includes(callerUserId)));
    const allowFullConfig = isAuthor || isPurchased;

    return {
      success: true,
      data: backtestStore.toMarketplaceBacktestView(btRec, allowFullConfig, isAuthor)
    };
  }
}

export const marketplaceService = new MarketplaceService();
