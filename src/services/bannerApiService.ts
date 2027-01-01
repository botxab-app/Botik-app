import { PromoBannerItem, PromoBannersConfig } from '../types/banner';

const CACHE_KEY = 'botik_promo_banners_cache_v1';
const DISMISSED_KEY = 'botik_dismissed_banners_v1';

export const DEFAULT_CLIENT_BANNERS_CONFIG: PromoBannersConfig = {
  carouselEnabled: true,
  autoplaySeconds: 6,
  banners: [
    {
      id: 'banner-1',
      titleLine1: 'Присоединяйтесь к команде BOTIK в битве за',
      titleLine2: 'призовой фонд 500 000 ₽ и бонусы PRO',
      badgeText: '',
      buttonText: 'Подробнее',
      showButton: true,
      actionType: 'internal',
      actionUrl: '',
      internalTarget: 'bonuses',
      colorTheme: 'purple',
      illustration: 'trophy',
      enabled: true,
      showOnDashboard: true,
      showOnPresets: true,
      allowDismiss: false,
      order: 0,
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
    },
  ],
};

function sanitizeClientBannersConfig(raw: any): PromoBannersConfig {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.banners)) {
    return DEFAULT_CLIENT_BANNERS_CONFIG;
  }

  const banners: PromoBannerItem[] = raw.banners
    .filter((b: any) => b && typeof b === 'object' && b.enabled === true)
    .map((b: any, idx: number) => {
      const actionType = b.actionType === 'url' ? 'url' : 'internal';
      return {
        id: String(b.id || `banner-${idx + 1}`),
        titleLine1: typeof b.titleLine1 === 'string' ? b.titleLine1 : '',
        titleLine2: typeof b.titleLine2 === 'string' ? b.titleLine2 : '',
        badgeText: typeof b.badgeText === 'string' ? b.badgeText : '',
        buttonText: typeof b.buttonText === 'string' ? b.buttonText : 'Подробнее',
        showButton: b.showButton !== false,
        actionType,
        actionUrl: actionType === 'url' && typeof b.actionUrl === 'string' ? b.actionUrl : '',
        internalTarget: actionType === 'internal' && typeof b.internalTarget === 'string' ? b.internalTarget : 'presets',
        colorTheme: b.colorTheme || 'purple',
        illustration: b.illustration || 'trophy',
        enabled: true,
        showOnDashboard: b.showOnDashboard !== false,
        showOnPresets: b.showOnPresets !== false,
        allowDismiss: Boolean(b.allowDismiss),
        order: typeof b.order === 'number' && Number.isFinite(b.order) ? b.order : idx,
      };
    })
    .sort((a: PromoBannerItem, b: PromoBannerItem) => a.order - b.order);

  return {
    carouselEnabled: Boolean(raw.carouselEnabled),
    autoplaySeconds: typeof raw.autoplaySeconds === 'number' && Number.isFinite(raw.autoplaySeconds) ? raw.autoplaySeconds : 6,
    banners,
  };
}

class BannerApiService {
  public getCachedConfig(): PromoBannersConfig {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.banners)) {
          const clean = sanitizeClientBannersConfig(parsed);
          if (raw.includes('clicksCount') || raw.includes('"enabled":false') || raw.includes('createdAt')) {
            localStorage.setItem(CACHE_KEY, JSON.stringify(clean));
          }
          return clean;
        }
      }
    } catch (_) {}
    return DEFAULT_CLIENT_BANNERS_CONFIG;
  }

  public setCachedConfig(config: PromoBannersConfig): void {
    try {
      const clean = sanitizeClientBannersConfig(config);
      localStorage.setItem(CACHE_KEY, JSON.stringify(clean));
      window.dispatchEvent(new CustomEvent('botik-banners-updated', { detail: clean }));
    } catch (_) {}
  }

  public async fetchBannersConfig(): Promise<PromoBannersConfig> {
    try {
      const res = await fetch('/api/banners', { credentials: 'include' });
      const data = await res.json();
      if (data && data.success && data.data) {
        const clean = sanitizeClientBannersConfig(data.data);
        this.setCachedConfig(clean);
        return clean;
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

  public dismissBanner(bannerId: string, updatedAt?: string): void {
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
