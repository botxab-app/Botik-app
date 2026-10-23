import React, { useState, useEffect, useRef } from 'react';
import { 
  Bell, 
  CheckCheck, 
  Volume2, 
  VolumeX, 
  TrendingUp, 
  AlertTriangle, 
  AlertCircle, 
  Info, 
  CheckCircle2, 
  Settings, 
  X,
  ExternalLink
} from 'lucide-react';
import { notificationService } from '../../services/notificationService';
import { NotificationHistoryItem } from '../../server/notifications/eventTypes';
import { playNotificationChime } from '../../utils/notificationSound';

interface NotificationBellProps {
  onNavigateToSettings?: () => void;
}

export const NotificationBell: React.FC<NotificationBellProps> = ({ onNavigateToSettings }) => {
  const [isOpen, setIsOpen] = useState(false);
  const [notifications, setNotifications] = useState<NotificationHistoryItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [filter, setFilter] = useState<'all' | 'trades' | 'alerts'>('all');
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [hasNewAlertAnimation, setHasNewAlertAnimation] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);

  // Load sound setting from localStorage
  useEffect(() => {
    try {
      const stored = localStorage.getItem('botik_notif_sound');
      if (stored !== null) {
        setSoundEnabled(stored === 'true');
      }
    } catch (_) {}
  }, []);

  const toggleSound = () => {
    const next = !soundEnabled;
    setSoundEnabled(next);
    try {
      localStorage.setItem('botik_notif_sound', String(next));
    } catch (_) {}
  };

  // Load initial history
  const loadHistory = async () => {
    try {
      const data = await notificationService.getHistory(50);
      setNotifications(data.notifications || []);
      setUnreadCount(data.unreadCount || 0);
    } catch (_) {}
  };

  useEffect(() => {
    loadHistory();

    // Subscribe to SSE live updates
    const unsubscribe = notificationService.subscribeToStream((notif) => {
      setNotifications((prev) => [notif, ...prev.slice(0, 49)]);
      setUnreadCount((c) => c + 1);
      setHasNewAlertAnimation(true);
      setTimeout(() => setHasNewAlertAnimation(false), 2000);

      if (soundEnabled) {
        playNotificationChime(notif.severity);
      }
    });

    return () => {
      unsubscribe();
    };
  }, [soundEnabled]);

  // Click outside listener to close popover
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isOpen]);

  const handleMarkAllRead = async () => {
    try {
      await notificationService.markAsRead();
      setNotifications((prev) => prev.map((n) => ({ ...n, isRead: true })));
      setUnreadCount(0);
    } catch (_) {}
  };

  const handleNotificationClick = async (notif: NotificationHistoryItem) => {
    if (!notif.isRead) {
      try {
        await notificationService.markAsRead([notif.id]);
        setNotifications((prev) =>
          prev.map((n) => (n.id === notif.id ? { ...n, isRead: true } : n))
        );
        setUnreadCount((c) => Math.max(0, c - 1));
      } catch (_) {}
    }
  };

  const filteredNotifications = notifications.filter((n) => {
    if (filter === 'trades') return n.category === 'trades' || n.category === 'take_profit';
    if (filter === 'alerts') return n.category === 'risk_alerts' || n.category === 'system' || n.category === 'broker';
    return true;
  });

  const formatRelativeTime = (isoString: string) => {
    try {
      const diffSec = Math.floor((Date.now() - new Date(isoString).getTime()) / 1000);
      if (diffSec < 45) return 'только что';
      if (diffSec < 3600) return `${Math.floor(diffSec / 60)} мин. назад`;
      if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} ч. назад`;
      return new Date(isoString).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
    } catch (_) {
      return '';
    }
  };

  return (
    <div className="relative" ref={popoverRef}>
      {/* Trigger Button */}
      <button
        type="button"
        onClick={() => {
          setIsOpen(!isOpen);
          if (!isOpen && unreadCount > 0) {
            loadHistory();
          }
        }}
        className={`relative p-2 rounded-xl text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer ${
          hasNewAlertAnimation ? 'ring-2 ring-cyan-500 ring-offset-2 dark:ring-offset-slate-900 animate-pulse' : ''
        }`}
        title="Уведомления"
        aria-label="Открыть уведомления"
      >
        <Bell className="w-5 h-5" />

        {unreadCount > 0 && (
          <span className="absolute top-1 right-1 flex items-center justify-center min-w-[18px] h-[18px] px-1 text-[10px] font-black text-white bg-rose-500 rounded-full ring-2 ring-white dark:ring-slate-900 animate-in zoom-in">
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </button>

      {/* Popover Dropdown */}
      {isOpen && (
        <>
          {/* Mobile Backdrop */}
          <div
            className="fixed inset-0 bg-black/40 backdrop-blur-xs z-40 sm:hidden animate-in fade-in duration-150"
            onClick={() => setIsOpen(false)}
            aria-hidden="true"
          />

          <div className="fixed inset-x-2.5 top-16 sm:top-full sm:mt-2 sm:right-0 sm:left-auto sm:inset-x-auto sm:absolute w-auto sm:w-96 max-w-md mx-auto sm:mx-0 max-h-[calc(100dvh-5rem)] sm:max-h-none bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-2xl shadow-2xl z-50 overflow-hidden flex flex-col text-slate-800 dark:text-slate-100 animate-in fade-in slide-in-from-top-2 duration-150">
            
            {/* Header */}
            <div className="px-4 py-3 border-b border-gray-100 dark:border-slate-800/80 flex items-center justify-between bg-gray-50/70 dark:bg-slate-800/40 shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-bold text-sm tracking-tight truncate">Уведомления</span>
                {unreadCount > 0 && (
                  <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-cyan-100 dark:bg-cyan-950/80 text-cyan-700 dark:text-cyan-300 shrink-0">
                    {unreadCount} новых
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={toggleSound}
                  className="p-1 rounded-lg text-gray-400 hover:text-gray-700 dark:hover:text-slate-200 hover:bg-gray-200/50 dark:hover:bg-slate-700/50 transition-colors"
                  title={soundEnabled ? 'Звук включен' : 'Звук выключен'}
                >
                  {soundEnabled ? <Volume2 className="w-4 h-4 text-cyan-600 dark:text-cyan-400" /> : <VolumeX className="w-4 h-4 text-gray-400" />}
                </button>

                {unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={handleMarkAllRead}
                    className="p-1 rounded-lg text-gray-400 hover:text-cyan-600 dark:hover:text-cyan-400 hover:bg-gray-200/50 dark:hover:bg-slate-700/50 transition-colors"
                    title="Отметить все как прочитанные"
                  >
                    <CheckCheck className="w-4 h-4" />
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setIsOpen(false)}
                  className="p-1 rounded-lg text-gray-400 hover:text-gray-700 dark:hover:text-slate-200 hover:bg-gray-200/50 dark:hover:bg-slate-700/50 transition-colors"
                  title="Закрыть"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Filter Pills */}
            <div className="flex items-center gap-1.5 px-3 py-2 border-b border-gray-100 dark:border-slate-800/60 text-xs bg-white dark:bg-slate-900 overflow-x-auto no-scrollbar shrink-0">
              <button
                type="button"
                onClick={() => setFilter('all')}
                className={`px-2.5 py-1 rounded-lg font-medium transition-colors whitespace-nowrap shrink-0 ${
                  filter === 'all' 
                    ? 'bg-cyan-50 dark:bg-cyan-950/80 text-cyan-700 dark:text-cyan-300 font-semibold' 
                    : 'text-gray-500 dark:text-slate-400 hover:bg-gray-100 dark:hover:bg-slate-800'
                }`}
              >
                Все ({notifications.length})
              </button>
              <button
                type="button"
                onClick={() => setFilter('trades')}
                className={`px-2.5 py-1 rounded-lg font-medium transition-colors whitespace-nowrap shrink-0 ${
                  filter === 'trades' 
                    ? 'bg-cyan-50 dark:bg-cyan-950/80 text-cyan-700 dark:text-cyan-300 font-semibold' 
                    : 'text-gray-500 dark:text-slate-400 hover:bg-gray-100 dark:hover:bg-slate-800'
                }`}
              >
                Сделки & Тейки
              </button>
              <button
                type="button"
                onClick={() => setFilter('alerts')}
                className={`px-2.5 py-1 rounded-lg font-medium transition-colors whitespace-nowrap shrink-0 ${
                  filter === 'alerts' 
                    ? 'bg-cyan-50 dark:bg-cyan-950/80 text-cyan-700 dark:text-cyan-300 font-semibold' 
                    : 'text-gray-500 dark:text-slate-400 hover:bg-gray-100 dark:hover:bg-slate-800'
                }`}
              >
                Сбои & Алерты
              </button>
            </div>

            {/* Notification List */}
            <div className="max-h-[340px] sm:max-h-[380px] overflow-y-auto divide-y divide-gray-100 dark:divide-slate-800/60 overscroll-contain flex-1">
            {filteredNotifications.length === 0 ? (
              <div className="py-12 px-4 text-center">
                <div className="w-10 h-10 rounded-full bg-gray-100 dark:bg-slate-800 text-gray-400 dark:text-slate-500 mx-auto flex items-center justify-center mb-2">
                  <Bell className="w-5 h-5" />
                </div>
                <p className="text-xs font-semibold text-gray-600 dark:text-slate-300">Нет уведомлений</p>
                <p className="text-[11px] text-gray-400 dark:text-slate-500 mt-0.5">
                  Торговые сигналы и события супервизора появятся здесь
                </p>
              </div>
            ) : (
              filteredNotifications.map((n) => {
                const isTp = n.category === 'take_profit';
                const isErr = n.severity === 'error';
                const isWarn = n.severity === 'warn';

                return (
                  <div
                    key={n.id}
                    onClick={() => handleNotificationClick(n)}
                    className={`p-3.5 flex items-start gap-3 transition-colors cursor-pointer hover:bg-gray-50/80 dark:hover:bg-slate-800/50 ${
                      !n.isRead ? 'bg-cyan-50/40 dark:bg-cyan-950/20' : ''
                    }`}
                  >
                    {/* Severity Icon */}
                    <div className="shrink-0 mt-0.5">
                      {isTp ? (
                        <div className="w-7 h-7 rounded-lg bg-emerald-100 dark:bg-emerald-950/80 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
                          <TrendingUp className="w-4 h-4" />
                        </div>
                      ) : isErr ? (
                        <div className="w-7 h-7 rounded-lg bg-rose-100 dark:bg-rose-950/80 text-rose-600 dark:text-rose-400 flex items-center justify-center">
                          <AlertCircle className="w-4 h-4" />
                        </div>
                      ) : isWarn ? (
                        <div className="w-7 h-7 rounded-lg bg-amber-100 dark:bg-amber-950/80 text-amber-600 dark:text-amber-400 flex items-center justify-center">
                          <AlertTriangle className="w-4 h-4" />
                        </div>
                      ) : (
                        <div className="w-7 h-7 rounded-lg bg-blue-100 dark:bg-blue-950/80 text-blue-600 dark:text-blue-400 flex items-center justify-center">
                          <Info className="w-4 h-4" />
                        </div>
                      )}
                    </div>

                    {/* Content */}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2 mb-0.5">
                        <div className="flex items-center gap-1.5 truncate">
                          <span className={`text-xs font-bold truncate ${!n.isRead ? 'text-gray-900 dark:text-white' : 'text-gray-700 dark:text-slate-300'}`}>
                            {n.title}
                          </span>
                          {!n.isRead && (
                            <span className="w-1.5 h-1.5 rounded-full bg-cyan-500 shrink-0" />
                          )}
                        </div>
                        <span className="text-[10px] text-gray-400 dark:text-slate-500 shrink-0 whitespace-nowrap">
                          {formatRelativeTime(n.createdAt)}
                        </span>
                      </div>

                      <p className="text-xs text-gray-600 dark:text-slate-300 leading-snug line-clamp-2">
                        {n.message}
                      </p>

                      {/* Pill info */}
                      <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                        {n.ticker && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300">
                            {n.ticker}
                          </span>
                        )}
                        {n.details?.profitRub !== undefined && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-100 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300">
                            +{n.details.profitRub.toFixed(2)} ₽
                          </span>
                        )}
                        {n.details?.price !== undefined && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] text-gray-500 dark:text-slate-400 bg-gray-100/70 dark:bg-slate-800/50">
                            {n.details.price} ₽
                          </span>
                        )}
                        {n.details?.step !== undefined && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] text-gray-500 dark:text-slate-400 bg-gray-100/70 dark:bg-slate-800/50">
                            Шаг #{n.details.step}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Footer */}
          <div className="p-2.5 bg-gray-50 dark:bg-slate-800/50 border-t border-gray-100 dark:border-slate-800 text-center">
            <button
              type="button"
              onClick={() => {
                setIsOpen(false);
                onNavigateToSettings?.();
              }}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-cyan-600 dark:text-cyan-400 hover:text-cyan-700 dark:hover:text-cyan-300 transition-colors"
            >
              <Settings className="w-3.5 h-3.5" />
              <span>Настроить Telegram и Email оповещения</span>
            </button>
          </div>
        </div>
      </>
    )}
    </div>
  );
};
