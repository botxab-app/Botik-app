export type BonusActivityCode =
  | 'VERIFY_EMAIL'
  | 'COMPLETE_PROFILE'
  | 'LINK_TELEGRAM'
  | 'CONNECT_BROKER'
  | 'CREATE_PRESET'
  | 'FIRST_BOT_LAUNCH'
  | 'READ_GUIDE';

export interface BonusActivityDefinition {
  code: BonusActivityCode;
  title: string;
  description: string;
  rewardPoints: number;
  icon: 'MailCheck' | 'UserCheck' | 'Send' | 'KeyRound' | 'Sliders' | 'Play' | 'BookOpen';
  targetTab?: 'general' | 'security' | 'bcs_api' | 'subscription' | 'notifications' | 'dashboard' | 'wizard' | 'presets' | 'knowledge';
  actionLabel: string;
}

export const BONUS_ACTIVITIES_CATALOG: BonusActivityDefinition[] = [
  {
    code: 'VERIFY_EMAIL',
    title: 'Подтверждение Email',
    description: 'Подтвердите почту для безопасности аккаунта и получения отчетов',
    rewardPoints: 30,
    icon: 'MailCheck',
    targetTab: 'security',
    actionLabel: 'Подтвердить почту'
  },
  {
    code: 'COMPLETE_PROFILE',
    title: 'Заполнение профиля',
    description: 'Укажите свое имя и загрузите аватарку в настройках профиля',
    rewardPoints: 20,
    icon: 'UserCheck',
    targetTab: 'general',
    actionLabel: 'Заполнить профиль'
  },
  {
    code: 'LINK_TELEGRAM',
    title: 'Подключение Telegram-бота',
    description: 'Привяжите Telegram для мгновенных уведомлений об ордерах и сделках',
    rewardPoints: 50,
    icon: 'Send',
    targetTab: 'notifications',
    actionLabel: 'Подключить Telegram'
  },
  {
    code: 'CONNECT_BROKER',
    title: 'Подключение ключа брокера',
    description: 'Добавьте и протестируйте API-токен БКС, Т-Банка, Финама или Алора',
    rewardPoints: 50,
    icon: 'KeyRound',
    targetTab: 'bcs_api',
    actionLabel: 'Добавить API ключ'
  },
  {
    code: 'CREATE_PRESET',
    title: 'Сохранение торгового пресета',
    description: 'Создайте персональный сетап параметров сетки или индикаторов',
    rewardPoints: 30,
    icon: 'Sliders',
    targetTab: 'presets',
    actionLabel: 'Создать пресет'
  },
  {
    code: 'FIRST_BOT_LAUNCH',
    title: 'Первый запуск торгового робота',
    description: 'Запустите робота Antigeil или Multik в режиме симуляции или реальных торгов',
    rewardPoints: 40,
    icon: 'Play',
    targetTab: 'dashboard',
    actionLabel: 'Запустить робота'
  },
  {
    code: 'READ_GUIDE',
    title: 'Ознакомление с Базой знаний',
    description: 'Изучите принципы сеточной торговли, риск-менеджмент и калькулятор',
    rewardPoints: 30,
    icon: 'BookOpen',
    targetTab: 'knowledge',
    actionLabel: 'Изучить базу знаний'
  }
];

export const TOTAL_BONUS_POOL = BONUS_ACTIVITIES_CATALOG.reduce((sum, a) => sum + a.rewardPoints, 0); // 250 points

export interface UserBonusActivityItem extends BonusActivityDefinition {
  completed: boolean;
  completedAt?: string;
}

export interface BonusTransaction {
  id: string;
  userId: string;
  amount: number; // positive = credit, negative = debit
  balanceAfter: number;
  type: 'credit' | 'debit';
  category: string;
  description: string;
  metadata?: Record<string, any>;
  createdAt: string;
}

export interface RobokassaOrderItem {
  invId: number;
  userId: string;
  amountRub: number;
  pointsToCredit: number;
  status: 'pending' | 'paid' | 'failed';
  isTest: boolean;
  description: string;
  targetPlan?: 'plus' | 'pro' | null;
  paymentUrl?: string;
  createdAt: string;
  paidAt?: string;
}

export interface BonusWalletStatus {
  balance: number;
  maxPossiblePoints: number;
  earnedPoints: number;
  completedCount: number;
  totalActivitiesCount: number;
  activities: UserBonusActivityItem[];
  transactions: BonusTransaction[];
  recentOrders?: RobokassaOrderItem[];
  robokassaConfig?: {
    configured: boolean;
    merchantLogin: string;
    isTest: boolean;
    hashAlgo: string;
    tax: string;
  };
}

