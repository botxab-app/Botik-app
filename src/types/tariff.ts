import { UserRole } from './auth';

export interface TariffPlan {
  id: UserRole;
  name: string;
  priceRub: number;
  priceLabel: string;
  maxBots: number | 'unlimited';
  maxBotsLabel: string;
  badge: string;
  description: string;
  features: string[];
  popular?: boolean;
}

export const TARIFF_PLANS: Record<UserRole, TariffPlan> = {
  trader: {
    id: 'trader',
    name: 'Базовый',
    priceRub: 0,
    priceLabel: '0 руб / мес',
    maxBots: 1,
    maxBotsLabel: '1 робот',
    badge: 'Базовый',
    description: 'Для начинающих трейдеров и запуска первой автоматизированной сетки',
    features: [
      'Одновременный запуск 1 сеточного робота (Antigeil)',
      'Серверный демон исполнения ордеров 24/7',
      'Прямое подключение к TQBR Moex',
      'Неограниченное число пресетов',
      'Стандартная поддержка'
    ]
  },
  plus: {
    id: 'plus',
    name: 'Plus',
    priceRub: 500,
    priceLabel: '500 р / мес',
    maxBots: 5,
    maxBotsLabel: 'до 5 роботов',
    badge: 'Оптимальный',
    popular: true,
    description: 'Для активных трейдеров, распределяющих депозит по нескольким бумагам',
    features: [
      'Одновременный запуск до 5 роботов (Antigeil)',
      'Серверный демон исполнения ордеров 24/7',
      'Прямое подключение к TQBR Moex',
      'Неограниченное число пресетов',
      'Расширенный мониторинг исполнения',
      'Приоритетный опрос котировок'
    ]
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    priceRub: 2490,
    priceLabel: '2490 р / мес',
    maxBots: 'unlimited',
    maxBotsLabel: 'Безлимитно',
    badge: 'Максимум',
    description: 'Для профессиональных алгоритмических трейдеров без ограничений по пулу',
    features: [
      'Безлимитный запуск роботов',
      'Эксклюзивный доступ к запуску робота «Multik» (мультистратегия MA, MACD, RSI)',
      'Серверный демон исполнения ордеров 24/7',
      'Прямое подключение к TQBR Moex',
      'Неограниченное число пресетов',
      'Выделенный приоритет процессов',
      'Приоритетная почтовая поддержка 24/7'
    ]
  },
  admin: {
    id: 'admin',
    name: 'Администратор',
    priceRub: 0,
    priceLabel: 'Полный доступ',
    maxBots: 'unlimited',
    maxBotsLabel: 'Безлимитно',
    badge: 'Администратор',
    description: 'Полный доступ к инфраструктуре сервера, процессам и панели управления',
    features: [
      'Административная панель управления (/cp)',
      'Полный запуск всех типов роботов (Antigeil и Multik)',
      'Безлимитный запуск роботов',
      'Управление пользователями и ролями',
      'Системный мониторинг процессов OS'
    ]
  }
};

export function getTariffByRole(role?: UserRole | string | null): TariffPlan {
  if (role === 'admin') return TARIFF_PLANS.admin;
  if (role === 'pro') return TARIFF_PLANS.pro;
  if (role === 'plus') return TARIFF_PLANS.plus;
  return TARIFF_PLANS.trader;
}

// User-selectable plans for the change request modal
export const SELECTABLE_TARIFFS: TariffPlan[] = [
  TARIFF_PLANS.trader,
  TARIFF_PLANS.plus,
  TARIFF_PLANS.pro
];

export interface TariffBadgeConfig {
  label: string;
  badgeClass: string;
}

export const USER_ROLE_BADGES: Record<UserRole, TariffBadgeConfig> = {
  admin: {
    label: 'Администратор',
    badgeClass: 'bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/30'
  },
  pro: {
    label: 'PRO Трейдер',
    badgeClass: 'bg-blue-500/15 text-blue-600 dark:text-blue-400 border-blue-500/30'
  },
  plus: {
    label: 'Plus (Расширенный)',
    badgeClass: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 border-indigo-500/30'
  },
  trader: {
    label: 'Базовый',
    badgeClass: 'bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 border-gray-200 dark:border-slate-700'
  }
};

export function getUserRoleBadge(role?: UserRole | string | null): TariffBadgeConfig {
  if (role && role in USER_ROLE_BADGES) {
    return USER_ROLE_BADGES[role as UserRole];
  }
  return USER_ROLE_BADGES.trader;
}

/**
 * Returns the number of full days remaining until plan expires.
 * Returns null if no expiration date is set (e.g. permanent trader/admin).
 */
export function getDaysRemaining(expiresAt?: string | null): number | null {
  if (!expiresAt) return null;
  const expireMs = new Date(expiresAt).getTime();
  if (isNaN(expireMs)) return null;
  const diffMs = expireMs - Date.now();
  if (diffMs <= 0) return 0;
  return Math.ceil(diffMs / (1000 * 60 * 60 * 24));
}

/**
 * Formats ISO date into human-readable Russian date format (e.g. 28 ноября 2026)
 */
export function formatPlanExpiresDate(expiresAt?: string | null): string {
  if (!expiresAt) return '';
  const date = new Date(expiresAt);
  if (isNaN(date.getTime())) return '';
  return date.toLocaleDateString('ru-RU', {
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  });
}

/**
 * Checks whether user has an active paid subscription (or is admin / permanent)
 */
export function isSubscriptionActive(user?: { role?: UserRole; planExpiresAt?: string | null } | null): boolean {
  if (!user) return false;
  if (user.role === 'admin' || user.role === 'trader') return true;
  if (!user.planExpiresAt) return true; // legacy or manually set without expire
  return new Date(user.planExpiresAt).getTime() > Date.now();
}

