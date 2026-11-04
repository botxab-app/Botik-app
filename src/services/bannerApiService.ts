import { PromoBannersConfig } from '../types/banner';

const CACHE_KEY = 'botik_promo_banners_cache_v1';
const DISMISSED_KEY = 'botik_dismissed_banners_v1';

export const DEFAULT_CLIENT_BANNERS_CONFIG: PromoBannersConfig = {
  carouselEnabled: true,
  autoplaySeconds: 6,
  updatedAt: '2026-11-04T00:00:00.000Z',
  banners: [
    {
      id: 'banner-1',
      titleLine1: 'Присоединяйтесь к команде BOTIK в битве за',
      titleLine2: 'призовой фонд 500 000 ₽ и бонусы PRO',
      badgeText: '',
      buttonText: 'Подробнее',
      showButton: true,
      actionType: 'internal',
      actionUrl: 'https://t.me/botik_support',
      internalTarget: 'bonuses',
      colorTheme: 'purple',
      illustration: 'trophy',
      enabled: true,
      showOnDashboard: true,
      showOnPresets: true,
      allowDismiss: false,
      order: 0,
      clicksCount: 14,
      createdAt: '2026-11-04T00:00:00.000Z',
      updatedAt: '2026-11-04T00:00:00.000Z',
    },
    {
      id: 'banner-2',
      titleLine1: 'Маркетплейс готовых стратегий участников',
      titleLine2: 'Копируйте проверенные сетапы с реальным P&L',
      badgeText: '🔥 МАРКЕТПЛЕЙС',
      buttonText: 'Выбрать стратегию',
      showButton: true,
      actionType: 'internal',
      actionUrl: '',
      internalTarget: 'presets',
      colorTheme: 'emerald',
      illustration: 'rocket',
      enabled: true,
      showOnDashboard: true,
      showOnPresets: false,
      allowDismiss: false,
      order: 1,
      clicksCount: 9,
      createdAt: '2026-11-04T00:00:00.000Z',
      updatedAt: '2026-11-04T00:00:00.000Z',
    },
    {
      id: 'banner-3',
      titleLine1: 'Выставляйте свои лучшие настройки на продажу',
      titleLine2: 'Зарабатывайте бонусы с каждой покупки в витрине',
      badgeText: '💎 АВТОРАМ',
      buttonText: 'Мои бонусы',
      showButton: true,
      actionType: 'internal',
      actionUrl: '',
      internalTarget: 'bonuses',
      colorTheme: 'blue',
      illustration: 'gift',
      enabled: true,
      showOnDashboard: false,
      showOnPresets: true,
      allowDismiss: false,
      order: 2,
      clicksCount: 6,
      createdAt: '2026-11-04T00:00:00.000Z',
      updatedAt: '2026-11-04T00:00:00.000Z',
    },
    {
      id: 'banner-4',
      titleLine1: 'Безлимитный алготрейдинг с тарифом PRO',
      titleLine2: 'Мультистратегии Multik и максимум активных ботов',
      badgeText: '⚡ PRO ДОСТУП',
      buttonText: 'Открыть PRO',
      showButton: true,
      actionType: 'internal',
      actionUrl: '',
      internalTarget: 'pro_modal',
      colorTheme: 'amber',
      illustration: 'shield',
      enabled: false,
      showOnDashboard: true,
      showOnPresets: true,
      allowDismiss: true,
      order: 3,
      clicksCount: 4,
      createdAt: '2026-11-04T00:00:00.000Z',
      updatedAt: '2026-11-04T00:00:00.000Z',
    },
  ],
};

class BannerApiService {
  public getCachedConfig(): PromoBannersConfig {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.banners)) {
          return parsed;
        }
      }
    } catch (_) {}
    return DEFAULT_CLIENT_BANNERS_CONFIG;
  }

  public setCachedConfig(config: PromoBannersConfig): void {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(config));
      window.dispatchEvent(new CustomEvent('botik-banners-updated', { detail: config }));
    } catch (_) {}
  }

  public async fetchBannersConfig(): Promise<PromoBannersConfig> {
    try {
      const res = await fetch('/api/banners', { credentials: 'include' });
      const data = await res.json();
      if (data && data.success && data.data) {
        this.setCachedConfig(data.data);
        return data.data;
      }
    } catch (_) {}
    return this.getCachedConfig();
  }

  public async trackBannerClick(bannerId: string): Promise<void> {
    try {
      await fetch(`/api/banners/${encodeURIComponent(bannerId)}/click`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
      });
    } catch (_) {}
  }

  public getDismissedMap(): Record<string, string> {
    try {
      const raw = localStorage.getItem(DISMISSED_KEY);
      if (raw) {
        return JSON.parse(raw) || {};
      }
    } catch (_) {}
    return {};
  }

  public dismissBanner(bannerId: string, updatedAt: string): void {
    try {
      const map = this.getDismissedMap();
      map[bannerId] = updatedAt || 'dismissed';
      localStorage.setItem(DISMISSED_KEY, JSON.stringify(map));
    } catch (_) {}
  }

  public clearDismissedBanners(): void {
    try {
      localStorage.removeItem(DISMISSED_KEY);
      window.dispatchEvent(new CustomEvent('botik-banners-updated'));
    } catch (_) {}
  }
}

export const bannerApiService = new BannerApiService();
