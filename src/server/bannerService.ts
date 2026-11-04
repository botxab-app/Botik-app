import fs from 'fs';
import path from 'path';
import { query, isPostgresConfigured } from './db';
import {
  PromoBannerItem,
  PromoBannersConfig,
  BannerColorTheme,
  BannerIllustrationType,
  BannerActionType,
  BannerInternalTarget,
} from '../types/banner';

const VALID_COLORS: Set<BannerColorTheme> = new Set(['purple', 'emerald', 'blue', 'amber']);
const VALID_ILLUSTRATIONS: Set<BannerIllustrationType> = new Set(['trophy', 'rocket', 'gift', 'shield']);
const VALID_ACTION_TYPES: Set<BannerActionType> = new Set(['internal', 'url']);
const VALID_INTERNAL_TARGETS: Set<BannerInternalTarget> = new Set([
  'presets',
  'wizard',
  'bonuses',
  'pro_modal',
  'token',
  'statistics',
  'knowledge',
  'donate',
]);

export function createDefaultBannersConfig(): PromoBannersConfig {
  const now = new Date().toISOString();
  return {
    carouselEnabled: true,
    autoplaySeconds: 6,
    updatedAt: now,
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
        createdAt: now,
        updatedAt: now,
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
        createdAt: now,
        updatedAt: now,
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
        createdAt: now,
        updatedAt: now,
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
        createdAt: now,
        updatedAt: now,
      },
    ],
  };
}

class BannerService {
  private filePath: string;
  private config: PromoBannersConfig;

  constructor() {
    const dataDir = path.join(process.cwd(), 'bot_data');
    if (!fs.existsSync(dataDir)) {
      try {
        fs.mkdirSync(dataDir, { recursive: true });
      } catch (_) {}
    }
    this.filePath = path.join(dataDir, 'promo_banners.json');
    this.config = this.loadFromDisk();
    this.initFromPostgres();
  }

  private sanitizeBannerItem(raw: any, index: number): PromoBannerItem {
    const now = new Date().toISOString();
    const colorTheme: BannerColorTheme = VALID_COLORS.has(raw?.colorTheme) ? raw.colorTheme : 'purple';
    const illustration: BannerIllustrationType = VALID_ILLUSTRATIONS.has(raw?.illustration)
      ? raw.illustration
      : 'trophy';
    const actionType: BannerActionType = VALID_ACTION_TYPES.has(raw?.actionType) ? raw.actionType : 'internal';
    const internalTarget: BannerInternalTarget = VALID_INTERNAL_TARGETS.has(raw?.internalTarget)
      ? raw.internalTarget
      : 'presets';

    return {
      id: typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim() : `banner-${Date.now()}-${index}`,
      titleLine1: typeof raw?.titleLine1 === 'string' ? raw.titleLine1.slice(0, 140) : 'Заголовок баннера (строка 1)',
      titleLine2: typeof raw?.titleLine2 === 'string' ? raw.titleLine2.slice(0, 140) : 'Вторая строка текста',
      badgeText: typeof raw?.badgeText === 'string' ? raw.badgeText.slice(0, 40) : '',
      buttonText: typeof raw?.buttonText === 'string' ? raw.buttonText.slice(0, 50) : 'Подробнее',
      showButton: raw?.showButton !== undefined ? Boolean(raw.showButton) : true,
      actionType,
      actionUrl: typeof raw?.actionUrl === 'string' ? raw.actionUrl.trim().slice(0, 500) : '',
      internalTarget,
      colorTheme,
      illustration,
      enabled: raw?.enabled !== undefined ? Boolean(raw.enabled) : true,
      showOnDashboard: raw?.showOnDashboard !== undefined ? Boolean(raw.showOnDashboard) : true,
      showOnPresets: raw?.showOnPresets !== undefined ? Boolean(raw.showOnPresets) : true,
      allowDismiss: raw?.allowDismiss !== undefined ? Boolean(raw.allowDismiss) : false,
      order: typeof raw?.order === 'number' && !Number.isNaN(raw.order) ? raw.order : index,
      clicksCount: typeof raw?.clicksCount === 'number' && !Number.isNaN(raw.clicksCount) ? Math.max(0, raw.clicksCount) : 0,
      createdAt: typeof raw?.createdAt === 'string' ? raw.createdAt : now,
      updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : now,
    };
  }

  private sanitizeConfig(raw: any): PromoBannersConfig {
    const defaults = createDefaultBannersConfig();
    if (!raw || typeof raw !== 'object') {
      return defaults;
    }

    const bannersRaw = Array.isArray(raw.banners) ? raw.banners : defaults.banners;
    const banners = bannersRaw
      .map((item: any, idx: number) => this.sanitizeBannerItem(item, idx))
      .sort((a: PromoBannerItem, b: PromoBannerItem) => a.order - b.order);

    return {
      carouselEnabled: raw.carouselEnabled !== undefined ? Boolean(raw.carouselEnabled) : true,
      autoplaySeconds:
        typeof raw.autoplaySeconds === 'number' && !Number.isNaN(raw.autoplaySeconds)
          ? Math.max(0, Math.min(60, Math.round(raw.autoplaySeconds)))
          : 6,
      banners,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
    };
  }

  private loadFromDisk(): PromoBannersConfig {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8'));
        return this.sanitizeConfig(raw);
      }
    } catch (err) {
      console.error('[BannerService] Error reading promo_banners.json:', err);
    }
    const defaults = createDefaultBannersConfig();
    this.saveToDisk(defaults);
    return defaults;
  }

  private saveToDisk(cfg: PromoBannersConfig): void {
    try {
      fs.writeFileSync(this.filePath, JSON.stringify(cfg, null, 2), 'utf-8');
    } catch (err) {
      console.error('[BannerService] Error writing promo_banners.json:', err);
    }
  }

  private async initFromPostgres(): Promise<void> {
    if (!isPostgresConfigured()) return;
    try {
      const res = await query<{ value: any }>(
        `SELECT value FROM platform_settings WHERE key = 'promo_banners' LIMIT 1`
      );
      if (res.rows.length > 0 && res.rows[0].value) {
        this.config = this.sanitizeConfig(res.rows[0].value);
        this.saveToDisk(this.config);
      } else {
        await this.persistToPostgres(this.config);
      }
    } catch (err: any) {
      console.warn('[BannerService] PostgreSQL sync skipped or table not ready yet:', err.message);
    }
  }

  private async persistToPostgres(cfg: PromoBannersConfig): Promise<void> {
    if (!isPostgresConfigured()) return;
    try {
      await query(
        `INSERT INTO platform_settings (key, value, updated_at)
         VALUES ('promo_banners', $1::jsonb, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [JSON.stringify(cfg)]
      );
    } catch (err: any) {
      console.error('[BannerService] Failed to persist banners to PostgreSQL:', err.message);
    }
  }

  public getConfig(): PromoBannersConfig {
    return this.config;
  }

  public async updateConfig(partial: Partial<PromoBannersConfig>): Promise<PromoBannersConfig> {
    const now = new Date().toISOString();
    const existingClicksMap = new Map<string, number>();
    for (const b of this.config.banners) {
      existingClicksMap.set(b.id, b.clicksCount || 0);
    }

    const nextRaw = {
      ...this.config,
      ...partial,
      updatedAt: now,
    };

    if (Array.isArray(partial.banners)) {
      nextRaw.banners = partial.banners.map((item, idx) => ({
        ...item,
        order: idx,
        clicksCount:
          typeof item.clicksCount === 'number'
            ? item.clicksCount
            : existingClicksMap.get(item.id) || 0,
        updatedAt: now,
      }));
    }

    this.config = this.sanitizeConfig(nextRaw);
    this.saveToDisk(this.config);
    await this.persistToPostgres(this.config);
    return this.config;
  }

  public async registerClick(bannerId: string): Promise<number> {
    const target = this.config.banners.find((b) => b.id === bannerId);
    if (!target) return 0;
    target.clicksCount = (target.clicksCount || 0) + 1;
    this.saveToDisk(this.config);
    await this.persistToPostgres(this.config);
    return target.clicksCount;
  }

  public async resetToDefaults(): Promise<PromoBannersConfig> {
    this.config = createDefaultBannersConfig();
    this.saveToDisk(this.config);
    await this.persistToPostgres(this.config);
    return this.config;
  }
}

export const bannerService = new BannerService();
