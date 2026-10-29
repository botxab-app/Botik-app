import fs from 'fs';
import path from 'path';
import { notificationDispatcher } from './notificationDispatcher';
import { userStore } from '../userStore';
import { botProcessManager } from '../botProcessManager';

export class DailyDigestService {
  private checkInterval?: NodeJS.Timeout;
  private lastSentDates: { main?: string; evening?: string } = {};

  constructor() {
    this.startScheduler();
  }

  private startScheduler() {
    // Check every 30 seconds
    this.checkInterval = setInterval(() => {
      this.evaluateSchedule();
    }, 30000);

    if (typeof this.checkInterval.unref === 'function') {
      this.checkInterval.unref();
    }
  }

  /**
   * Evaluates current Europe/Moscow time and triggers digest at 18:50 MSK and 23:50 MSK
   */
  public evaluateSchedule() {
    try {
      const now = new Date();
      // Format to Moscow local components
      const mskParts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/Moscow',
        hour: 'numeric',
        minute: 'numeric',
        hour12: false,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(now);

      const partMap: Record<string, string> = {};
      for (const p of mskParts) {
        partMap[p.type] = p.value;
      }

      const hour = parseInt(partMap.hour || '0', 10);
      const minute = parseInt(partMap.minute || '0', 10);
      const todayDateStr = `${partMap.year}-${partMap.month}-${partMap.day}`;

      // 1. Дневная сессия MOEX: 18:50 - 18:55 МСК
      if (hour === 18 && minute >= 50 && minute < 55) {
        if (this.lastSentDates.main !== todayDateStr) {
          this.lastSentDates.main = todayDateStr;
          this.broadcastDigest('main', todayDateStr);
        }
      }

      // 2. Вечерняя сессия MOEX: 23:50 - 23:55 МСК
      if (hour === 23 && minute >= 50 && minute < 55) {
        if (this.lastSentDates.evening !== todayDateStr) {
          this.lastSentDates.evening = todayDateStr;
          this.broadcastDigest('evening', todayDateStr);
        }
      }
    } catch (e) {
      console.error('[DailyDigestService] Schedule evaluation error:', e);
    }
  }

  /**
   * Broadcasts daily digest to all active users with bots
   */
  public async broadcastDigest(sessionType: 'main' | 'evening' | 'manual', dateStr: string) {
    const users = userStore.getUsers();
    for (const user of users) {
      // Send only if user has bots or active processes
      const userBots = user.bots || [];
      if (userBots.length > 0) {
        await this.generateDigestForUser(user.id, sessionType, dateStr);
      }
    }
  }

  /**
   * Generates and dispatches daily summary for a specific user
   */
  public async generateDigestForUser(userId: string, sessionType: 'main' | 'evening' | 'manual', dateStr: string): Promise<boolean> {
    try {
      const user = userStore.findById(userId);
      if (!user) return false;

      const userBots = user.bots || [];
      if (userBots.length === 0) return false;

      let totalRealizedProfit = 0;
      let totalCyclesCompleted = 0;
      let activeBotsCount = 0;
      const openPositions: Array<{
        name: string;
        ticker: string;
        step: number;
        quantity: number;
        averagePrice: number;
        invested: number;
      }> = [];

      for (const bot of userBots) {
        const botId = bot.id;
        const status = botProcessManager.getBotProcessStatus(botId, bot.ticker, bot.name);
        if (status.status === 'running') {
          activeBotsCount++;
        }

        // Read bot state from disk/workdir
        let state = status.state;
        if (!state) {
          const statePath = botProcessManager.getBotStatePath(botId);
          if (fs.existsSync(statePath)) {
            try {
              state = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
            } catch (_) {}
          }
        }

        if (state) {
          const profit = Number(state.total_realized_profit || 0);
          const cycles = Number(state.cycles_completed || 0);
          totalRealizedProfit += profit;
          totalCyclesCompleted += cycles;

          if (state.position_open && (state.current_quantity > 0 || state.current_step > 0)) {
            openPositions.push({
              name: bot.name || bot.ticker || botId,
              ticker: bot.ticker || 'MOEX',
              step: state.current_step || 0,
              quantity: state.current_quantity || 0,
              averagePrice: state.average_price || 0,
              invested: state.current_invested || 0,
            });
          }
        }
      }

      const sessionLabel = sessionType === 'evening' 
        ? 'Итоги вечерней сессии MOEX (23:50 МСК)' 
        : sessionType === 'main' 
        ? 'Итоги основной сессии MOEX (18:50 МСК)' 
        : 'Сводка по портфелю роботов (по запросу)';

      // Build structured message
      const profitSign = totalRealizedProfit >= 0 ? '+' : '';
      const profitFormatted = `${profitSign}${totalRealizedProfit.toFixed(2)} ₽`;

      let positionsText = '';
      if (openPositions.length === 0) {
        positionsText = '• <i>Все позиции закрыты в профит, роботы ожидают новых точек входа.</i>';
      } else {
        positionsText = openPositions.map((pos) => {
          return `• <b>${pos.ticker}</b> (${pos.name}): Шаг #${pos.step}, в позиции ${pos.quantity} шт. (${pos.invested.toFixed(0)} ₽), средняя: ${pos.averagePrice.toFixed(2)} ₽`;
        }).join('\n');
      }

      const message = 
        `📊 <b>${sessionLabel}</b>\n\n` +
        `• <b>Роботы в работе:</b> ${activeBotsCount} из ${userBots.length}\n` +
        `• <b>Зафиксированная прибыль:</b> ${profitFormatted}\n` +
        `• <b>Завершено циклов:</b> ${totalCyclesCompleted}\n\n` +
        `📦 <b>Открытые позиции сетки:</b>\n${positionsText}`;

      await notificationDispatcher.emitEvent({
        botId: userBots[0]?.id || 'digest',
        userId: user.id,
        botName: 'BOTIK Portfolio Digest',
        ticker: 'MOEX',
        category: 'daily_digest',
        severity: 'info',
        title: `📊 ${sessionLabel}`,
        message: message,
        details: {
          sessionType,
          activeBots: activeBotsCount,
          totalBots: userBots.length,
          realizedProfitRub: totalRealizedProfit,
          cyclesCompleted: totalCyclesCompleted,
          openPositionsCount: openPositions.length,
          date: dateStr,
        }
      });

      return true;
    } catch (err: any) {
      console.error(`[DailyDigestService] Error generating digest for user ${userId}:`, err);
      return false;
    }
  }
}

export const dailyDigestService = new DailyDigestService();
