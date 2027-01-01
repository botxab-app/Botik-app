import crypto from 'crypto';
import dns from 'dns';
import https from 'https';
import { userStore } from '../userStore';


interface TelegramQueueItem {
  chatId: string;
  text: string;
  parseMode?: 'HTML' | 'Markdown' | 'MarkdownV2';
  resolve: (res: any) => void;
  reject: (err: any) => void;
  attempts: number;
}

interface BindTokenRecord {
  userId: string;
  expiresAt: number;
}

export class TelegramService {
  private botToken: string;
  private botUsername: string;
  private bindTokens: Map<string, BindTokenRecord> = new Map();
  private sendQueue: TelegramQueueItem[] = [];
  private isProcessingQueue = false;
  private lastSentPerChat: Map<string, number> = new Map();

  // Long Polling state (Решение 1: надёжная замена Webhook)
  private isPollingActive = false;
  private shouldPoll = true;
  private lastUpdateId = 0;
  private pollingTimeoutSeconds = 25;
  private pollingErrorsCount = 0;

  constructor() {
    this.botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
    this.botUsername = (process.env.TELEGRAM_BOT_USERNAME || process.env.TELEGRAM_BOT_NAME || 'BotikAlertsBot').replace('@', '').trim();

    // Auto-start Long Polling if token is configured and webhook mode is not explicitly requested
    if (this.botToken && this.botToken.length > 10 && process.env.TELEGRAM_USE_WEBHOOK !== 'true') {
      setTimeout(() => {
        this.startPolling().catch((e) => {
          console.warn('[TelegramService] Initial Long Polling bootstrap notice:', e?.message || e);
        });
      }, 1500);
    }

    // Periodic cleanup of expired bind tokens (every 10 min)
    const cleanupInterval = setInterval(() => {
      const now = Date.now();
      for (const [token, record] of this.bindTokens.entries()) {
        if (now > record.expiresAt) {
          this.bindTokens.delete(token);
        }
      }
    }, 10 * 60 * 1000);
    if (typeof cleanupInterval.unref === 'function') {
      cleanupInterval.unref();
    }
  }

  public getApiHost(): string {
    const rawHost = (process.env.TELEGRAM_API_HOST || 'api.telegram.org').trim();
    return rawHost.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim() || 'api.telegram.org';
  }

  public isPolling(): boolean {
    return this.isPollingActive;
  }

  public getBotInfo() {
    return {
      isConfigured: Boolean(this.botToken && this.botToken.length > 10),
      botUsername: this.botUsername,
      isPolling: this.isPollingActive,
      mode: this.isPollingActive ? 'long_polling' : (process.env.TELEGRAM_USE_WEBHOOK === 'true' ? 'webhook' : 'long_polling'),
      apiHost: this.getApiHost(),
      lastUpdateId: this.lastUpdateId
    };
  }

  /**
   * Generates a 24-hour cryptographic token for Deep Link binding
   */
  public generateBindToken(userId: string): { token: string; deepLink: string; tgLink: string; command: string; expiresAt: number } {
    const rawToken = crypto.randomBytes(16).toString('hex');
    const expiresAt = Date.now() + 24 * 60 * 60 * 1000; // 24 hours (prevents premature expiration)
    this.bindTokens.set(rawToken, { userId, expiresAt });

    const deepLink = `https://t.me/${this.botUsername}?start=bind_${rawToken}`;
    const tgLink = `tg://resolve?domain=${this.botUsername}&start=bind_${rawToken}`;
    const command = `/start bind_${rawToken}`;
    return { token: rawToken, deepLink, tgLink, command, expiresAt };
  }

  /**
   * Validates and binds a Telegram Chat ID to a user via the bind token
   */
  public bindChatWithToken(bindToken: string, chatId: string, username?: string): { success: boolean; userId?: string; error?: string } {
    const cleanToken = bindToken.replace(/^bind_/, '').trim();
    const record = this.bindTokens.get(cleanToken);

    if (!record) {
      return { success: false, error: 'Срок действия ссылки истек или токен недействителен. Пожалуйста, сгенерируйте новую ссылку в личном кабинете.' };
    }

    if (Date.now() > record.expiresAt) {
      this.bindTokens.delete(cleanToken);
      return { success: false, error: 'Срок действия ссылки истек. Запросите новую привязку в кабинете.' };
    }

    const { userId } = record;
    this.bindTokens.delete(cleanToken);

    const bindOk = userStore.bindTelegramToUser(userId, chatId, username);
    if (!bindOk) {
      return { success: false, error: 'Не удалось привязать аккаунт в базе данных' };
    }

    return { success: true, userId };
  }

  /**
   * Processes incoming Telegram webhook updates (e.g. /start bind_<token>)
   */
  public async handleWebhookUpdate(update: any): Promise<{ handled: boolean; reply?: string }> {
    if (!update || !update.message) return { handled: false };
    const msg = update.message;
    const text = (msg.text || '').trim();
    const chatId = String(msg.chat?.id || '');
    const username = msg.from?.username ? `@${msg.from.username}` : (msg.from?.first_name || '');

    if (!chatId || !text) return { handled: false };

    const escHtml = (value: unknown): string =>
      String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

    // Check for bind token in any format:
    // 1) /start bind_<token>
    // 2) Multiline: /start\nbind_<token>
    // 3) Full pasted URL: https://t.me/...start=bind_<token>
    // 4) Just bind_<token>
    const bindMatch = text.match(/bind_([a-f0-9]{16,64})/i) || text.match(/\/start\s+([a-f0-9]{32})/i);
    if (bindMatch) {
      const token = bindMatch[1].trim();
      const res = this.bindChatWithToken(token, chatId, username);

      if (res.success) {
        const welcome = `🎉 <b>BOTIK Platform: Telegram успешно подключен!</b>\n\n` +
          `Здравствуйте, <b>${escHtml(username || 'Трейдер')}</b>!\n` +
          `Ваш Telegram-аккаунт успешно привязан к личному кабинету.\n\n` +
          `✅ <b>Вы будете оперативно получать:</b>\n` +
          `• 🎯 Исполнение тейк-профитов и закрытие торговых циклов\n` +
          `• 📈 Открытие позиций и шаги усреднения сетки\n` +
          `• ⚠️ Предупреждения супервизора и системные события\n` +
          `• 📊 Ежедневный дайджест доходности\n\n` +
          `<i>Настроить фильтры категорий можно в любой момент в личном кабинете на botik.online в разделе «Уведомления».</i>`;
        await this.sendMessage(chatId, welcome, 'HTML');
        return { handled: true, reply: 'Bound successfully' };
      } else {
        // If single-use token was already consumed or expired, check if user is ALREADY bound to this chatId
        const existingUser = userStore.findUserByTelegramChatId(chatId);
        if (existingUser) {
          const alreadyBoundMsg = `🎉 <b>BOTIK Platform: Telegram уже подключен!</b>\n\n` +
            `Здравствуйте, <b>${escHtml(username || existingUser.name || 'Трейдер')}</b>!\n` +
            `Ваш Telegram-аккаунт уже успешно привязан к личному кабинету (<b>${escHtml(existingUser.email)}</b>).\n\n` +
            `✅ <b>Оповещения активны и готовы к работе:</b>\n` +
            `• 🎯 Исполнение тейк-профитов и закрытие торговых циклов\n` +
            `• 📈 Открытие позиций и шаги сетки\n` +
            `• ⚠️ Предупреждения супервизора и системные события\n` +
            `• 📊 Ежедневный дайджест доходности\n\n` +
            `<i>Настроить фильтры категорий можно в любой момент в личном кабинете на botik.online в разделе «Уведомления».</i>`;
          await this.sendMessage(chatId, alreadyBoundMsg, 'HTML');
          return { handled: true, reply: 'Already bound' };
        }

        const failMsg = `⚠️ <b>Ошибка привязки аккаунта:</b>\n${escHtml(res.error || 'Токен не найден')}\n\nПожалуйста, перейдите в профиль на платформе и нажмите «Подключить Telegram» повторно.`;
        await this.sendMessage(chatId, failMsg, 'HTML');
        return { handled: true, reply: res.error };
      }
    }

    if (text === '/start' || text === '/help') {
      // Check if user is already bound first
      const existingUser = userStore.findUserByTelegramChatId(chatId);
      if (existingUser) {
        const alreadyBoundMsg = `🎉 <b>BOTIK Platform: Telegram подключен!</b>\n\n` +
          `Здравствуйте, <b>${escHtml(username || existingUser.name || 'Трейдер')}</b>!\n` +
          `Ваш аккаунт привязан к <b>${escHtml(existingUser.email)}</b>. Оповещения активны.`;
        await this.sendMessage(chatId, alreadyBoundMsg, 'HTML');
        return { handled: true, reply: 'Already bound' };
      }

      const info = `🤖 <b>Бот уведомлений BOTIK Platform</b>\n\n` +
        `Этот бот предназначен для отправки мгновенных торговых и системных оповещений по вашим роботам на MOEX.\n\n` +
        `Чтобы привязать бота к вашему аккаунту:\n` +
        `1. Войдите в личный кабинет на платформе <b>botik.online</b>\n` +
        `2. Откройте «Личный кабинет» → «Уведомления»\n` +
        `3. Нажмите кнопку <b>«Подключить Telegram»</b>`;
      await this.sendMessage(chatId, info, 'HTML');
      return { handled: true, reply: 'Help sent' };
    }

    if (text === '/status') {
      const user = userStore.findUserByTelegramChatId(chatId);
      if (user) {
        const statusMsg = `✅ <b>Статус подключения:</b> Активен\n` +
          `👤 <b>Пользователь:</b> ${escHtml(user.name)} (${escHtml(user.email)})\n` +
          `🤖 <b>Ботов на аккаунте:</b> ${Array.isArray(user.bots) ? user.bots.length : 0}\n` +
          `🔔 <b>Уведомления:</b> Включены в настройках профиля.`;
        await this.sendMessage(chatId, statusMsg, 'HTML');
      } else {
        await this.sendMessage(chatId, `⚠️ Ваш Telegram-аккаунт еще не привязан к учетной записи BOTIK. Воспользуйтесь кнопкой подключения в личном кабинете.`, 'HTML');
      }
      return { handled: true, reply: 'Status checked' };
    }

    return { handled: false };
  }

  /**
   * Enqueues a message with rate limiting and retry logic
   */
  public sendMessage(chatId: string, text: string, parseMode: 'HTML' | 'Markdown' | 'MarkdownV2' = 'HTML'): Promise<boolean> {
    return new Promise((resolve, reject) => {
      this.sendQueue.push({
        chatId,
        text,
        parseMode,
        resolve,
        reject,
        attempts: 0
      });
      this.processQueue();
    });
  }

  /**
   * Sends a 6-digit 2FA OTP code to the user's bound Telegram chat
   */
  public async sendTwoFactorCode(
    chatId: string,
    code: string,
    purpose: 'login' | 'setup' | 'broker_token' | 'disable_2fa' | 'regenerate_recovery'
  ): Promise<{ delivered: boolean; simulated: boolean }> {
    const cleanChatId = String(chatId || '').trim();
    if (!cleanChatId) {
      return { delivered: false, simulated: true };
    }
    const labels: Record<typeof purpose, string> = {
      login: 'Вход в личный кабинет BOTIK',
      setup: 'Подключение 2FA (Telegram OTP)',
      broker_token: 'Изменение API-ключа брокера',
      disable_2fa: 'Отключение 2FA',
      regenerate_recovery: 'Обновление резервных кодов 2FA',
    };
    const title = labels[purpose] || labels.login;
    const msg =
      `🔐 <b>Двухфакторная защита BOTIK (2FA)</b>\n\n` +
      `Операция: <b>${title}</b>\n` +
      `Код подтверждения: <code>${code}</code>\n\n` +
      `⏱ Действителен 5 минут. Никому не сообщайте этот код.`;

    if (!this.botToken || this.botToken.length <= 10 || cleanChatId.startsWith('mock_')) {
      return { delivered: false, simulated: true };
    }

    const delivered = await this.sendMessage(cleanChatId, msg, 'HTML');
    return { delivered, simulated: !delivered };
  }

  /**
   * Leaky-bucket queue processor complying with Telegram Bot API limits
   * (30 msgs/sec global, 1 msg/sec per specific chat)
   */
  private async processQueue() {
    if (this.isProcessingQueue) return;
    this.isProcessingQueue = true;

    while (this.sendQueue.length > 0) {
      const item = this.sendQueue.shift();
      if (!item) break;

      // Rate limit per chat: minimum 1000ms between messages to the same user
      const lastSent = this.lastSentPerChat.get(item.chatId) || 0;
      const now = Date.now();
      const elapsed = now - lastSent;
      if (elapsed < 1000) {
        await new Promise((r) => setTimeout(r, 1000 - elapsed));
      }

      try {
        await this.executeTelegramApiCall(item.chatId, item.text, item.parseMode);
        this.lastSentPerChat.set(item.chatId, Date.now());
        item.resolve(true);
      } catch (err: any) {
        console.warn(`[TelegramService] Error sending to chat ${item.chatId}:`, err?.message || err);
        const errMsg = String(err?.message || '');
        const isPermanentError = errMsg.includes('bot was blocked by the user') || 
                                errMsg.includes('chat not found') || 
                                errMsg.includes('user is deactivated');

        // Retry only transient network errors, don't clog queue on blocked bots
        if (!isPermanentError && item.attempts < 2) {
          item.attempts += 1;
          this.sendQueue.push(item);
          await new Promise((r) => setTimeout(r, 1000));
        } else {
          item.resolve(false);
        }
      }

      // Small delay between all messages (35ms ~ max 28 msgs/sec global)
      await new Promise((r) => setTimeout(r, 40));
    }

    this.isProcessingQueue = false;
  }

  /**
   * Generic HTTPS caller for Telegram Bot API supporting Cloudflare proxy host
   */
  public callApi<T = any>(endpoint: string, payload: any = {}, timeoutMs = 15000): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!this.botToken || this.botToken.length < 10) {
        if (endpoint === 'sendMessage') {
          console.log(`[TelegramService SIMULATION] Message to chatId ${payload?.chat_id}:\n${payload?.text}`);
          return resolve({ simulated: true } as any);
        }
        return resolve([] as any);
      }

      const postData = JSON.stringify(payload);
      const apiHost = this.getApiHost();
      const options: https.RequestOptions = {
        hostname: apiHost,
        port: 443,
        path: `/bot${this.botToken}/${endpoint}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData),
        },
        timeout: timeoutMs,
      };

      const req = https.request(options, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            if (parsed.ok) {
              resolve(parsed.result);
            } else {
              reject(new Error(parsed.description || `Telegram API error (${endpoint}): HTTP ${res.statusCode}`));
            }
          } catch (_) {
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
              resolve(body as any);
            } else {
              reject(new Error(`Telegram API HTTP ${res.statusCode} (${endpoint}): ${body.substring(0, 200)}`));
            }
          }
        });
      });

      req.on('error', (err) => reject(err));
      req.on('timeout', () => {
        req.destroy();
        reject(new Error(`Telegram API request timeout (${endpoint}, ${timeoutMs}ms)`));
      });

      req.write(postData);
      req.end();
    });
  }

  /**
   * Deletes active webhook to allow Long Polling (getUpdates).
   * Telegram strictly returns 409 Conflict if getUpdates is called while a webhook is registered.
   */
  public async deleteWebhook(dropPendingUpdates = false): Promise<boolean> {
    if (!this.botToken || this.botToken.length < 10) return false;
    try {
      console.log(`[TelegramService] Deleting webhook to enable Long Polling (dropPendingUpdates: ${dropPendingUpdates})...`);
      const res = await this.callApi('deleteWebhook', { drop_pending_updates: dropPendingUpdates }, 10000);
      console.log('[TelegramService] deleteWebhook response:', res);
      return Boolean(res);
    } catch (err: any) {
      console.warn('[TelegramService] Notice during deleteWebhook:', err?.message || err);
      return false;
    }
  }

  /**
   * Starts Long Polling (getUpdates) in background.
   * Completely bypasses inbound NAT / firewall / RKN inbound blocks.
   */
  public async startPolling(): Promise<void> {
    if (!this.botToken || this.botToken.length < 10) {
      console.log('[TelegramService] Telegram Bot Token not set, skipping Long Polling start.');
      return;
    }
    if (this.isPollingActive) {
      return;
    }

    this.shouldPoll = true;
    this.isPollingActive = true;
    console.log(`[TelegramService] 🚀 Starting Long Polling (getUpdates) via host: ${this.getApiHost()}...`);

    // 1. Delete existing webhook so Telegram unblocks getUpdates
    await this.deleteWebhook(false);

    // 2. Launch non-blocking background loop
    this.pollLoop().catch((err) => {
      console.error('[TelegramService] Long Polling loop crashed:', err);
      this.isPollingActive = false;
    });
  }

  /**
   * Stops Long Polling cleanly
   */
  public stopPolling(): void {
    console.log('[TelegramService] Stopping Long Polling...');
    this.shouldPoll = false;
    this.isPollingActive = false;
  }

  /**
   * Core Long Polling loop using Telegram getUpdates
   */
  private async pollLoop(): Promise<void> {
    while (this.shouldPoll) {
      try {
        const payload: any = {
          offset: this.lastUpdateId > 0 ? this.lastUpdateId + 1 : 0,
          limit: 50,
          timeout: this.pollingTimeoutSeconds,
          allowed_updates: ['message']
        };

        const timeoutMs = (this.pollingTimeoutSeconds + 10) * 1000;
        const updates = await this.callApi<any[]>('getUpdates', payload, timeoutMs);

        this.pollingErrorsCount = 0;

        if (Array.isArray(updates) && updates.length > 0) {
          console.log(`[TelegramService] 📥 Received ${updates.length} update(s) via Long Polling.`);
          for (const update of updates) {
            if (update && typeof update.update_id === 'number') {
              if (update.update_id > this.lastUpdateId) {
                this.lastUpdateId = update.update_id;
              }
              try {
                await this.handleWebhookUpdate(update);
              } catch (upErr: any) {
                console.warn(`[TelegramService] Error handling update ${update.update_id}:`, upErr?.message || upErr);
              }
            }
          }
        }
      } catch (err: any) {
        if (!this.shouldPoll) break;

        const errMsg = String(err?.message || err);
        this.pollingErrorsCount++;

        // 409 Conflict: webhook is still active or re-registered
        if (errMsg.includes('409') || errMsg.includes('webhook is active')) {
          console.warn('[TelegramService] ⚠️ 409 Webhook Conflict: Deleting webhook again...');
          await this.deleteWebhook(false);
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }

        // Standard timeout when no user sent a message during the long-poll window
        const isIdleTimeout = errMsg.includes('timeout') || errMsg.includes('ETIMEDOUT');
        if (isIdleTimeout) {
          continue;
        }

        const backoffMs = Math.min(15000, 1000 * Math.pow(1.5, Math.min(this.pollingErrorsCount, 5)));
        console.warn(`[TelegramService] Long Polling network pause (${errMsg}). Resuming in ${(backoffMs / 1000).toFixed(1)}s...`);
        await new Promise((r) => setTimeout(r, backoffMs));
      }
    }
    this.isPollingActive = false;
  }

  /**
   * Low-level HTTPS call to Telegram Bot API
   */
  private executeTelegramApiCall(chatId: string, text: string, parseMode: 'HTML' | 'Markdown' | 'MarkdownV2' = 'HTML'): Promise<any> {
    return this.callApi('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: parseMode,
      disable_web_page_preview: true
    }, 8000);
  }

  /**
   * Sends an interactive test message to the specified chat
   */
  public async sendTestAlert(chatId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const msg = `🔔 <b>Тестовое уведомление BOTIK Platform</b>\n\n` +
        `• <b>Статус системы:</b> В норме ✅\n` +
        `• <b>Шлюз Telegram:</b> Активен и настроен\n` +
        `• <b>Время проверки:</b> ${new Date().toLocaleTimeString('ru-RU')} UTC\n\n` +
        `<i>Все настройки привязки функционируют корректно. Вы будете получать торговые сигналы согласно выбранным фильтрам.</i>`;
      const ok = await this.sendMessage(chatId, msg, 'HTML');
      return { 
        success: ok,
        error: ok ? undefined : 'Не удалось доставить тестовое сообщение (таймаут ответа Telegram Bot API)'
      };
    } catch (err: any) {
      return { success: false, error: err?.message || String(err) };
    }
  }
}

export const telegramService = new TelegramService();
