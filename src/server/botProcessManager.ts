import { spawn, ChildProcess } from 'child_process';
import fs from 'fs';
import path from 'path';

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
  state?: {
    position_open: boolean;
    current_step: number;
    current_quantity: number;
    average_price: number;
    current_invested: number;
    last_trade_price: number;
    take_profit_price: number;
    next_drop_price: number;
    total_realized_profit: number;
    cycles_completed: number;
    last_price: number;
    last_order_id?: string;
    is_live_broker?: boolean;
    updated_at: string;
  };
}

export interface LogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'trade' | 'action';
  message: string;
  botId: string;
}

interface ActiveBotRecord {
  botId: string;
  pid: number;
  startedAt: string;
  ticker?: string;
  name?: string;
}

class BotProcessManager {
  private processes: Map<string, { process?: ChildProcess; pid: number; startedAt: Date }> = new Map();
  private logs: Map<string, LogEntry[]> = new Map();
  private maxLogsPerBot = 500;
  private activeBotsFilePath: string;

  constructor() {
    this.activeBotsFilePath = path.join(process.cwd(), 'state', 'active_bots.json');

    // Ensure logs and state dirs exist with secure permissions (chmod 700)
    try {
      if (!fs.existsSync('logs')) {
        fs.mkdirSync('logs', { recursive: true, mode: 0o700 });
      }
      try { fs.chmodSync('logs', 0o700); } catch (_) {}

      if (!fs.existsSync('state')) {
        fs.mkdirSync('state', { recursive: true, mode: 0o700 });
      }
      try { fs.chmodSync('state', 0o700); } catch (_) {}
    } catch (e) {
      console.error('Error creating dirs:', e);
    }

    // Реконсилиация запущенных ботов при перезапуске сервера (Zero-Downtime recovery)
    this.recoverRunningBots();
  }

  /**
   * Проверяет живой ли процесс ОС по PID
   */
  private isPidAlive(pid: number): boolean {
    try {
      // Отправка сигнала 0 проверяет существование процесса без его остановки
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Восстанавливает связь с уже запущенными фоновыми процессами ботов после перезапуска Node.js/PM2
   */
  private recoverRunningBots() {
    try {
      if (!fs.existsSync(this.activeBotsFilePath)) return;

      const raw = fs.readFileSync(this.activeBotsFilePath, 'utf-8');
      const records: ActiveBotRecord[] = JSON.parse(raw);
      const stillAlive: ActiveBotRecord[] = [];

      for (const record of records) {
        if (record.pid && this.isPidAlive(record.pid)) {
          this.processes.set(record.botId, {
            pid: record.pid,
            startedAt: new Date(record.startedAt || Date.now())
          });
          stillAlive.push(record);
          this.appendLog(
            record.botId,
            `🔄 [Система] Сервер переподключился к работающему процессу робота (PID: ${record.pid}). Торговля не прерывалась.`
          );
        }
      }

      // Сохраняем актуальный список живых процессов
      fs.writeFileSync(this.activeBotsFilePath, JSON.stringify(stillAlive, null, 2), { encoding: 'utf-8', mode: 0o600 });
    } catch (e) {
      console.error('[BotProcessManager] Ошибка восстановления активных ботов:', e);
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
          startedAt: item.startedAt.toISOString()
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

    if (lower.includes('[error]') || lower.includes('ошибка') || lower.includes('err')) {
      level = 'error';
    } else if (lower.includes('[warning]') || lower.includes('[warn]') || lower.includes('предупреждение')) {
      level = 'warn';
    } else if (lower.includes('тейк-профит') || lower.includes('покупка') || lower.includes('усреднение') || lower.includes('продажа')) {
      level = 'trade';
    } else if (lower.includes('старт') || lower.includes('запущен') || lower.includes('инициализирован') || lower.includes('переподключился')) {
      level = 'action';
    }

    const timeMatch = cleanedLine.match(/\b\d{2}:\d{2}:\d{2}\b/);
    const timestamp = timeMatch ? timeMatch[0] : new Date().toLocaleTimeString('ru-RU');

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
  }

  public startBot(config: {
    id: string;
    ticker: string;
    name?: string;
    E?: number;
    P?: number;
    Z?: number;
    C?: number;
    orderType?: string;
    token?: string;
  }): { success: boolean; pid?: number; message: string } {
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
      // Build safe CLI arguments: NEVER pass secrets via CLI flags!
      const args = [
        'martingale_v3.py',
        '--bot-id', botId,
        '--ticker', config.ticker || 'SBER',
        '--name', config.name || `Робот ${config.ticker || 'SBER'}`,
        '--wallet', String(config.E || 50000),
        '--drop', String(config.P || 1.0),
        '--tp', String(config.Z || 0.8),
        '--multiplier', String(config.C || 0.8),
        '--order-type', config.orderType || 'market',
      ];

      if ((config as any).ignoreSchedule) {
        args.push('--ignore-schedule');
      }

      this.appendLog(botId, `Запуск Python процесса: python3 ${args.join(' ')}`);

      // Pass token strictly via isolated child process environment variables (not in ps aux)
      const childEnv = {
        ...process.env,
        PYTHONUNBUFFERED: '1',
        ...(config.token ? { BCS_TOKEN: config.token, REFRESH_TOKEN: config.token } : {})
      };

      // DETACHED: true позволяет процессу Python жить независимо от родительского процесса Node.js
      const pyProcess = spawn('python3', args, {
        cwd: process.cwd(),
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true
      });

      const pid = pyProcess.pid;
      if (!pid) {
        throw new Error('Не удалось получить PID запущенного процесса');
      }

      // Отвязываем процесс от event-loop Node.js, чтобы перезапуск Node/PM2 не блокировался
      pyProcess.unref();

      this.processes.set(botId, { process: pyProcess, pid, startedAt: new Date() });
      this.saveActiveBots();

      pyProcess.stdout?.on('data', (data) => {
        const lines = data.toString('utf-8').split('\n');
        for (const line of lines) {
          if (line.trim()) {
            this.appendLog(botId, line);
          }
        }
      });

      pyProcess.stderr?.on('data', (data) => {
        const lines = data.toString('utf-8').split('\n');
        for (const line of lines) {
          if (line.trim()) {
            this.appendLog(botId, `[STDERR] ${line}`);
          }
        }
      });

      pyProcess.on('exit', (code, signal) => {
        this.appendLog(botId, `Процесс завершился с кодом: ${code || 0}, сигнал: ${signal || 'none'}`);
        this.processes.delete(botId);
        this.saveActiveBots();
      });

      pyProcess.on('error', (err) => {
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
    if (!this.processes.has(botId)) {
      // Проверим, возможно процесс записан в state/active_bots.json
      if (fs.existsSync(this.activeBotsFilePath)) {
        try {
          const raw = fs.readFileSync(this.activeBotsFilePath, 'utf-8');
          const records: ActiveBotRecord[] = JSON.parse(raw);
          const rec = records.find((r) => r.botId === botId);
          if (rec && rec.pid && this.isPidAlive(rec.pid)) {
            process.kill(rec.pid, 'SIGTERM');
            const updated = records.filter((r) => r.botId !== botId);
            fs.writeFileSync(this.activeBotsFilePath, JSON.stringify(updated, null, 2), { encoding: 'utf-8', mode: 0o600 });
            return { success: true, message: `Процесс робота ${botId} (PID: ${rec.pid}) остановлен.` };
          }
        } catch (_) {}
      }
      return { success: true, message: `Робот ${botId} не запущен.` };
    }

    const item = this.processes.get(botId)!;
    const pid = item.pid;

    try {
      this.appendLog(botId, `Отправка сигнала SIGTERM процессу PID: ${pid}`);
      
      if (item.process) {
        try { item.process.kill('SIGTERM'); } catch (_) {}
      } else if (pid && this.isPidAlive(pid)) {
        try { process.kill(pid, 'SIGTERM'); } catch (_) {}
      }

      setTimeout(() => {
        if (pid && this.isPidAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch (_) {}
        }
      }, 2000);

      this.processes.delete(botId);
      this.saveActiveBots();
      return { success: true, message: `Процесс робота ${botId} остановлен.` };
    } catch (e: any) {
      return { success: false, message: `Ошибка при остановке процесса: ${e.message}` };
    }
  }

  public getBotProcessStatus(botId: string, ticker: string = 'SBER', name: string = ''): BotProcessInfo {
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
    const statePath = path.join(process.cwd(), 'state', `bot_${botId}_state.json`);
    if (fs.existsSync(statePath)) {
      try {
        state = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
        // Если в state есть PID и процесс живой в ОС, но не числился в processes Map
        if (!isRunning && state.pid && this.isPidAlive(state.pid)) {
          isRunning = true;
          pid = state.pid;
          this.processes.set(botId, { pid: state.pid, startedAt: new Date(state.updated_at || Date.now()) });
          this.saveActiveBots();
        }
      } catch (_) {}
    }

    const botLogs = this.logs.get(botId) || [];
    const lastLog = botLogs.length > 0 ? botLogs[botLogs.length - 1].message : '';

    return {
      botId,
      ticker,
      name: name || `Робот ${ticker}`,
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
    const list = this.logs.get(botId) || [];
    return list.slice(-limit);
  }

  public clearLogs(botId: string) {
    this.logs.set(botId, []);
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
