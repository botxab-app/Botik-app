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

class BotProcessManager {
  private processes: Map<string, { process: ChildProcess; startedAt: Date }> = new Map();
  private logs: Map<string, LogEntry[]> = new Map();
  private maxLogsPerBot = 500;

  constructor() {
    // Ensure logs and state dirs exist
    try {
      if (!fs.existsSync('logs')) fs.mkdirSync('logs', { recursive: true });
      if (!fs.existsSync('state')) fs.mkdirSync('state', { recursive: true });
    } catch (e) {
      console.error('Error creating dirs:', e);
    }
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

    let level: 'info' | 'warn' | 'error' | 'trade' | 'action' = 'info';
    const lower = rawLine.toLowerCase();

    if (lower.includes('[error]') || lower.includes('ошибка') || lower.includes('err')) {
      level = 'error';
    } else if (lower.includes('[warning]') || lower.includes('[warn]') || lower.includes('предупреждение')) {
      level = 'warn';
    } else if (lower.includes('тейк-профит') || lower.includes('покупка') || lower.includes('усреднение') || lower.includes('продажа')) {
      level = 'trade';
    } else if (lower.includes('старт') || lower.includes('запущен') || lower.includes('инициализирован')) {
      level = 'action';
    }

    const timeMatch = rawLine.match(/\b\d{2}:\d{2}:\d{2}\b/);
    const timestamp = timeMatch ? timeMatch[0] : new Date().toLocaleTimeString('ru-RU');

    const entry: LogEntry = {
      id: `${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
      timestamp,
      level,
      message: rawLine.trim(),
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
      return {
        success: true,
        pid: running.process.pid,
        message: `Робот ${botId} уже выполняется (PID: ${running.process.pid})`
      };
    }

    try {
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

      if (config.token) {
        args.push('--token', config.token);
      }

      if ((config as any).ignoreSchedule) {
        args.push('--ignore-schedule');
      }

      this.appendLog(botId, `Запуск Python процесса: python3 ${args.join(' ')}`);

      const pyProcess = spawn('python3', args, {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: false
      });

      const pid = pyProcess.pid;
      this.processes.set(botId, { process: pyProcess, startedAt: new Date() });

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
      });

      pyProcess.on('error', (err) => {
        this.appendLog(botId, `[ERROR] Ошибка запуска процесса: ${err.message}`);
        this.processes.delete(botId);
      });

      return {
        success: true,
        pid,
        message: `Фоновый процесс Python запущен (PID: ${pid})`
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
      return { success: true, message: `Робот ${botId} не запущен.` };
    }

    const item = this.processes.get(botId)!;
    try {
      this.appendLog(botId, `Отправка сигнала SIGTERM процессу PID: ${item.process.pid}`);
      item.process.kill('SIGTERM');

      setTimeout(() => {
        if (this.processes.has(botId)) {
          try {
            item.process.kill('SIGKILL');
          } catch (_) {}
          this.processes.delete(botId);
        }
      }, 2000);

      this.processes.delete(botId);
      return { success: true, message: `Процесс робота ${botId} остановлен.` };
    } catch (e: any) {
      return { success: false, message: `Ошибка при остановке процесса: ${e.message}` };
    }
  }

  public getBotProcessStatus(botId: string, ticker: string = 'SBER', name: string = ''): BotProcessInfo {
    const isRunning = this.processes.has(botId);
    const proc = isRunning ? this.processes.get(botId)! : null;
    const botLogs = this.logs.get(botId) || [];
    const lastLog = botLogs.length > 0 ? botLogs[botLogs.length - 1].message : '';

    let state: any = undefined;
    const statePath = path.join(process.cwd(), 'state', `bot_${botId}_state.json`);
    if (fs.existsSync(statePath)) {
      try {
        state = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
      } catch (_) {}
    }

    const uptimeSeconds = proc ? Math.floor((Date.now() - proc.startedAt.getTime()) / 1000) : 0;

    return {
      botId,
      ticker,
      name: name || `Робот ${ticker}`,
      pid: proc?.process.pid || (state?.pid || null),
      status: isRunning ? 'running' : 'stopped',
      startedAt: proc ? proc.startedAt.toISOString() : null,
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
