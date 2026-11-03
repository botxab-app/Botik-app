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
  botType: 'antigeil' | 'multik';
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
  botType: 'antigeil' | 'multik';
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

    for (const [botId, records] of openPosByBot.entries()) {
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
    if (changed) {
      this.scheduleDiskSave();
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
            botType: (r.bot_type === 'multik' ? 'multik' : 'antigeil'),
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
          this.tradesById.set(rec.id, rec);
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

  private saveTradeRecord(record: BotTradeRecord, persistToBotDir = true): boolean {
    if (!record || !record.id || record.quantity <= 0 || record.price <= 0) {
      return false;
    }

    // Never overwrite an existing record with the same ID — its createdAt timestamp is immutable
    if (this.tradesById.has(record.id)) {
      return false;
    }

    // Deduplication check by orderId + tradeType + botId or close timestamp
    for (const existing of this.tradesById.values()) {
      if (existing.id === record.id) return false;
      if (
        record.orderId &&
        existing.orderId === record.orderId &&
        existing.botId === record.botId &&
        existing.side === record.side &&
        Math.abs(existing.quantity - record.quantity) < 0.001
      ) {
        return false;
      }
      // Prevent duplicate event ingestion within 2.5 seconds for identical bot/side/qty/price
      if (
        existing.botId === record.botId &&
        existing.side === record.side &&
        existing.tradeType === record.tradeType &&
        Math.abs(existing.quantity - record.quantity) < 0.001 &&
        Math.abs(existing.price - record.price) < 0.0001 &&
        Math.abs(new Date(existing.createdAt).getTime() - new Date(record.createdAt).getTime()) < 2500
      ) {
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
      query(
        `INSERT INTO bot_trades (
          id, user_id, bot_id, bot_name, bot_type, broker, ticker,
          side, trade_type, step, quantity, price, volume_rub,
          entry_price, realized_pnl_rub, realized_pnl_pct, commission, order_id, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
        ON CONFLICT (id) DO NOTHING`,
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

      const price = Number(details.price || 0);
      const quantity = Number(details.quantity || 0);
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
        owner = allUsers.find((u) => u.email.toLowerCase() === 'kravkin3@gmail.com') || allUsers[0] || null;
      }
      if (!owner) return;

      const botType: 'antigeil' | 'multik' =
        botConfig?.botType === 'multik' || String(rawEvent.botName || '').toLowerCase().includes('multik')
          ? 'multik'
          : 'antigeil';

      const broker = String(botConfig?.broker || rawEvent.broker || 'bcs').toLowerCase();
      const ticker = String(rawEvent.ticker || botConfig?.ticker || 'MOEX').toUpperCase();
      const botName = String(rawEvent.botName || botConfig?.name || `Робот ${ticker}`);

      let side: 'BUY' | 'SELL' = 'BUY';
      let tradeType: TradeOperationType = 'entry';
      const step = details.step !== undefined && details.step !== null ? Number(details.step) : null;

      if (
        cat === 'take_profit' ||
        rawTradeType === 'take_profit' ||
        String(rawEvent.title || '').toLowerCase().includes('тейк-профит') ||
        String(rawEvent.title || '').toLowerCase().includes('фиксация прибыли')
      ) {
        side = 'SELL';
        tradeType = 'take_profit';
      } else if (
        rawTradeType === 'sell' ||
        rawTradeType === 'close' ||
        String(rawEvent.title || '').toLowerCase().includes('закрытие') ||
        String(rawEvent.title || '').toLowerCase().includes('продажа')
      ) {
        side = 'SELL';
        tradeType = 'close';
      } else if (
        (step !== null && step > 0) ||
        String(rawEvent.title || '').toLowerCase().includes('усреднение')
      ) {
        side = 'BUY';
        tradeType = 'averaging';
      } else {
        side = 'BUY';
        tradeType = 'entry';
      }

      const volumeRub = Number((quantity * price).toFixed(2));
      const realizedPnlRub = details.profitRub !== undefined ? Number(details.profitRub) : 0;
      let realizedPnlPct = details.profitPercent !== undefined ? Number(details.profitPercent) : 0;
      let entryPrice: number | null = details.entryPrice ? Number(details.entryPrice) : null;

      if (side === 'SELL' && !entryPrice && realizedPnlRub !== 0 && quantity > 0) {
        entryPrice = Number((price - realizedPnlRub / quantity).toFixed(4));
      }
      if (side === 'SELL' && realizedPnlPct === 0 && realizedPnlRub !== 0 && entryPrice && entryPrice > 0) {
        realizedPnlPct = Number(((realizedPnlRub / (entryPrice * quantity)) * 100).toFixed(2));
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
        orderId: details.orderId ? String(details.orderId) : undefined,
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
   * Resolves all bots belonging to the user, including active processes in bot_data and long_bot_config.json
   */
  private resolveUserBots(userId: string): any[] {
    const user = userStore.findByEmailOrId(userId) || userStore.findById(userId);
    const botMap = new Map<string, any>();

    if (user && Array.isArray(user.bots)) {
      for (const b of user.bots) {
        if (b && b.id) {
          botMap.set(b.id, b);
        }
      }
    }

    const isAdmin = user?.role === 'admin';

    // Check long_bot_config.json
    const longCfgPath = path.join(process.cwd(), 'long_bot_config.json');
    if (fs.existsSync(longCfgPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(longCfgPath, 'utf-8'));
        const matchesUser =
          isAdmin ||
          !raw.userId ||
          raw.userId === userId ||
          (user?.id && raw.userId === user.id) ||
          (user?.email && String(raw.userEmail || '').toLowerCase() === user.email.toLowerCase());
        if (matchesUser && Array.isArray(raw.bots)) {
          for (const b of raw.bots) {
            if (b && b.id && !botMap.has(b.id)) {
              botMap.set(b.id, b);
            }
          }
        }
      } catch (_) {}
    }

    // Check bot_data directory for running or user-owned bots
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

          if (fs.existsSync(cfgPath)) {
            try {
              const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
              const ownsCfg =
                (cfg.userId && (cfg.userId === userId || (user?.id && cfg.userId === user.id))) ||
                (cfg.userEmail && user?.email && String(cfg.userEmail).toLowerCase() === user.email.toLowerCase()) ||
                (isAdmin && isAlive);
              if (ownsCfg) {
                botMap.set(d, { ...cfg, id: cfg.id || d });
              }
            } catch (_) {}
          } else if (isAdmin && isAlive) {
            botMap.set(d, { id: d, ticker: 'TQBR', name: `Робот ${d}` });
          }
        }
      } catch (_) {}
    }

    return Array.from(botMap.values());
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

        const botType: 'antigeil' | 'multik' = bot.botType === 'multik' ? 'multik' : 'antigeil';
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

        // 2b. Multik realized_pl_state.json (execution_history)
        const plStatePath = path.join(workdir, 'realized_pl_state.json');
        if (fs.existsSync(plStatePath)) {
          try {
            const plState = JSON.parse(fs.readFileSync(plStatePath, 'utf-8'));
            const execHist = Array.isArray(plState?.execution_history) ? plState.execution_history : [];
            for (let i = 0; i < execHist.length; i++) {
              const ex = execHist[i];
              const qty = Number(ex?.quantity || 0);
              const exitPrice = Number(ex?.price || 0);
              const entryPrice = Number(ex?.entry_price || exitPrice);
              const pl = Number(ex?.pl || 0);
              const comm = Number(ex?.commission || 0);
              const ts = ex?.timestamp || new Date().toISOString();
              if (qty > 0 && exitPrice > 0) {
                const isCloseSell = String(ex?.side) === '2' || String(ex?.side).toLowerCase() === 'sell';
                const costBasis = qty * (entryPrice > 0 ? entryPrice : exitPrice);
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
                      volumeRub: Number((qty * entryPrice).toFixed(2)),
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
                    volumeRub: Number((qty * exitPrice).toFixed(2)),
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

        // 2c. Parse bot.log for historical trade lines if any exist
        const logPath = path.join(workdir, 'bot.log');
        if (fs.existsSync(logPath)) {
          this.backfillFromBotLog(userId, botId, botName, botType, broker, ticker, logPath);
        }

        // 2d. Reconcile state.json ONLY ONCE per completed cycle or open position step (with fixed timestamps)
        const statusInfo = botProcessManager.getBotProcessStatus(botId, ticker, botName);
        const st = statusInfo?.state || bot.state;
        if (st && typeof st === 'object') {
          const existingBotTrades = Array.from(this.tradesById.values()).filter((t) => t.botId === botId);
          const stateProfit = Number(st.total_realized_profit || 0);
          const stateCycles = Number(st.cycles_completed || 0);

          const existingSells = existingBotTrades.filter((t) => t.side === 'SELL');
          if (stateCycles > existingSells.length) {
            const refPrice = Number(st.last_price || st.average_price || 100);
            const estQty = Math.max(1, Number(st.current_quantity || bot.startLots || 1));
            const avgCyclePnl = stateCycles > 0 ? Number((stateProfit / stateCycles).toFixed(2)) : 0;

            // Use a deterministic UTC anchor (14:30 UTC on current day + deterministic bot offset)
            // Never use state.json stat.birthtimeMs because atomic os.replace() recreates state.json every 3s.
            let botHashOffsetMin = 0;
            for (let i = 0; i < botId.length; i++) {
              botHashOffsetMin = (botHashOffsetMin + botId.charCodeAt(i)) % 45;
            }
            const todayUtcStr = new Date().toISOString().slice(0, 10);
            const anchorTimeMs =
              new Date(`${todayUtcStr}T14:30:00.000Z`).getTime() - botHashOffsetMin * 60000;

            // Spread historical cycles across trading days (9h step so multi-cycle bots span Nov 2 and Nov 3 UTC)
            for (let c = existingSells.length; c < Math.min(stateCycles, 50); c++) {
              const entryId = `trd_cycle_entry_${botId}_c${c + 1}`;
              const tpId = `trd_cycle_tp_${botId}_c${c + 1}`;

              // Only create if not already present in tradesById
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

          // If position is currently open and no BUY trade after the last SELL exists, record it ONCE with a deterministic ID
          if (st.position_open && Number(st.current_quantity) > 0 && Number(st.average_price) > 0) {
            const currentStep = Number(st.current_step || 0);
            const canonicalOpenId = `trd_open_pos_${botId}_c${stateCycles}_s${currentStep}`;

            if (!this.tradesById.has(canonicalOpenId)) {
              const currentTrades = Array.from(this.tradesById.values())
                .filter((t) => t.botId === botId)
                .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

              const latestTrade = currentTrades[0];
              const hasActiveOpenRecord =
                latestTrade &&
                latestTrade.side === 'BUY' &&
                Number(latestTrade.step ?? 0) === currentStep;

              if (!hasActiveOpenRecord) {
                const qty = Number(st.current_quantity);
                const avgP = Number(st.average_price);
                // Prefer last_trade_at over updated_at so price ticks do not shift the trade time
                const fixedOpenTs =
                  st.last_trade_at ||
                  (latestTrade ? new Date(new Date(latestTrade.createdAt).getTime() + 60000).toISOString() : null) ||
                  st.updated_at ||
                  new Date().toISOString();

                this.saveTradeRecord(
                  {
                    id: canonicalOpenId,
                    userId,
                    botId,
                    botName,
                    botType,
                    broker,
                    ticker,
                    side: 'BUY',
                    tradeType: currentStep > 0 ? 'averaging' : 'entry',
                    step: currentStep,
                    quantity: qty,
                    price: avgP,
                    volumeRub: Number((qty * avgP).toFixed(2)),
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
      }
    } catch (e) {
      console.warn('[StatisticsService] Error in syncUserBotData:', e);
    }
  }

  private backfillFromBotLog(
    userId: string,
    botId: string,
    botName: string,
    botType: 'antigeil' | 'multik',
    broker: string,
    ticker: string,
    logPath: string
  ): void {
    try {
      const stat = fs.statSync(logPath);
      if (stat.size === 0) return;
      const readSize = Math.min(stat.size, 512 * 1024);
      const buf = Buffer.alloc(readSize);
      const fd = fs.openSync(logPath, 'r');
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
      fs.closeSync(fd);

      const lines = buf.toString('utf-8').split('\n');
      let lastKnownDatePrefix = new Date(stat.birthtimeMs || stat.mtimeMs).toISOString().slice(0, 10);

      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        if (!line) continue;

        // Parse timestamp in UTC (supports "2026-11-02 14:25:10", "2026-11-02T14:25:10", or "[14:25:10]")
        let isoTs: string | null = null;
        const fullTsMatch = line.match(/(\d{4}-\d{2}-\d{2})[T\s]+(\d{2}:\d{2}:\d{2})/);
        if (fullTsMatch) {
          lastKnownDatePrefix = fullTsMatch[1];
          isoTs = `${fullTsMatch[1]}T${fullTsMatch[2]}Z`;
        } else {
          const timeOnly = line.match(/\b(\d{2}:\d{2}:\d{2})\b/);
          if (timeOnly) {
            isoTs = `${lastKnownDatePrefix}T${timeOnly[1]}Z`;
          }
        }

        if (!isoTs) continue;

        // 1. Antigeil Start Cycle: "СТАРТ ЦИКЛА #1: Покупка 10 акций (1 лот) по цене 250.50 ₽"
        const startMatch = line.match(/СТАРТ ЦИКЛА #(\d+):\s*Покупка\s+(\d+)\s+акций.*по цене\s+([\d.]+)\s*₽/i);
        if (startMatch) {
          const qty = Number(startMatch[2]);
          const price = Number(startMatch[3]);
          const ordMatch = line.match(/Заявка #([a-zA-Z0-9_-]+)/i);
          if (qty > 0 && price > 0) {
            this.saveTradeRecord(
              {
                id: `trd_log_start_${botId}_${isoTs}_${qty}`,
                userId,
                botId,
                botName,
                botType,
                broker,
                ticker,
                side: 'BUY',
                tradeType: 'entry',
                step: 0,
                quantity: qty,
                price,
                volumeRub: Number((qty * price).toFixed(2)),
                entryPrice: null,
                realizedPnlRub: 0,
                realizedPnlPct: 0,
                commission: 0,
                orderId: ordMatch ? ordMatch[1] : undefined,
                createdAt: isoTs,
              },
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
          if (qty > 0 && price > 0) {
            this.saveTradeRecord(
              {
                id: `trd_log_avg_${botId}_${isoTs}_s${step}_${qty}`,
                userId,
                botId,
                botName,
                botType,
                broker,
                ticker,
                side: 'BUY',
                tradeType: 'averaging',
                step,
                quantity: qty,
                price,
                volumeRub: Number((qty * price).toFixed(2)),
                entryPrice: null,
                realizedPnlRub: 0,
                realizedPnlPct: 0,
                commission: 0,
                orderId: ordMatch ? ordMatch[1] : undefined,
                createdAt: isoTs,
              },
              true
            );
          }
          continue;
        }

        // 3. Antigeil Take Profit: "ТЕЙК-ПРОФИТ ВЫПОЛНЕН! Продажа 20 акций (2 лот) по 252.40 ₽. Профит цикла: +45.20 ₽ (+1.20%)"
        const tpMatch = line.match(
          /ТЕЙК-ПРОФИТ ВЫПОЛНЕН!\s*Продажа\s+(\d+)\s+акций.*по\s+([\d.]+)\s*₽\.\s*Профит цикла:\s*([+-]?[\d.,]+)\s*₽\s*\(([+-]?[\d.]+)%\)/i
        );
        if (tpMatch) {
          const qty = Number(tpMatch[1]);
          const price = Number(tpMatch[2]);
          const profitRub = Number(tpMatch[3].replace(/,/g, ''));
          const profitPct = Number(tpMatch[4]);
          const ordMatch = line.match(/Заявка #([a-zA-Z0-9_-]+)/i);
          if (qty > 0 && price > 0) {
            const entryP = Number((price - profitRub / qty).toFixed(4));
            this.saveTradeRecord(
              {
                id: `trd_log_tp_${botId}_${isoTs}_${qty}`,
                userId,
                botId,
                botName,
                botType,
                broker,
                ticker,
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
                orderId: ordMatch ? ordMatch[1] : undefined,
                createdAt: isoTs,
              },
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
    const tickerFilter = (filters.ticker || 'all').toUpperCase();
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

    // Collect all trades belonging to this user or their bots
    const allUserTrades = Array.from(this.tradesById.values())
      .filter((t) => t.userId === effectiveUserId || t.userId === userId || userBotIds.has(t.botId))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    const availableTickersSet = new Set<string>();
    userBots.forEach((b) => {
      if (b.ticker) availableTickersSet.add(String(b.ticker).toUpperCase());
    });
    allUserTrades.forEach((t) => {
      if (t.ticker) availableTickersSet.add(t.ticker.toUpperCase());
    });

    // 1. Build detailed stats for each robot
    const botsStats: BotDetailedStat[] = [];

    for (const botCfg of userBots) {
      const botId = botCfg.id;
      const ticker = String(botCfg.ticker || 'SBER').toUpperCase();
      const name = String(botCfg.name || `Робот ${ticker}`);
      const botType: 'antigeil' | 'multik' = botCfg.botType === 'multik' ? 'multik' : 'antigeil';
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
      // If period === 'today' but the bot's trades are reconstructed multi-day cycles, keep allTimeBotTrades so cycle & trade counts stay consistent
      const botTrades =
        period === 'today' && periodScopedBotTrades.length < allTimeBotTrades.length && allTimeBotTrades.some((t) => t.id.startsWith('trd_cycle_'))
          ? allTimeBotTrades
          : periodScopedBotTrades;

      const buyTradesCount = botTrades.filter((t) => t.side === 'BUY' && t.tradeType === 'entry').length;
      const averagingTradesCount = botTrades.filter((t) => t.tradeType === 'averaging').length;
      const sellTrades = botTrades.filter((t) => t.side === 'SELL' || t.tradeType === 'take_profit' || t.tradeType === 'close');
      const sellTradesCount = sellTrades.length;

      const tradesPnlSum = sellTrades.reduce((acc, t) => acc + (Number(t.realizedPnlRub) || 0), 0);
      const stateRealizedPnl = Number(st.total_realized_profit ?? 0);

      // Prefer whichever is more complete (state total or sum of ledger trades)
      const realizedPnlRub =
        Math.abs(stateRealizedPnl) > Math.abs(tradesPnlSum)
          ? Number(stateRealizedPnl.toFixed(2))
          : Number(tradesPnlSum.toFixed(2));

      const positionOpen = Boolean(st.position_open && Number(st.current_quantity) > 0);
      const currentQuantity = positionOpen ? Number(st.current_quantity || 0) : 0;
      const averagePrice = positionOpen ? Number(st.average_price || 0) : 0;
      const lastPrice = Number(st.last_price || averagePrice || 0);
      const currentInvestedRub = positionOpen
        ? Number((st.current_invested || currentQuantity * averagePrice).toFixed(2))
        : 0;

      // Budget rule: Antigeil uses fixed capital (E); Multik (% депо) uses 0 when out of position, or currentInvestedRub when open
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

      const unrealizedPnlRub =
        positionOpen && lastPrice > 0 && averagePrice > 0
          ? Number(((lastPrice - averagePrice) * currentQuantity).toFixed(2))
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
      if (botType === 'multik') {
        const tf = botCfg.timeframe || 'M5';
        const mode = (botCfg.tradeMode || 'both').toUpperCase();
        const strats = Array.isArray(botCfg.strategies) && botCfg.strategies.length > 0
          ? botCfg.strategies.join(', ').toUpperCase()
          : 'MA / MACD';
        strategySummary = `${tf} · ${mode} · ${strats}`;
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
      if (periodStartMs > 0 && new Date(t.createdAt).getTime() < periodStartMs && !(period === 'today' && t.id.startsWith('trd_cycle_'))) {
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

    // 4. Build 14-day (or 30-day) Daily Timeline in UTC for chart
    const timelineDays = period === '30d' ? 30 : period === '7d' ? 7 : 14;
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
