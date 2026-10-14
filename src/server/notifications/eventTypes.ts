export type NotificationCategory = 
  | 'trades'       // Покупки, продажи, усреднения сетки
  | 'take_profit'  // Успешное закрытие цикла с фиксацией прибыли
  | 'risk_alerts'  // Защитные выходы, превышение просадки, маржин-колл
  | 'system'       // Краш процесса, авторестарт, перезагрузка сервера
  | 'broker'       // Истечение токена, ошибка подключения к бирже
  | 'daily_digest';// Ежесуточный дайджест доходности

export type NotificationSeverity = 'info' | 'success' | 'warn' | 'error';

export interface SystemTradingEvent {
  id?: string;
  timestamp?: string;
  botId: string;
  userId?: string;
  ticker?: string;
  botName?: string;
  broker?: string;
  category: NotificationCategory;
  severity: NotificationSeverity;
  title: string;
  message: string;
  details?: {
    price?: number;
    quantity?: number;
    step?: number;
    profitRub?: number;
    profitPercent?: number;
    errorCode?: string;
    totalInvested?: number;
    orderId?: string;
    tradeType?: 'buy' | 'sell' | 'take_profit' | 'stop_loss' | 'emergency_exit';
    [key: string]: any;
  };
}

export interface NotificationHistoryItem {
  id: string;
  userId: string;
  botId?: string;
  botName?: string;
  ticker?: string;
  category: NotificationCategory;
  severity: NotificationSeverity;
  title: string;
  message: string;
  details?: any;
  isRead: boolean;
  createdAt: string;
}

export interface UserNotificationPreferences {
  telegram: {
    enabled: boolean;
    chatId?: string;
    username?: string;
    categories: {
      trades: boolean;
      take_profit: boolean;
      risk_alerts: boolean;
      system: boolean;
      broker: boolean;
      daily_digest: boolean;
    };
  };
  email: {
    enabled: boolean;
    categories: {
      trades: boolean;
      take_profit: boolean;
      risk_alerts: boolean;
      system: boolean;
      broker: boolean;
      daily_digest: boolean;
    };
  };
  inApp: {
    enabled: boolean;
    soundEnabled: boolean;
  };
}

export const DEFAULT_NOTIFICATION_PREFERENCES: UserNotificationPreferences = {
  telegram: {
    enabled: true,
    categories: {
      trades: true,
      take_profit: true,
      risk_alerts: true,
      system: true,
      broker: true,
      daily_digest: true,
    },
  },
  email: {
    enabled: true,
    categories: {
      trades: false,
      take_profit: true,
      risk_alerts: true,
      system: true,
      broker: true,
      daily_digest: true,
    },
  },
  inApp: {
    enabled: true,
    soundEnabled: true,
  },
};
