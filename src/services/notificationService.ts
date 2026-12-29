import { authService } from './authService';
import { UserNotificationPreferences, NotificationHistoryItem } from '../server/notifications/eventTypes';

export interface NotificationSettingsResponse {
  settings: UserNotificationPreferences;
  hasTelegram: boolean;
  telegramUsername: string | null;
  botInfo: {
    isConfigured: boolean;
    botUsername: string;
    isPolling?: boolean;
    mode?: 'long_polling' | 'webhook';
    apiHost?: string;
    lastUpdateId?: number;
  };
}

class NotificationService {
  private getHeaders(): HeadersInit {
    const token = authService.getSessionToken();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
      headers['x-session-token'] = token;
    }
    return headers;
  }

  public async getSettings(): Promise<NotificationSettingsResponse> {
    const res = await fetch('/api/notifications/settings', {
      headers: this.getHeaders(),
    });
    const data = await res.json();
    if (!data.success) {
      throw new Error(data.error || 'Ошибка загрузки настроек уведомлений');
    }
    return data.data;
  }

  public async updateSettings(settings: Partial<UserNotificationPreferences>): Promise<UserNotificationPreferences> {
    const res = await fetch('/api/notifications/settings', {
      method: 'POST',
      headers: this.getHeaders(),
      body: JSON.stringify(settings),
    });
    const data = await res.json();
    if (!data.success) {
      throw new Error(data.error || 'Ошибка сохранения настроек');
    }
    return data.settings;
  }

  public async generateTelegramBindToken(): Promise<{ token: string; deepLink: string; tgLink?: string; command?: string; expiresAt: number }> {
    const res = await fetch('/api/notifications/telegram/bind-token', {
      method: 'POST',
      headers: this.getHeaders(),
    });
    const data = await res.json();
    if (!data.success) {
      throw new Error(data.error || 'Ошибка генерации ссылки для Telegram');
    }
    return { 
      token: data.token, 
      deepLink: data.deepLink, 
      tgLink: data.tgLink,
      command: data.command || `/start bind_${data.token}`,
      expiresAt: data.expiresAt 
    };
  }

  public async unbindTelegram(): Promise<void> {
    const res = await fetch('/api/notifications/telegram/unbind', {
      method: 'POST',
      headers: this.getHeaders(),
    });
    const data = await res.json();
    if (!data.success) {
      throw new Error(data.error || 'Ошибка отвязки Telegram');
    }
  }

  public async startTelegramPolling(): Promise<{ success: boolean; message: string; info: any }> {
    const res = await fetch('/api/notifications/telegram/start-polling', {
      method: 'POST',
      headers: this.getHeaders(),
    });
    const data = await res.json();
    if (!data.success) {
      throw new Error(data.error || 'Ошибка запуска Long Polling');
    }
    return data;
  }

  public async deleteTelegramWebhook(dropPending = false): Promise<{ success: boolean; message: string }> {
    const res = await fetch('/api/notifications/telegram/delete-webhook', {
      method: 'POST',
      headers: this.getHeaders(),
      body: JSON.stringify({ dropPending }),
    });
    const data = await res.json();
    if (!data.success) {
      throw new Error(data.error || 'Ошибка удаления вебхука');
    }
    return data;
  }

  public async mockBindTelegram(username = '@demo_trader'): Promise<{ username: string }> {
    const res = await fetch('/api/notifications/telegram/mock-bind', {
      method: 'POST',
      headers: this.getHeaders(),
      body: JSON.stringify({ username }),
    });
    const data = await res.json();
    if (!data.success) {
      throw new Error(data.error || 'Ошибка тестовой привязки Telegram');
    }
    return { username: data.username };
  }

  public async sendTest(channel: 'telegram' | 'email' | 'in_app'): Promise<{ success: boolean; message: string }> {
    const res = await fetch('/api/notifications/test', {
      method: 'POST',
      headers: this.getHeaders(),
      body: JSON.stringify({ channel }),
    });
    const data = await res.json();
    if (!data.success) {
      throw new Error(data.error || 'Ошибка отправки тестового уведомления');
    }
    return { success: true, message: data.message };
  }

  public async getHistory(limit = 50): Promise<{ notifications: NotificationHistoryItem[]; unreadCount: number }> {
    const res = await fetch(`/api/notifications/history?limit=${limit}`, {
      headers: this.getHeaders(),
    });
    const data = await res.json();
    if (!data.success) {
      throw new Error(data.error || 'Ошибка загрузки истории уведомлений');
    }
    return data.data;
  }

  public async markAsRead(ids?: string[]): Promise<number> {
    const res = await fetch('/api/notifications/read', {
      method: 'POST',
      headers: this.getHeaders(),
      body: JSON.stringify({ ids }),
    });
    const data = await res.json();
    if (!data.success) {
      throw new Error(data.error || 'Ошибка отметки уведомлений');
    }
    return data.unreadCount;
  }

  /**
   * Subscribes to live SSE notification stream
   */
  public subscribeToStream(
    onNotification: (notification: NotificationHistoryItem) => void,
    onConnected?: () => void
  ): () => void {
    // Security: Never pass session tokens in URL query strings (prevents leakage into access logs/history).
    // HttpOnly botik_session cookie is sent automatically on same-origin EventSource requests.
    const eventSource = new EventSource('/api/notifications/stream', { withCredentials: true });

    eventSource.onmessage = (event) => {
      try {
        if (!event.data || event.data.trim() === ': keepalive') return;
        const parsed = JSON.parse(event.data);
        if (parsed.type === 'connected') {
          onConnected?.();
        } else if (parsed.type === 'notification' && parsed.notification) {
          onNotification(parsed.notification);
        }
      } catch (_) {}
    };

    eventSource.onerror = () => {
      // EventSource auto-reconnects
    };

    return () => {
      eventSource.close();
    };
  }

  public async triggerDailyDigest(): Promise<{ success: boolean; message: string }> {
    const res = await fetch('/api/notifications/daily-digest/trigger', {
      method: 'POST',
      headers: this.getHeaders(),
    });
    const data = await res.json();
    if (!data.success) {
      throw new Error(data.error || data.message || 'Ошибка генерации суточного дайджеста');
    }
    return data;
  }
}

export const notificationService = new NotificationService();
