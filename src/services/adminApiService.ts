/**
 * Service for interacting with Admin Control Panel API (/cp)
 */
import { PromoBannersConfig } from '../types/banner';
import { bannerApiService } from './bannerApiService';

export interface AdminOverviewData {
  users: {
    total: number;
    traders: number;
    plus: number;
    pro: number;
    admins: number;
    withBcsToken: number;
  };
  bots: {
    totalConfigured: number;
    activeProcesses: number;
    totalCpuPercent?: number;
    totalRamMb?: number;
  };
  system: {
    osType: string;
    platform: string;
    release: string;
    cpuCount: number;
    loadAvg: number[];
    totalMemMb: number;
    usedMemMb: number;
    freeMemMb: number;
    processRssMb: number;
    processHeapMb: number;
    uptimeSeconds: number;
    nodeVersion: string;
  };
  storage: {
    botDataMb: string;
    logsMb: string;
    stateMb: string;
  };
  timestamp: string;
}

export interface AdminFleetItem {
  botId: string;
  userId: string;
  userEmail: string;
  userName: string;
  name: string;
  ticker: string;
  E: number;
  P: number;
  Z: number;
  C: number;
  orderType: string;
  botType?: 'antigeil' | 'multik' | 'futures';
  classCode?: string;
  maxContracts?: number;
  tradeMode?: 'long' | 'short' | 'both';
  timeframe?: string;
  strategies?: string[];
  maxPositionPercent?: number;
  dailyLossLimit?: number;
  isRunning: boolean;
  pid: number | null;
  uptimeSeconds: number;
  startedAt: string | null;
  lastLog: string;
  cpuPercent?: number | null;
  memoryRssMb?: number | null;
  state?: any;
}

export interface AdminUserItem {
  id: string;
  email: string;
  name: string;
  role: 'trader' | 'plus' | 'pro' | 'admin';
  createdAt: string;
  demoBalance: number;
  bcsConnected: boolean;
  botsCount: number;
  hasToken: boolean;
  totalPnlRub?: number;
  realizedPnlRub?: number;
  unrealizedPnlRub?: number;
  planExpiresAt?: string | null;
  planStartedAt?: string | null;
  subscriptionStatus?: string;
}

export interface BroadcastCampaignItem {
  id: string;
  createdAt: string;
  audience: string;
  subject: string;
  messageText: string;
  actionUrl: string | null;
  totalRecipients: number;
  sentCount: number;
  failedCount: number;
  simulated: boolean;
  isTest: boolean;
  testRecipient: string | null;
}

export interface SendBroadcastParams {
  audience: 'all' | 'pro' | 'plus' | 'trader' | 'active_bots' | 'custom';
  customEmails?: string[];
  subject: string;
  messageText: string;
  actionUrl?: string;
  actionText?: string;
  testRecipient?: string;
}

export interface SendBroadcastResponse {
  campaign: BroadcastCampaignItem;
  recipientsCount: number;
  sentCount: number;
  failedCount: number;
  results: Array<{ email: string; success: boolean; simulated?: boolean; error?: string }>;
}

export interface AnalyticsTimelinePoint {
  date: string;
  dayLabel: string;
  uniques: number;
  pageviews: number;
}

export interface AnalyticsHourlyPoint {
  hour: number;
  hourLabel: string;
  views: number;
}

export interface AnalyticsRecentVisit {
  id: string;
  timestamp: string;
  path: string;
  device: 'desktop' | 'mobile' | 'tablet' | 'bot';
  browser: string;
  os: string;
  referrer: string;
  isUnique: boolean;
}

export interface AdminAnalyticsData {
  today: {
    pageviews: number;
    uniques: number;
    uniquesChangePct: number;
    pageviewsChangePct: number;
  };
  yesterday: {
    pageviews: number;
    uniques: number;
  };
  period7d: {
    pageviews: number;
    uniques: number;
  };
  period30d: {
    pageviews: number;
    uniques: number;
  };
  timeline: AnalyticsTimelinePoint[];
  hourlyToday: AnalyticsHourlyPoint[];
  devices: {
    desktop: number;
    mobile: number;
    tablet: number;
    total: number;
    desktopPct: number;
    mobilePct: number;
    tabletPct: number;
  };
  topBrowsers: Array<{ name: string; count: number; pct: number }>;
  topPaths: Array<{ path: string; label: string; views: number; pct: number }>;
  topReferrers: Array<{ source: string; visits: number; pct: number }>;
  recentVisits: AnalyticsRecentVisit[];
  lastUpdated: string;
}

class AdminApiService {
  private baseUrl = '/api/admin';

  private getHeaders(adminUserId: string): HeadersInit {
    let sessionToken = '';
    try {
      const raw = localStorage.getItem('botik_current_session_user') || sessionStorage.getItem('botik_current_session_user');
      if (raw) {
        const u = JSON.parse(raw);
        if (u && u.sessionToken) sessionToken = u.sessionToken;
      }
    } catch (_) {}

    return {
      'Content-Type': 'application/json',
      'x-user-id': adminUserId,
      ...(sessionToken ? {
        'Authorization': `Bearer ${sessionToken}`,
        'x-session-token': sessionToken
      } : {})
    };
  }

  private async requestJson(url: string, options: RequestInit, fallbackError: string, retries = 2): Promise<any> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch(url, options);
        const text = await res.text();
        const trimmed = text.trim();

        if (!trimmed || trimmed.startsWith('<')) {
          // Transient HTML response from reverse proxy / server reload (e.g. 502/503/504 or SPA HTML)
          if (attempt < retries) {
            await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
            continue;
          }
          throw new Error(
            res.status >= 500
              ? `Сервер временно обновляется (код ${res.status}). Пожалуйста, подождите пару секунд.`
              : fallbackError
          );
        }

        let data: any;
        try {
          data = JSON.parse(trimmed);
        } catch {
          if (attempt < retries) {
            await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
            continue;
          }
          throw new Error(fallbackError);
        }

        if (!data || !data.success) {
          throw new Error((data && data.error) || fallbackError);
        }

        return data;
      } catch (err: any) {
        lastError = err instanceof Error ? err : new Error(String(err || fallbackError));
        const isNetworkError =
          err?.name === 'TypeError' ||
          String(err?.message || '').includes('Failed to fetch') ||
          String(err?.message || '').includes('NetworkError');
        if (isNetworkError && attempt < retries) {
          await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
          continue;
        }
        break;
      }
    }

    throw lastError || new Error(fallbackError);
  }

  public async getOverview(adminUserId: string): Promise<AdminOverviewData> {
    const data = await this.requestJson(
      `${this.baseUrl}/overview`,
      {
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
      },
      'Не удалось загрузить сводку администратора'
    );
    return data.data;
  }

  public async getFleet(adminUserId: string): Promise<AdminFleetItem[]> {
    const data = await this.requestJson(
      `${this.baseUrl}/fleet`,
      {
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
      },
      'Не удалось загрузить пул роботов'
    );
    return data.data;
  }

  public async stopBot(adminUserId: string, botId: string): Promise<{ success: boolean; message: string }> {
    return this.requestJson(
      `${this.baseUrl}/fleet/${botId}/stop`,
      {
        method: 'POST',
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
      },
      'Ошибка остановки процесса',
      0
    );
  }

  public async startBot(adminUserId: string, botId: string): Promise<{ success: boolean; message: string }> {
    return this.requestJson(
      `${this.baseUrl}/fleet/${botId}/start`,
      {
        method: 'POST',
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
      },
      'Ошибка запуска процесса',
      0
    );
  }

  public async emergencyStopAll(adminUserId: string): Promise<{ success: boolean; message: string; stoppedCount: number }> {
    return this.requestJson(
      `${this.baseUrl}/fleet/emergency-stop`,
      {
        method: 'POST',
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
      },
      'Ошибка аварийной остановки процессов',
      0
    );
  }

  public async cleanGhostBots(adminUserId: string): Promise<{ deletedCount: number; message: string }> {
    return this.requestJson(
      `${this.baseUrl}/fleet/clean-ghosts`,
      {
        method: 'POST',
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
      },
      'Ошибка очистки неактивных ботов',
      0
    );
  }

  public async getUsers(adminUserId: string): Promise<AdminUserItem[]> {
    const data = await this.requestJson(
      `${this.baseUrl}/users`,
      {
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
      },
      'Не удалось загрузить список пользователей'
    );
    return data.data;
  }

  public async updateUserRole(adminUserId: string, targetUserId: string, role: 'trader' | 'plus' | 'pro' | 'admin', durationDays?: number): Promise<AdminUserItem> {
    const data = await this.requestJson(
      `${this.baseUrl}/users/${targetUserId}/role`,
      {
        method: 'POST',
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
        body: JSON.stringify({ role, durationDays }),
      },
      'Не удалось изменить роль пользователя',
      0
    );
    return data.user;
  }

  public async extendSubscription(
    adminUserId: string,
    targetUserId: string,
    days: number = 30,
    role?: 'plus' | 'pro'
  ): Promise<{ success: boolean; user: AdminUserItem; message: string }> {
    return this.requestJson(
      `${this.baseUrl}/users/${targetUserId}/subscription`,
      {
        method: 'POST',
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
        body: JSON.stringify({ days, role }),
      },
      'Не удалось продлить подписку',
      0
    );
  }

  public async updateUserBalance(adminUserId: string, targetUserId: string, balance: number): Promise<AdminUserItem> {
    const data = await this.requestJson(
      `${this.baseUrl}/users/${targetUserId}/balance`,
      {
        method: 'POST',
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
        body: JSON.stringify({ balance }),
      },
      'Не удалось обновить баланс пользователя',
      0
    );
    return data.user;
  }

  public async deleteUser(adminUserId: string, targetUserId: string): Promise<void> {
    await this.requestJson(
      `${this.baseUrl}/users/${targetUserId}`,
      {
        method: 'DELETE',
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
      },
      'Не удалось удалить пользователя',
      0
    );
  }

  public async getLogs(adminUserId: string, botId?: string, limit = 100): Promise<any[]> {
    const url = botId 
      ? `${this.baseUrl}/logs?botId=${encodeURIComponent(botId)}&limit=${limit}`
      : `${this.baseUrl}/logs?limit=${limit}`;
    const data = await this.requestJson(
      url,
      {
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
      },
      'Не удалось загрузить системные логи'
    );
    return data.data;
  }

  public async downloadFullLogs(adminUserId: string, botId: string, ticker?: string): Promise<void> {
    const url = `${this.baseUrl}/logs/download?botId=${encodeURIComponent(botId)}`;
    const res = await fetch(url, {
      headers: this.getHeaders(adminUserId),
      credentials: 'include',
    });
    if (!res.ok) {
      throw new Error('Не удалось скачать файл логов');
    }
    const blob = await res.blob();
    const downloadUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = downloadUrl;
    const namePrefix = ticker ? `${ticker.toLowerCase()}_${botId}` : `bot_${botId}`;
    link.download = `${namePrefix}_full.log`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(downloadUrl);
  }

  public async getBroadcastHistory(adminUserId: string): Promise<BroadcastCampaignItem[]> {
    const data = await this.requestJson(
      `${this.baseUrl}/broadcast/history`,
      {
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
      },
      'Не удалось загрузить историю рассылок'
    );
    return data.data || [];
  }

  public async sendBroadcast(adminUserId: string, params: SendBroadcastParams): Promise<SendBroadcastResponse> {
    const data = await this.requestJson(
      `${this.baseUrl}/broadcast/send`,
      {
        method: 'POST',
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
        body: JSON.stringify(params),
      },
      'Ошибка отправки рассылки',
      0
    );
    return data.data;
  }

  public async getAnalytics(adminUserId: string, range: '7d' | '14d' | '30d' = '14d'): Promise<AdminAnalyticsData> {
    const data = await this.requestJson(
      `${this.baseUrl}/analytics?range=${range}`,
      {
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
      },
      'Не удалось получить данные аналитики'
    );
    return data.data;
  }

  public async resetAnalytics(adminUserId: string): Promise<AdminAnalyticsData> {
    const data = await this.requestJson(
      `${this.baseUrl}/analytics/reset`,
      {
        method: 'POST',
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
      },
      'Не удалось сбросить аналитику',
      0
    );
    return data.data;
  }

  public async trackPageView(path: string = typeof window !== 'undefined' ? window.location.pathname : '/', referrer: string = typeof document !== 'undefined' ? document.referrer : ''): Promise<void> {
    try {
      await fetch('/api/analytics/track', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, referrer }),
      });
    } catch (_) {
      // Non-blocking background analytics beacon
    }
  }

  public async getBanners(adminUserId: string): Promise<PromoBannersConfig> {
    const data = await this.requestJson(
      `${this.baseUrl}/banners`,
      {
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
      },
      'Не удалось загрузить настройки баннеров'
    );
    if (data.data) {
      bannerApiService.setCachedConfig(data.data);
    }
    return data.data;
  }

  public async updateBanners(adminUserId: string, config: Partial<PromoBannersConfig>): Promise<PromoBannersConfig> {
    const data = await this.requestJson(
      `${this.baseUrl}/banners`,
      {
        method: 'PUT',
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
        body: JSON.stringify(config),
      },
      'Не удалось сохранить настройки баннеров',
      0
    );
    if (data.data) {
      bannerApiService.setCachedConfig(data.data);
    }
    return data.data;
  }

  public async resetBanners(adminUserId: string): Promise<PromoBannersConfig> {
    const data = await this.requestJson(
      `${this.baseUrl}/banners/reset`,
      {
        method: 'POST',
        headers: this.getHeaders(adminUserId),
        credentials: 'include',
      },
      'Не удалось сбросить баннеры',
      0
    );
    if (data.data) {
      bannerApiService.setCachedConfig(data.data);
    }
    return data.data;
  }
}

export const adminApiService = new AdminApiService();
