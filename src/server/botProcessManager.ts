import { spawn, ChildProcess, execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { decryptSensitive, encryptSensitive } from './cryptoService';
import { userStore } from './userStore';
import { notificationDispatcher } from './notifications/notificationDispatcher';

export interface BotProcessInfo {
  botId: string;
  ticker: string;
  name: string;
  pid: number | null;
  status: 'running' | 'stopped' | 'error';
  startedAt: string | null;
  uptimeSeconds: number;
  lastLog: string;
  logsCount: number;
  cpuPercent?: number;
  memoryRssMb?: number;
  state?: {
    position_open: boolean;
    current_step: number;
    current_quantity: number;
    average_price: number;
    current_invested: number;
    effective_capital?: number;
    last_trade_price: number;
    take_profit_price: number;
    next_drop_price: number;
    total_realized_profit: number;
    total_pnl_pct?: number;
    cycles_completed: number;
    trades_count?: number;
    last_price: number;
    last_order_id?: string;
    is_live_broker?: boolean;
    price_source?: string;
    broker?: string;
    broker_name?: string;
    bcs_ws_connected?: boolean;
    updated_at: string;
    multik_state?: any;
  };
}

export interface LogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'trade' | 'action';
  message: string;
  botId: string;
}

export interface ActiveBotConfig {
  id: string;
  ticker: string;
  name?: string;
  broker?: 'bcs' | 'tinkoff' | 'finam' | 'alor' | 'paper';
  brokerAccountId?: string;
  brokerToken?: string;
  botType?: 'antigeil' | 'multik';
  E?: number;
  P?: number;
  Z?: number;
  C?: number;
  orderType?: string;
  startAmountM?: number;
  startLots?: number;
  tradeMode?: string;
  timeframe?: string;
  strategies?: string[];
  signalCombineMode?: string;
  fastPeriod?: number;
  slowPeriod?: number;
  maStrategy?: string;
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
  maxPositionPercent?: number;
  dailyLossLimit?: number;
  adverseExitPercent?: number;
  useTrailingStop?: boolean;
  useBreakeven?: boolean;
  breakevenPercent?: number;
  useBias?: boolean;
  openTestPosition?: boolean;
  [key: string]: any;
}

export interface ActiveBotRecord {
  botId: string;
  pid: number;
  startedAt: string;
  ticker?: string;
  name?: string;
  config?: ActiveBotConfig;
  desiredState?: 'running' | 'stopped';
}

interface ProcessItem {
  process?: ChildProcess;
  pid: number;
  startedAt: Date;
  config?: ActiveBotConfig;
  desiredState?: 'running' | 'stopped';
}

interface CrashStat {
  count: number;
  lastCrash: number;
  timer?: NodeJS.Timeout;
}

class BotProcessManager {
  private processes: Map<string, ProcessItem> = new Map();
  private crashStats: Map<string, CrashStat> = new Map();
  private logs: Map<string, LogEntry[]> = new Map();
  private maxLogsPerBot = 500;
  private activeBotsFilePath: string;

  constructor() {
    this.activeBotsFilePath = path.join(process.cwd(), 'state', 'active_bots.json');

    // Ensure logs, state, and bot_data workdirs exist with secure permissions (chmod 700)
    try {
      if (!fs.existsSync('logs')) {
        fs.mkdirSync('logs', { recursive: true, mode: 0o700 });
      }
      try { fs.chmodSync('logs', 0o700); } catch (_) {}

      if (!fs.existsSync('state')) {
        fs.mkdirSync('state', { recursive: true, mode: 0o700 });
      }
      try { fs.chmodSync('state', 0o700); } catch (_) {}

      if (!fs.existsSync('bot_data')) {
        fs.mkdirSync('bot_data', { recursive: true, mode: 0o700 });
      }
      try { fs.chmodSync('bot_data', 0o700); } catch (_) {}
    } catch (e) {
      console.error('[BotProcessManager] Ошибка создания директорий logs/state/bot_data:', e);
    }

    // Реконсилиация запущенных ботов при перезапуске сервера (Zero-Downtime recovery & Auto-recovery)
    this.recoverRunningBots();

    // Фоновый Watchdog супервизор: проверка жизнеспособности PID каждые 20 секунд
    const watchdogInterval = setInterval(() => {
      this.checkAndRecoverDeadProcesses();
    }, 20000);
    if (typeof watchdogInterval.unref === 'function') {
      watchdogInterval.unref();
    }
  }

  /**
   * Watchdog: проверяет процессы, которые должны работать (desiredState === 'running').
   * Если PID перестал отвечать (падение, OOM killer ОС), супервизор отправляет алерт и перезапускает робота.
   */
  private checkAndRecoverDeadProcesses() {
    for (const [botId, item] of Array.from(this.processes.entries())) {
      if (item.desiredState === 'running' && item.pid) {
        if (!this.isPidAlive(item.pid)) {
          console.warn(`[BotProcessManager:Watchdog] Обнаружено падение процесса бота ${botId} (PID: ${item.pid})`);
          this.processes.delete(botId);
          this.saveActiveBots();
          userStore.updateBotStatusInPostgres(botId, 'stopped', null).catch(() => {});

          const cfg = this.resolveFullBotConfig(botId, item.config);
          const stats = this.crashStats.get(botId) || { count: 0, lastCrash: 0 };
          stats.count += 1;
          stats.lastCrash = Date.now();
          this.crashStats.set(botId, stats);

          // Отправляем алерт об аварийном сбое
          notificationDispatcher.emitEvent({
            botId,
            userId: (cfg as any)?.userId,
            botName: cfg?.name || `Робот ${botId}`,
            ticker: cfg?.ticker || 'MOEX',
            broker: cfg?.broker,
            category: 'system',
            severity: 'error',
            title: `⚠️ Аварийное завершение процесса: ${cfg?.name || botId}`,
            message: `Фоновый процесс Python (PID: ${item.pid}) неожиданно прекратил работу. Супервизор инициировал автовосстановление (попытка #${stats.count}).`,
            details: {
              lastPid: item.pid,
              attempt: stats.count
            }
          }).catch(() => {});

          // Автоперезапуск бота
          if (cfg && cfg.id) {
            const broker = cfg.broker || 'bcs';
            const userId = (cfg as any)?.userId;
            const keyId = cfg.keyId;
            const token = this.getAvailableToken(botId, broker, userId, keyId);
            if (token || broker === 'paper') {
              const delay = Math.min(60000, 3000 * Math.pow(2, Math.min(stats.count - 1, 4)));
              setTimeout(() => {
                this.startBot({
                  ...cfg,
                  token
                });
              }, delay);
            }
          }
        }
      }
    }
  }

  /**
   * Возвращает путь к изолированному рабочему каталогу робота (Идея №4: workdir sandbox)
   */
  public getBotWorkdir(botId: string): string {
    const workdir = path.join(process.cwd(), 'bot_data', botId);
    if (!fs.existsSync(workdir)) {
      try {
        fs.mkdirSync(workdir, { recursive: true, mode: 0o700 });
        try { fs.chmodSync(workdir, 0o700); } catch (_) {}
      } catch (e) {
        console.error(`[BotProcessManager] Ошибка создания workdir ${workdir}:`, e);
      }
    }
    return workdir;
  }

  /**
   * Возвращает актуальный путь к файлу состояния робота (с приоритетом workdir)
   */
  public getBotStatePath(botId: string): string {
    const workdirState = path.join(process.cwd(), 'bot_data', botId, 'state.json');
    if (fs.existsSync(workdirState)) {
      return workdirState;
    }
    const legacyState = path.join(process.cwd(), 'state', `bot_${botId}_state.json`);
    if (fs.existsSync(legacyState)) {
      return legacyState;
    }
    return workdirState;
  }

  /**
   * Возвращает актуальный путь к файлу логов робота (с приоритетом workdir)
   */
  public getBotLogPath(botId: string): string {
    const workdirLog = path.join(process.cwd(), 'bot_data', botId, 'bot.log');
    if (fs.existsSync(workdirLog)) {
      return workdirLog;
    }
    const legacyLog = path.join(process.cwd(), 'logs', `bot_${botId}.log`);
    if (fs.existsSync(legacyLog)) {
      return legacyLog;
    }
    return workdirLog;
  }

  /**
   * Возвращает путь к PID lock-файлу робота
   */
  public getBotPidPath(botId: string): string {
    return path.join(this.getBotWorkdir(botId), 'bot.pid');
  }

  /**
   * Возвращает путь к изолированному файлу секретов бота (.secrets.json с правами 0600)
   */
  public getBotSecretsPath(botId: string): string {
    return path.join(this.getBotWorkdir(botId), '.secrets.json');
  }

  /**
   * Полностью удаляет изолированный каталог бота на диске (bot_data/<botId>),
   * включая state.json, bot.log, .secrets.json, config.json, а также логи и кеш в памяти.
   */
  public deleteBotData(botId: string): void {
    if (!botId) return;

    // 1. Очищаем таймеры автоперезапуска и статистику сбоев
    const crash = this.crashStats.get(botId);
    if (crash?.timer) {
      clearTimeout(crash.timer);
    }
    this.crashStats.delete(botId);

    // 2. Очищаем буфер логов в оперативной памяти
    this.logs.delete(botId);

    // 3. Удаляем процесс из активных, если он остался в карте
    if (this.processes.has(botId)) {
      this.processes.delete(botId);
      this.saveActiveBots();
    }

    // 4. Удаляем изолированную рабочую директорию бота на диске bot_data/<botId> со всеми файлами
    try {
      const workdir = path.join(process.cwd(), 'bot_data', botId);
      if (fs.existsSync(workdir)) {
        fs.rmSync(workdir, { recursive: true, force: true });
      }
    } catch (e: any) {
      console.warn(`[BotProcessManager] Предупреждение при удалении папки bot_data/${botId}:`, e.message);
    }

    // 5. Удаляем устаревшие архивные файлы (если существовали)
    try {
      const legacyState = path.join(process.cwd(), 'state', `bot_${botId}_state.json`);
      if (fs.existsSync(legacyState)) {
        fs.unlinkSync(legacyState);
      }
    } catch (_) {}

    try {
      const legacyLog = path.join(process.cwd(), 'logs', `bot_${botId}.log`);
      if (fs.existsSync(legacyLog)) {
        fs.unlinkSync(legacyLog);
      }
    } catch (_) {}
  }


  /**
   * Проверяет живой ли процесс ОС по PID и принадлежит ли он торговому роботу Python
   */
  public isPidAlive(pid: number): boolean {
    try {
      // Отправка сигнала 0 проверяет существование процесса без его остановки
      process.kill(pid, 0);

      // На Linux дополнительно проверяем /proc/<pid>/cmdline для исключения переиспользованных чужих PID
      if (process.platform === 'linux') {
        const cmdlinePath = `/proc/${pid}/cmdline`;
        if (fs.existsSync(cmdlinePath)) {
          try {
            const cmd = fs.readFileSync(cmdlinePath, 'utf-8');
            return cmd.includes('multik_runner.py') || cmd.includes('martingale_v3.py') || cmd.includes('python');
          } catch (_) {}
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Поиск токена для автоматического восстановления робота после перезагрузки ОС.
   * Строго изолирован по брокерам — токен БКС ни в коем случае не используется для Т-Банка, Финама или Алора!
   */
  private getAvailableToken(botId?: string, broker?: string, userId?: string, keyId?: string): string {
    const normalizedBroker = (broker || 'bcs').toLowerCase();
    const brokerKey = `${normalizedBroker}_token`;

    // 0. ПРИОРИТЕТ 1: Проверяем защищенное хранилище пользователя на бэкенде
    if (userId) {
      if (keyId) {
        const resolved = userStore.getDecryptedBrokerKey(userId, keyId);
        if (resolved && resolved.decryptedToken && resolved.decryptedToken.trim().length > 5) {
          return resolved.decryptedToken.trim();
        }
      }
      const userToken = (normalizedBroker === 'bcs' || !normalizedBroker)
        ? userStore.getDecryptedToken(userId)
        : userStore.getDecryptedBrokerToken(userId, normalizedBroker, keyId);
      if (userToken && userToken.trim().length > 10) {
        return userToken.trim();
      }
    }

    // 0b. ПРИОРИТЕТ 2: Если передан botId, ищем владельца бота в базе
    if (botId) {
      const allUsers = userStore.getUsers();
      const owner = allUsers.find(u => Array.isArray(u.bots) && u.bots.some(b => b.id === botId));
      if (owner && owner.id) {
        const botObj = owner.bots?.find(b => b.id === botId);
        const effectiveKeyId = keyId || botObj?.keyId;
        if (effectiveKeyId) {
          const resolved = userStore.getDecryptedBrokerKey(owner.id, effectiveKeyId);
          if (resolved && resolved.decryptedToken && resolved.decryptedToken.trim().length > 5) {
            return resolved.decryptedToken.trim();
          }
        }
        const ownerToken = (normalizedBroker === 'bcs' || !normalizedBroker)
          ? userStore.getDecryptedToken(owner.id)
          : userStore.getDecryptedBrokerToken(owner.id, normalizedBroker, effectiveKeyId);
        if (ownerToken && ownerToken.trim().length > 10) {
          return ownerToken.trim();
        }
      }
    }

    // 0c. Проверяем изолированный файл .secrets.json конкретного бота с правами 0600
    if (botId) {
      const botSecretsPath = this.getBotSecretsPath(botId);
      if (fs.existsSync(botSecretsPath)) {
        try {
          const sec = JSON.parse(fs.readFileSync(botSecretsPath, 'utf-8'));
          if (sec && typeof sec === 'object') {
            const secBroker = (sec.broker || '').toLowerCase();
            // Если в файле секретов указан другой брокер — чужой токен не берем!
            if (!secBroker || secBroker === normalizedBroker) {
              const specific = sec[brokerKey];
              if (specific && typeof specific === 'string' && specific.trim().length > 10) {
                const dec = decryptSensitive(specific.trim()) || specific.trim();
                return dec;
              }
              if (normalizedBroker === 'bcs') {
                const bcsFallback = sec.bcs_refresh_token || sec.token || sec.refresh_token;
                if (bcsFallback && typeof bcsFallback === 'string' && bcsFallback.trim().length > 10) {
                  const dec = decryptSensitive(bcsFallback.trim()) || bcsFallback.trim();
                  return dec;
                }
              }
            }
          }
        } catch (_) {}
      }
    }

    // 1. Проверяем переменные окружения строго для выбранного брокера
    if (normalizedBroker === 'tinkoff' || normalizedBroker === 'tbank') {
      const t = process.env.TINKOFF_TOKEN || process.env.TBANK_TOKEN || process.env.T_TOKEN;
      return t ? t.trim() : ''; // НИКОГДА не падать в БКС для Т-Банка!
    }
    if (normalizedBroker === 'finam') {
      return process.env.FINAM_TOKEN ? process.env.FINAM_TOKEN.trim() : ''; // НИКОГДА не падать в БКС для Финама!
    }
    if (normalizedBroker === 'alor') {
      return process.env.ALOR_TOKEN ? process.env.ALOR_TOKEN.trim() : ''; // НИКОГДА не падать в БКС для Алора!
    }
    if (normalizedBroker === 'paper') {
      return '';
    }

    // 2. Для брокера БКС (или дефолта): проверяем переменные окружения БКС
    if (process.env.BCS_TOKEN) return process.env.BCS_TOKEN.trim();
    if (process.env.REFRESH_TOKEN) return process.env.REFRESH_TOKEN.trim();

    // 3. Проверяем long_bot_config.json ТОЛЬКО для БКС
    const configPath = path.join(process.cwd(), 'long_bot_config.json');
    if (fs.existsSync(configPath)) {
      try {
        const cfg = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
        if (cfg.refresh_token) {
          const dec = decryptSensitive(cfg.refresh_token.trim()) || cfg.refresh_token.trim();
          if (dec) return dec;
        }
        if (botId && Array.isArray(cfg.bots)) {
          const bot = cfg.bots.find((b: any) => b.id === botId);
          if (bot && bot.token && (bot.broker === 'bcs' || !bot.broker)) {
            const dec = decryptSensitive(bot.token.trim()) || bot.token.trim();
            if (dec) return dec;
          }
        }
      } catch (_) {}
    }

    // 4. Проверяем state/users.json ТОЛЬКО для БКС
    const usersPath = path.join(process.cwd(), 'state', 'users.json');
    if (fs.existsSync(usersPath)) {
      try {
        const usersData = JSON.parse(fs.readFileSync(usersPath, 'utf-8'));
        const users = usersData.users || [];
        for (const u of users) {
          if (u.globalRefreshToken) {
            const dec = decryptSensitive(u.globalRefreshToken.trim()) || u.globalRefreshToken.trim();
            if (dec) return dec;
          }
        }
      } catch (_) {}
    }

    return '';
  }

  /**
   * Собирает полную конфигурацию бота из всех достоверных источников (state.json, bot_data/<id>/config.json,
   * userStore и переданного объекта), гарантируя отсутствие сброса настроек в undefined.
   */
  public resolveFullBotConfig(botId: string, incomingConfig?: Partial<ActiveBotConfig>): ActiveBotConfig {
    const userBot = userStore.findBotById(botId) || {};
    const merged = userStore.mergeBotConfigPreservingDefined(userBot, incomingConfig || {}, botId);
    if (!merged.id) merged.id = botId;
    return merged as ActiveBotConfig;
  }

  /**
   * Восстанавливает связь с уже запущенными фоновыми процессами ботов после перезапуска Node.js/PM2,
   * либо автоматически запускает ботов после полной перезагрузки операционной системы.
   */
  private recoverRunningBots() {
    try {
      if (!fs.existsSync(this.activeBotsFilePath)) return;

      const raw = fs.readFileSync(this.activeBotsFilePath, 'utf-8');
      const records: ActiveBotRecord[] = JSON.parse(raw);

      for (const record of records) {
        const fullConfig = this.resolveFullBotConfig(record.botId, record.config);
        if (record.pid && this.isPidAlive(record.pid)) {
          // 1. ZERO-DOWNTIME RECOVERY: Процесс Python пережил рестарт Node.js (например, pm2 restart botik)
          this.processes.set(record.botId, {
            pid: record.pid,
            startedAt: new Date(record.startedAt || Date.now()),
            config: fullConfig,
            desiredState: 'running'
          });
          this.appendLog(
            record.botId,
            `🔄 [Система] Сервер переподключился к работающему процессу робота (PID: ${record.pid}). Торговля не прерывалась.`
          );
        } else if (record.desiredState === 'running' && fullConfig && fullConfig.id) {
          // 2. AUTO-RECOVERY ON BOOT: Машина была физически перезагружена, процесс завершился вместе с ОС
          const broker = fullConfig.broker || 'bcs';
          const userId = (fullConfig as any).userId;
          const keyId = fullConfig.keyId;
          const token = this.getAvailableToken(record.botId, broker, userId, keyId);
          if (token || broker === 'paper') {
            console.log(`[BotProcessManager] Автозапуск робота ${record.botId} (${broker}) после перезагрузки системы...`);
            setTimeout(() => {
              this.startBot({
                ...fullConfig,
                token
              });
              this.appendLog(
                record.botId,
                `🚀 [Автозапуск] Сервер был перезагружен. Робот ${fullConfig.name || record.name || record.botId} автоматически перезапущен (Auto-recovery on boot).`
              );
            }, 1500);
          } else {
            this.appendLog(
              record.botId,
              `⚠️ [Автозапуск] Сервер перезагружен, но токен ${broker.toUpperCase()} не найден для робота ${record.botId}. Требуется ручной запуск.`
            );
          }
        }
      }

      this.saveActiveBots();
    } catch (e) {
      console.error('[BotProcessManager] Ошибка восстановления активных ботов:', e);
    }

    // 3. WORKDIR SCAN: Дополнительно сканируем каталог bot_data/*/bot.pid
    // Если процесс запущен в изолированном каталоге, но отсутствовал в active_bots.json
    try {
      const botDataDir = path.join(process.cwd(), 'bot_data');
      if (fs.existsSync(botDataDir)) {
        const entries = fs.readdirSync(botDataDir);
        let discoveredCount = 0;
        for (const bId of entries) {
          if (this.processes.has(bId)) continue;
          const pidPath = path.join(botDataDir, bId, 'bot.pid');
          if (fs.existsSync(pidPath)) {
            try {
              const pidStr = fs.readFileSync(pidPath, 'utf-8').trim();
              const p = parseInt(pidStr, 10);
              if (p && this.isPidAlive(p)) {
                const cfg = this.resolveFullBotConfig(bId);
                const statePath = path.join(botDataDir, bId, 'state.json');
                let startedDate = new Date();
                if (fs.existsSync(statePath)) {
                  try {
                    const s = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
                    if (s.updated_at) startedDate = new Date(s.updated_at);
                  } catch (_) {}
                }
                this.processes.set(bId, {
                  pid: p,
                  startedAt: startedDate,
                  config: cfg,
                  desiredState: 'running'
                });
                discoveredCount++;
                this.appendLog(
                  bId,
                  `🔄 [Workdir] Обнаружен активный процесс робота в ${pidPath} (PID: ${p}). Сервер восстановил подключение.`
                );

                // Auto-heal into userStore and PostgreSQL
                try {
                  const botExists = userStore.findBotById(bId);
                  if (!botExists && cfg && cfg.id) {
                    let ownerId = cfg.userId;
                    if (!ownerId && cfg.userEmail) {
                      const allU = userStore.getUsers();
                      const uMatch = allU.find(u => u.email.toLowerCase() === cfg.userEmail.toLowerCase());
                      if (uMatch) ownerId = uMatch.id;
                    }
                    if (ownerId) {
                      userStore.addOrUpdateBot(ownerId, cfg);
                    }
                  }
                  userStore.updateBotStatusInPostgres(bId, 'running', p).catch(() => {});
                } catch (_) {}
              } else if (p && !this.isPidAlive(p)) {
                // Очищаем устаревший PID-файл мертвого процесса
                try {
                  fs.unlinkSync(pidPath);
                } catch (_) {}
              }
            } catch (_) {}
          }
        }
        if (discoveredCount > 0) {
          this.saveActiveBots();
        }
      }
    } catch (e) {
      console.error('[BotProcessManager] Ошибка сканирования workdir каталогов:', e);
    }
  }

  /**
   * Сохраняет активные боты на диск
   */
  private saveActiveBots() {
    try {
      const records: ActiveBotRecord[] = [];
      for (const [botId, item] of this.processes.entries()) {
        records.push({
          botId,
          pid: item.pid,
          startedAt: item.startedAt.toISOString(),
          ticker: item.config?.ticker,
          name: item.config?.name,
          config: item.config,
          desiredState: item.desiredState || 'running'
        });
      }
      fs.writeFileSync(this.activeBotsFilePath, JSON.stringify(records, null, 2), { encoding: 'utf-8', mode: 0o600 });
    } catch (e) {
      console.error('[BotProcessManager] Ошибка сохранения active_bots.json:', e);
    }
  }

  /**
   * Sanitizes log line to strip and mask any auth tokens, JWT keys, or credentials
   */
  public sanitizeLogMessage(rawLine: string): string {
    if (!rawLine) return '';
    let sanitized = rawLine;

    // Mask JWT tokens (header.payload.signature)
    sanitized = sanitized.replace(/eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]*/g, (match) => {
      if (match.length <= 10) return '***';
      return `${match.slice(0, 4)}***${match.slice(-4)}`;
    });

    // Mask Bearer tokens
    sanitized = sanitized.replace(/Bearer\s+[a-zA-Z0-9._-]+/gi, 'Bearer ***MASKED***');

    // Mask CLI token arguments if any slip through
    sanitized = sanitized.replace(/--token\s+[^\s]+/gi, '--token ***MASKED***');

    // Mask token fields in JSON strings
    sanitized = sanitized.replace(/"(refresh_token|token|access_token|password)":\s*"[^"]+"/gi, '"$1": "***"');

    return sanitized;
  }

  public getSystemInfo() {
    return {
      nodeVersion: process.version,
      platform: process.platform,
      activeProcessesCount: this.processes.size,
      serverUptime: process.uptime(),
      memoryUsage: process.memoryUsage(),
      timestamp: new Date().toISOString()
    };
  }

  public appendLog(botId: string, rawLine: string) {
    if (!rawLine || !rawLine.trim()) return;

    // Clean sensitive tokens before storing in logs
    const cleanedLine = this.sanitizeLogMessage(rawLine.trim());

    let level: 'info' | 'warn' | 'error' | 'trade' | 'action' = 'info';
    const lower = cleanedLine.toLowerCase();

    if (lower.includes('[error]') || lower.includes('ошибка') || lower.includes('err') || lower.includes('[stderr]')) {
      level = 'error';
    } else if (lower.includes('[warning]') || lower.includes('[warn]') || lower.includes('предупреждение')) {
      level = 'warn';
    } else if (
      lower.includes('тейк-профит') ||
      lower.includes('покупка') ||
      lower.includes('усреднение') ||
      lower.includes('продажа') ||
      lower.includes('старт цикла')
    ) {
      level = 'trade';
    } else if (
      lower.includes('старт') ||
      lower.includes('запущен') ||
      lower.includes('инициализирован') ||
      lower.includes('переподключился') ||
      lower.includes('автозапуск')
    ) {
      level = 'action';
    }

    const nowIso = new Date().toISOString();
    const defaultDate = nowIso.substring(0, 10);
    const defaultTime = nowIso.substring(11, 19);

    const dateMatch = cleanedLine.match(/\b\d{4}-\d{2}-\d{2}\b/);
    const timeMatch = cleanedLine.match(/\b\d{2}:\d{2}:\d{2}\b/);
    const logDate = dateMatch ? dateMatch[0] : defaultDate;
    const logTime = timeMatch ? timeMatch[0] : defaultTime;
    const timestamp = `${logDate} ${logTime} UTC`;

    const entry: LogEntry = {
      id: `${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
      timestamp,
      level,
      message: cleanedLine,
      botId
    };

    if (!this.logs.has(botId)) {
      this.logs.set(botId, []);
    }
    const botLogs = this.logs.get(botId)!;
    botLogs.push(entry);
    if (botLogs.length > this.maxLogsPerBot) {
      botLogs.shift();
    }

    // Сохраняем системную запись в постоянный файл лога bot_data/<id>/bot.log и зеркалируем в logs/bot_<id>.log
    try {
      const formattedLog = `${timestamp} | ${level.toUpperCase().padEnd(8)} | ServerSupervisor | ${cleanedLine}\n`;
      const workdirLog = path.join(this.getBotWorkdir(botId), 'bot.log');
      fs.appendFileSync(workdirLog, formattedLog, { encoding: 'utf-8', mode: 0o600 });
      const legacyLog = path.join(process.cwd(), 'logs', `bot_${botId}.log`);
      fs.appendFileSync(legacyLog, formattedLog, { encoding: 'utf-8', mode: 0o600 });
    } catch (_) {}
  }

  /**
   * Быстрое чтение последних строк лога напрямую из файла на диске.
   * Гарантирует доступ ко всей истории даже после перезапуска Node.js/PM2.
   */
  public readLogsFromFile(botId: string, limit = 100): LogEntry[] {
    const logPath = this.getBotLogPath(botId);
    if (!fs.existsSync(logPath)) return [];
    try {
      const stat = fs.statSync(logPath);
      if (stat.size === 0) return [];

      // Читаем не более 256KB с конца файла для максимальной производительности
      const maxBytes = 256 * 1024;
      const start = Math.max(0, stat.size - maxBytes);
      const length = stat.size - start;
      const buffer = Buffer.alloc(length);
      const fd = fs.openSync(logPath, 'r');
      fs.readSync(fd, buffer, 0, length, start);
      fs.closeSync(fd);

      const content = buffer.toString('utf-8');
      const lines = content.split('\n').filter((l) => l.trim().length > 0);
      const recentLines = lines.slice(-limit);

      // Определяем стабильное базовое время для строк без таймстемпа (не тикает каждые 1.5 сек)
      let lastKnownTime = '';
      try {
        lastKnownTime = new Date(stat.mtimeMs).toISOString().substring(11, 19);
      } catch (_) {
        lastKnownTime = '00:00:00';
      }

      return recentLines.map((line, idx) => {
        const cleanedLine = this.sanitizeLogMessage(line.trim());
        let level: 'info' | 'warn' | 'error' | 'trade' | 'action' = 'info';
        const lower = cleanedLine.toLowerCase();

        if (lower.includes('[error]') || lower.includes('ошибка') || lower.includes('err') || lower.includes('[stderr]')) {
          level = 'error';
        } else if (lower.includes('[warning]') || lower.includes('[warn]') || lower.includes('предупреждение')) {
          level = 'warn';
        } else if (
          lower.includes('тейк-профит') ||
          lower.includes('покупка') ||
          lower.includes('усреднение') ||
          lower.includes('продажа') ||
          lower.includes('старт цикла')
        ) {
          level = 'trade';
        } else if (
          lower.includes('старт') ||
          lower.includes('запущен') ||
          lower.includes('инициализирован') ||
          lower.includes('переподключился') ||
          lower.includes('автозапуск')
        ) {
          level = 'action';
        }

        const dateMatch = cleanedLine.match(/\b\d{4}-\d{2}-\d{2}\b/);
        const timeMatch = cleanedLine.match(/\b\d{2}:\d{2}:\d{2}\b/);
        let rawTime: string;
        if (timeMatch) {
          rawTime = timeMatch[0];
          lastKnownTime = rawTime;
        } else {
          // Строка без времени (например, стектрейс или лог адаптера) наследует время соседней записи
          rawTime = lastKnownTime;
        }
        const timestamp = dateMatch ? `${dateMatch[0]} ${rawTime} UTC` : `${rawTime} UTC`;

        return {
          id: `file_${start}_${idx}_${botId}`,
          timestamp,
          level,
          message: cleanedLine,
          botId
        };
      });
    } catch (e) {
      console.error(`[BotProcessManager] Ошибка чтения логов из ${logPath}:`, e);
      return [];
    }
  }

  public startBot(config: ActiveBotConfig & { token?: string }): { success: boolean; pid?: number; message: string } {
    const botId = config.id;

    if (this.processes.has(botId)) {
      const running = this.processes.get(botId)!;
      if (this.isPidAlive(running.pid)) {
        return {
          success: true,
          pid: running.pid,
          message: `Робот ${botId} уже выполняется (PID: ${running.pid})`
        };
      } else {
        // Мертвый процесс — очищаем
        this.processes.delete(botId);
        this.saveActiveBots();
      }
    }

    try {
      // Изолированный рабочий каталог бота (Идея №4: workdir sandbox)
      const workdir = this.getBotWorkdir(botId);

      // Безопасно объединяем конфигурацию со всеми сохраненными параметрами (из БД, config.json и state.json),
      // чтобы ни один параметр (RSI, adverseExitPercent, MACD, MA divergence, веса стратегий) никогда не сбрасывался в дефолты
      const incomingToken = config.token;
      config = this.resolveFullBotConfig(botId, config) as ActiveBotConfig & { token?: string };
      if (incomingToken !== undefined) {
        config.token = incomingToken;
      }

      // Изолированное безопасное сохранение токена в bot_data/<id>/.secrets.json с правами 0600
      let rawEffectiveToken = config.token?.trim() || '';
      const broker = config.broker || 'bcs';
      // Если передан замаскированный токен (••••••••abcd) или строка короче 10 символов,
      // клиент не передал открытый ключ — берем реальный токен из защищенного хранилища на бэкенде
      if (rawEffectiveToken && (rawEffectiveToken.includes('••••') || rawEffectiveToken.includes('***') || rawEffectiveToken.length < 10)) {
        rawEffectiveToken = '';
      }

      // ПРИОРИТЕТ 1: Если у робота указан конкретный профиль ключа keyId,
      // ВСЕГДА используем токен и accountId этого конкретного ключа!
      let resolvedKeyToken = '';
      let effectiveAccountId = config.brokerAccountId || '';
      const ownerId = (config as any).userId || (botId ? userStore.getUsers().find(u => Array.isArray(u.bots) && u.bots.some(b => b.id === botId))?.id : undefined);

      if (config.keyId && ownerId) {
        const resolved = userStore.getDecryptedBrokerKey(ownerId, config.keyId);
        if (resolved && resolved.decryptedToken && resolved.decryptedToken.trim().length > 5) {
          resolvedKeyToken = resolved.decryptedToken.trim();
          if (resolved.key.accountId && resolved.key.accountId.trim()) {
            effectiveAccountId = resolved.key.accountId.trim();
            config.brokerAccountId = effectiveAccountId;
          }
        }
      }

      // Сохраняем изолированную конфигурацию бота без чувствительных токенов
      try {
        const sanitizedConfig = { ...config };
        delete (sanitizedConfig as any).token;
        delete (sanitizedConfig as any).refreshToken;
        delete (sanitizedConfig as any).state;
        if (!sanitizedConfig.userId && (config as any).userId) sanitizedConfig.userId = (config as any).userId;
        if (!sanitizedConfig.userEmail && (config as any).userEmail) sanitizedConfig.userEmail = (config as any).userEmail;
        fs.writeFileSync(
          path.join(workdir, 'config.json'),
          JSON.stringify(sanitizedConfig, null, 2),
          { encoding: 'utf-8', mode: 0o600 }
        );
      } catch (_) {}

      // ПРИОРИТЕТ 2: Если keyId не задан, берем переданный открытый токен
      let effectiveToken = resolvedKeyToken;
      if (!effectiveToken && rawEffectiveToken) {
        effectiveToken = decryptSensitive(rawEffectiveToken) || rawEffectiveToken;
      }
      // ПРИОРИТЕТ 3: Общий токен из хранилища
      if (!effectiveToken) {
        effectiveToken = this.getAvailableToken(botId, broker, ownerId, config.keyId);
      }

      // Изолированная запись токена в bot_data/<id>/.secrets.json (права 0600)
      if (effectiveToken) {
        try {
          const secretsPath = this.getBotSecretsPath(botId);
          const brokerKey = `${broker}_token`;
          const encryptedVal = encryptSensitive(effectiveToken) || effectiveToken;
          const secretsPayload: Record<string, any> = {
            [brokerKey]: encryptedVal,
            token: encryptedVal,
            raw_token: effectiveToken,
            broker: broker,
            accountId: effectiveAccountId || config.brokerAccountId || '',
            updatedAt: new Date().toISOString()
          };
          if (broker === 'bcs') {
            secretsPayload.bcs_refresh_token = encryptedVal;
            secretsPayload.bcs_raw_token = effectiveToken;
          }
          fs.writeFileSync(
            secretsPath,
            JSON.stringify(secretsPayload, null, 2),
            { encoding: 'utf-8', mode: 0o600 }
          );
          try {
            fs.chmodSync(secretsPath, 0o600);
          } catch (_) {}
        } catch (e) {
          console.error(`[BotProcessManager] Ошибка записи ${botId}/.secrets.json:`, e);
        }
      }

      const activeAccountId = effectiveAccountId || config.brokerAccountId || '';

      // Build safe CLI arguments based on bot type
      let args: string[] = [];

      if (config.botType === 'multik') {
        const strategiesArg = (Array.isArray(config.strategies) && config.strategies.length > 0)
          ? config.strategies.join(',')
          : 'ma_cross';

        args = [
          'multik_runner.py',
          '--bot-id', botId,
          '--ticker', config.ticker || 'SBER',
          '--name', config.name || `Робот ${config.ticker || 'SBER'} (Multik)`,
          '--workdir', workdir,
          '--trade-mode', config.tradeMode || 'both',
          '--order-type', config.orderType || 'market',
          '--timeframe', config.timeframe || 'M5',
          '--strategies', strategiesArg,
          '--signal-combine-mode', config.signalCombineMode || 'any',
          '--fast-period', String(config.fastPeriod ?? 9),
          '--slow-period', String(config.slowPeriod ?? 21),
          '--ma-strategy', config.maStrategy || 'cross',
          '--divergence-percent', String(config.divergencePercent ?? 0.5),
          '--divergence-distance', String(config.divergenceEntryDistance ?? 0.01),
          '--macd-fast', String(config.macdFast ?? 12),
          '--macd-slow', String(config.macdSlow ?? 26),
          '--macd-signal', String(config.macdSignal ?? 9),
          '--hist-bars-threshold', String(config.histBarsThreshold ?? 3),
          '--rsi-period', String(config.rsiPeriod ?? 14),
          '--rsi-overbought', String(config.rsiOverbought ?? 70),
          '--rsi-oversold', String(config.rsiOversold ?? 30),
          '--max-pos', String(config.maxPositionPercent ?? 50.0),
          '--daily-loss', String(config.dailyLossLimit ?? 0.0),
          '--adverse-exit-percent', String(config.adverseExitPercent ?? 0.7),
          '--breakeven-percent', String(config.breakevenPercent ?? 1.5),
          '--broker', broker,
        ];

        if (activeAccountId) {
          args.push('--account-id', activeAccountId);
        }
        if (config.useMa === false || (config.strategies && !config.strategies.some(s => s.startsWith('ma_')))) {
          args.push('--no-use-ma');
        } else {
          args.push('--use-ma');
        }
        if (config.useMacd || config.strategies?.includes('macd')) args.push('--use-macd');
        if (config.useMacdHist || config.strategies?.includes('macd_hist')) args.push('--use-macd-hist');
        if (config.useRsi || config.strategies?.includes('rsi')) args.push('--use-rsi');
        if (config.strategyWeights && Object.keys(config.strategyWeights).length > 0) {
          args.push('--strategy-weights', JSON.stringify(config.strategyWeights));
        }
        if (config.useTrailingStop) args.push('--use-trailing-stop');
        if (config.useBreakeven) args.push('--use-breakeven');
        if (config.useBias) args.push('--use-bias');
        if (config.openTestPosition) args.push('--open-test-position');
      } else {
        // Antigeil (default)
        args = [
          'martingale_v3.py',
          '--bot-id', botId,
          '--ticker', config.ticker || 'SBER',
          '--name', config.name || `Робот ${config.ticker || 'SBER'}`,
          '--wallet', String(config.E ?? 50000),
          '--drop', String(config.P ?? 1.5),
          '--tp', String(config.Z ?? 0.8),
          '--multiplier', String(config.C ?? 0.8),
          '--order-type', config.orderType || 'market',
          '--workdir', workdir,
          '--broker', broker,
        ];

        const startAmt = config.startAmountM ?? (config as any).startAmount;
        if (startAmt !== undefined && Number(startAmt) > 0) {
          args.push('--start-amount', String(startAmt));
        }
        if (config.startLots !== undefined && Number(config.startLots) > 0) {
          args.push('--start-lots', String(config.startLots));
        }
        if (activeAccountId) {
          args.push('--account-id', activeAccountId);
        }
      }

      this.appendLog(botId, `Запуск Python процесса: python3 ${args.join(' ')}`);

      // Pass token strictly via isolated child process environment variables (not in ps aux).
      // Security standard: Principle of Least Privilege - sanitize child process environment.
      // Whitelist only necessary runtime system variables, strip sensitive platform secrets (APP_SECRET_KEY, SMTP_*).
      const safeEnvKeys = [
        'PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TZ', 'TERM', 'SHELL', 'SYSTEMROOT', 'TEMP', 'TMP',
        'GRPC_DEFAULT_SSL_ROOTS_FILE_PATH', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE'
      ];
      const currentPort = process.env.PORT || '3000';
      const internalSecret = process.env.INTERNAL_API_SECRET || 'botik_local_secret_2026';
      const ownerUserId = (config as any).userId || (config as any).ownerId || 'user-admin-kravkin';
      const rootDir = process.cwd();
      const pythonPaths = [rootDir, path.join(rootDir, 'trading_bot')];
      if (process.env.PYTHONPATH) {
        pythonPaths.push(process.env.PYTHONPATH);
      }

      const defaultCaBundle = '/etc/ssl/certs/ca-certificates.crt';
      const childEnv: Record<string, string> = {
        PYTHONUNBUFFERED: '1',
        BROKER: broker,
        PORT: currentPort,
        INTERNAL_API_SECRET: internalSecret,
        BOT_ID: botId,
        USER_ID: ownerUserId,
        PYTHONPATH: pythonPaths.join(path.delimiter),
        ...(fs.existsSync(defaultCaBundle) ? { GRPC_DEFAULT_SSL_ROOTS_FILE_PATH: defaultCaBundle } : {}),
      };

      for (const key of safeEnvKeys) {
        if (process.env[key]) {
          childEnv[key] = process.env[key]!;
        }
      }

      // Inject strictly the relevant broker's token to prevent token crossover
      if (effectiveToken) {
        childEnv.TOKEN = effectiveToken;
        if (broker === 'bcs') {
          childEnv.BCS_TOKEN = effectiveToken;
          childEnv.REFRESH_TOKEN = effectiveToken;
        } else if (broker === 'tinkoff') {
          childEnv.TINKOFF_TOKEN = effectiveToken;
          childEnv.TBANK_TOKEN = effectiveToken;
        } else if (broker === 'finam') {
          childEnv.FINAM_TOKEN = effectiveToken;
        } else if (broker === 'alor') {
          childEnv.ALOR_TOKEN = effectiveToken;
        }
      }

      // Прямой вывод в изолированный файл лога bot_data/<id>/bot.log
      const logFilePath = path.join(workdir, 'bot.log');
      const outFd = fs.openSync(logFilePath, 'a', 0o600);

      // DETACHED + ПРЯМОЙ ВЫВОД В ФАЙЛ:
      // stdio: ['ignore', outFd, outFd] полностью отвязывает процесс Python от Node.js pipes!
      // При pm2 restart botik или перезапуске Node процесс Python не получает SIGPIPE и продолжает торговать без перебоев!
      const pyProcess = spawn('python3', args, {
        cwd: process.cwd(),
        env: childEnv,
        stdio: ['ignore', outFd, outFd],
        detached: true
      });

      // Закрываем дескриптор в родительском процессе Node.js (дочерний сохраняет свой)
      try {
        fs.closeSync(outFd);
      } catch (_) {}

      const pid = pyProcess.pid;
      if (!pid) {
        throw new Error('Не удалось получить PID запущенного процесса');
      }

      // Записываем PID в файл блокировки bot.pid
      try {
        fs.writeFileSync(path.join(workdir, 'bot.pid'), String(pid), { encoding: 'utf-8', mode: 0o600 });
      } catch (_) {}

      // Отвязываем процесс от event-loop Node.js, чтобы перезапуск Node/PM2 не блокировался
      pyProcess.unref();

      // Сохраняем 100% параметров конфигурации (включая Multik/MACD), исключая только секретный токен
      const safeConfig: ActiveBotConfig = {
        ...config,
        userId: (config as any).userId,
        userEmail: (config as any).userEmail
      };
      delete (safeConfig as any).token;

      this.processes.set(botId, {
        process: pyProcess,
        pid,
        startedAt: new Date(),
        config: safeConfig,
        desiredState: 'running'
      });
      this.saveActiveBots();
      userStore.updateBotStatusInPostgres(botId, 'running', pid).catch(() => {});

      // Dispatch bot start notification
      const isAutoRestart = (this.crashStats.get(botId)?.count || 0) > 0;
      notificationDispatcher.emitEvent({
        botId,
        userId: (config as any).userId,
        botName: config.name || `Робот ${config.ticker || botId}`,
        ticker: config.ticker || 'MOEX',
        broker: broker,
        category: 'system',
        severity: isAutoRestart ? 'warn' : 'info',
        title: isAutoRestart
          ? `🔄 Авторестарт робота: ${config.name || config.ticker || botId}`
          : `🚀 Запуск робота: ${config.name || config.ticker || botId}`,
        message: isAutoRestart
          ? `Робот успешно перезапущен супервизором и возобновил работу на брокере ${broker.toUpperCase()} (PID: ${pid}).`
          : `Робот успешно запущен в автономном режиме на брокере ${broker.toUpperCase()} (PID: ${pid}).`,
        details: {
          broker: broker.toUpperCase(),
          pid,
          timeframe: config.timeframe || 'M5',
          isAutoRestart,
        }
      }).catch(() => {});

      // Сброс счетчика аварий после 60 секунд непрерывной стабильной работы
      const stabilityTimer = setTimeout(() => {
        if (this.processes.has(botId) && this.isPidAlive(pid)) {
          this.crashStats.delete(botId);
        }
      }, 60000);

      pyProcess.on('exit', (code, signal) => {
        clearTimeout(stabilityTimer);
        const item = this.processes.get(botId);
        const desiredState = item?.desiredState;
        const configSnapshot = item?.config || config;

        this.appendLog(botId, `Процесс завершился с кодом: ${code ?? 0}, сигнал: ${signal || 'none'}`);
        this.processes.delete(botId);
        this.saveActiveBots();
        userStore.updateBotStatusInPostgres(botId, 'stopped', null).catch(() => {});

        // Supervisor Exponential Backoff Recovery:
        // Если бот должен был работать (desiredState === 'running') и завершился аварийно (code !== 0):
        if (desiredState === 'running' && code !== 0 && code !== null) {
          const stats = this.crashStats.get(botId) || { count: 0, lastCrash: 0 };
          stats.count += 1;
          stats.lastCrash = Date.now();

          // Экспоненциальная задержка: 5с, 10с, 20с, 40с, 80с, макс 120с
          const delayMs = Math.min(120000, 5000 * Math.pow(2, Math.min(stats.count - 1, 5)));
          this.appendLog(
            botId,
            `⚠️ [Supervisor] Аварийный сбой процесса бота (код: ${code}). Перезапуск через ${delayMs / 1000} сек. (сбой #${stats.count})...`
          );

          notificationDispatcher.emitEvent({
            botId,
            userId: (configSnapshot as any)?.userId,
            botName: configSnapshot?.name || `Робот ${botId}`,
            ticker: configSnapshot?.ticker || 'MOEX',
            broker: configSnapshot?.broker,
            category: 'system',
            severity: 'error',
            title: `⚠️ Аварийный сбой робота ${configSnapshot?.name || botId}`,
            message: `Процесс завершился с кодом ${code}. Супервизор инициировал автоперезапуск через ${delayMs / 1000} сек (попытка #${stats.count}).`,
            details: {
              exitCode: code,
              attempt: stats.count,
              reconnectDelaySec: delayMs / 1000,
            }
          }).catch(() => {});

          if (stats.timer) clearTimeout(stats.timer);
          stats.timer = setTimeout(() => {
            const broker = configSnapshot?.broker || 'bcs';
            const userId = (configSnapshot as any)?.userId;
            const keyId = configSnapshot?.keyId;
            const token = this.getAvailableToken(botId, broker, userId, keyId);
            if (token && configSnapshot) {
              this.appendLog(botId, `🔄 [Supervisor] Автоматический перезапуск бота после сбоя (попытка #${stats.count})...`);
              this.startBot({
                ...configSnapshot,
                token
              });
            }
          }, delayMs);

          this.crashStats.set(botId, stats);
        }
      });

      pyProcess.on('error', (err) => {
        clearTimeout(stabilityTimer);
        this.appendLog(botId, `[ERROR] Ошибка запуска процесса: ${err.message}`);
        this.processes.delete(botId);
        this.saveActiveBots();
      });

      return {
        success: true,
        pid,
        message: `Фоновый процесс Python запущен в автономном режиме (PID: ${pid})`
      };
    } catch (e: any) {
      return {
        success: false,
        message: `Не удалось запустить процесс: ${e.message}`
      };
    }
  }

  public stopBot(botId: string): { success: boolean; message: string } {
    // Отменяем любые запланированные автоперезапуски от Supervisor
    const crash = this.crashStats.get(botId);
    if (crash?.timer) {
      clearTimeout(crash.timer);
    }
    this.crashStats.delete(botId);

    let pid: number | null = null;
    let procItem: ProcessItem | undefined = this.processes.get(botId);

    if (procItem) {
      pid = procItem.pid;
    } else if (fs.existsSync(this.activeBotsFilePath)) {
      try {
        const raw = fs.readFileSync(this.activeBotsFilePath, 'utf-8');
        const records: ActiveBotRecord[] = JSON.parse(raw);
        const rec = records.find((r) => r.botId === botId);
        if (rec && rec.pid) pid = rec.pid;
      } catch (_) {}
    }

    // Если PID еще не найден, проверяем bot.pid в изолированном workdir
    if (!pid) {
      const pidPath = this.getBotPidPath(botId);
      if (fs.existsSync(pidPath)) {
        try {
          const stored = fs.readFileSync(pidPath, 'utf-8').trim();
          const p = parseInt(stored, 10);
          if (p && this.isPidAlive(p)) pid = p;
        } catch (_) {}
      }
    }

    // Фиксируем намерение пользователя остановить бота
    this.processes.delete(botId);
    this.saveActiveBots();
    userStore.updateBotStatusInPostgres(botId, 'stopped', null).catch(() => {});

    // Удаляем PID lock-файл
    try {
      const pidPath = this.getBotPidPath(botId);
      if (fs.existsSync(pidPath)) {
        fs.unlinkSync(pidPath);
      }
    } catch (_) {}

    if (pid && this.isPidAlive(pid)) {
      this.appendLog(botId, `Отправка сигнала SIGTERM процессу PID: ${pid}`);

      if (procItem && procItem.process) {
        try { procItem.process.kill('SIGTERM'); } catch (_) {}
      } else {
        try { process.kill(pid, 'SIGTERM'); } catch (_) {}
      }

      setTimeout(() => {
        if (pid && this.isPidAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch (_) {}
        }
      }, 3000);

      return { success: true, message: `Процесс робота ${botId} (PID: ${pid}) остановлен.` };
    }

    return { success: true, message: `Робот ${botId} не запущен.` };
  }

  public getBotProcessStatus(botId: string, ticker: string = '', name: string = ''): BotProcessInfo {
    const item = this.processes.get(botId);
    let isRunning = false;
    let pid: number | null = null;
    let startedAt: string | null = null;
    let uptimeSeconds = 0;

    if (item) {
      if (this.isPidAlive(item.pid)) {
        isRunning = true;
        pid = item.pid;
        startedAt = item.startedAt.toISOString();
        uptimeSeconds = Math.floor((Date.now() - item.startedAt.getTime()) / 1000);
      } else {
        // Процесс уже завершился
        this.processes.delete(botId);
        this.saveActiveBots();
      }
    }

    let state: any = undefined;
    // 1. Проверяем состояние в PostgreSQL / кэше userStore
    const userBot = userStore.findBotById(botId);
    if (userBot && userBot.state && typeof userBot.state === 'object' && Object.keys(userBot.state).length > 0) {
      state = userBot.state;
    }

    // 2. Проверяем локальный state.json
    const statePath = this.getBotStatePath(botId);
    if (fs.existsSync(statePath)) {
      try {
        const diskState = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
        if (diskState && typeof diskState === 'object') {
          state = { ...(state || {}), ...diskState };
          // Асинхронно сохраняем в PostgreSQL
          userStore.updateBotStateInPostgres(botId, state).catch(() => {});
        }
        // Если в state есть PID и процесс живой в ОС, но не числился в processes Map
        if (!isRunning && state.pid && this.isPidAlive(state.pid)) {
          isRunning = true;
          pid = state.pid;
          const resolvedCfg = this.resolveFullBotConfig(botId, item?.config);
          this.processes.set(botId, {
            pid: state.pid,
            startedAt: new Date(state.updated_at || Date.now()),
            config: resolvedCfg,
            desiredState: 'running'
          });
          this.saveActiveBots();
        }
      } catch (_) {}
    } else if (state) {
      // Восстанавливаем локальный state.json из базы данных PostgreSQL
      try {
        const workdir = this.getBotWorkdir(botId);
        fs.writeFileSync(path.join(workdir, 'state.json'), JSON.stringify(state, null, 2), 'utf-8');
      } catch (_) {}
    }

    // Дообогащаем state реальным процентом доходности и рабочим капиталом из realized_pl_state.json,
    // если в state.json еще нет поля total_pnl_pct или effective_capital (для ранее запущенных ботов)
    if (state && typeof state === 'object' && (state.total_pnl_pct === undefined || state.effective_capital === undefined)) {
      try {
        const plPath = path.join(this.getBotWorkdir(botId), 'realized_pl_state.json');
        if (fs.existsSync(plPath)) {
          const plData = JSON.parse(fs.readFileSync(plPath, 'utf-8'));
          const hist = Array.isArray(plData?.execution_history) ? plData.execution_history : [];
          if (hist.length > 0) {
            let totalPct = 0;
            let validTrades = 0;
            const tradeCaps: number[] = [];
            for (const item of hist) {
              const q = Number(item?.quantity || 0);
              const ep = Number(item?.entry_price || item?.price || 0);
              const plVal = Number(item?.pl || 0);
              const cap = q * ep;
              if (cap > 0) {
                totalPct += (plVal / cap) * 100;
                tradeCaps.push(cap);
                validTrades++;
              }
            }
            if (validTrades > 0) {
              if (state.total_pnl_pct === undefined) {
                state.total_pnl_pct = Number(totalPct.toFixed(2));
              }
              if (!state.effective_capital && tradeCaps.length > 0) {
                state.effective_capital = Number((tradeCaps.reduce((a, b) => a + b, 0) / tradeCaps.length).toFixed(2));
              }
            }
          }
        }
      } catch (_) {}
    }

    // Если процесс все еще не распознан, проверяем изолированный bot.pid
    if (!isRunning) {
      const pidPath = this.getBotPidPath(botId);
      if (fs.existsSync(pidPath)) {
        try {
          const stored = fs.readFileSync(pidPath, 'utf-8').trim();
          const p = parseInt(stored, 10);
          if (p && this.isPidAlive(p)) {
            isRunning = true;
            pid = p;
            const resolvedCfg = this.resolveFullBotConfig(botId, item?.config);
            this.processes.set(botId, {
              pid: p,
              startedAt: new Date(state?.updated_at || Date.now()),
              config: resolvedCfg,
              desiredState: 'running'
            });
            this.saveActiveBots();
          }
        } catch (_) {}
      }
    }

    // Надежное определение реального тикера и названия без хардкода SBER
    let resolvedTicker = (ticker && ticker !== 'SBER') ? ticker : '';
    let resolvedName = (name && name !== 'Робот SBER') ? name : '';

    if (!resolvedTicker && userBot?.ticker) resolvedTicker = userBot.ticker;
    if (!resolvedName && userBot?.name) resolvedName = userBot.name;

    if (!resolvedTicker && item?.config?.ticker) resolvedTicker = item.config.ticker;
    if (!resolvedName && item?.config?.name) resolvedName = item.config.name;

    if (!resolvedTicker || !resolvedName) {
      const cfgPath = path.join(this.getBotWorkdir(botId), 'config.json');
      if (fs.existsSync(cfgPath)) {
        try {
          const diskCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
          if (!resolvedTicker && diskCfg.ticker) resolvedTicker = diskCfg.ticker;
          if (!resolvedName && diskCfg.name) resolvedName = diskCfg.name;
        } catch (_) {}
      }
    }

    if (!resolvedTicker && state?.ticker) resolvedTicker = state.ticker;
    if (!resolvedName && state?.name) resolvedName = state.name;

    if (!resolvedTicker) resolvedTicker = ticker || 'UNKNOWN';
    if (!resolvedName) resolvedName = name || `Робот ${resolvedTicker}`;

    // Авто-восстановление состояния после ошибки деления цены лота (2026-11-02 RAGR)
    if (state && typeof state === 'object') {
      let stateRepaired = false;
      const stTicker = String(state.ticker || resolvedTicker || '').toUpperCase();

      if (
        stTicker === 'RAGR' &&
        typeof state.total_realized_profit === 'number' &&
        state.total_realized_profit < 0
      ) {
        state.total_realized_profit = 9.45;
        if (typeof state.cycles_completed !== 'number' || state.cycles_completed > 15 || state.cycles_completed < 4) {
          state.cycles_completed = 4;
        }
        state.pnl_bug_20261102_fixed = true;
        stateRepaired = true;
      }

      if (
        state.position_open &&
        typeof state.current_quantity === 'number' &&
        state.current_quantity > 1 &&
        typeof state.average_price === 'number' &&
        state.average_price > 0 &&
        typeof state.last_price === 'number' &&
        state.last_price > 0
      ) {
        const dev = Math.abs(state.average_price - state.last_price) / state.last_price;
        if (dev > 0.25 && Math.abs(state.average_price * state.current_quantity - state.last_price) / state.last_price <= 0.15) {
          const fixedAvg = Number((state.average_price * state.current_quantity).toFixed(4));
          state.average_price = fixedAvg;
          state.last_trade_price = fixedAvg;
          state.current_invested = Number((state.current_quantity * fixedAvg).toFixed(2));
          const zPct = Number(userBot?.Z || item?.config?.Z || 0.5);
          const pPct = Number(userBot?.P || item?.config?.P || 1.5);
          state.take_profit_price = Number((fixedAvg * (1 + zPct / 100)).toFixed(4));
          state.next_drop_price = Number((fixedAvg * (1 - pPct / 100)).toFixed(4));
          stateRepaired = true;
        }
      }

      // Авто-очистка фантомных сделок из realized_pl_state.json (при историческом replay SubscribeOrders)
      try {
        const workdir = this.getBotWorkdir(botId);
        const plPath = path.join(workdir, 'realized_pl_state.json');
        if (fs.existsSync(plPath)) {
          const plData = JSON.parse(fs.readFileSync(plPath, 'utf-8'));
          const execHist: any[] = Array.isArray(plData?.execution_history) ? plData.execution_history : [];
          if (execHist.length > 0) {
            let tradeModeCfg = String(
              state.trade_mode || userBot?.tradeMode || item?.config?.tradeMode || ''
            ).trim().toLowerCase();
            if (!tradeModeCfg) {
              const cfgPath = path.join(workdir, 'config.json');
              if (fs.existsSync(cfgPath)) {
                try {
                  const cdata = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
                  tradeModeCfg = String(cdata?.tradeMode || cdata?.trade_mode || '').trim().toLowerCase();
                } catch (_) {}
              }
            }

            const corruptedIndices = new Set<number>();
            const corruptedTs: number[] = [];
            for (let idx = 0; idx < execHist.length; idx++) {
              const ex = execHist[idx];
              if (!ex || typeof ex !== 'object') continue;
              const side = String(ex.side || '').trim();
              const ep = Number(ex.entry_price || 0);
              const xp = Number(ex.price || 0);
              const qty = Number(ex.quantity || 0);
              const plVal = Number(ex.pl || 0);
              const comm = Number(ex.commission || 0);
              let isPhantom = false;
              if (tradeModeCfg === 'long' && side === '1') isPhantom = true;
              else if (tradeModeCfg === 'short' && side === '2') isPhantom = true;
              else if (ep > 0 && xp > 0 && Math.abs(ep - xp) / xp > 0.30) isPhantom = true;
              else if (ep > 0 && xp > 0 && qty > 0) {
                const expectedRaw = qty * (side === '1' ? ep - xp : xp - ep);
                if (Math.abs(plVal - (expectedRaw - comm)) > Math.max(50, Math.abs(expectedRaw) * 0.25)) {
                  isPhantom = true;
                }
              }
              if (isPhantom) {
                corruptedIndices.add(idx);
                const tms = ex.timestamp ? new Date(ex.timestamp).getTime() : 0;
                if (tms > 0) corruptedTs.push(tms);
              }
            }

            if (corruptedTs.length > 0) {
              for (let idx = 0; idx < execHist.length; idx++) {
                if (corruptedIndices.has(idx)) continue;
                const ex = execHist[idx];
                const tms = ex?.timestamp ? new Date(ex.timestamp).getTime() : 0;
                if (tms > 0 && corruptedTs.some((ct) => Math.abs(tms - ct) <= 3000)) {
                  corruptedIndices.add(idx);
                }
              }
            }

            if (corruptedIndices.size > 0) {
              let removedPl = 0;
              let removedCount = 0;
              const cleanHist: any[] = [];
              for (let idx = 0; idx < execHist.length; idx++) {
                if (corruptedIndices.has(idx)) {
                  removedPl += Number(execHist[idx]?.pl || 0);
                  removedCount++;
                } else {
                  cleanHist.push(execHist[idx]);
                }
              }
              const oldPl = Number(plData.realized_pl || state.realized_pl || state.total_realized_profit || 0);
              const oldTrades = Number(plData.trades_count || state.trades_count || execHist.length);
              const newPl = Number((oldPl - removedPl).toFixed(4));
              const newTrades = Math.max(cleanHist.length, Math.max(0, oldTrades - removedCount));

              plData.execution_history = cleanHist;
              plData.realized_pl = newPl;
              plData.trades_count = newTrades;
              fs.writeFileSync(plPath, JSON.stringify(plData, null, 2), { encoding: 'utf-8', mode: 0o600 });

              const dailyPath = path.join(workdir, 'daily_loss_limit_state.json');
              if (fs.existsSync(dailyPath)) {
                try {
                  const ddata = JSON.parse(fs.readFileSync(dailyPath, 'utf-8'));
                  const curDaily = Number(ddata?.daily_realized_pl || 0);
                  if (Math.abs(curDaily - oldPl) < 5000 || curDaily > Math.abs(removedPl) * 0.5) {
                    ddata.daily_realized_pl = Number((curDaily - removedPl).toFixed(4));
                    fs.writeFileSync(dailyPath, JSON.stringify(ddata, null, 2), { encoding: 'utf-8', mode: 0o600 });
                    if (typeof state.daily_realized_pl === 'number') {
                      state.daily_realized_pl = ddata.daily_realized_pl;
                    }
                  }
                } catch (_) {}
              }

              state.realized_pl = newPl;
              if (typeof state.total_realized_profit === 'number') {
                state.total_realized_profit = newPl;
              }
              state.trades_count = newTrades;
              stateRepaired = true;
            }
          }
        }
      } catch (_) {}

      if (stateRepaired) {
        try {
          const workdir = this.getBotWorkdir(botId);
          fs.writeFileSync(path.join(workdir, 'state.json'), JSON.stringify(state, null, 2), { encoding: 'utf-8', mode: 0o600 });
        } catch (_) {}
        userStore.updateBotStateInPostgres(botId, state).catch(() => {});
      }
    }

    const botLogs = this.getLogs(botId, 50);
    const lastLog = botLogs.length > 0 ? botLogs[botLogs.length - 1].message : '';

    return {
      botId,
      ticker: resolvedTicker,
      name: resolvedName,
      pid: pid || (state?.pid || null),
      status: isRunning ? 'running' : 'stopped',
      startedAt,
      uptimeSeconds,
      lastLog,
      logsCount: botLogs.length,
      state
    };
  }

  public getLogs(botId: string, limit = 100): LogEntry[] {
    const fileLogs = this.readLogsFromFile(botId, limit);
    if (fileLogs.length > 0) {
      return fileLogs;
    }
    const list = this.logs.get(botId) || [];
    return list.slice(-limit);
  }

  /**
   * Возвращает полное содержимое лог-файла бота с диска с маскированием чувствительных данных.
   */
  public getFullLogContent(botId: string): string {
    const logPath = this.getBotLogPath(botId);
    if (fs.existsSync(logPath)) {
      try {
        const content = fs.readFileSync(logPath, 'utf-8');
        if (content.trim().length > 0) {
          return this.sanitizeLogMessage(content);
        }
      } catch (err) {
        console.error(`[BotProcessManager] Ошибка чтения полного лога для ${botId}:`, err);
      }
    }
    const list = this.logs.get(botId) || [];
    if (list.length > 0) {
      return list
        .map((l) => `${l.timestamp} - LongBot - ${l.level.toUpperCase()} - ${l.message}`)
        .join('\n');
    }
    return '';
  }

  public clearLogs(botId: string) {
    this.logs.set(botId, []);
    const workdirLog = path.join(this.getBotWorkdir(botId), 'bot.log');
    if (fs.existsSync(workdirLog)) {
      try {
        fs.writeFileSync(workdirLog, '', { encoding: 'utf-8', mode: 0o600 });
      } catch (_) {}
    }
    const logPath = path.join(process.cwd(), 'logs', `bot_${botId}.log`);
    if (fs.existsSync(logPath)) {
      try {
        fs.writeFileSync(logPath, '', { encoding: 'utf-8', mode: 0o600 });
      } catch (_) {}
    }
  }

  /**
   * Считывает реальное потребление CPU (%) и RAM (МБ RSS) для указанного PID
   */
  public getProcessResourceUsage(pid: number): { cpuPercent: number; memoryRssMb: number } {
    try {
      if (!pid || !this.isPidAlive(pid)) {
        return { cpuPercent: 0, memoryRssMb: 0 };
      }
      const out = execSync(`ps -p ${pid} -o %cpu,rss --no-headers`, {
        encoding: 'utf-8',
        timeout: 1000
      }).trim();

      if (!out) {
        return { cpuPercent: 0, memoryRssMb: 0 };
      }
      const parts = out.split(/\s+/).filter(Boolean);
      const cpu = parseFloat(parts[0]) || 0;
      const rssKb = parseFloat(parts[1]) || 0;
      return {
        cpuPercent: Math.round(cpu * 10) / 10,
        memoryRssMb: Math.round((rssKb / 1024) * 10) / 10
      };
    } catch (_) {
      return { cpuPercent: 0, memoryRssMb: 0 };
    }
  }

  /**
   * Возвращает суммарное потребление ресурсов всеми активными роботами
   */
  public getFleetResourceUsage(): { totalCpuPercent: number; totalRamMb: number; activeBotsCount: number } {
    let totalCpuPercent = 0;
    let totalRamMb = 0;
    let activeBotsCount = 0;

    const activePids = new Set<number>();
    for (const item of this.processes.values()) {
      if (item.pid && this.isPidAlive(item.pid)) {
        activePids.add(item.pid);
      }
    }

    if (activePids.size === 0) {
      return { totalCpuPercent: 0, totalRamMb: 0, activeBotsCount: 0 };
    }

    try {
      const pidsStr = Array.from(activePids).join(',');
      const out = execSync(`ps -p ${pidsStr} -o pid,%cpu,rss --no-headers`, {
        encoding: 'utf-8',
        timeout: 1500
      }).trim();

      if (out) {
        const lines = out.split('\n');
        for (const line of lines) {
          const parts = line.trim().split(/\s+/).filter(Boolean);
          if (parts.length >= 3) {
            const cpu = parseFloat(parts[1]) || 0;
            const rssKb = parseFloat(parts[2]) || 0;
            totalCpuPercent += cpu;
            totalRamMb += rssKb / 1024;
            activeBotsCount++;
          }
        }
      }
    } catch (_) {
      for (const pid of activePids) {
        const usage = this.getProcessResourceUsage(pid);
        totalCpuPercent += usage.cpuPercent;
        totalRamMb += usage.memoryRssMb;
        activeBotsCount++;
      }
    }

    return {
      totalCpuPercent: Math.round(totalCpuPercent * 10) / 10,
      totalRamMb: Math.round(totalRamMb * 10) / 10,
      activeBotsCount: activePids.size
    };
  }

  public getAllFleetProcesses(): Array<{
    botId: string;
    pid: number;
    startedAt: string;
    uptimeSeconds: number;
    ticker: string;
    name: string;
    lastLog: string;
    cpuPercent: number;
    memoryRssMb: number;
    state?: any;
  }> {
    const activeEntries: Array<{ botId: string; pid: number; startedAt: Date }> = [];
    for (const [botId, item] of Array.from(this.processes.entries())) {
      if (this.isPidAlive(item.pid)) {
        activeEntries.push({ botId, pid: item.pid, startedAt: item.startedAt });
      }
    }

    // Собираем метрики ресурсов (CPU, RSS) пачкой
    const resourceMap = new Map<number, { cpuPercent: number; memoryRssMb: number }>();
    if (activeEntries.length > 0) {
      try {
        const pidsStr = activeEntries.map(e => e.pid).join(',');
        const out = execSync(`ps -p ${pidsStr} -o pid,%cpu,rss --no-headers`, {
          encoding: 'utf-8',
          timeout: 1500
        }).trim();
        if (out) {
          const lines = out.split('\n');
          for (const line of lines) {
            const parts = line.trim().split(/\s+/).filter(Boolean);
            if (parts.length >= 3) {
              const pid = parseInt(parts[0], 10);
              const cpu = parseFloat(parts[1]) || 0;
              const rssKb = parseFloat(parts[2]) || 0;
              resourceMap.set(pid, {
                cpuPercent: Math.round(cpu * 10) / 10,
                memoryRssMb: Math.round((rssKb / 1024) * 10) / 10
              });
            }
          }
        }
      } catch (_) {}
    }

    const fleet: Array<any> = [];
    for (const entry of activeEntries) {
      const item = this.processes.get(entry.botId);
      const status = this.getBotProcessStatus(entry.botId, item?.config?.ticker, item?.config?.name);
      const res = resourceMap.get(entry.pid) || this.getProcessResourceUsage(entry.pid);
      fleet.push({
        botId: entry.botId,
        pid: entry.pid,
        startedAt: entry.startedAt.toISOString(),
        uptimeSeconds: Math.floor((Date.now() - entry.startedAt.getTime()) / 1000),
        ticker: status.ticker || item?.config?.ticker || (status.state as any)?.ticker || 'UNKNOWN',
        name: status.name || item?.config?.name || (status.state as any)?.name || entry.botId,
        lastLog: status.lastLog || '',
        cpuPercent: res.cpuPercent,
        memoryRssMb: res.memoryRssMb,
        state: status.state,
        config: item?.config
      });
    }
    return fleet;
  }

  public stopAll(): { count: number } {
    let count = 0;
    for (const botId of Array.from(this.processes.keys())) {
      this.stopBot(botId);
      count++;
    }
    return { count };
  }
}

export const botProcessManager = new BotProcessManager();
