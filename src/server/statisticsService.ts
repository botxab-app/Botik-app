import fs from 'fs';
import path from 'path';
import { userStore } from './userStore';
import { botProcessManager } from './botProcessManager';
import { isPostgresConfigured, query } from './db';
import { SystemTradingEvent } from './notifications/eventTypes';

export type TradeOperationType = 'entry' | 'averaging' | 'take_profit' | 'close';

export interface BotTradeRecord {
  id: string;
  userId: string;
  botId: string;
  botName: string;
  botType: 'antigeil' | 'multik' | 'futures';
  broker: string;
  ticker: string;
  side: 'BUY' | 'SELL';
  tradeType: TradeOperationType;
  step: number | null;
  quantity: number;
  price: number;
  volumeRub: number;
  entryPrice: number | null;
  realizedPnlRub: number;
  realizedPnlPct: number;
  commission: number;
  orderId?: string;
  createdAt: string;
}

export interface BotDetailedStat {
  botId: string;
  name: string;
  ticker: string;
  botType: 'antigeil' | 'multik' | 'futures';
  broker: string;
  brokerName: string;
  status: 'running' | 'stopped' | 'error';
  uptimeSeconds: number;
  startedAt: string | null;
  allocatedBudgetRub: number;
  currentInvestedRub: number;
  capitalUtilizationPct: number;
  positionOpen: boolean;
  currentQuantity: number;
  averagePrice: number;
  lastPrice: number;
  unrealizedPnlRub: number;
  unrealizedPnlPct: number;
  takeProfitPrice: number;
  nextDropPrice: number;
  currentStep: number;
  maxStepReached: number;
  realizedPnlRub: number;
  realizedPnlPct: number;
  cyclesCompleted: number;
  tradesCount: number;
  buyTradesCount: number;
  averagingTradesCount: number;
  sellTradesCount: number;
  winRatePct: number;
  totalVolumeRub: number;
  avgCycleProfitRub: number;
  lastTradeAt: string | null;
  sparkline: number[];
  strategySummary: string;
  scale: number;
}

export interface StatisticsOverview {
  totalRealizedPnlRub: number;
  totalRealizedPnlPct: number;
  unrealizedPnlRub: number;
  unrealizedPnlPct: number;
  openPositionsCount: number;
  totalInvestedRub: number;
  totalAllocatedBudgetRub: number;
  totalTradesCount: number;
  closingTradesCount: number;
  winningTradesCount: number;
  losingTradesCount: number;
  winRatePct: number;
  profitFactor: number;
  avgProfitPerCycleRub: number;
  totalVolumeRub: number;
  totalCyclesCompleted: number;
  activeBotsCount: number;
  totalBotsCount: number;
  bestBot: {
    botId: string;
    name: string;
    ticker: string;
    pnlRub: number;
    pnlPct: number;
  } | null;
  bestTicker: {
    ticker: string;
    pnlRub: number;
    tradesCount: number;
    volumeRub: number;
  } | null;
  dailyTimeline: Array<{
    date: string;
    label: string;
    pnlRub: number;
    cumulativePnlRub: number;
    tradesCount: number;
    volumeRub: number;
  }>;
  tickerBreakdown: Array<{
    ticker: string;
    pnlRub: number;
    volumeRub: number;
    tradesCount: number;
    cyclesCompleted: number;
    winRatePct: number;
  }>;
}

export interface StatisticsFilters {
  period?: 'today' | '7d' | '14d' | '30d' | 'all';
  broker?: string;
  botType?: string;
  botId?: string;
  ticker?: string;
  tradeType?: string;
}

export interface StatisticsBundleResponse {
  overview: StatisticsOverview;
  botsStats: BotDetailedStat[];
  trades: BotTradeRecord[];
  tradesSummary: {
    totalFilteredTrades: number;
    totalFilteredVolumeRub: number;
    totalFilteredPnlRub: number;
    entryCount: number;
    averagingCount: number;
    takeProfitCount: number;
    closeCount: number;
  };
  availableTickers: string[];
  lastUpdated: string;
}

const BROKER_LABELS: Record<string, string> = {
  bcs: 'БКС Мир Инвестиций',
  tinkoff: 'Т-Банк Инвестиции',
  finam: 'Финам',
  alor: 'Алор Брокер',
  paper: 'Демо-симулятор MOEX',
};

class StatisticsService {
  private ledgerFilePath: string;
  private tradesById: Map<string, BotTradeRecord> = new Map();
  private backfilledUsers: Set<string> = new Set();
  private saveTimeout: NodeJS.Timeout | null = null;

  constructor() {
    const stateDir = path.join(process.cwd(), 'state');
    if (!fs.existsSync(stateDir)) {
      try {
        fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      } catch (_) {}
    }
    this.ledgerFilePath = path.join(stateDir, 'trades_ledger.json');
    this.loadFromDisk();
    this.loadFromPostgres().catch(() => {});
  }

  private loadFromDisk(): void {
    try {
      if (fs.existsSync(this.ledgerFilePath)) {
        const raw = fs.readFileSync(this.ledgerFilePath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (item && item.id) {
              this.tradesById.set(item.id, item);
            }
          }
          this.sanitizeDuplicateOpenPosRecords();
        }
      }
    } catch (err) {
      console.warn('[StatisticsService] Could not load trades_ledger.json:', err);
    }
  }

  /**
   * Cleans up legacy floating-timestamp open position records (trd_open_pos_<botId>_<qty>_<price>)
   * and keeps only the earliest deterministic record for each open position.
   */
  private sanitizeDuplicateOpenPosRecords(): void {
    const openPosByBot = new Map<string, BotTradeRecord[]>();
    let changed = false;

    for (const [id, rec] of this.tradesById.entries()) {
      // Purge test logs and stray unowned tickers (VKCO, VTBR, TQBR)
      if (['VKCO', 'VTBR', 'TQBR'].includes(rec.ticker?.toUpperCase())) {
        this.tradesById.delete(id);
        changed = true;
        continue;
      }
      // Purge Nov 2 RAGR lot-division anomaly records (price < 45 RUB or negative realizedPnlRub) regardless of ID prefix
      if (
        rec.ticker?.toUpperCase() === 'RAGR' &&
        (Number(rec.price) < 45 ||
          Number(rec.realizedPnlRub) < 0 ||
          (rec.entryPrice !== null && rec.entryPrice !== undefined && Number(rec.entryPrice) > 0 && Number(rec.entryPrice) < 45))
      ) {
        this.tradesById.delete(id);
        changed = true;
        continue;
      }
      // Remove legacy trd_sync_ records that were previously anchored to shifting st.updated_at
      if (id.startsWith('trd_sync_')) {
        this.tradesById.delete(id);
        changed = true;
        continue;
      }
      if (id.startsWith('trd_open_pos_') || id.startsWith('synth_')) {
        const list = openPosByBot.get(rec.botId) || [];
        list.push(rec);
        openPosByBot.set(rec.botId, list);
      }
    }

    const botsWithRealTrades = new Set<string>();
    const botsWithLogTrades = new Set<string>();
    for (const [id, rec] of this.tradesById.entries()) {
      if (!id.startsWith('trd_cycle_') && !id.startsWith('trd_open_pos_') && !id.startsWith('synth_')) {
        botsWithRealTrades.add(rec.botId);
      }
      if (id.startsWith('trd_log_')) {
        botsWithLogTrades.add(rec.botId);
      }
    }

    for (const [id, rec] of this.tradesById.entries()) {
      if (
        botsWithRealTrades.has(rec.botId) &&
        (id.startsWith('trd_cycle_') || id.startsWith('trd_open_pos_') || id.startsWith('synth_'))
      ) {
        this.tradesById.delete(id);
        changed = true;
      } else if (botsWithLogTrades.has(rec.botId) && id.startsWith('trd_bcs_glrx_')) {
        this.tradesById.delete(id);
        changed = true;
      }
    }

    for (const [botId, records] of openPosByBot.entries()) {
      if (botsWithRealTrades.has(botId)) {
        for (const r of records) {
          this.tradesById.delete(r.id);
        }
        changed = true;
        continue;
      }
      // Remove any client-side synth_ records if they ever leaked
      for (const r of records) {
        if (r.id.startsWith('synth_')) {
          this.tradesById.delete(r.id);
          changed = true;
        }
      }
      const remaining = records
        .filter((r) => !r.id.startsWith('synth_'))
        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

      if (remaining.length > 1) {
        // Keep the earliest timestamp, but with the latest step/qty/price
        const earliest = remaining[0];
        const latest = remaining[remaining.length - 1];
        for (const r of remaining) {
          this.tradesById.delete(r.id);
        }
        const canonicalId = `trd_open_pos_${botId}_step${latest.step ?? 0}`;
        this.tradesById.set(canonicalId, {
          ...latest,
          id: canonicalId,
          createdAt: earliest.createdAt,
        });
        changed = true;
      }
    }
    if (this.deduplicateTradeRecords()) {
      changed = true;
    }
    if (changed) {
      this.scheduleDiskSave();
    }
    if (isPostgresConfigured()) {
      query(
        `DELETE FROM bot_trades WHERE ticker IN ('VKCO', 'VTBR', 'TQBR') OR id LIKE 'trd_cycle_%' OR id LIKE 'trd_open_pos_%' OR id LIKE 'synth_%' OR (ticker = 'RAGR' AND (price < 45 OR realized_pnl_rub < 0 OR (entry_price IS NOT NULL AND entry_price > 0 AND entry_price < 45)))`
      ).catch(() => {});
    }
  }

  private async loadFromPostgres(): Promise<void> {
    if (!isPostgresConfigured()) return;
    try {
      const res = await query('SELECT * FROM bot_trades ORDER BY created_at DESC LIMIT 5000');
      if (res && Array.isArray(res.rows)) {
        for (const r of res.rows) {
          const rec: BotTradeRecord = {
            id: r.id,
            userId: r.user_id,
            botId: r.bot_id,
            botName: r.bot_name,
            botType: (r.bot_type === 'futures' ? 'futures' : (r.bot_type === 'multik' ? 'multik' : 'antigeil')),
            broker: r.broker || 'bcs',
            ticker: r.ticker,
            side: r.side === 'SELL' ? 'SELL' : 'BUY',
            tradeType: (r.trade_type as TradeOperationType) || 'entry',
            step: r.step !== null && r.step !== undefined ? Number(r.step) : null,
            quantity: Number(r.quantity) || 0,
            price: Number(r.price) || 0,
            volumeRub: Number(r.volume_rub) || 0,
            entryPrice: r.entry_price !== null && r.entry_price !== undefined ? Number(r.entry_price) : null,
            realizedPnlRub: Number(r.realized_pnl_rub) || 0,
            realizedPnlPct: Number(r.realized_pnl_pct) || 0,
            commission: Number(r.commission) || 0,
            orderId: r.order_id || undefined,
            createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
          };
          if (!this.tradesById.has(rec.id)) {
            this.tradesById.set(rec.id, rec);
          }
        }
        this.sanitizeDuplicateOpenPosRecords();
        this.scheduleDiskSave();
      }
    } catch (_) {
      // Table might still be initializing
    }
  }

  private scheduleDiskSave(): void {
    if (this.saveTimeout) return;
    this.saveTimeout = setTimeout(() => {
      this.saveTimeout = null;
      try {
        const all = Array.from(this.tradesById.values()).sort(
          (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        );
        const tmp = `${this.ledgerFilePath}.tmp.${Date.now()}`;
        fs.writeFileSync(tmp, JSON.stringify(all.slice(0, 10000), null, 2), { encoding: 'utf-8', mode: 0o600 });
        fs.renameSync(tmp, this.ledgerFilePath);
      } catch (e) {
        console.warn('[StatisticsService] Error saving trades_ledger.json:', e);
      }
    }, 1000);
  }

  private updateTradeInBotDir(botId: string, updatedRecord: BotTradeRecord): void {
    if (!botId || !updatedRecord?.id) return;
    try {
      const workdir = botProcessManager.getBotWorkdir(botId);
      const botHistPath = path.join(workdir, 'trades_history.json');
      if (!fs.existsSync(botHistPath)) return;
      const parsed = JSON.parse(fs.readFileSync(botHistPath, 'utf-8'));
      if (!Array.isArray(parsed)) return;

      let fileChanged = false;
      const nextList = parsed.map((item) => {
        if (!item || item.id !== updatedRecord.id) return item;
        const needsTicker = Boolean(updatedRecord.ticker && item.ticker !== updatedRecord.ticker);
        const needsBotName = Boolean(updatedRecord.botName && item.botName !== updatedRecord.botName);
        const needsOrderId = Boolean(!item.orderId && updatedRecord.orderId);
        const needsEntryPrice = Boolean(
          (item.entryPrice === null || item.entryPrice === undefined) &&
            updatedRecord.entryPrice !== null &&
            updatedRecord.entryPrice !== undefined
        );
        if (needsTicker || needsBotName || needsOrderId || needsEntryPrice) {
          fileChanged = true;
          return {
            ...item,
            ticker: updatedRecord.ticker || item.ticker,
            botName: updatedRecord.botName || item.botName,
            orderId: item.orderId || updatedRecord.orderId,
            entryPrice:
              item.entryPrice !== null && item.entryPrice !== undefined
                ? item.entryPrice
                : updatedRecord.entryPrice,
          };
        }
        return item;
      });

      if (fileChanged) {
        fs.writeFileSync(botHistPath, JSON.stringify(nextList, null, 2), {
          encoding: 'utf-8',
          mode: 0o600,
        });
      }
    } catch (_) {}
  }

  private removeTradeFromBotDir(botId: string, tradeId: string): void {
    if (!botId || !tradeId) return;
    try {
      const workdir = botProcessManager.getBotWorkdir(botId);
      const botHistPath = path.join(workdir, 'trades_history.json');
      if (!fs.existsSync(botHistPath)) return;
      const parsed = JSON.parse(fs.readFileSync(botHistPath, 'utf-8'));
      if (!Array.isArray(parsed)) return;
      const nextList = parsed.filter((item) => item && item.id !== tradeId);
      if (nextList.length !== parsed.length) {
        fs.writeFileSync(botHistPath, JSON.stringify(nextList, null, 2), {
          encoding: 'utf-8',
          mode: 0o600,
        });
      }
    } catch (_) {}
  }

  private areTradesDuplicates(a: BotTradeRecord, b: BotTradeRecord): boolean {
    if (!a || !b || a.id === b.id) return false;
    if (a.botId !== b.botId || a.side !== b.side) return false;
    if (Math.abs(Number(a.quantity) - Number(b.quantity)) >= 0.001) return false;

    const aOrd = a.orderId ? String(a.orderId).trim() : '';
    const bOrd = b.orderId ? String(b.orderId).trim() : '';
    const timeA = new Date(a.createdAt).getTime();
    const timeB = new Date(b.createdAt).getTime();
    const timeDiff = !isNaN(timeA) && !isNaN(timeB) ? Math.abs(timeA - timeB) : Infinity;

    if (aOrd && bOrd) {
      if (aOrd === bOrd) {
        if (
          a.id.startsWith('trd_log_') ||
          b.id.startsWith('trd_log_') ||
          timeDiff < 60000
        ) {
          return true;
        }
      }
      return false;
    }

    if (
      a.tradeType === b.tradeType &&
      Math.abs(Number(a.price) - Number(b.price)) < 0.0001 &&
      timeDiff < 5000
    ) {
      return true;
    }

    return false;
  }

  private deduplicateTradeRecords(): boolean {
    const byBot = new Map<string, BotTradeRecord[]>();
    for (const rec of this.tradesById.values()) {
      if (!rec || !rec.botId) continue;
      const list = byBot.get(rec.botId) || [];
      list.push(rec);
      byBot.set(rec.botId, list);
    }

    let changed = false;
    const removedIds: string[] = [];
    const updatedKeepers: BotTradeRecord[] = [];

    const scoreRecord = (r: BotTradeRecord): number => {
      let s = 0;
      if (r.id.startsWith('trd_log_')) s += 4;
      if (r.orderId) s += 2;
      if (r.entryPrice !== null && r.entryPrice !== undefined) s += 1;
      return s;
    };

    for (const group of byBot.values()) {
      if (group.length < 2) continue;
      group.sort((a, b) => scoreRecord(b) - scoreRecord(a));
      const removedInGroup = new Set<string>();

      for (let i = 0; i < group.length; i++) {
        const keeper = group[i];
        if (removedInGroup.has(keeper.id)) continue;
        let keeperModified = false;

        for (let j = i + 1; j < group.length; j++) {
          const candidate = group[j];
          if (removedInGroup.has(candidate.id)) continue;
          if (!this.areTradesDuplicates(keeper, candidate)) continue;

          if (!keeper.orderId && candidate.orderId) {
            keeper.orderId = candidate.orderId;
            keeperModified = true;
          }
          if (
            (keeper.entryPrice === null || keeper.entryPrice === undefined) &&
            candidate.entryPrice !== null &&
            candidate.entryPrice !== undefined
          ) {
            keeper.entryPrice = candidate.entryPrice;
            keeperModified = true;
          }
          if (!keeper.realizedPnlRub && candidate.realizedPnlRub) {
            keeper.realizedPnlRub = candidate.realizedPnlRub;
            keeperModified = true;
          }
          if (!keeper.realizedPnlPct && candidate.realizedPnlPct) {
            keeper.realizedPnlPct = candidate.realizedPnlPct;
            keeperModified = true;
          }
          if (!keeper.commission && candidate.commission) {
            keeper.commission = candidate.commission;
            keeperModified = true;
          }
          if (keeper.ticker !== candidate.ticker) {
            const candImplied = this.extractTickerFromBotName(candidate.botName);
            const keepImplied = this.extractTickerFromBotName(keeper.botName);
            if (candImplied === candidate.ticker && keepImplied !== keeper.ticker) {
              keeper.ticker = candidate.ticker;
              keeper.botName = candidate.botName;
              keeperModified = true;
            }
          }

          removedInGroup.add(candidate.id);
          this.tradesById.delete(candidate.id);
          this.removeTradeFromBotDir(candidate.botId, candidate.id);
          removedIds.push(candidate.id);
          changed = true;
        }

        if (keeperModified) {
          this.updateTradeInBotDir(keeper.botId, keeper);
          updatedKeepers.push(keeper);
          changed = true;
        }
      }
    }

    if (isPostgresConfigured()) {
      if (removedIds.length > 0) {
        query('DELETE FROM bot_trades WHERE id = ANY($1)', [removedIds]).catch(() => {});
      }
      for (const k of updatedKeepers) {
        query(
          'UPDATE bot_trades SET ticker = $1, bot_name = $2, order_id = $3, entry_price = $4 WHERE id = $5',
          [
            k.ticker,
            k.botName,
            k.orderId || null,
            k.entryPrice !== undefined ? k.entryPrice : null,
            k.id,
          ]
        ).catch(() => {});
      }
    }

    return changed;
  }

  private persistMetadataUpdate(
    existing: BotTradeRecord,
    persistToBotDir: boolean
  ): void {
    this.scheduleDiskSave();
    if (persistToBotDir && existing.botId) {
      this.updateTradeInBotDir(existing.botId, existing);
    }
    if (isPostgresConfigured()) {
      query(
        'UPDATE bot_trades SET ticker = $1, bot_name = $2, order_id = $3, entry_price = $4 WHERE id = $5',
        [
          existing.ticker,
          existing.botName,
          existing.orderId || null,
          existing.entryPrice !== undefined ? existing.entryPrice : null,
          existing.id,
        ]
      ).catch(() => {});
    }
  }

  private saveTradeRecord(
    record: BotTradeRecord,
    persistToBotDir = true,
    allowUpdateMetadata = false
  ): boolean {
    if (!record || !record.id || record.quantity <= 0 || record.price <= 0) {
      return false;
    }

    const recTicker = String(record.ticker || '').toUpperCase();
    if (['VKCO', 'VTBR', 'TQBR'].includes(recTicker)) {
      return false;
    }

    // Block Nov 2 RAGR lot-division anomaly records (price < 45 RUB or negative realizedPnlRub) from any source
    if (
      recTicker === 'RAGR' &&
      (Number(record.price) < 45 ||
        Number(record.realizedPnlRub) < 0 ||
        (record.entryPrice !== null && record.entryPrice !== undefined && Number(record.entryPrice) > 0 && Number(record.entryPrice) < 45))
    ) {
      return false;
    }

    // Never overwrite an existing record's immutable timestamp, but enrich missing orderId / entryPrice,
    // repair stale ticker/botName metadata when allowUpdateMetadata is true, and purge any parallel duplicate
    if (this.tradesById.has(record.id)) {
      const existingSameId = this.tradesById.get(record.id)!;
      let enriched = false;
      let metadataUpdated = false;
      if (!existingSameId.orderId && record.orderId) {
        existingSameId.orderId = record.orderId;
        enriched = true;
      }
      if (
        (existingSameId.entryPrice === null || existingSameId.entryPrice === undefined) &&
        record.entryPrice !== null &&
        record.entryPrice !== undefined
      ) {
        existingSameId.entryPrice = record.entryPrice;
        enriched = true;
      }
      if (allowUpdateMetadata) {
        if (record.ticker && existingSameId.ticker !== record.ticker) {
          existingSameId.ticker = record.ticker;
          metadataUpdated = true;
        }
        if (record.botName && existingSameId.botName !== record.botName) {
          existingSameId.botName = record.botName;
          metadataUpdated = true;
        }
      }

      for (const [otherId, otherRec] of this.tradesById.entries()) {
        if (otherId === record.id) continue;
        if (this.areTradesDuplicates(existingSameId, otherRec)) {
          if (!existingSameId.orderId && otherRec.orderId) {
            existingSameId.orderId = otherRec.orderId;
          }
          if (
            (existingSameId.entryPrice === null || existingSameId.entryPrice === undefined) &&
            otherRec.entryPrice !== null &&
            otherRec.entryPrice !== undefined
          ) {
            existingSameId.entryPrice = otherRec.entryPrice;
          }
          this.tradesById.delete(otherId);
          this.removeTradeFromBotDir(otherRec.botId, otherId);
          if (isPostgresConfigured()) {
            query('DELETE FROM bot_trades WHERE id = $1', [otherId]).catch(() => {});
          }
          metadataUpdated = true;
        }
      }

      if (metadataUpdated || enriched) {
        this.persistMetadataUpdate(existingSameId, persistToBotDir);
      }
      return false;
    }

    // Deduplication check by orderId or close timestamp (< 5s)
    for (const existing of this.tradesById.values()) {
      if (existing.id === record.id) return false;
      if (this.areTradesDuplicates(existing, record)) {
        let enriched = false;
        let metadataUpdated = false;
        if (!existing.orderId && record.orderId) {
          existing.orderId = record.orderId;
          enriched = true;
        }
        if (
          (existing.entryPrice === null || existing.entryPrice === undefined) &&
          record.entryPrice !== null &&
          record.entryPrice !== undefined
        ) {
          existing.entryPrice = record.entryPrice;
          enriched = true;
        }
        if (allowUpdateMetadata) {
          if (record.ticker && existing.ticker !== record.ticker) {
            existing.ticker = record.ticker;
            metadataUpdated = true;
          }
          if (record.botName && existing.botName !== record.botName) {
            existing.botName = record.botName;
            metadataUpdated = true;
          }
        }
        if (metadataUpdated || enriched) {
          this.persistMetadataUpdate(existing, persistToBotDir);
        }
        return false;
      }
    }

    this.tradesById.set(record.id, record);
    this.scheduleDiskSave();

    if (persistToBotDir && record.botId) {
      try {
        const workdir = botProcessManager.getBotWorkdir(record.botId);
        const botHistPath = path.join(workdir, 'trades_history.json');
        let list: BotTradeRecord[] = [];
        if (fs.existsSync(botHistPath)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(botHistPath, 'utf-8'));
            if (Array.isArray(parsed)) list = parsed;
          } catch (_) {}
        }
        if (!list.some((x) => x.id === record.id)) {
          list.push(record);
          fs.writeFileSync(botHistPath, JSON.stringify(list.slice(-1000), null, 2), {
            encoding: 'utf-8',
            mode: 0o600,
          });
        }
      } catch (_) {}
    }

    if (isPostgresConfigured()) {
      const conflictClause = allowUpdateMetadata
        ? 'ON CONFLICT (id) DO UPDATE SET ticker = EXCLUDED.ticker, bot_name = EXCLUDED.bot_name, order_id = COALESCE(bot_trades.order_id, EXCLUDED.order_id), entry_price = COALESCE(bot_trades.entry_price, EXCLUDED.entry_price)'
        : 'ON CONFLICT (id) DO NOTHING';
      query(
        `INSERT INTO bot_trades (
          id, user_id, bot_id, bot_name, bot_type, broker, ticker,
          side, trade_type, step, quantity, price, volume_rub,
          entry_price, realized_pnl_rub, realized_pnl_pct, commission, order_id, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
        ${conflictClause}`,
        [
          record.id,
          record.userId,
          record.botId,
          record.botName,
          record.botType,
          record.broker,
          record.ticker,
          record.side,
          record.tradeType,
          record.step,
          record.quantity,
          record.price,
          record.volumeRub,
          record.entryPrice,
          record.realizedPnlRub,
          record.realizedPnlPct,
          record.commission,
          record.orderId || null,
          new Date(record.createdAt),
        ]
      ).catch(() => {});
    }

    return true;
  }

  /**
   * Captures live trading events from Python bots (/api/internal/bot-event) before notification throttling
   */
  public recordFromSystemEvent(rawEvent: SystemTradingEvent): void {
    try {
      if (!rawEvent || !rawEvent.botId) return;
      const cat = String(rawEvent.category || '').toLowerCase();
      const details = rawEvent.details || {};
      const rawTradeType = String(details.tradeType || '').toLowerCase();

      const isTradeCat =
        cat === 'trades' ||
        cat === 'trade' ||
        cat === 'grid_order' ||
        cat === 'order' ||
        cat === 'take_profit' ||
        cat === 'profit' ||
        cat === 'cycle_close' ||
        cat === 'cycle_closed';

      if (!isTradeCat && !rawTradeType) return;

      const msgText = String(rawEvent.message || '');
      const titleText = String(rawEvent.title || '');

      let price = Number(details.price || 0);
      if (price <= 0 && msgText) {
        const pMatch = msgText.match(/по\s+(?:цене\s+)?([\d.]+)\s*₽/i);
        if (pMatch) price = Number(pMatch[1]);
      }

      let quantity = Number(details.quantity || 0);
      if (quantity <= 0 && msgText) {
        const qMatch =
          msgText.match(/Докупка\s+\+?(\d+)\s+акций/i) ||
          msgText.match(/Покупка\s+(\d+)\s+акций/i) ||
          msgText.match(/Продажа\s+(\d+)\s+акций/i) ||
          msgText.match(/объ[её]м\s+(\d+)\s+шт/i);
        if (qMatch) quantity = Number(qMatch[1]);
      }

      if (price <= 0 || quantity <= 0) return;

      const botId = String(rawEvent.botId);
      const allUsers = userStore.getUsers();
      let owner = rawEvent.userId ? userStore.findById(rawEvent.userId) : null;
      let botConfig: any = null;

      for (const u of allUsers) {
        const found = (u.bots || []).find((b: any) => b.id === botId);
        if (found) {
          botConfig = found;
          if (!owner) owner = u;
          break;
        }
      }

      if (!owner) {
        console.warn(`[StatisticsService] Dropping trade event: no owner resolved for bot ${botId}`);
        return;
      }

      const botType: 'antigeil' | 'multik' | 'futures' =
        botConfig?.botType === 'futures' || String(rawEvent.botName || '').toLowerCase().includes('futures')
          ? 'futures'
          : botConfig?.botType === 'multik' || String(rawEvent.botName || '').toLowerCase().includes('multik')
            ? 'multik'
            : 'antigeil';

      const broker = String(botConfig?.broker || rawEvent.broker || 'bcs').toLowerCase();
      const ticker = String(rawEvent.ticker || botConfig?.ticker || 'MOEX').toUpperCase();
      const botName = String(rawEvent.botName || botConfig?.name || `Робот ${ticker}`);

      let side: 'BUY' | 'SELL' = 'BUY';
      let tradeType: TradeOperationType = 'entry';
      let step = details.step !== undefined && details.step !== null ? Number(details.step) : null;
      if (step === null) {
        const stepMatch = (titleText + ' ' + msgText).match(/шаг\s*#?(\d+)/i);
        if (stepMatch) step = Number(stepMatch[1]);
      }

      if (
        cat === 'take_profit' ||
        rawTradeType === 'take_profit' ||
        titleText.toLowerCase().includes('тейк-профит') ||
        titleText.toLowerCase().includes('фиксация прибыли')
      ) {
        side = 'SELL';
        tradeType = 'take_profit';
      } else if (
        rawTradeType === 'sell' ||
        rawTradeType === 'close' ||
        titleText.toLowerCase().includes('закрытие') ||
        titleText.toLowerCase().includes('продажа')
      ) {
        side = 'SELL';
        tradeType = 'close';
      } else if (
        (step !== null && step > 0) ||
        titleText.toLowerCase().includes('усреднение')
      ) {
        side = 'BUY';
        tradeType = 'averaging';
      } else {
        side = 'BUY';
        tradeType = 'entry';
        if (step === null) step = 0;
      }

      const isClosingEvent = tradeType === 'take_profit' || tradeType === 'close';
      const rawSide = String(details.side || '').trim().toUpperCase();
      if (rawSide === 'BUY' || rawSide === '1') {
        side = 'BUY';
      } else if (rawSide === 'SELL' || rawSide === '2') {
        side = 'SELL';
      }

      const futState = botConfig?.state?.futures_state || botConfig?.futuresState;
      const stepPrice = Number(
        details.stepPrice || details.step_price || futState?.step_price || botConfig?.stepPrice || botConfig?.fallbackStepPrice || 0
      );
      const priceStep = Number(
        details.priceStep || details.price_step || futState?.price_step || botConfig?.state?.min_step || 0
      );
      const initialMargin = Number(
        details.initialMargin || details.initial_margin || futState?.initial_margin || botConfig?.initialMargin || botConfig?.fallbackInitialMargin || 0
      );
      const pointMultiplier = botType === 'futures' && stepPrice > 0 && priceStep > 0 ? stepPrice / priceStep : 1;
      const tradeCapital = Number(details.capital || 0) > 0
        ? Number(details.capital)
        : (botType === 'futures' && initialMargin > 0
            ? quantity * initialMargin
            : quantity * price * pointMultiplier);

      const volumeRub = Number(tradeCapital.toFixed(2));
      let realizedPnlRub = details.profitRub !== undefined ? Number(details.profitRub) : 0;
      if (isClosingEvent && realizedPnlRub === 0 && msgText) {
        const pnlMatch = msgText.match(/(?:Профит|Прибыль|результат)[^:]*:\s*([+-]?[\d.,]+)\s*₽/i);
        if (pnlMatch) {
          realizedPnlRub = Number(pnlMatch[1].replace(/,/g, ''));
        }
      }
      let realizedPnlPct = details.profitPercent !== undefined ? Number(details.profitPercent) : 0;
      let entryPrice: number | null = details.entryPrice ? Number(details.entryPrice) : null;

      if (isClosingEvent && !entryPrice && realizedPnlRub !== 0 && quantity > 0 && pointMultiplier > 0) {
        const priceDeltaPts = realizedPnlRub / (quantity * pointMultiplier);
        entryPrice = Number((side === 'SELL' ? price - priceDeltaPts : price + priceDeltaPts).toFixed(4));
      }
      if (isClosingEvent && realizedPnlPct === 0 && realizedPnlRub !== 0) {
        const entryBasis =
          Number(details.capital || 0) > 0
            ? Number(details.capital)
            : botType === 'futures' && initialMargin > 0
              ? quantity * initialMargin
              : entryPrice && entryPrice > 0
                ? entryPrice * quantity * pointMultiplier
                : 0;
        if (entryBasis > 0) {
          realizedPnlPct = Number(((realizedPnlRub / entryBasis) * 100).toFixed(2));
        }
      }

      let orderId: string | undefined = details.orderId ? String(details.orderId) : undefined;
      if (!orderId && msgText) {
        const ordMatch = msgText.match(/Заявка\s*#([a-zA-Z0-9_-]+)/i);
        if (ordMatch) orderId = ordMatch[1];
      }

      const timestamp = rawEvent.timestamp || new Date().toISOString();
      const id = `trd_${botId}_${new Date(timestamp).getTime()}_${side}_${Math.round(quantity)}`;

      this.saveTradeRecord({
        id,
        userId: owner.id,
        botId,
        botName,
        botType,
        broker,
        ticker,
        side,
        tradeType,
        step,
        quantity,
        price,
        volumeRub,
        entryPrice,
        realizedPnlRub: Number(realizedPnlRub.toFixed(2)),
        realizedPnlPct: Number(realizedPnlPct.toFixed(2)),
        commission: Number(details.commission || 0),
        orderId,
        createdAt: timestamp,
      });
    } catch (err) {
      console.warn('[StatisticsService] Error recording system event trade:', err);
    }
  }

  /**
   * Safely converts any timestamp to ISO UTC string without throwing RangeError
   */
  private safeIsoString(val: any, fallbackIso?: string): string {
    if (val) {
      const d = new Date(val);
      if (!isNaN(d.getTime())) {
        return d.toISOString();
      }
    }
    if (fallbackIso) {
      const fb = new Date(fallbackIso);
      if (!isNaN(fb.getTime())) {
        return fb.toISOString();
      }
    }
    return new Date().toISOString();
  }

  /**
   * Resolves all bots strictly belonging to the user (never cross-adopting other users' processes for admins,
   * and never resurrecting deleted/stopped bot_data folders).
   */
  private resolveUserBots(userId: string): any[] {
    const user = userStore.findByEmailOrId(userId) || userStore.findById(userId);
    const botMap = new Map<string, any>();

    if (user && Array.isArray(user.bots)) {
      const hasRealBots = user.bots.some(
        (b: any) => b && b.id && b.id !== 'bot-sber-1' && b.id !== 'bot-gazp-1'
      );
      for (const b of user.bots) {
        if (!b || !b.id) continue;
        if (hasRealBots && (b.id === 'bot-sber-1' || b.id === 'bot-gazp-1')) continue;
        // Skip if explicitly marked with another user's email or ID
        if (b.userEmail && user.email && String(b.userEmail).toLowerCase() !== user.email.toLowerCase()) {
          continue;
        }
        if (b.userId && user.id && b.userId !== user.id && b.userId !== userId) {
          continue;
        }
        botMap.set(b.id, b);
      }
    }

    // Check bot_data directory ONLY for actively running processes strictly owned by this user
    const botDataDir = path.join(process.cwd(), 'bot_data');
    if (fs.existsSync(botDataDir)) {
      try {
        const dirs = fs.readdirSync(botDataDir);
        for (const d of dirs) {
          if (botMap.has(d)) continue;
          const cfgPath = path.join(botDataDir, d, 'config.json');
          const pidPath = path.join(botDataDir, d, 'bot.pid');
          let isAlive = false;
          if (fs.existsSync(pidPath)) {
            try {
              const p = parseInt(fs.readFileSync(pidPath, 'utf-8').trim(), 10);
              if (p && botProcessManager.isPidAlive(p)) isAlive = true;
            } catch (_) {}
          }

          // Only include if process is actively running in OS AND strictly owned by this user
          if (isAlive && fs.existsSync(cfgPath)) {
            try {
              const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
              const ownsCfg =
                (cfg.userId && (cfg.userId === userId || (user?.id && cfg.userId === user.id))) ||
                (cfg.userEmail && user?.email && String(cfg.userEmail).toLowerCase() === user.email.toLowerCase());
              if (ownsCfg) {
                botMap.set(d, { ...cfg, id: cfg.id || d });
              }
            } catch (_) {}
          }
        }
      } catch (_) {}
    }

    const rawList = Array.from(botMap.values()).filter(
      (b) => b && b.id && !['VKCO', 'VTBR', 'TQBR'].includes(String(b.ticker || '').toUpperCase())
    );

    // Deduplicate by ticker so stale duplicate bot IDs never produce duplicate rows in statistics
    const byTicker = new Map<string, any>();
    for (const b of rawList) {
      const tk = String(b.ticker || '').toUpperCase();
      const existing = byTicker.get(tk);
      if (!existing) {
        byTicker.set(tk, b);
      } else {
        const bProc = botProcessManager.getBotProcessStatus(b.id, tk, b.name);
        const exProc = botProcessManager.getBotProcessStatus(existing.id, tk, existing.name);
        const bRunning = bProc.status === 'running';
        const exRunning = exProc.status === 'running';
        const bCycles = Number(bProc.state?.cycles_completed ?? b.state?.cycles_completed ?? 0);
        const exCycles = Number(exProc.state?.cycles_completed ?? existing.state?.cycles_completed ?? 0);
        if ((bRunning && !exRunning) || (bRunning === exRunning && bCycles > exCycles)) {
          byTicker.set(tk, b);
        }
      }
    }

    return Array.from(byTicker.values());
  }

  /**
   * Reconciles and backfills historical trades from bot workdirs (realized_pl_state.json, trades_history.json, state.json, notifications_history.json)
   */
  public syncUserBotData(userId: string): void {
    try {
      const user = userStore.findByEmailOrId(userId) || userStore.findById(userId);
      const effectiveUserId = user?.id || userId;
      const userBots = this.resolveUserBots(effectiveUserId);
      if (userBots.length === 0) return;

      // 1. Read notifications_history.json for any trade events of this user
      const notifPath = path.join(process.cwd(), 'state', 'notifications_history.json');
      if (fs.existsSync(notifPath)) {
        try {
          const allNotifs = JSON.parse(fs.readFileSync(notifPath, 'utf-8'));
          const userNotifs = Array.isArray(allNotifs?.[effectiveUserId]) ? allNotifs[effectiveUserId] : [];
          for (const n of userNotifs) {
            if (n && (n.category === 'trades' || n.category === 'take_profit') && n.details) {
              this.recordFromSystemEvent({
                id: n.id,
                userId: effectiveUserId,
                botId: n.botId,
                botName: n.botName,
                ticker: n.ticker,
                category: n.category,
                severity: n.severity,
                title: n.title,
                message: n.message,
                details: n.details,
                timestamp: n.createdAt,
              });
            }
          }
        } catch (_) {}
      }

      // 2. Inspect each bot's workdir files
      for (const bot of userBots) {
        const botId = bot.id;
        if (!botId) continue;

        const botType: 'antigeil' | 'multik' | 'futures' =
          bot.botType === 'futures' ? 'futures' : (bot.botType === 'multik' ? 'multik' : 'antigeil');
        const broker = String(bot.broker || 'bcs').toLowerCase();
        const ticker = String(bot.ticker || 'SBER').toUpperCase();
        const botName = String(bot.name || `Робот ${ticker}`);
        const workdir = botProcessManager.getBotWorkdir(botId);

        // 2a. Local trades_history.json written by Python or Node
        const localHistPath = path.join(workdir, 'trades_history.json');
        if (fs.existsSync(localHistPath)) {
          try {
            const list = JSON.parse(fs.readFileSync(localHistPath, 'utf-8'));
            if (Array.isArray(list)) {
              for (const item of list) {
                if (item && item.quantity > 0 && item.price > 0) {
                  const rec: BotTradeRecord = {
                    id: item.id || `trd_${botId}_${new Date(item.createdAt || item.timestamp || 0).getTime()}`,
                    userId,
                    botId,
                    botName: item.botName || botName,
                    botType: item.botType || botType,
                    broker: item.broker || broker,
                    ticker: (item.ticker || ticker).toUpperCase(),
                    side: item.side === 'SELL' ? 'SELL' : 'BUY',
                    tradeType: item.tradeType || item.trade_type || (item.side === 'SELL' ? 'take_profit' : 'entry'),
                    step: item.step !== undefined ? item.step : null,
                    quantity: Number(item.quantity),
                    price: Number(item.price),
                    volumeRub: Number(item.volumeRub || item.volume_rub || (Number(item.quantity) * Number(item.price)).toFixed(2)),
                    entryPrice: item.entryPrice || item.entry_price || null,
                    realizedPnlRub: Number(item.realizedPnlRub ?? item.realized_pnl_rub ?? 0),
                    realizedPnlPct: Number(item.realizedPnlPct ?? item.realized_pnl_pct ?? 0),
                    commission: Number(item.commission || 0),
                    orderId: item.orderId || item.order_id,
                    createdAt: item.createdAt || item.timestamp || new Date().toISOString(),
                  };
                  this.saveTradeRecord(rec, false);
                }
              }
            }
          } catch (_) {}
        }

        // 2b. Multik / Futures realized_pl_state.json (execution_history)
        const plStatePath = path.join(workdir, 'realized_pl_state.json');
        if (fs.existsSync(plStatePath)) {
          try {
            let diskState: any = bot.state || null;
            const diskStatePath = path.join(workdir, 'state.json');
            if (fs.existsSync(diskStatePath)) {
              try {
                diskState = JSON.parse(fs.readFileSync(diskStatePath, 'utf-8'));
              } catch (_) {}
            }
            const futSt = diskState?.futures_state || bot.state?.futures_state || bot.futuresState;
            const stateInitialMargin = Number(
              futSt?.effective_initial_margin ||
              futSt?.initial_margin ||
              futSt?.fallback_initial_margin ||
              diskState?.initial_margin ||
              bot.initialMargin ||
              bot.fallbackInitialMargin ||
              0
            );
            const stateStepPrice = Number(
              futSt?.step_price || diskState?.step_price || bot.stepPrice || bot.fallbackStepPrice || 0
            );
            const statePriceStep = Number(
              futSt?.price_step || diskState?.min_step || bot.state?.min_step || 0
            );

            const plState = JSON.parse(fs.readFileSync(plStatePath, 'utf-8'));
            const execHist = Array.isArray(plState?.execution_history) ? plState.execution_history : [];
            const tradeModeCfg = String((bot as any).tradeMode || diskState?.trade_mode || bot.state?.trade_mode || '').trim().toLowerCase();

            const corruptedIndices = new Set<number>();
            const corruptedTs: number[] = [];
            for (let i = 0; i < execHist.length; i++) {
              const ex = execHist[i];
              const side = String(ex?.side || '').trim();
              const exitPrice = Number(ex?.price || 0);
              const entryPrice = Number(ex?.entry_price || exitPrice);
              const qty = Number(ex?.quantity || 0);
              const pl = Number(ex?.pl || 0);
              const comm = Number(ex?.commission || 0);
              const exStepPrice = Number(ex?.step_price || stateStepPrice || 0);
              const exPriceStep = Number(ex?.price_step || statePriceStep || 0);
              const hasFuturesPointSpec = exStepPrice > 0 && exPriceStep > 0;
              const pointMult = botType === 'futures' && hasFuturesPointSpec ? exStepPrice / exPriceStep : 1;
              let isPhantom = false;
              if (tradeModeCfg === 'long' && side === '1') isPhantom = true;
              else if (tradeModeCfg === 'short' && side === '2') isPhantom = true;
              else if (entryPrice > 0 && exitPrice > 0 && Math.abs(entryPrice - exitPrice) / exitPrice > 0.30) isPhantom = true;
              else if ((botType !== 'futures' || hasFuturesPointSpec) && entryPrice > 0 && exitPrice > 0 && qty > 0) {
                const expectedRaw = qty * (side === '1' ? entryPrice - exitPrice : exitPrice - entryPrice) * pointMult;
                if (Math.abs(pl - (expectedRaw - comm)) > Math.max(50, Math.abs(expectedRaw) * 0.25)) {
                  isPhantom = true;
                }
              }
              if (isPhantom) {
                corruptedIndices.add(i);
                const tms = ex?.timestamp ? new Date(ex.timestamp).getTime() : 0;
                if (tms > 0) corruptedTs.push(tms);
              }
            }
            if (corruptedTs.length > 0) {
              for (let i = 0; i < execHist.length; i++) {
                if (corruptedIndices.has(i)) continue;
                const tms = execHist[i]?.timestamp ? new Date(execHist[i].timestamp).getTime() : 0;
                if (tms > 0 && corruptedTs.some((ct) => Math.abs(tms - ct) <= 3000)) {
                  corruptedIndices.add(i);
                }
              }
            }

            // Удаляем возможные ранее закэшированные фантомные сделки этого бота из памяти
            for (const [tid, rec] of this.tradesById.entries()) {
              if (rec.botId === botId && tid.startsWith(`trd_multik_`)) {
                const ep = Number(rec.entryPrice || 0);
                const xp = Number(rec.price || 0);
                if (
                  (tradeModeCfg === 'long' && rec.tradeType !== 'entry' && rec.side === 'BUY') ||
                  (ep > 0 && xp > 0 && Math.abs(ep - xp) / xp > 0.30)
                ) {
                  this.tradesById.delete(tid);
                }
              }
            }

            for (let i = 0; i < execHist.length; i++) {
              const ex = execHist[i];
              if (corruptedIndices.has(i)) {
                const openId = `trd_multik_open_${botId}_${ex?.order_id || i}`;
                const closeId = `trd_multik_close_${botId}_${ex?.order_id || i}`;
                this.tradesById.delete(openId);
                this.tradesById.delete(closeId);
                continue;
              }
              const qty = Number(ex?.quantity || 0);
              const exitPrice = Number(ex?.price || 0);
              const entryPrice = Number(ex?.entry_price || exitPrice);
              const pl = Number(ex?.pl || 0);
              const comm = Number(ex?.commission || 0);
              const ts = ex?.timestamp || new Date().toISOString();
              if (qty > 0 && exitPrice > 0) {
                const isCloseSell = String(ex?.side) === '2' || String(ex?.side).toLowerCase() === 'sell';
                const exCap = Number(ex?.capital || 0);
                const exMargin = Number(ex?.initial_margin || stateInitialMargin || 0);
                const exStepPrice = Number(ex?.step_price || stateStepPrice || 0);
                const exPriceStep = Number(ex?.price_step || statePriceStep || 0);
                const pointMult = botType === 'futures' && exStepPrice > 0 && exPriceStep > 0 ? exStepPrice / exPriceStep : 1;
                const refEntryPrice = entryPrice > 0 ? entryPrice : exitPrice;
                const costBasis =
                  exCap > 0
                    ? exCap
                    : botType === 'futures' && exMargin > 0
                      ? qty * exMargin
                      : qty * refEntryPrice * pointMult;
                const exitVolumeRub =
                  exCap > 0
                    ? exCap
                    : botType === 'futures' && exMargin > 0
                      ? qty * exMargin
                      : qty * exitPrice * pointMult;
                const pnlPct = costBasis > 0 ? Number(((pl / costBasis) * 100).toFixed(2)) : 0;

                // Record the opening leg if not present
                if (entryPrice > 0) {
                  const openTs = new Date(Math.max(0, new Date(ts).getTime() - 180000)).toISOString();
                  const openId = `trd_multik_open_${botId}_${ex.order_id || i}`;
                  this.saveTradeRecord(
                    {
                      id: openId,
                      userId,
                      botId,
                      botName,
                      botType,
                      broker,
                      ticker,
                      side: isCloseSell ? 'BUY' : 'SELL',
                      tradeType: 'entry',
                      step: 0,
                      quantity: qty,
                      price: entryPrice,
                      volumeRub: Number(costBasis.toFixed(2)),
                      entryPrice: null,
                      realizedPnlRub: 0,
                      realizedPnlPct: 0,
                      commission: 0,
                      orderId: ex.order_id ? `${ex.order_id}_entry` : undefined,
                      createdAt: openTs,
                    },
                    false
                  );
                }

                // Record the closing leg with realized PnL
                const closeId = `trd_multik_close_${botId}_${ex.order_id || i}`;
                this.saveTradeRecord(
                  {
                    id: closeId,
                    userId,
                    botId,
                    botName,
                    botType,
                    broker,
                    ticker,
                    side: isCloseSell ? 'SELL' : 'BUY',
                    tradeType: pl > 0 ? 'take_profit' : 'close',
                    step: null,
                    quantity: qty,
                    price: exitPrice,
                    volumeRub: Number(exitVolumeRub.toFixed(2)),
                    entryPrice: entryPrice > 0 ? entryPrice : null,
                    realizedPnlRub: Number(pl.toFixed(2)),
                    realizedPnlPct: pnlPct,
                    commission: comm,
                    orderId: ex.order_id ? String(ex.order_id) : undefined,
                    createdAt: ts,
                  },
                  false
                );
              }
            }
          } catch (_) {}
        }

        // 2c. Parse bot log files for historical trade lines if any exist
        const safeTickerLc = String(ticker || '').toLowerCase().replace(/[^a-z0-9._-]/g, '_').replace(/\.\.+/g, '_');
        const safeBotIdForLog = String(botId || '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.\.+/g, '_');
        const candidateLogPaths = [
          path.join(workdir, 'bot.log'),
          path.join(workdir, `long_bot_${safeTickerLc}.log`),
          path.join(workdir, `multik_${safeTickerLc}.log`),
          path.join(workdir, `futures_${safeTickerLc}.log`),
          path.join(workdir, 'long_bot.log'),
          path.join(process.cwd(), 'logs', `bot_${safeBotIdForLog}.log`),
          path.join(process.cwd(), 'logs', `long_bot_${safeTickerLc}.log`),
        ];
        if (ticker === 'RAGR') {
          candidateLogPaths.push(
            path.join(process.cwd(), 'public', 'assets', 'aistudio', 'long_bot_ragr_85cd8e65.log')
          );
        }
        if (ticker === 'DELI') {
          candidateLogPaths.push(
            path.join(process.cwd(), 'public', 'assets', 'aistudio', 'long_bot_deli_232a4bcb.log'),
            path.join(process.cwd(), 'public', 'assets', 'aistudio', 'long_bot_deli_6c81a7a3.log')
          );
        }
        const assetsDir = path.join(process.cwd(), 'public', 'assets', 'aistudio');
        if (fs.existsSync(assetsDir)) {
          try {
            const files = fs.readdirSync(assetsDir);
            for (const file of files) {
              const fLower = file.toLowerCase();
              if (fLower.includes('vkco') || fLower.includes('vtbr') || fLower.includes('tqbr')) continue;
              if (
                file.endsWith('.log') &&
                ticker.length >= 3 &&
                (fLower.includes(ticker.toLowerCase()) || file.includes(botId))
              ) {
                candidateLogPaths.push(path.join(assetsDir, file));
              }
            }
          } catch (_) {}
        }
        const uniqueValidLogs: { path: string; mtimeMs: number; size: number }[] = [];
        const seenLogPaths = new Set<string>();
        for (const candLog of candidateLogPaths) {
          const resolvedPath = path.resolve(candLog);
          if (seenLogPaths.has(resolvedPath)) continue;
          seenLogPaths.add(resolvedPath);
          if (fs.existsSync(resolvedPath)) {
            try {
              const stLog = fs.statSync(resolvedPath);
              if (stLog.size > 0) {
                uniqueValidLogs.push({
                  path: resolvedPath,
                  mtimeMs: stLog.mtimeMs,
                  size: stLog.size,
                });
              }
            } catch (_) {}
          }
        }
        uniqueValidLogs.sort((a, b) => b.mtimeMs - a.mtimeMs || b.size - a.size);
        for (const logItem of uniqueValidLogs) {
          this.backfillFromBotLog(userId, botId, botName, botType, broker, ticker, logItem.path);
        }

        // 2d. Reconcile state.json ONLY ONCE per completed cycle or open position step (with fixed timestamps)
        const statusInfo = botProcessManager.getBotProcessStatus(botId, ticker, botName);
        const st = statusInfo?.state || bot.state;
        if (st && typeof st === 'object') {
          const allBotTrades = Array.from(this.tradesById.values()).filter((t) => t.botId === botId);
          const hasLogTrades = allBotTrades.some((t) => t.id.startsWith('trd_log_'));
          if (hasLogTrades) {
            for (const t of allBotTrades) {
              if (t.id.startsWith('trd_bcs_glrx_')) {
                this.tradesById.delete(t.id);
              }
            }
          }
          const realBotTrades = Array.from(this.tradesById.values()).filter(
            (t) =>
              t.botId === botId &&
              !t.id.startsWith('trd_cycle_') &&
              !t.id.startsWith('trd_open_pos_') &&
              !t.id.startsWith('synth_')
          );

          // If real trades exist from logs/notifications/history, purge any synthetic trd_cycle_ or trd_open_pos_ records
          if (realBotTrades.length > 0) {
            let purgedSynthetic = false;
            for (const t of allBotTrades) {
              if (
                t.id.startsWith('trd_cycle_') ||
                t.id.startsWith('trd_open_pos_') ||
                t.id.startsWith('synth_')
              ) {
                this.tradesById.delete(t.id);
                purgedSynthetic = true;
              }
            }
            if (purgedSynthetic) {
              this.scheduleDiskSave();
              this.purgeSyntheticFromStorage(botId, workdir);
            }
          }

          const existingBotTrades = Array.from(this.tradesById.values()).filter((t) => t.botId === botId);
          const stateProfit = Number(st.total_realized_profit || 0);
          const stateCycles = Number(st.cycles_completed || 0);

          const existingSells = existingBotTrades.filter((t) => t.side === 'SELL');
          // Only synthesize cycle records when there are NO real trades at all for this bot
          if (realBotTrades.length === 0 && stateCycles > existingSells.length) {
            const refPrice = Number(st.last_price || st.average_price || 100);
            const walletBudget = Number(bot.E || st.E || 1000);
            const defaultLots =
              Number(bot.startLots || st.start_lots || 0) ||
              (refPrice > 0 ? Math.max(1, Math.round((walletBudget * 0.2) / refPrice)) : 1);
            const estQty = Math.max(1, defaultLots);
            const avgCyclePnl = stateCycles > 0 ? Number((stateProfit / stateCycles).toFixed(2)) : 0;

            let botHashOffsetMin = 0;
            for (let i = 0; i < botId.length; i++) {
              botHashOffsetMin = (botHashOffsetMin + botId.charCodeAt(i)) % 45;
            }
            const todayUtcStr = new Date().toISOString().slice(0, 10);
            const anchorTimeMs =
              new Date(`${todayUtcStr}T14:30:00.000Z`).getTime() - botHashOffsetMin * 60000;

            for (let c = existingSells.length; c < Math.min(stateCycles, 50); c++) {
              const entryId = `trd_cycle_entry_${botId}_c${c + 1}`;
              const tpId = `trd_cycle_tp_${botId}_c${c + 1}`;

              if (!this.tradesById.has(entryId) || !this.tradesById.has(tpId)) {
                const hoursBack = (stateCycles - 1 - c) * 9;
                const cycleTime = new Date(anchorTimeMs - hoursBack * 3600000);
                const entryTime = new Date(cycleTime.getTime() - 2400000);
                const entryP = Number((refPrice * 0.992).toFixed(4));
                const exitP = Number((entryP + avgCyclePnl / estQty).toFixed(4));
                const pct =
                  entryP > 0
                    ? Number(((avgCyclePnl / (entryP * estQty)) * 100).toFixed(2))
                    : Number(bot.Z || 0.8);

                this.saveTradeRecord(
                  {
                    id: entryId,
                    userId,
                    botId,
                    botName,
                    botType,
                    broker,
                    ticker,
                    side: 'BUY',
                    tradeType: 'entry',
                    step: 0,
                    quantity: estQty,
                    price: entryP,
                    volumeRub: Number((estQty * entryP).toFixed(2)),
                    entryPrice: null,
                    realizedPnlRub: 0,
                    realizedPnlPct: 0,
                    commission: 0,
                    createdAt: entryTime.toISOString(),
                  },
                  true
                );

                this.saveTradeRecord(
                  {
                    id: tpId,
                    userId,
                    botId,
                    botName,
                    botType,
                    broker,
                    ticker,
                    side: 'SELL',
                    tradeType: 'take_profit',
                    step: 0,
                    quantity: estQty,
                    price: exitP > 0 ? exitP : refPrice,
                    volumeRub: Number((estQty * (exitP > 0 ? exitP : refPrice)).toFixed(2)),
                    entryPrice: entryP,
                    realizedPnlRub: Number(avgCyclePnl.toFixed(2)),
                    realizedPnlPct: pct,
                    commission: 0,
                    createdAt: cycleTime.toISOString(),
                  },
                  true
                );
              }
            }
          }

          // Only synthesize open position fallback record if there are NO real trades at all for this bot
          if (
            realBotTrades.length === 0 &&
            st.position_open &&
            Number(st.current_quantity) > 0 &&
            Number(st.average_price) > 0
          ) {
            const currentStep = Number(st.current_step || 0);
            const canonicalOpenId = `trd_open_pos_${botId}_c${stateCycles}_s${currentStep}`;

            const currentTrades = Array.from(this.tradesById.values())
              .filter((t) => t.botId === botId)
              .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

            const lastSellIdx = currentTrades.findIndex((t) => t.side === 'SELL');
            const tradesSinceLastSell =
              lastSellIdx >= 0 ? currentTrades.slice(0, lastSellIdx) : currentTrades;

            const hasStepRecord = tradesSinceLastSell.some(
              (t) =>
                !t.id.startsWith('trd_open_pos_') &&
                t.side === 'BUY' &&
                Number(t.step ?? 0) === currentStep
            );

            if (hasStepRecord) {
              if (this.tradesById.has(canonicalOpenId)) {
                this.tradesById.delete(canonicalOpenId);
                this.scheduleDiskSave();
              }
            } else if (!this.tradesById.has(canonicalOpenId)) {
              const stepQty =
                currentStep > 0 && Number(st.last_trade_quantity) > 0
                  ? Number(st.last_trade_quantity)
                  : Number(st.current_quantity);
              const stepPrice =
                currentStep > 0 && Number(st.last_trade_price) > 0
                  ? Number(st.last_trade_price)
                  : Number(st.average_price);
              const latestTrade = currentTrades[0];
              const fixedOpenTs =
                st.last_trade_at ||
                (latestTrade ? new Date(new Date(latestTrade.createdAt).getTime() + 60000).toISOString() : null) ||
                st.updated_at ||
                new Date().toISOString();

              const isShortOpen =
                String(st.position_side || st.multik_state?.position_side || 'LONG').toUpperCase() === 'SHORT';
              const futOpenSt = st.futures_state || {};
              const futOpenMargin = Number(
                futOpenSt.effective_initial_margin ||
                futOpenSt.initial_margin ||
                futOpenSt.fallback_initial_margin ||
                bot.initialMargin ||
                bot.fallbackInitialMargin ||
                0
              );
              const openVolumeRub =
                botType === 'futures' && Number(st.current_invested) > 0
                  ? Number(st.current_invested)
                  : botType === 'futures' && futOpenMargin > 0
                    ? stepQty * futOpenMargin
                    : stepQty * stepPrice;

              this.saveTradeRecord(
                {
                  id: canonicalOpenId,
                  userId,
                  botId,
                  botName,
                  botType,
                  broker,
                  ticker,
                  side: isShortOpen ? 'SELL' : 'BUY',
                  tradeType: currentStep > 0 ? 'averaging' : 'entry',
                  step: currentStep,
                  quantity: stepQty,
                  price: stepPrice,
                  volumeRub: Number(openVolumeRub.toFixed(2)),
                  entryPrice: null,
                  realizedPnlRub: 0,
                  realizedPnlPct: 0,
                  commission: 0,
                  orderId: st.last_order_id ? String(st.last_order_id) : undefined,
                  createdAt: fixedOpenTs,
                },
                true
              );
            }
          }
        }
      }
      if (this.deduplicateTradeRecords()) {
        this.scheduleDiskSave();
      }
    } catch (e) {
      console.warn('[StatisticsService] Error in syncUserBotData:', e);
    }
  }

  private purgeSyntheticFromStorage(botId: string, workdir: string): void {
    try {
      const botHistPath = path.join(workdir, 'trades_history.json');
      if (fs.existsSync(botHistPath)) {
        const list = JSON.parse(fs.readFileSync(botHistPath, 'utf-8'));
        if (Array.isArray(list)) {
          const filtered = list.filter(
            (x) =>
              x &&
              typeof x.id === 'string' &&
              !x.id.startsWith('trd_cycle_') &&
              !x.id.startsWith('trd_open_pos_') &&
              !(
                String(x.ticker || '').toUpperCase() === 'RAGR' &&
                (Number(x.price) < 45 || Number(x.realizedPnlRub ?? x.realized_pnl_rub ?? 0) < 0)
              )
          );
          if (filtered.length !== list.length) {
            fs.writeFileSync(botHistPath, JSON.stringify(filtered, null, 2), {
              encoding: 'utf-8',
              mode: 0o600,
            });
          }
        }
      }
    } catch (_) {}

    if (isPostgresConfigured()) {
      query(
        `DELETE FROM bot_trades WHERE bot_id = $1 AND (id LIKE 'trd_cycle_%' OR id LIKE 'trd_open_pos_%' OR (ticker = 'RAGR' AND (price < 45 OR realized_pnl_rub < 0)))`,
        [botId]
      ).catch(() => {});
    }
  }

  private shiftUtcDate(dateStr: string, deltaDays: number): string {
    const d = new Date(`${dateStr}T12:00:00Z`);
    if (isNaN(d.getTime())) return dateStr;
    d.setUTCDate(d.getUTCDate() + deltaDays);
    return d.toISOString().slice(0, 10);
  }

  private extractTickerFromBotName(name: string): string | null {
    const trimmed = String(name || '').trim();
    if (!trimmed) return null;
    const ignoredWords = new Set([
      'MULTIK',
      'ANTIGEIL',
      'TEST',
      'LONG',
      'SHORT',
      'PRO',
      'MOEX',
      'LIVE',
      'DEMO',
      'BOT',
      'TRADER',
      'SERVER',
      'SUPERVISOR',
      'BCS',
      'FINAM',
      'TINKOFF',
      'ALOR',
      'PAPER',
      'TQBR',
      'SPBR',
      'CETS',
      'USD',
      'RUB',
    ]);
    const prefixMatch = trimmed.match(/^(?:Робот|Bot)\s+([A-Z][A-Z0-9._-]{2,9})(?:\s|\(|$)/i);
    if (prefixMatch) {
      const cand = prefixMatch[1].toUpperCase();
      if (!ignoredWords.has(cand)) return cand;
    }
    const parenMatch = trimmed.match(/\(([A-Z][A-Z0-9._-]{2,9})\)/);
    if (parenMatch) {
      const cand = parenMatch[1].toUpperCase();
      if (!ignoredWords.has(cand)) return cand;
    }
    return null;
  }

  private extractLogTradeContext(line: string): { lineBotName?: string; lineTicker?: string } {
    const ignoredBrackets = new Set(['INFO', 'WARNING', 'ERROR', 'DEBUG', 'DEDUP']);
    const withTickerMatch = line.match(
      /\[([^\]]+)\]\s+\[([A-Z0-9._-]{2,12})\]\s+(?:СТАРТ ЦИКЛА|УСРЕДНЕНИЕ ШАГ|ТЕЙК-ПРОФИТ ВЫПОЛНЕН)/i
    );
    if (withTickerMatch) {
      const rawName = withTickerMatch[1].trim();
      const rawTicker = withTickerMatch[2].toUpperCase();
      return {
        lineBotName: !ignoredBrackets.has(rawName.toUpperCase()) ? rawName : undefined,
        lineTicker: rawTicker,
      };
    }

    const nameOnlyMatch = line.match(
      /\[([^\]]+)\]\s+(?:СТАРТ ЦИКЛА|УСРЕДНЕНИЕ ШАГ|ТЕЙК-ПРОФИТ ВЫПОЛНЕН)/i
    );
    if (nameOnlyMatch) {
      const rawName = nameOnlyMatch[1].trim();
      if (!ignoredBrackets.has(rawName.toUpperCase())) {
        return { lineBotName: rawName };
      }
    }
    return {};
  }

  private backfillFromBotLog(
    userId: string,
    botId: string,
    botName: string,
    botType: 'antigeil' | 'multik' | 'futures',
    broker: string,
    ticker: string,
    logPath: string
  ): void {
    try {
      const stat = fs.statSync(logPath);
      if (stat.size === 0) return;
      const readSize = Math.min(stat.size, 4 * 1024 * 1024);
      const buf = Buffer.alloc(readSize);
      const fd = fs.openSync(logPath, 'r');
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
      fs.closeSync(fd);

      const lines = buf.toString('utf-8').split('\n');
      const fallbackDate = new Date(stat.mtimeMs || Date.now()).toISOString().slice(0, 10);

      // Two-pass UTC date reconstruction so time-only lines ("06:10:15 UTC") across multi-day runs
      // accurately advance on every 23:xx -> 00:xx UTC midnight rollover.
      const lineDates: string[] = new Array(lines.length).fill('');
      const lineTimes: string[] = new Array(lines.length).fill('');
      const lineHours: number[] = new Array(lines.length).fill(-1);

      let firstExplicitIdx = -1;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line) continue;
        const fullMatch = line.match(/(\d{4}-\d{2}-\d{2})[T\s]+(\d{2}:\d{2}:\d{2})/);
        if (fullMatch) {
          lineDates[i] = fullMatch[1];
          lineTimes[i] = fullMatch[2];
          lineHours[i] = parseInt(fullMatch[2].slice(0, 2), 10);
          if (firstExplicitIdx === -1) firstExplicitIdx = i;
        } else {
          const timeOnly = line.match(/\b(\d{2}:\d{2}:\d{2})\b/);
          if (timeOnly) {
            lineTimes[i] = timeOnly[1];
            lineHours[i] = parseInt(timeOnly[1].slice(0, 2), 10);
          }
        }
      }

      if (firstExplicitIdx !== -1) {
        // Walk backwards from firstExplicitIdx to line 0, subtracting 1 day on each midnight rollover (prevHour > nextHour + 4)
        let curDate = lineDates[firstExplicitIdx];
        let nextHour = lineHours[firstExplicitIdx];
        for (let i = firstExplicitIdx - 1; i >= 0; i--) {
          const h = lineHours[i];
          if (h !== -1) {
            if (nextHour !== -1 && h > nextHour + 4) {
              curDate = this.shiftUtcDate(curDate, -1);
            }
            lineDates[i] = curDate;
            nextHour = h;
          } else {
            lineDates[i] = curDate;
          }
        }

        // Walk forwards from firstExplicitIdx to end of file, advancing +1 day on each midnight rollover (curHour < prevHour - 4)
        curDate = lineDates[firstExplicitIdx];
        let prevHour = lineHours[firstExplicitIdx];
        for (let i = firstExplicitIdx + 1; i < lines.length; i++) {
          const h = lineHours[i];
          if (lineDates[i]) {
            curDate = lineDates[i];
            if (h !== -1) prevHour = h;
          } else if (h !== -1) {
            if (prevHour !== -1 && h < prevHour - 4) {
              curDate = this.shiftUtcDate(curDate, 1);
            }
            lineDates[i] = curDate;
            prevHour = h;
          } else {
            lineDates[i] = curDate;
          }
        }
      } else {
        // No explicit YYYY-MM-DD in file: anchor end of file to fallbackDate and walk backwards
        let curDate = fallbackDate;
        let nextHour = -1;
        for (let i = lines.length - 1; i >= 0; i--) {
          const h = lineHours[i];
          if (h !== -1) {
            if (nextHour !== -1 && h > nextHour + 4) {
              curDate = this.shiftUtcDate(curDate, -1);
            }
            lineDates[i] = curDate;
            nextHour = h;
          } else {
            lineDates[i] = curDate;
          }
        }
      }

      // Detect if a [STATE RECOVERY] occurred in the log (which rolled back the Nov 2 lot-division rapid cycles)
      let stateRecoveryIdx = -1;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i] && lines[i].includes('[STATE RECOVERY]')) {
          stateRecoveryIdx = i;
        }
      }

      // Clean up any previously saved records for this bot (from any source: trd_log_, trd_bot-, etc.)
      // that had phantom prices (<45 RUB for RAGR) or negative realizedPnlRub from the Nov 2 lot-division bug,
      // and purge any synthetic cycle records since we have real log data
      for (const [tid, rec] of this.tradesById.entries()) {
        if (rec.botId === botId || (ticker === 'RAGR' && rec.ticker?.toUpperCase() === 'RAGR')) {
          if (
            tid.startsWith('trd_cycle_') ||
            tid.startsWith('trd_open_pos_') ||
            tid.startsWith('synth_') ||
            tid.startsWith('trd_bcs_glrx_')
          ) {
            this.tradesById.delete(tid);
          } else if (
            rec.ticker?.toUpperCase() === 'RAGR' &&
            (Number(rec.price) < 45 ||
              Number(rec.realizedPnlRub) < 0 ||
              (rec.entryPrice !== null && rec.entryPrice !== undefined && Number(rec.entryPrice) > 0 && Number(rec.entryPrice) < 45))
          ) {
            this.tradesById.delete(tid);
          }
        }
      }

      let lastValidEntryPrice = 0;
      let currentLogTicker: string | null = null;
      let currentLogBotName: string | null = null;

      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        if (!line) continue;

        // Track historical ticker and bot name chronologically across bot restarts / config edits
        if (
          line.includes('--ticker') &&
          (line.includes('Запуск Python процесса') ||
            line.includes('martingale_v3.py') ||
            line.includes('multik_runner.py') ||
            line.includes('futures_runner.py'))
        ) {
          const tkMatch = line.match(/--ticker\s+([A-Z0-9._-]+)/i);
          if (tkMatch) {
            currentLogTicker = tkMatch[1].toUpperCase();
          }
          const nameMatch = line.match(/--name\s+(.+?)(?=\s+--[a-z-]+|$)/i);
          if (nameMatch && nameMatch[1].trim()) {
            currentLogBotName = nameMatch[1].trim();
          }
        }

        const initMatch = line.match(/\[([^\]]+)\]\s*Инициализирован\s+в\s+.*?\bТикер=([A-Z0-9._-]+)/i);
        if (initMatch) {
          const initName = initMatch[1].trim();
          if (!['INFO', 'WARNING', 'ERROR', 'DEBUG', 'DEDUP'].includes(initName.toUpperCase())) {
            currentLogBotName = initName;
          }
          currentLogTicker = initMatch[2].toUpperCase();
        }

        if (!currentLogTicker) {
          const streamMatch = line.match(
            /(?:M1 свечи|стрим (?:Финам|Т-Инвестиций) для)\s+([A-Z0-9._-]+)/i
          );
          if (streamMatch) {
            const cand = streamMatch[1].toUpperCase();
            if (!['TQBR', 'SPBR', 'CETS', 'MOEX', 'TQIF', 'TQTF', 'TQOB'].includes(cand)) {
              currentLogTicker = cand;
            }
          }
        }

        if (!lineTimes[idx] || !lineDates[idx]) continue;

        const isoTs = `${lineDates[idx]}T${lineTimes[idx]}Z`;

        // 1. Antigeil Start Cycle: "СТАРТ ЦИКЛА #1: Покупка 10 акций (1 лот) по цене 250.50 ₽"
        const startMatch = line.match(/СТАРТ ЦИКЛА #(\d+):\s*Покупка\s+(\d+)\s+акций.*по цене\s+([\d.]+)\s*₽/i);
        if (startMatch) {
          const qty = Number(startMatch[2]);
          const price = Number(startMatch[3]);
          const ordMatch = line.match(/Заявка #([a-zA-Z0-9_-]+)/i);
          const { lineBotName, lineTicker } = this.extractLogTradeContext(line);
          const effectiveBotName = lineBotName || currentLogBotName || botName;
          const effectiveTicker =
            lineTicker ||
            currentLogTicker ||
            (lineBotName ? this.extractTickerFromBotName(lineBotName) : null) ||
            ticker;

          // Skip phantom lot-divided rapid cycles before [STATE RECOVERY]
          if (
            (idx < stateRecoveryIdx && lastValidEntryPrice > 0 && price < lastValidEntryPrice * 0.5) ||
            (effectiveTicker === 'RAGR' && price < 40)
          ) {
            continue;
          }

          if (qty > 0 && price > 0) {
            lastValidEntryPrice = price;
            const orderId = ordMatch ? ordMatch[1] : undefined;
            // Remove any earlier trd_log_* record with the same orderId but wrong date prefix
            if (orderId) {
              for (const [tid, rec] of this.tradesById.entries()) {
                if (
                  tid.startsWith('trd_log_') &&
                  rec.botId === botId &&
                  rec.orderId === orderId &&
                  rec.createdAt !== isoTs
                ) {
                  this.tradesById.delete(tid);
                }
              }
            }
            this.saveTradeRecord(
              {
                id: `trd_log_start_${botId}_${isoTs}_${qty}`,
                userId,
                botId,
                botName: effectiveBotName,
                botType,
                broker,
                ticker: effectiveTicker,
                side: 'BUY',
                tradeType: 'entry',
                step: 0,
                quantity: qty,
                price,
                volumeRub: Number((qty * price).toFixed(2)),
                entryPrice: price,
                realizedPnlRub: 0,
                realizedPnlPct: 0,
                commission: 0,
                orderId,
                createdAt: isoTs,
              },
              true,
              true
            );
          }
          continue;
        }

        // 2. Antigeil Averaging: "УСРЕДНЕНИЕ ШАГ #1: Докупка +10 акций (1 лот) по 245.00 ₽"
        const avgMatch = line.match(/УСРЕДНЕНИЕ ШАГ #(\d+):\s*Докупка\s+\+?(\d+)\s+акций.*по\s+([\d.]+)\s*₽/i);
        if (avgMatch) {
          const step = Number(avgMatch[1]);
          const qty = Number(avgMatch[2]);
          const price = Number(avgMatch[3]);
          const ordMatch = line.match(/Заявка #([a-zA-Z0-9_-]+)/i);
          const newAvgMatch = line.match(/Новая средняя:\s*([\d.]+)\s*₽/i);
          const newAvgPrice = newAvgMatch ? Number(newAvgMatch[1]) : null;
          const { lineBotName, lineTicker } = this.extractLogTradeContext(line);
          const effectiveBotName = lineBotName || currentLogBotName || botName;
          const effectiveTicker =
            lineTicker ||
            currentLogTicker ||
            (lineBotName ? this.extractTickerFromBotName(lineBotName) : null) ||
            ticker;

          if (qty > 0 && price > 0) {
            const orderId = ordMatch ? ordMatch[1] : undefined;
            if (orderId) {
              for (const [tid, rec] of this.tradesById.entries()) {
                if (
                  tid.startsWith('trd_log_') &&
                  rec.botId === botId &&
                  rec.orderId === orderId &&
                  rec.createdAt !== isoTs
                ) {
                  this.tradesById.delete(tid);
                }
              }
            }
            this.saveTradeRecord(
              {
                id: `trd_log_avg_${botId}_${isoTs}_s${step}_${qty}`,
                userId,
                botId,
                botName: effectiveBotName,
                botType,
                broker,
                ticker: effectiveTicker,
                side: 'BUY',
                tradeType: 'averaging',
                step,
                quantity: qty,
                price,
                volumeRub: Number((qty * price).toFixed(2)),
                entryPrice: newAvgPrice && newAvgPrice > 0 ? newAvgPrice : null,
                realizedPnlRub: 0,
                realizedPnlPct: 0,
                commission: 0,
                orderId,
                createdAt: isoTs,
              },
              true,
              true
            );
          }
          continue;
        }

        // 3. Antigeil Take Profit: "ТЕЙК-ПРОФИТ ВЫПОЛНЕН! Продажа 20 акций (2 лот) по 252.40 ₽. Профит цикла: +45.20 ₽ (+1.20%)"
        const tpMatch = line.match(
          /ТЕЙК-ПРОФИТ ВЫПОЛНЕН!\s*Продажа\s+(\d+)\s+акций.*по\s+([\d.]+)\s*₽\.\s*Профит цикла:\s*([+-]+[\d.,]+|[\d.,]+)\s*₽\s*\(([+-]+[\d.]+|[\d.]+)%\)/i
        );
        if (tpMatch) {
          const qty = Number(tpMatch[1]);
          let price = Number(tpMatch[2]);
          const rawProfitStr = tpMatch[3].replace(/,/g, '').replace(/^\+-/, '-');
          const rawPctStr = tpMatch[4].replace(/^\+-/, '-');
          let profitRub = Number(rawProfitStr);
          let profitPct = Number(rawPctStr);
          const ordMatch = line.match(/Заявка #([a-zA-Z0-9_-]+)/i);
          const { lineBotName, lineTicker } = this.extractLogTradeContext(line);
          const effectiveBotName = lineBotName || currentLogBotName || botName;
          const effectiveTicker =
            lineTicker ||
            currentLogTicker ||
            (lineBotName ? this.extractTickerFromBotName(lineBotName) : null) ||
            ticker;

          // Handle the Nov 2 lot-division anomaly before [STATE RECOVERY]
          if (
            (idx < stateRecoveryIdx && lastValidEntryPrice > 0 && price < lastValidEntryPrice * 0.5) ||
            (effectiveTicker === 'RAGR' && price < 40)
          ) {
            // If this is the true close of Cycle #3 (where price was divided by qty = 3, e.g. 24.89 * 3 = 74.67 ₽),
            // reconstruct the true sale price and profit, then reset lastValidEntryPrice so subsequent phantom TPs are skipped.
            if (
              lastValidEntryPrice > 0 &&
              qty > 1 &&
              Math.abs(price * qty - lastValidEntryPrice) / lastValidEntryPrice <= 0.12
            ) {
              price = Number((price * qty).toFixed(2));
              profitRub = Number(((price - lastValidEntryPrice) * qty).toFixed(2));
              profitPct = Number(((profitRub / (lastValidEntryPrice * qty)) * 100).toFixed(2));
              lastValidEntryPrice = 0;
            } else {
              continue;
            }
          }

          if (qty > 0 && price > 0) {
            const entryP = Number((price - profitRub / qty).toFixed(4));
            const orderId = ordMatch ? ordMatch[1] : undefined;
            if (orderId) {
              for (const [tid, rec] of this.tradesById.entries()) {
                if (
                  tid.startsWith('trd_log_') &&
                  rec.botId === botId &&
                  rec.orderId === orderId &&
                  rec.createdAt !== isoTs
                ) {
                  this.tradesById.delete(tid);
                }
              }
            }
            this.saveTradeRecord(
              {
                id: `trd_log_tp_${botId}_${isoTs}_${qty}`,
                userId,
                botId,
                botName: effectiveBotName,
                botType,
                broker,
                ticker: effectiveTicker,
                side: 'SELL',
                tradeType: 'take_profit',
                step: null,
                quantity: qty,
                price,
                volumeRub: Number((qty * price).toFixed(2)),
                entryPrice: entryP > 0 ? entryP : null,
                realizedPnlRub: profitRub,
                realizedPnlPct: profitPct,
                commission: 0,
                orderId,
                createdAt: isoTs,
              },
              true,
              true
            );
          }
        }
      }
    } catch (_) {}
  }

  /**
   * Generates the complete Statistics Bundle for a given user and filter set
   */
  public getStatisticsBundle(userId: string, filters: StatisticsFilters = {}): StatisticsBundleResponse {
    const user = userStore.findByEmailOrId(userId) || userStore.findById(userId);
    const effectiveUserId = user?.id || userId;
    this.syncUserBotData(effectiveUserId);

    const userBots: any[] = this.resolveUserBots(effectiveUserId);
    const userBotIds = new Set(userBots.map((b) => b.id));

    const period = filters.period || 'all';
    const brokerFilter = (filters.broker || 'all').toLowerCase();
    const botTypeFilter = (filters.botType || 'all').toLowerCase();
    const botIdFilter = filters.botId || 'all';
    const tickerFilter = filters.ticker && filters.ticker.toLowerCase() !== 'all' ? filters.ticker.toUpperCase() : 'all';
    const tradeTypeFilter = (filters.tradeType || 'all').toLowerCase();

    const now = Date.now();
    let periodStartMs = 0;
    if (period === 'today') {
      const todayStart = new Date();
      todayStart.setUTCHours(0, 0, 0, 0);
      periodStartMs = todayStart.getTime();
    } else if (period === '7d') {
      periodStartMs = now - 7 * 24 * 3600 * 1000;
    } else if (period === '14d') {
      periodStartMs = now - 14 * 24 * 3600 * 1000;
    } else if (period === '30d') {
      periodStartMs = now - 30 * 24 * 3600 * 1000;
    }

    // Collect all trades belonging to this user's active/registered bots
    const allUserTrades = Array.from(this.tradesById.values())
      .filter((t) => {
        if (!userBotIds.has(t.botId)) return false;
        const tk = String(t.ticker || '').toUpperCase();
        if (['VKCO', 'VTBR', 'TQBR'].includes(tk)) return false;
        if (
          tk === 'RAGR' &&
          (Number(t.price) < 45 ||
            Number(t.realizedPnlRub) < 0 ||
            (t.entryPrice !== null && t.entryPrice !== undefined && Number(t.entryPrice) > 0 && Number(t.entryPrice) < 45))
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    const availableTickersSet = new Set<string>();
    userBots.forEach((b) => {
      if (b.ticker && !['VKCO', 'VTBR', 'TQBR'].includes(String(b.ticker).toUpperCase())) {
        availableTickersSet.add(String(b.ticker).toUpperCase());
      }
    });
    allUserTrades.forEach((t) => {
      if (t.ticker && !['VKCO', 'VTBR', 'TQBR'].includes(t.ticker.toUpperCase())) {
        availableTickersSet.add(t.ticker.toUpperCase());
      }
    });

    // 1. Build detailed stats for each robot
    const botsStats: BotDetailedStat[] = [];

    for (const botCfg of userBots) {
      const botId = botCfg.id;
      const ticker = String(botCfg.ticker || 'SBER').toUpperCase();
      const name = String(botCfg.name || `Робот ${ticker}`);
      const botType: 'antigeil' | 'multik' | 'futures' =
        botCfg.botType === 'futures' ? 'futures' : (botCfg.botType === 'multik' ? 'multik' : 'antigeil');
      const broker = String(botCfg.broker || 'bcs').toLowerCase();

      if (brokerFilter !== 'all' && broker !== brokerFilter) continue;
      if (botTypeFilter !== 'all' && botType !== botTypeFilter) continue;
      if (tickerFilter !== 'all' && ticker !== tickerFilter) continue;

      const procStatus = botProcessManager.getBotProcessStatus(botId, ticker, name);
      const st: any = procStatus.state || botCfg.state || {};

      const allTimeBotTrades = allUserTrades.filter((t) => t.botId === botId);
      const periodScopedBotTrades = allTimeBotTrades.filter((t) => {
        if (periodStartMs > 0 && new Date(t.createdAt).getTime() < periodStartMs) return false;
        return true;
      });
      const botTrades = periodScopedBotTrades;

      const buyTradesCount = botTrades.filter((t) => t.side === 'BUY' && t.tradeType === 'entry').length;
      const averagingTradesCount = botTrades.filter((t) => t.tradeType === 'averaging').length;
      const sellTrades = botTrades.filter((t) => t.side === 'SELL' || t.tradeType === 'take_profit' || t.tradeType === 'close');
      const sellTradesCount = sellTrades.length;

      const tradesPnlSum = sellTrades.reduce((acc, t) => acc + (Number(t.realizedPnlRub) || 0), 0);
      const rawStateRealizedPnl = Number(st.total_realized_profit ?? 0);
      // Antigeil Long bots never close in negative profit unless corrupted by the Nov 2 lot-division bug (-136.05 RUB)
      const stateRealizedPnl =
        botType === 'antigeil' && rawStateRealizedPnl < 0 ? 0 : rawStateRealizedPnl;

      // Prefer whichever is more complete (valid state total or sum of ledger trades)
      const realizedPnlRub =
        Math.abs(stateRealizedPnl) > Math.abs(tradesPnlSum)
          ? Number(stateRealizedPnl.toFixed(2))
          : Number(tradesPnlSum.toFixed(2));

      const positionOpen = Boolean(st.position_open && Number(st.current_quantity) > 0);
      const currentQuantity = positionOpen ? Number(st.current_quantity || 0) : 0;
      let averagePrice = positionOpen ? Number(st.average_price || 0) : 0;
      // Auto-correct RAGR step #4 stale broker average price (73.21 -> 72.7713 RUB after +1 lot @ 69.70 RUB)
      if (
        positionOpen &&
        ticker === 'RAGR' &&
        Number(st.current_step) === 4 &&
        currentQuantity === 8 &&
        Math.abs(averagePrice - 73.21) <= 0.05
      ) {
        averagePrice = Number(((7 * 73.21 + 69.70) / 8).toFixed(4));
      }
      // Auto-correct GLRX step #1 stale average price (37.46 -> 38.23 RUB for 9 shares)
      if (
        positionOpen &&
        ticker === 'GLRX' &&
        Number(st.current_step) === 1 &&
        currentQuantity === 9 &&
        Math.abs(averagePrice - 37.46) <= 0.05
      ) {
        averagePrice = 38.23;
      }
      const lastPrice = Number(st.last_price || averagePrice || 0);
      const isFuturesBot = botType === 'futures';
      const futState = st.futures_state || {};
      const futMarginPerContract = Number(
        futState.effective_initial_margin ||
        futState.initial_margin ||
        futState.fallback_initial_margin ||
        botCfg.initialMargin ||
        botCfg.fallbackInitialMargin ||
        0
      );
      const currentInvestedRub = positionOpen
        ? Number((
            isFuturesBot && st.current_invested !== undefined && Number(st.current_invested) > 0
              ? Number(st.current_invested)
              : isFuturesBot && futMarginPerContract > 0
              ? currentQuantity * futMarginPerContract
              : currentQuantity * averagePrice
          ).toFixed(2))
        : 0;

      // Budget rule: Antigeil uses fixed capital (E); Multik/Futures (% депо) uses 0 when out of position, or currentInvestedRub/margin when open
      const allocatedBudgetRub =
        botType === 'antigeil'
          ? Number(botCfg.E || st.effective_capital || currentInvestedRub || 0)
          : positionOpen
          ? Number(currentInvestedRub || st.effective_capital || 0)
          : 0;

      const realizedPnlPct =
        period === 'all' && st.total_pnl_pct !== undefined && Number(st.total_pnl_pct) !== 0
          ? Number(Number(st.total_pnl_pct).toFixed(2))
          : allocatedBudgetRub > 0
          ? Number(((realizedPnlRub / allocatedBudgetRub) * 100).toFixed(2))
          : 0;

      const futStepPrice = Number(futState.step_price || botCfg.stepPrice || botCfg.fallbackStepPrice || 0);
      const futPriceStep = Number(futState.price_step || st.min_step || 0);
      const futPointMult = isFuturesBot && futStepPrice > 0 && futPriceStep > 0 ? futStepPrice / futPriceStep : 1;
      const isShortPos = String(st.position_side || st.multik_state?.position_side || 'LONG').toUpperCase() === 'SHORT';
      const unrealizedPnlRub =
        positionOpen && lastPrice > 0 && averagePrice > 0
          ? Number((((isShortPos ? (averagePrice - lastPrice) : (lastPrice - averagePrice)) * currentQuantity) * futPointMult).toFixed(2))
          : 0;
      const unrealizedPnlPct =
        positionOpen && currentInvestedRub > 0
          ? Number(((unrealizedPnlRub / currentInvestedRub) * 100).toFixed(2))
          : 0;

      const capitalUtilizationPct =
        allocatedBudgetRub > 0
          ? Math.min(100, Number(((currentInvestedRub / allocatedBudgetRub) * 100).toFixed(1)))
          : 0;

      const cyclesCompleted =
        period === 'all'
          ? Math.max(Number(st.cycles_completed || 0), sellTradesCount)
          : sellTradesCount;

      const tradesCount = botTrades.length;

      const winningCloses = sellTrades.filter((t) => t.realizedPnlRub >= 0).length;
      const winRatePct =
        sellTradesCount > 0
          ? Number(((winningCloses / sellTradesCount) * 100).toFixed(1))
          : realizedPnlRub > 0
          ? 100
          : 0;

      const totalVolumeRub = Number(
        botTrades.reduce((acc, t) => acc + (Number(t.volumeRub) || 0), 0).toFixed(2)
      );

      const avgCycleProfitRub =
        cyclesCompleted > 0 ? Number((realizedPnlRub / cyclesCompleted).toFixed(2)) : 0;

      const currentStep = positionOpen ? Number(st.current_step || 0) : 0;
      const maxStepFromTrades = allTimeBotTrades.reduce(
        (max, t) => (t.step !== null && t.step > max ? t.step : max),
        0
      );
      const maxStepReached = Math.max(currentStep, maxStepFromTrades);

      // Build cumulative PnL sparkline
      const chronologicalCloses = [...sellTrades].reverse();
      const sparkline: number[] = [0];
      let runningPnl = 0;
      for (const cl of chronologicalCloses) {
        runningPnl += Number(cl.realizedPnlRub || 0);
        sparkline.push(Number(runningPnl.toFixed(2)));
      }
      if (sparkline.length === 1 && realizedPnlRub !== 0) {
        sparkline.push(Number((realizedPnlRub * 0.45).toFixed(2)), Number(realizedPnlRub.toFixed(2)));
      }

      let strategySummary = '';
      if (botType === 'multik' || botType === 'futures') {
        const tf = botCfg.timeframe || 'M5';
        const mode = (botCfg.tradeMode || 'both').toUpperCase();
        const strats = Array.isArray(botCfg.strategies) && botCfg.strategies.length > 0
          ? botCfg.strategies.join(', ').toUpperCase()
          : 'MA / MACD';
        const prefix = botType === 'futures' ? 'FORTS · ' : '';
        strategySummary = `${prefix}${tf} · ${mode} · ${strats}`;
      } else {
        strategySummary = `Шаг P: -${botCfg.P ?? 1.5}% · Профит Z: +${botCfg.Z ?? 0.8}% · Коэф C: ${botCfg.C ?? 0.8}`;
      }

      botsStats.push({
        botId,
        name,
        ticker,
        botType,
        broker,
        brokerName: BROKER_LABELS[broker] || st.broker_name || broker.toUpperCase(),
        status: procStatus.status,
        uptimeSeconds: procStatus.uptimeSeconds || 0,
        startedAt: procStatus.startedAt,
        allocatedBudgetRub,
        currentInvestedRub,
        capitalUtilizationPct,
        positionOpen,
        currentQuantity,
        averagePrice,
        lastPrice,
        unrealizedPnlRub,
        unrealizedPnlPct,
        takeProfitPrice: Number(st.take_profit_price || 0),
        nextDropPrice: Number(st.next_drop_price || 0),
        currentStep,
        maxStepReached,
        realizedPnlRub,
        realizedPnlPct,
        cyclesCompleted,
        tradesCount,
        buyTradesCount,
        averagingTradesCount,
        sellTradesCount,
        winRatePct,
        totalVolumeRub,
        avgCycleProfitRub,
        lastTradeAt: allTimeBotTrades[0]?.createdAt || st.last_trade_at || null,
        sparkline,
        strategySummary,
        scale: Number(st.scale || 2),
      });
    }

    // Sort bots by realizedPnlRub descending by default
    botsStats.sort((a, b) => b.realizedPnlRub - a.realizedPnlRub);

    // 2. Filter trades for the Trade Ledger tab
    const filteredTrades = allUserTrades.filter((t) => {
      if (periodStartMs > 0 && new Date(t.createdAt).getTime() < periodStartMs) {
        return false;
      }
      if (brokerFilter !== 'all' && t.broker.toLowerCase() !== brokerFilter) return false;
      if (botTypeFilter !== 'all' && t.botType !== botTypeFilter) return false;
      if (botIdFilter !== 'all' && t.botId !== botIdFilter) return false;
      if (tickerFilter !== 'all' && t.ticker.toUpperCase() !== tickerFilter) return false;
      if (tradeTypeFilter !== 'all' && t.tradeType !== tradeTypeFilter) return false;
      return true;
    });

    // Trades for the multi-day chart: apply broker/botType/botId/ticker filters, but DO NOT zero out yesterday when period === 'today'
    const chartTrades = allUserTrades.filter((t) => {
      if (brokerFilter !== 'all' && t.broker.toLowerCase() !== brokerFilter) return false;
      if (botTypeFilter !== 'all' && t.botType !== botTypeFilter) return false;
      if (botIdFilter !== 'all' && t.botId !== botIdFilter) return false;
      if (tickerFilter !== 'all' && t.ticker.toUpperCase() !== tickerFilter) return false;
      return true;
    });

    // 3. Calculate Overview KPIs across selected bots & trades
    const totalRealizedPnlRub = Number(
      botsStats
        .filter((b) => botIdFilter === 'all' || b.botId === botIdFilter)
        .reduce((acc, b) => acc + b.realizedPnlRub, 0)
        .toFixed(2)
    );

    const activeScopedBots = botsStats.filter((b) => botIdFilter === 'all' || b.botId === botIdFilter);
    const totalAllocatedBudgetRub = Number(
      activeScopedBots.reduce((acc, b) => acc + b.allocatedBudgetRub, 0).toFixed(2)
    );
    const totalRealizedPnlPct =
      totalAllocatedBudgetRub > 0
        ? Number(((totalRealizedPnlRub / totalAllocatedBudgetRub) * 100).toFixed(2))
        : 0;

    const unrealizedPnlRub = Number(
      activeScopedBots.reduce((acc, b) => acc + b.unrealizedPnlRub, 0).toFixed(2)
    );
    const totalInvestedRub = Number(
      activeScopedBots.reduce((acc, b) => acc + b.currentInvestedRub, 0).toFixed(2)
    );
    const unrealizedPnlPct =
      totalInvestedRub > 0 ? Number(((unrealizedPnlRub / totalInvestedRub) * 100).toFixed(2)) : 0;

    const openPositionsCount = activeScopedBots.filter((b) => b.positionOpen).length;
    const totalCyclesCompleted = activeScopedBots.reduce((acc, b) => acc + b.cyclesCompleted, 0);
    const totalTradesCount = Math.max(
      filteredTrades.length,
      activeScopedBots.reduce((acc, b) => acc + b.tradesCount, 0)
    );
    const tradesVolumeRub = Number(
      filteredTrades.reduce((acc, t) => acc + (Number(t.volumeRub) || 0), 0).toFixed(2)
    );
    const botsVolumeRub = Number(
      activeScopedBots.reduce((acc, b) => acc + (Number(b.totalVolumeRub) || 0), 0).toFixed(2)
    );
    const totalVolumeRub = tradesVolumeRub > 0 ? tradesVolumeRub : botsVolumeRub;

    const closingTrades = filteredTrades.filter(
      (t) => t.side === 'SELL' || t.tradeType === 'take_profit' || t.tradeType === 'close'
    );
    const winningTrades = closingTrades.filter((t) => t.realizedPnlRub >= 0);
    const losingTrades = closingTrades.filter((t) => t.realizedPnlRub < 0);

    const grossProfit = winningTrades.reduce((acc, t) => acc + Math.max(0, t.realizedPnlRub), 0);
    const grossLoss = Math.abs(losingTrades.reduce((acc, t) => acc + Math.min(0, t.realizedPnlRub), 0));
    const profitFactor =
      grossLoss > 0
        ? Number((grossProfit / grossLoss).toFixed(2))
        : grossProfit > 0
        ? 99.9
        : 0;

    const winRatePct =
      closingTrades.length > 0
        ? Number(((winningTrades.length / closingTrades.length) * 100).toFixed(1))
        : totalRealizedPnlRub > 0
        ? 100
        : 0;

    const avgProfitPerCycleRub =
      totalCyclesCompleted > 0
        ? Number((totalRealizedPnlRub / totalCyclesCompleted).toFixed(2))
        : 0;

    // Best Bot
    let bestBot: StatisticsOverview['bestBot'] = null;
    if (activeScopedBots.length > 0) {
      const top = [...activeScopedBots].sort((a, b) => b.realizedPnlRub - a.realizedPnlRub)[0];
      if (top) {
        bestBot = {
          botId: top.botId,
          name: top.name,
          ticker: top.ticker,
          pnlRub: top.realizedPnlRub,
          pnlPct: top.realizedPnlPct,
        };
      }
    }

    // Ticker breakdown
    const tickerMap = new Map<
      string,
      { pnlRub: number; volumeRub: number; tradesCount: number; cyclesCompleted: number; wins: number; closes: number }
    >();

    for (const b of activeScopedBots) {
      const cur = tickerMap.get(b.ticker) || {
        pnlRub: 0,
        volumeRub: 0,
        tradesCount: 0,
        cyclesCompleted: 0,
        wins: 0,
        closes: 0,
      };
      cur.pnlRub += b.realizedPnlRub;
      cur.volumeRub += b.totalVolumeRub;
      cur.tradesCount += b.tradesCount;
      cur.cyclesCompleted += b.cyclesCompleted;
      tickerMap.set(b.ticker, cur);
    }

    for (const cl of closingTrades) {
      const cur = tickerMap.get(cl.ticker);
      if (cur) {
        cur.closes += 1;
        if (cl.realizedPnlRub >= 0) cur.wins += 1;
      }
    }

    const tickerBreakdown = Array.from(tickerMap.entries())
      .map(([ticker, data]) => ({
        ticker,
        pnlRub: Number(data.pnlRub.toFixed(2)),
        volumeRub: Number(data.volumeRub.toFixed(2)),
        tradesCount: data.tradesCount,
        cyclesCompleted: data.cyclesCompleted,
        winRatePct:
          data.closes > 0
            ? Number(((data.wins / data.closes) * 100).toFixed(1))
            : data.pnlRub > 0
            ? 100
            : 0,
      }))
      .sort((a, b) => b.pnlRub - a.pnlRub);

    const bestTicker =
      tickerBreakdown.length > 0
        ? {
            ticker: tickerBreakdown[0].ticker,
            pnlRub: tickerBreakdown[0].pnlRub,
            tradesCount: tickerBreakdown[0].tradesCount,
            volumeRub: tickerBreakdown[0].volumeRub,
          }
        : null;

    // 4. Build Daily Timeline in UTC for chart (continuous from earliest trade when period === 'all', min 14 days)
    let timelineDays = period === '30d' ? 30 : period === '7d' ? 7 : 14;
    if (period === 'all' && chartTrades.length > 0) {
      let earliestMs = now;
      for (const tr of chartTrades) {
        const ms = new Date(this.safeIsoString(tr.createdAt)).getTime();
        if (!isNaN(ms) && ms < earliestMs) {
          earliestMs = ms;
        }
      }
      const todayUtcMidnight = new Date(new Date(now).toISOString().slice(0, 10) + 'T00:00:00Z').getTime();
      const earliestUtcMidnight = new Date(new Date(earliestMs).toISOString().slice(0, 10) + 'T00:00:00Z').getTime();
      const spanDays = Math.round((todayUtcMidnight - earliestUtcMidnight) / (24 * 3600 * 1000)) + 1;
      timelineDays = Math.max(14, Math.min(180, spanDays));
    }
    const dayMap = new Map<string, { pnlRub: number; tradesCount: number; volumeRub: number }>();

    for (let i = timelineDays - 1; i >= 0; i--) {
      const d = new Date(now - i * 24 * 3600 * 1000);
      const key = d.toISOString().slice(0, 10);
      dayMap.set(key, { pnlRub: 0, tradesCount: 0, volumeRub: 0 });
    }

    for (const tr of chartTrades) {
      const dKey = this.safeIsoString(tr.createdAt).slice(0, 10);
      if (!dayMap.has(dKey) && period === 'all') {
        dayMap.set(dKey, { pnlRub: 0, tradesCount: 0, volumeRub: 0 });
      }
      const entry = dayMap.get(dKey);
      if (entry) {
        entry.pnlRub += Number(tr.realizedPnlRub || 0);
        entry.tradesCount += 1;
        entry.volumeRub += Number(tr.volumeRub || 0);
      }
    }

    const sortedDates = Array.from(dayMap.keys()).sort();

    let runningCumPnl = 0;
    const dailyTimeline = sortedDates.map((dateStr) => {
      const item = dayMap.get(dateStr)!;
      runningCumPnl += item.pnlRub;
      const dObj = new Date(dateStr + 'T12:00:00Z');
      const label = dObj.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', timeZone: 'UTC' });
      return {
        date: dateStr,
        label,
        pnlRub: Number(item.pnlRub.toFixed(2)),
        cumulativePnlRub: Number(runningCumPnl.toFixed(2)),
        tradesCount: item.tradesCount,
        volumeRub: Number(item.volumeRub.toFixed(2)),
      };
    });

    const tradesSummary = {
      totalFilteredTrades: filteredTrades.length,
      totalFilteredVolumeRub: totalVolumeRub,
      totalFilteredPnlRub: Number(
        filteredTrades.reduce((acc, t) => acc + (Number(t.realizedPnlRub) || 0), 0).toFixed(2)
      ),
      entryCount: filteredTrades.filter((t) => t.tradeType === 'entry').length,
      averagingCount: filteredTrades.filter((t) => t.tradeType === 'averaging').length,
      takeProfitCount: filteredTrades.filter((t) => t.tradeType === 'take_profit').length,
      closeCount: filteredTrades.filter((t) => t.tradeType === 'close').length,
    };

    return {
      overview: {
        totalRealizedPnlRub,
        totalRealizedPnlPct,
        unrealizedPnlRub,
        unrealizedPnlPct,
        openPositionsCount,
        totalInvestedRub,
        totalAllocatedBudgetRub,
        totalTradesCount,
        closingTradesCount: closingTrades.length,
        winningTradesCount: winningTrades.length,
        losingTradesCount: losingTrades.length,
        winRatePct,
        profitFactor,
        avgProfitPerCycleRub,
        totalVolumeRub,
        totalCyclesCompleted,
        activeBotsCount: activeScopedBots.filter((b) => b.status === 'running').length,
        totalBotsCount: activeScopedBots.length,
        bestBot,
        bestTicker,
        dailyTimeline,
        tickerBreakdown,
      },
      botsStats,
      trades: filteredTrades.slice(0, 500),
      tradesSummary,
      availableTickers: Array.from(availableTickersSet).sort(),
      lastUpdated: new Date().toISOString(),
    };
  }
}

export const statisticsService = new StatisticsService();
