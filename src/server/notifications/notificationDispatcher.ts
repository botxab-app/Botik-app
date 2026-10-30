import fs from 'fs';
import path from 'path';
import { Response } from 'express';
import { 
  SystemTradingEvent, 
  NotificationCategory,
  NotificationHistoryItem, 
  UserNotificationPreferences, 
  DEFAULT_NOTIFICATION_PREFERENCES 
} from './eventTypes';
import { telegramService } from './telegramService';
import { emailService } from '../emailService';
import { userStore } from '../userStore';
import { isPostgresConfigured, query } from '../db';

interface BurstTracker {
  count: number;
  firstTimestamp: number;
  lastTimer?: NodeJS.Timeout;
}

export class NotificationDispatcher {
  // In-memory cache of notifications per user (capped at 200)
  private notificationsCache: Map<string, NotificationHistoryItem[]> = new Map();
  // Active SSE clients per user
  private sseClients: Map<string, Set<Response>> = new Map();
  // Trade burst coalescence tracker: "botId:category" -> BurstTracker
  private burstTrackers: Map<string, BurstTracker> = new Map();
  private historyFilePath: string;

  constructor() {
    const stateDir = path.join(process.cwd(), 'state');
    if (!fs.existsSync(stateDir)) {
      try { fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 }); } catch (_) {}
    }
    this.historyFilePath = path.join(stateDir, 'notifications_history.json');
    this.loadHistoryFromDisk();

    // Start SSE keep-alive heartbeat (every 25 seconds)
    const heartbeat = setInterval(() => {
      this.sendHeartbeat();
    }, 25000);
    if (typeof heartbeat.unref === 'function') {
      heartbeat.unref();
    }
  }

  private loadHistoryFromDisk() {
    try {
      if (fs.existsSync(this.historyFilePath)) {
        const raw = fs.readFileSync(this.historyFilePath, 'utf-8');
        const data = JSON.parse(raw);
        if (typeof data === 'object' && data !== null) {
          for (const [userId, items] of Object.entries(data)) {
            if (Array.isArray(items)) {
              this.notificationsCache.set(userId, items.slice(-200));
            }
          }
        }
      }
    } catch (e) {
      console.warn('[NotificationDispatcher] Could not load notifications history from disk:', e);
    }
  }

  private saveHistoryToDisk() {
    try {
      const data: Record<string, NotificationHistoryItem[]> = {};
      for (const [userId, items] of this.notificationsCache.entries()) {
        data[userId] = items.slice(-200);
      }
      const tmp = `${this.historyFilePath}.tmp.${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tmp, this.historyFilePath);
    } catch (e) {
      console.error('[NotificationDispatcher] Failed to save notifications history:', e);
    }
  }

  private sendHeartbeat() {
    for (const [userId, clientSet] of this.sseClients.entries()) {
      for (const res of clientSet) {
        try {
          res.write(': keepalive\n\n');
        } catch (_) {
          clientSet.delete(res);
        }
      }
      if (clientSet.size === 0) {
        this.sseClients.delete(userId);
      }
    }
  }

  /**
   * Registers a client for Server-Sent Events (SSE)
   */
  public registerSseClient(userId: string, res: Response): void {
    if (!this.sseClients.has(userId)) {
      this.sseClients.set(userId, new Set());
    }
    const clientSet = this.sseClients.get(userId)!;
    clientSet.add(res);

    // Initial greeting event
    res.write(`data: ${JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() })}\n\n`);

    res.on('close', () => {
      clientSet.delete(res);
      if (clientSet.size === 0) {
        this.sseClients.delete(userId);
      }
    });
  }

  /**
   * Main entrypoint: Ingests an event and dispatches to enabled channels
   */
  public async emitEvent(rawEvent: SystemTradingEvent): Promise<void> {
    const id = rawEvent.id || `notif_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const timestamp = rawEvent.timestamp || new Date().toISOString();

    // Нормализация категории (например: trade -> trades, risk -> risk_alerts)
    let normalizedCategory: NotificationCategory = 'system';
    const rawCat = String(rawEvent.category || '').toLowerCase();
    if (rawCat === 'trades' || rawCat === 'trade' || rawCat === 'grid_order' || rawCat === 'order') {
      normalizedCategory = 'trades';
    } else if (rawCat === 'take_profit' || rawCat === 'profit' || rawCat === 'cycle_close' || rawCat === 'cycle_closed') {
      normalizedCategory = 'take_profit';
    } else if (rawCat === 'risk_alerts' || rawCat === 'risk' || rawCat === 'insufficient_funds' || rawCat === 'adverse_exit' || rawCat === 'error' || rawCat === 'warn') {
      normalizedCategory = 'risk_alerts';
    } else if (rawCat === 'broker' || rawCat === 'token') {
      normalizedCategory = 'broker';
    } else if (rawCat === 'daily_digest' || rawCat === 'digest') {
      normalizedCategory = 'daily_digest';
    } else {
      normalizedCategory = 'system';
    }

    const event: SystemTradingEvent = { ...rawEvent, id, timestamp, category: normalizedCategory };

    // 1. Resolve user
    let user = event.userId ? userStore.findById(event.userId) : null;
    if (!user && event.botId) {
      // Find owner of this bot
      const allUsers = userStore.getUsers();
      user = allUsers.find((u) => Array.isArray(u.bots) && u.bots.some((b: any) => b.id === event.botId)) || null;
    }

    if (!user) {
      // Fallback: If no user found, match master admin or primary user
      const users = userStore.getUsers();
      user = users.find((u) => u.email.toLowerCase() === 'kravkin3@gmail.com') || users[0] || null;
    }

    if (!user) {
      console.warn(`[NotificationDispatcher] Dropping event: no recipient user found for bot ${event.botId}`);
      return;
    }

    const userId = user.id;
    const prefs: UserNotificationPreferences = userStore.getUserNotificationPreferences(userId);

    // 2. Anti-spam / Burst Coalescence for rapid trade executions
    if (event.category === 'trades') {
      const burstKey = `${event.botId}:${event.category}`;
      const now = Date.now();
      let burst = this.burstTrackers.get(burstKey);

      if (!burst || now - burst.firstTimestamp > 30000) {
        burst = { count: 1, firstTimestamp: now };
        this.burstTrackers.set(burstKey, burst);
      } else {
        burst.count += 1;
        // If more than 3 rapid orders inside 30 seconds, coalesce messages
        if (burst.count > 3) {
          if (burst.lastTimer) clearTimeout(burst.lastTimer);
          burst.lastTimer = setTimeout(() => {
            this.emitEvent({
              ...event,
              title: `Сводка по роботу ${event.botName || event.ticker || 'MOEX'}: ${burst!.count} ордеров`,
              message: `За последние 30 секунд зафиксировано ${burst!.count} торговых операций подряд. Торговая сетка активно наполняется.`,
              details: {
                totalOrders: burst!.count,
                ticker: event.ticker,
              }
            });
            this.burstTrackers.delete(burstKey);
          }, 5000);
          return;
        }
      }
    }

    // 3. Dispatch In-App
    if (prefs.inApp?.enabled !== false) {
      this.dispatchInApp(userId, event);
    }

    // 4. Dispatch Telegram
    const tgChatId = user.telegramChatId || prefs.telegram?.chatId || (process.env.TELEGRAM_CHAT_ID ? process.env.TELEGRAM_CHAT_ID.trim() : undefined);
    const isTgEnabled = prefs.telegram?.enabled !== false;
    const isCategoryAllowedInTg = prefs.telegram?.categories 
      ? prefs.telegram.categories[event.category] !== false 
      : true;

    if (isTgEnabled && isCategoryAllowedInTg && tgChatId) {
      this.dispatchTelegram(tgChatId, event);
    }

    // 5. Dispatch Email
    const isEmailEnabled = prefs.email?.enabled !== false;
    const isCategoryAllowedInEmail = prefs.email?.categories 
      ? prefs.email.categories[event.category] === true 
      : false;
    if (isEmailEnabled && isCategoryAllowedInEmail && user.email) {
      this.dispatchEmail(user.email, user.name, event);
    }
  }

  private dispatchInApp(userId: string, event: SystemTradingEvent) {
    const item: NotificationHistoryItem = {
      id: event.id!,
      userId,
      botId: event.botId,
      botName: event.botName,
      ticker: event.ticker,
      category: event.category,
      severity: event.severity,
      title: event.title,
      message: event.message,
      details: event.details,
      isRead: false,
      createdAt: event.timestamp!,
    };

    if (!this.notificationsCache.has(userId)) {
      this.notificationsCache.set(userId, []);
    }
    const list = this.notificationsCache.get(userId)!;
    list.unshift(item);
    if (list.length > 200) {
      list.pop();
    }

    this.saveHistoryToDisk();

    // Persist to Postgres if configured
    if (isPostgresConfigured()) {
      query(
        `INSERT INTO notifications_history (id, user_id, bot_id, bot_name, ticker, category, severity, title, message, details, is_read, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          item.id,
          userId,
          item.botId || null,
          item.botName || null,
          item.ticker || null,
          item.category,
          item.severity,
          item.title,
          item.message,
          JSON.stringify(item.details || {}),
          false,
          new Date(item.createdAt),
        ]
      ).catch((err) => {
        console.warn('[NotificationDispatcher] PostgreSQL history save warning:', err.message);
      });
    }

    // Emit live to SSE connected clients
    const clients = this.sseClients.get(userId);
    if (clients && clients.size > 0) {
      const payload = JSON.stringify({ type: 'notification', notification: item });
      for (const res of clients) {
        try {
          res.write(`data: ${payload}\n\n`);
        } catch (_) {}
      }
    }
  }

  private async dispatchTelegram(chatId: string, event: SystemTradingEvent) {
    const icon = event.severity === 'success' 
      ? '🎯' 
      : event.severity === 'error' 
      ? '🚨' 
      : event.severity === 'warn' 
      ? '⚠️' 
      : 'ℹ️';

    let detailsText = '';
    if (event.details && typeof event.details === 'object') {
      const parts: string[] = [];
      if (event.details.price !== undefined) parts.push(`• <b>Цена:</b> ${event.details.price} ₽`);
      if (event.details.quantity !== undefined) parts.push(`• <b>Количество:</b> ${event.details.quantity} шт.`);
      if (event.details.step !== undefined) parts.push(`• <b>Шаг сетки:</b> #${event.details.step}`);
      if (event.details.profitRub !== undefined) parts.push(`• <b>Прибыль:</b> +${event.details.profitRub.toFixed(2)} ₽`);
      if (event.details.profitPercent !== undefined) parts.push(`• <b>Доходность:</b> +${event.details.profitPercent.toFixed(2)}%`);
      if (event.details.totalInvested !== undefined) parts.push(`• <b>В позиции:</b> ${event.details.totalInvested.toFixed(0)} ₽`);
      if (event.details.errorCode) parts.push(`• <b>Код ошибки:</b> <code>${event.details.errorCode}</code>`);
      if (parts.length > 0) {
        detailsText = `\n\n${parts.join('\n')}`;
      }
    }

    const html = `${icon} <b>${event.title}</b>\n\n` +
      `${event.botName ? `🤖 <b>Робот:</b> ${event.botName} ${event.ticker ? `(${event.ticker})` : ''}\n` : ''}` +
      `${event.message}` +
      detailsText +
      `\n\n<i>${new Date().toLocaleTimeString('ru-RU')} UTC • BOTIK Platform</i>`;

    await telegramService.sendMessage(chatId, html, 'HTML');
  }

  private async dispatchEmail(to: string, recipientName: string, event: SystemTradingEvent) {
    try {
      await emailService.sendTradingAlertEmail({
        to,
        recipientName,
        title: event.title,
        message: event.message,
        severity: event.severity,
        botName: event.botName,
        ticker: event.ticker,
        details: event.details,
      });
    } catch (err: any) {
      console.warn(`[NotificationDispatcher] Error dispatching email to ${to}:`, err.message);
    }
  }

  /**
   * Retrieves notification history for a user
   */
  public getUserNotifications(userId: string, limit = 50): { notifications: NotificationHistoryItem[]; unreadCount: number } {
    const list = this.notificationsCache.get(userId) || [];
    const sliced = list.slice(0, limit);
    const unreadCount = list.filter((n) => !n.isRead).length;
    return { notifications: sliced, unreadCount };
  }

  /**
   * Marks specified notifications as read, or all if empty array
   */
  public markAsRead(userId: string, ids?: string[]): { success: boolean; unreadCount: number } {
    const list = this.notificationsCache.get(userId) || [];
    if (!ids || ids.length === 0) {
      // Mark all read
      for (const item of list) {
        item.isRead = true;
      }
      if (isPostgresConfigured()) {
        query('UPDATE notifications_history SET is_read = true WHERE user_id = $1', [userId]).catch(() => {});
      }
    } else {
      const idSet = new Set(ids);
      for (const item of list) {
        if (idSet.has(item.id)) {
          item.isRead = true;
        }
      }
      if (isPostgresConfigured()) {
        query('UPDATE notifications_history SET is_read = true WHERE user_id = $1 AND id = ANY($2)', [userId, ids]).catch(() => {});
      }
    }

    this.saveHistoryToDisk();
    const unreadCount = list.filter((n) => !n.isRead).length;
    return { success: true, unreadCount };
  }
}

export const notificationDispatcher = new NotificationDispatcher();
