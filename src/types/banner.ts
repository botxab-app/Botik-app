export type BannerColorTheme = 'purple' | 'emerald' | 'blue' | 'amber';

export type BannerIllustrationType = 'trophy' | 'rocket' | 'gift' | 'shield';

export type BannerActionType = 'internal' | 'url';

export type BannerInternalTarget =
  | 'presets'
  | 'wizard'
  | 'bonuses'
  | 'pro_modal'
  | 'token'
  | 'statistics'
  | 'knowledge'
  | 'donate';

export interface PromoBannerItem {
  id: string;
  titleLine1: string;
  titleLine2: string;
  badgeText?: string;
  buttonText: string;
  showButton: boolean;
  actionType: BannerActionType;
  actionUrl: string;
  internalTarget: BannerInternalTarget;
  colorTheme: BannerColorTheme;
  illustration: BannerIllustrationType;
  enabled: boolean;
  showOnDashboard: boolean;
  showOnPresets: boolean;
  allowDismiss: boolean;
  order: number;
  clicksCount?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface PromoBannersConfig {
  carouselEnabled: boolean;
  autoplaySeconds: number;
  banners: PromoBannerItem[];
  updatedAt?: string;
}
