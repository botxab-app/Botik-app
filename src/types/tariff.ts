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
