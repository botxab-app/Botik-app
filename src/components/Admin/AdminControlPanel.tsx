import React, { useState, useEffect, useCallback } from 'react';
import { 
  ShieldAlert, 
  ShieldCheck, 
  Users, 
  Bot, 
  Cpu, 
  HardDrive, 
  Activity, 
  AlertTriangle, 
  RefreshCw, 
  Play, 
  Square, 
  Terminal, 
  Search, 
  Filter, 
  CheckCircle2, 
  XCircle, 
  Database, 
  Clock, 
  Lock, 
  ArrowLeft,
  KeyRound,
  Trash2,
  Edit2,
  ExternalLink,
  ChevronRight,
  ChevronDown,
  Mail,
  Send,
  History,
  Sparkles,
  Download,
  TrendingUp
} from 'lucide-react';
import { User } from '../../types/auth';
import { 
  adminApiService, 
  AdminOverviewData, 
  AdminFleetItem, 
  AdminUserItem,
  BroadcastCampaignItem,
  SendBroadcastResponse
} from '../../services/adminApiService';
import { AdminBroadcast } from './AdminBroadcast';
import { AdminAnalyticsView } from './AdminAnalyticsView';
import { AdminBannersView } from './AdminBannersView';
import { EmergencyStopModal } from './EmergencyStopModal';

interface AdminControlPanelProps {
  currentUser: User | null;
  onNavigateToDashboard: () => void;
  onOpenLogsForBot?: (botId: string, ticker: string) => void;
}

type AdminTab = 'overview' | 'fleet' | 'users' | 'banners' | 'broadcast' | 'analytics';

export const AdminControlPanel: React.FC<AdminControlPanelProps> = ({
  currentUser,
  onNavigateToDashboard,
  onOpenLogsForBot,
}) => {
  const [activeTab, setActiveTab] = useState<AdminTab>('overview');
  const [mobileNavOpen, setMobileNavOpen] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  // Data states
  const [overview, setOverview] = useState<AdminOverviewData | null>(null);
  const [fleet, setFleet] = useState<AdminFleetItem[]>([]);
  const [users, setUsers] = useState<AdminUserItem[]>([]);
  
  // Filters & Search
  const [fleetSearch, setFleetSearch] = useState('');
  const [fleetFilterStatus, setFleetFilterStatus] = useState<'all' | 'running' | 'stopped'>('all');
  const [userSearch, setUserSearch] = useState('');
  const [userRoleFilter, setUserRoleFilter] = useState<'all' | 'trader' | 'plus' | 'pro' | 'admin'>('all');

  // Logs modal
  const [inspectedBotLogs, setInspectedBotLogs] = useState<{ botId: string; ticker?: string; logs: any[] } | null>(null);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [downloadingLogs, setDownloadingLogs] = useState(false);

  // Balance edit modal
  const [editingBalanceUser, setEditingBalanceUser] = useState<AdminUserItem | null>(null);
  const [newBalanceInput, setNewBalanceInput] = useState<string>('');

  // Emergency stop modal
  const [showEmergencyStopModal, setShowEmergencyStopModal] = useState<boolean>(false);

  const isAdmin = currentUser?.role === 'admin';

  const loadData = useCallback(async (silent = false) => {
    if (!currentUser || !isAdmin) {
      setLoading(false);
      return;
    }

    if (!silent) {
      setLoading(true);
      setError(null);
    }

    try {
      const [overviewData, fleetData, usersData] = await Promise.all([
        adminApiService.getOverview(currentUser.id),
        adminApiService.getFleet(currentUser.id),
        adminApiService.getUsers(currentUser.id)
      ]);

      setOverview(overviewData);
      setFleet(fleetData);
      setUsers(usersData);
      setError(null);
    } catch (err: any) {
      if (!silent) {
        setError(err.message || 'Ошибка соединения с сервером');
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [currentUser, isAdmin]);

  useEffect(() => {
    loadData();
    // Auto-refresh every 12 seconds in admin panel
    const interval = setInterval(() => {
      loadData(true);
    }, 12000);
    return () => clearInterval(interval);
  }, [loadData]);

  const showNotification = (msg: string) => {
    setSuccessMessage(msg);
    setTimeout(() => setSuccessMessage(null), 4000);
  };

  // Fleet controls
  const handleStopBot = async (botId: string) => {
    if (!currentUser) return;
    setActionLoading(`stop-${botId}`);
    try {
      await adminApiService.stopBot(currentUser.id, botId);
      showNotification(`Процесс робота ${botId} успешно остановлен`);
      await loadData(true);
    } catch (err: any) {
      setError(err.message || 'Ошибка остановки процесса');
    } finally {
      setActionLoading(null);
    }
  };

  const handleStartBot = async (botId: string) => {
    if (!currentUser) return;
    setActionLoading(`start-${botId}`);
    try {
      await adminApiService.startBot(currentUser.id, botId);
      showNotification(`Процесс робота ${botId} успешно запущен`);
      await loadData(true);
    } catch (err: any) {
      setError(err.message || 'Ошибка запуска процесса');
    } finally {
      setActionLoading(null);
    }
  };

  const handleEmergencyStopAll = async () => {
    if (!currentUser) return;

    setActionLoading('emergency-stop');
    try {
      const res = await adminApiService.emergencyStopAll(currentUser.id);
      showNotification(res.message);
      setShowEmergencyStopModal(false);
      await loadData(true);
    } catch (err: any) {
      setError(err.message || 'Ошибка аварийной остановки');
    } finally {
      setActionLoading(null);
    }
  };

  const handleCleanGhostBots = async () => {
    if (!currentUser) return;
    setActionLoading('clean-ghosts');
    try {
      const res = await adminApiService.cleanGhostBots(currentUser.id);
      showNotification(res.message);
      await loadData(true);
    } catch (err: any) {
      setError(err.message || 'Ошибка очистки неактивных ботов');
    } finally {
      setActionLoading(null);
    }
  };

  const handleChangeRole = async (targetUserId: string, newRole: 'trader' | 'plus' | 'pro' | 'admin') => {
    if (!currentUser) return;
    setActionLoading(`role-${targetUserId}`);
    try {
      await adminApiService.updateUserRole(currentUser.id, targetUserId, newRole);
      showNotification(`Роль пользователя обновлена на ${newRole.toUpperCase()} (на 30 дней для платных тарифов)`);
      await loadData(true);
    } catch (err: any) {
      setError(err.message || 'Ошибка смены роли');
    } finally {
      setActionLoading(null);
    }
  };

  const handleExtendSubscription = async (targetUserId: string, days: number = 30) => {
    if (!currentUser) return;
    setActionLoading(`sub-${targetUserId}`);
    try {
      const res = await adminApiService.extendSubscription(currentUser.id, targetUserId, days);
      showNotification(res.message || `Подписка успешно продлена на ${days} дн.`);
      await loadData(true);
    } catch (err: any) {
      setError(err.message || 'Ошибка продления подписки');
    } finally {
      setActionLoading(null);
    }
  };

  const handleSaveBalance = async () => {
    if (!currentUser || !editingBalanceUser) return;
    const val = parseFloat(newBalanceInput);
    if (isNaN(val) || val < 0) {
      setError('Укажите корректный баланс');
      return;
    }

    setActionLoading(`balance-${editingBalanceUser.id}`);
    try {
      await adminApiService.updateUserBalance(currentUser.id, editingBalanceUser.id, val);
      showNotification(`Баланс ${editingBalanceUser.email} обновлен`);
      setEditingBalanceUser(null);
      await loadData(true);
    } catch (err: any) {
      setError(err.message || 'Ошибка обновления баланса');
    } finally {
      setActionLoading(null);
    }
  };

  const handleDeleteUser = async (targetUserId: string, email: string) => {
    if (!currentUser) return;
    if (targetUserId === currentUser.id) {
      setError('Вы не можете удалить собственный аккаунт администратора');
      return;
    }
    const confirmed = window.confirm(`Вы действительно хотите удалить пользователя ${email} и все его данные?`);
    if (!confirmed) return;

    setActionLoading(`del-${targetUserId}`);
    try {
      await adminApiService.deleteUser(currentUser.id, targetUserId);
      showNotification(`Пользователь ${email} удален`);
      await loadData(true);
    } catch (err: any) {
      setError(err.message || 'Ошибка удаления пользователя');
    } finally {
      setActionLoading(null);
    }
  };

  const handleInspectLogs = async (botId: string, ticker?: string) => {
    if (!currentUser) return;
    setLoadingLogs(true);
    setInspectedBotLogs({ botId, ticker, logs: [] });
    try {
      const logs = await adminApiService.getLogs(currentUser.id, botId, 100);
      setInspectedBotLogs({ botId, ticker, logs });
    } catch (err: any) {
      setError('Не удалось получить логи: ' + err.message);
    } finally {
      setLoadingLogs(false);
    }
  };

  const handleDownloadFullLog = async (botId: string, ticker?: string) => {
    if (!currentUser) return;
    setDownloadingLogs(true);
    try {
      await adminApiService.downloadFullLogs(currentUser.id, botId, ticker);
      setSuccessMessage(`Полный лог робота ${ticker || botId} успешно скачан`);
      setTimeout(() => setSuccessMessage(null), 4000);
    } catch (err: any) {
      setError(err.message || 'Ошибка скачивания файла логов');
    } finally {
      setDownloadingLogs(false);
    }
  };

  // --- ACCESS CONTROL CHECK ---
  if (!currentUser) {
    return (
      <div className="min-h-[80vh] flex items-center justify-center px-4">
        <div className="max-w-md w-full bg-white dark:bg-slate-900 p-8 rounded-2xl border border-gray-200 dark:border-transparent shadow-xl text-center">
          <div className="w-16 h-16 bg-rose-50 dark:bg-rose-950/60 text-rose-600 dark:text-rose-400 rounded-2xl flex items-center justify-center mx-auto mb-4 border border-rose-200 dark:border-transparent">
            <Lock className="w-8 h-8" />
          </div>
          <h2 className="text-xl font-bold text-gray-900 dark:text-white mb-2">Панель управления /cp</h2>
          <p className="text-sm text-gray-600 dark:text-slate-400 mb-6">
            Для доступа к панели администратора необходимо авторизоваться под учетной записью с правами администратора.
          </p>
          <button
            onClick={onNavigateToDashboard}
            className="w-full py-2.5 px-4 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-medium text-sm transition-colors cursor-pointer"
          >
            Войти в систему
          </button>
        </div>
      </div>
    );
  }

  if (!isAdmin) {
    return (
      <div className="min-h-[80vh] flex items-center justify-center px-4">
        <div className="max-w-lg w-full bg-white dark:bg-slate-900 p-8 rounded-2xl border border-gray-200 dark:border-transparent shadow-xl text-center">
          <div className="w-16 h-16 bg-amber-50 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400 rounded-2xl flex items-center justify-center mx-auto mb-4 border border-amber-200 dark:border-transparent">
            <ShieldAlert className="w-8 h-8" />
          </div>
          <h2 className="text-xl font-bold text-gray-900 dark:text-white mb-2">Доступ ограничен (HTTP 403)</h2>
          <p className="text-sm text-gray-600 dark:text-slate-400 mb-4">
            Панель управления <code className="bg-gray-100 dark:bg-slate-800 px-1.5 py-0.5 rounded text-xs">/cp</code> доступна только администраторам платформы.
          </p>
          <div className="bg-gray-50 dark:bg-slate-800/60 p-3.5 rounded-xl border border-gray-200 dark:border-transparent text-left text-xs mb-6 space-y-1">
            <div className="text-gray-500 dark:text-slate-400">Текущий пользователь: <span className="font-semibold text-gray-800 dark:text-slate-200">{currentUser.email}</span></div>
            <div className="text-gray-500 dark:text-slate-400">Роль в системе: <span className="font-semibold text-amber-600 uppercase">{currentUser.role || 'trader'}</span></div>
          </div>
          <button
            onClick={onNavigateToDashboard}
            className="flex items-center justify-center gap-2 w-full py-2.5 px-4 bg-gray-900 hover:bg-gray-800 dark:bg-slate-800 dark:hover:bg-slate-700 text-white rounded-xl font-medium text-sm transition-colors cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Вернуться на главную панель</span>
          </button>
        </div>
      </div>
    );
  }

  // Filtered lists
  const filteredFleet = fleet.filter((item) => {
    const matchSearch = 
      item.ticker.toLowerCase().includes(fleetSearch.toLowerCase()) ||
      item.name.toLowerCase().includes(fleetSearch.toLowerCase()) ||
      item.userEmail.toLowerCase().includes(fleetSearch.toLowerCase()) ||
      item.botId.toLowerCase().includes(fleetSearch.toLowerCase());
    
    if (!matchSearch) return false;
    if (fleetFilterStatus === 'running') return item.isRunning;
    if (fleetFilterStatus === 'stopped') return !item.isRunning;
    return true;
  });

  const filteredUsers = users.filter((u) => {
    const matchSearch = 
      u.email.toLowerCase().includes(userSearch.toLowerCase()) ||
      (u.name && u.name.toLowerCase().includes(userSearch.toLowerCase()));
    if (!matchSearch) return false;
    if (userRoleFilter !== 'all') return u.role === userRoleFilter;
    return true;
  });

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
      
      {/* TOP HEADER / BAR */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3.5 sm:gap-4 bg-white dark:bg-slate-900 p-4 sm:p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs">
        <div className="flex items-start sm:items-center gap-3">
          <div className="w-10 h-10 sm:w-11 sm:h-11 bg-rose-50 dark:bg-rose-950/70 text-rose-600 dark:text-rose-400 rounded-xl flex items-center justify-center border border-rose-200 dark:border-transparent shadow-2xs shrink-0">
            <ShieldCheck className="w-5 h-5 sm:w-6 sm:h-6" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between sm:justify-start gap-2">
              <h1 className="text-base sm:text-xl font-bold text-gray-900 dark:text-white leading-tight">
                Панель управления платформой
              </h1>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-transparent shrink-0">
                /cp
              </span>
            </div>
            <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5 leading-snug">
              Мониторинг пула торговых процессов, аккаунтов и состояния хост-системы
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 w-full sm:w-auto pt-1 sm:pt-0 border-t border-gray-100 dark:border-slate-800/80 sm:border-t-0">
          <button
            onClick={() => loadData()}
            disabled={loading}
            className="flex-1 sm:flex-initial flex items-center justify-center gap-1.5 h-9 px-3 text-xs font-medium text-gray-700 dark:text-slate-300 bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 rounded-xl transition-colors whitespace-nowrap cursor-pointer"
            title="Обновить метрики"
          >
            <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${loading ? 'animate-spin' : ''}`} />
            <span>Обновить</span>
          </button>

          <button
            onClick={() => setShowEmergencyStopModal(true)}
            disabled={actionLoading === 'emergency-stop' || overview?.bots.activeProcesses === 0}
            className="flex-1 sm:flex-initial flex items-center justify-center gap-1.5 h-9 px-3.5 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 active:scale-95 rounded-xl transition-all shadow-xs disabled:opacity-50 whitespace-nowrap cursor-pointer"
            title="Принудительно остановить все запущенные боты на сервере"
          >
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            {actionLoading === 'emergency-stop' ? (
              <span>Остановка...</span>
            ) : (
              <>
                <span className="sm:hidden">Kill All</span>
                <span className="hidden sm:inline">Kill All (Стоп всех)</span>
              </>
            )}
          </button>

          <button
            onClick={onNavigateToDashboard}
            className="flex items-center justify-center gap-1.5 h-9 px-3 text-xs font-medium text-gray-600 dark:text-slate-400 bg-gray-100 sm:bg-transparent dark:bg-slate-800 sm:dark:bg-transparent hover:text-indigo-600 dark:hover:text-indigo-400 rounded-xl transition-colors shrink-0 cursor-pointer"
            title="Вернуться в терминал"
          >
            <ArrowLeft className="w-4 h-4" />
            <span className="hidden sm:inline">В терминал</span>
          </button>
        </div>
      </div>

      {/* NOTIFICATIONS & ALERTS */}
      {successMessage && (
        <div className="flex items-center gap-2 p-3 bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-transparent text-emerald-800 dark:text-emerald-300 rounded-xl text-xs font-medium animate-fadeIn">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
          <span>{successMessage}</span>
        </div>
      )}

      {error && (
        <div className="flex items-center justify-between p-3 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-transparent text-rose-800 dark:text-rose-300 rounded-xl text-xs font-medium animate-fadeIn">
          <div className="flex items-center gap-2">
            <XCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
            <span>{error}</span>
          </div>
          <button onClick={() => setError(null)} className="text-rose-600 hover:text-rose-800 text-xs underline">Закрыть</button>
        </div>
      )}

      {/* ADMIN TABS NAVIGATION: MOBILE DROPDOWN (sm:hidden) */}
      <div className="sm:hidden relative">
        <button
          type="button"
          onClick={() => setMobileNavOpen((prev) => !prev)}
          className="w-full flex items-center justify-between gap-3 px-4 py-3 rounded-2xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 shadow-xs text-sm font-semibold text-gray-900 dark:text-white cursor-pointer"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="p-1.5 rounded-lg bg-rose-50 dark:bg-rose-950/70 text-rose-600 dark:text-rose-400 shrink-0">
              {activeTab === 'overview' && <Activity className="w-4 h-4" />}
              {activeTab === 'fleet' && <Bot className="w-4 h-4" />}
              {activeTab === 'users' && <Users className="w-4 h-4" />}
              {activeTab === 'banners' && <Sparkles className="w-4 h-4 text-purple-500" />}
              {activeTab === 'broadcast' && <Mail className="w-4 h-4" />}
              {activeTab === 'analytics' && <TrendingUp className="w-4 h-4" />}
            </span>
            <span className="truncate">
              {activeTab === 'overview' && 'Сводка'}
              {activeTab === 'fleet' && 'Пул роботов'}
              {activeTab === 'users' && 'Пользователи'}
              {activeTab === 'banners' && 'Баннеры'}
              {activeTab === 'broadcast' && 'Рассылка'}
              {activeTab === 'analytics' && 'Аналитика'}
            </span>
            {activeTab === 'fleet' && overview && (
              <span className="px-2 py-0.5 text-xs font-bold rounded-full bg-rose-100 dark:bg-rose-900/80 text-rose-800 dark:text-rose-200">
                {overview.bots.activeProcesses} / {overview.bots.totalConfigured}
              </span>
            )}
            {activeTab === 'users' && users.length > 0 && (
              <span className="px-2 py-0.5 text-xs font-bold rounded-full bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300">
                {users.length}
              </span>
            )}
            {activeTab === 'analytics' && (
              <span className="px-2 py-0.5 text-[10px] font-bold rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300">
                Live
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 text-xs font-medium text-gray-400 dark:text-slate-400 shrink-0">
            <span>Раздел</span>
            <ChevronDown className={`w-4 h-4 transition-transform duration-200 ${mobileNavOpen ? 'rotate-180 text-rose-500' : ''}`} />
          </div>
        </button>

        {mobileNavOpen && (
          <>
            <div
              className="fixed inset-0 z-20"
              onClick={() => setMobileNavOpen(false)}
            />
            <div className="absolute left-0 right-0 mt-2 z-30 bg-white dark:bg-slate-900 rounded-2xl border border-gray-200 dark:border-slate-800 shadow-xl p-1.5 space-y-1">
              <button
                type="button"
                onClick={() => { setActiveTab('overview'); setMobileNavOpen(false); }}
                className={`w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl text-sm font-medium transition-colors cursor-pointer ${
                  activeTab === 'overview'
                    ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 font-semibold'
                    : 'text-gray-700 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Activity className="w-4 h-4" />
                  <span>Сводка</span>
                </span>
                {activeTab === 'overview' && <span className="w-2 h-2 rounded-full bg-rose-500" />}
              </button>

              <button
                type="button"
                onClick={() => { setActiveTab('fleet'); setMobileNavOpen(false); }}
                className={`w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl text-sm font-medium transition-colors cursor-pointer ${
                  activeTab === 'fleet'
                    ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 font-semibold'
                    : 'text-gray-700 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Bot className="w-4 h-4" />
                  <span>Пул роботов</span>
                </span>
                {overview && (
                  <span className="px-2 py-0.5 text-xs font-bold rounded-full bg-rose-100 dark:bg-rose-900/80 text-rose-800 dark:text-rose-200">
                    {overview.bots.activeProcesses} / {overview.bots.totalConfigured}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => { setActiveTab('users'); setMobileNavOpen(false); }}
                className={`w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl text-sm font-medium transition-colors cursor-pointer ${
                  activeTab === 'users'
                    ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 font-semibold'
                    : 'text-gray-700 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Users className="w-4 h-4" />
                  <span>Пользователи</span>
                </span>
                {users.length > 0 && (
                  <span className="px-2 py-0.5 text-xs font-bold rounded-full bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300">
                    {users.length}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => { setActiveTab('banners'); setMobileNavOpen(false); }}
                className={`w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl text-sm font-medium transition-colors cursor-pointer ${
                  activeTab === 'banners'
                    ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 font-semibold'
                    : 'text-gray-700 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Sparkles className="w-4 h-4 text-purple-500" />
                  <span>Баннеры</span>
                </span>
                {activeTab === 'banners' && <span className="w-2 h-2 rounded-full bg-rose-500" />}
              </button>

              <button
                type="button"
                onClick={() => { setActiveTab('broadcast'); setMobileNavOpen(false); }}
                className={`w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl text-sm font-medium transition-colors cursor-pointer ${
                  activeTab === 'broadcast'
                    ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 font-semibold'
                    : 'text-gray-700 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Mail className="w-4 h-4" />
                  <span>Рассылка</span>
                </span>
                {activeTab === 'broadcast' && <span className="w-2 h-2 rounded-full bg-rose-500" />}
              </button>

              <button
                type="button"
                onClick={() => { setActiveTab('analytics'); setMobileNavOpen(false); }}
                className={`w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl text-sm font-medium transition-colors cursor-pointer ${
                  activeTab === 'analytics'
                    ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 font-semibold'
                    : 'text-gray-700 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <TrendingUp className="w-4 h-4" />
                  <span>Аналитика</span>
                </span>
                <span className="px-2 py-0.5 text-[10px] font-bold rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300">
                  Live
                </span>
              </button>
            </div>
          </>
        )}
      </div>

      {/* ADMIN TABS NAVIGATION: DESKTOP (hidden sm:flex) */}
      <div className="hidden sm:flex items-center gap-2 border-b border-gray-200 dark:border-transparent pb-2 overflow-x-auto no-scrollbar">
        <button
          onClick={() => setActiveTab('overview')}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-sm font-medium transition-all whitespace-nowrap cursor-pointer ${
            activeTab === 'overview'
              ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 font-semibold border border-rose-200 dark:border-transparent shadow-2xs'
              : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-800/60'
          }`}
        >
          <Activity className="w-4 h-4" />
          <span>Сводка</span>
        </button>

        <button
          onClick={() => setActiveTab('fleet')}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-sm font-medium transition-all whitespace-nowrap cursor-pointer ${
            activeTab === 'fleet'
              ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 font-semibold border border-rose-200 dark:border-transparent shadow-2xs'
              : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-800/60'
          }`}
        >
          <Bot className="w-4 h-4" />
          <span>Пул роботов</span>
          {overview && (
            <span className="px-1.5 py-0.2 text-xs font-bold rounded-full bg-rose-200 dark:bg-rose-900 text-rose-800 dark:text-rose-200">
              {overview.bots.activeProcesses} / {overview.bots.totalConfigured}
            </span>
          )}
        </button>

        <button
          onClick={() => setActiveTab('users')}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-sm font-medium transition-all whitespace-nowrap cursor-pointer ${
            activeTab === 'users'
              ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 font-semibold border border-rose-200 dark:border-transparent shadow-2xs'
              : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-800/60'
          }`}
        >
          <Users className="w-4 h-4" />
          <span>Пользователи</span>
          {users.length > 0 && (
            <span className="px-1.5 py-0.2 text-xs font-bold rounded-full bg-gray-200 dark:bg-slate-800 text-gray-700 dark:text-slate-300">
              {users.length}
            </span>
          )}
        </button>

        <button
          onClick={() => setActiveTab('banners')}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-sm font-medium transition-all whitespace-nowrap cursor-pointer ${
            activeTab === 'banners'
              ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 font-semibold border border-rose-200 dark:border-transparent shadow-2xs'
              : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-800/60'
          }`}
        >
          <Sparkles className="w-4 h-4 text-purple-500" />
          <span>Баннеры</span>
        </button>

        <button
          onClick={() => setActiveTab('broadcast')}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-sm font-medium transition-all whitespace-nowrap cursor-pointer ${
            activeTab === 'broadcast'
              ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 font-semibold border border-rose-200 dark:border-transparent shadow-2xs'
              : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-800/60'
          }`}
        >
          <Mail className="w-4 h-4" />
          <span>Рассылка</span>
        </button>

        <button
          onClick={() => setActiveTab('analytics')}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-sm font-medium transition-all whitespace-nowrap cursor-pointer ${
            activeTab === 'analytics'
              ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 font-semibold border border-rose-200 dark:border-transparent shadow-2xs'
              : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-800/60'
          }`}
        >
          <TrendingUp className="w-4 h-4" />
          <span>Аналитика</span>
          <span className="px-1.5 py-0.2 text-[10px] font-bold rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-transparent">
            Live
          </span>
        </button>
      </div>

      {/* TAB 1: OVERVIEW */}
      {activeTab === 'overview' && overview && (
        <div className="space-y-6">
          {/* Key KPI Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            
            {/* Active Processes */}
            <div className="bg-white dark:bg-slate-900 p-4 sm:p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Активные процессы</span>
                <div className={`p-2 rounded-xl ${overview.bots.activeProcesses > 0 ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600' : 'bg-gray-100 dark:bg-slate-800 text-gray-400'}`}>
                  <Bot className="w-5 h-5" />
                </div>
              </div>
              <div className="mt-3 flex items-baseline gap-2">
                <span className="text-2xl font-bold text-gray-900 dark:text-white">{overview.bots.activeProcesses}</span>
                <span className="text-xs text-gray-500 dark:text-slate-400">из {overview.bots.totalConfigured} ботов</span>
              </div>
              <div className="mt-2 text-[11px] text-gray-500">
                {overview.bots.activeProcesses > 0 ? 'Python процессы запущены и опрашивают стакан' : 'Нет запущенных торговых процессов'}
              </div>
            </div>

            {/* Total Users */}
            <div className="bg-white dark:bg-slate-900 p-4 sm:p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Пользователи</span>
                <div className="p-2 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600">
                  <Users className="w-5 h-5" />
                </div>
              </div>
              <div className="mt-3 flex items-baseline gap-2">
                <span className="text-2xl font-bold text-gray-900 dark:text-white">{overview.users.total}</span>
                <span className="text-xs text-blue-600 font-semibold">{overview.users.pro} PRO • {overview.users.plus ?? 0} PLUS</span>
              </div>
              <div className="mt-2 text-[11px] text-gray-500">
                БКС токен подключен у: {overview.users.withBcsToken} польз.
              </div>
            </div>

            {/* RAM Usage */}
            <div className="bg-white dark:bg-slate-900 p-4 sm:p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-gray-500 dark:text-slate-400">ОЗУ Сервера (RAM)</span>
                <div className="p-2 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600">
                  <Activity className="w-5 h-5" />
                </div>
              </div>
              <div className="mt-3 flex items-baseline gap-2">
                <span className="text-2xl font-bold text-gray-900 dark:text-white">{overview.system.usedMemMb} МБ</span>
                <span className="text-xs text-gray-500">/ {overview.system.totalMemMb} МБ</span>
              </div>
              <div className="mt-2 w-full bg-gray-100 dark:bg-slate-800 h-1.5 rounded-full overflow-hidden">
                <div 
                  className="bg-indigo-500 h-full rounded-full transition-all duration-500" 
                  style={{ width: `${Math.min(100, Math.round((overview.system.usedMemMb / overview.system.totalMemMb) * 100))}%` }} 
                />
              </div>
              <div className="mt-1.5 text-[11px] text-gray-500 flex flex-wrap justify-between gap-1">
                <span>Роботами: {(overview.bots.totalRamMb || 0).toFixed(1)} МБ</span>
                <span className="font-semibold text-indigo-600 dark:text-indigo-400">
                  {overview.system.totalMemMb > 0 ? (((overview.bots.totalRamMb || 0) / overview.system.totalMemMb) * 100).toFixed(1) : 0}%
                </span>
              </div>
            </div>

            {/* Disk & Logs Storage */}
            <div className="bg-white dark:bg-slate-900 p-4 sm:p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Хранилище данных</span>
                <div className="p-2 rounded-xl bg-amber-50 dark:bg-amber-950/60 text-amber-600">
                  <HardDrive className="w-5 h-5" />
                </div>
              </div>
              <div className="mt-3 flex items-baseline gap-2">
                <span className="text-2xl font-bold text-gray-900 dark:text-white">
                  {(parseFloat(overview.storage.botDataMb) + parseFloat(overview.storage.logsMb)).toFixed(1)} МБ
                </span>
                <span className="text-xs text-gray-500">логи + state</span>
              </div>
              <div className="mt-2 text-[11px] text-gray-500">
                Логи: {overview.storage.logsMb} МБ • Данные: {overview.storage.botDataMb} МБ
              </div>
            </div>
          </div>

          {/* Dedicated Fleet Resource Summary: Aggregated CPU & RAM */}
          <div className="bg-gradient-to-r from-rose-50/70 via-indigo-50/30 to-slate-50/70 dark:from-rose-950/30 dark:via-indigo-950/20 dark:to-slate-900/40 p-4 sm:p-5 rounded-2xl border border-rose-200/80 dark:border-transparent shadow-xs">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-rose-500 text-white shadow-2xs shrink-0">
                  <Cpu className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-gray-900 dark:text-white">
                    Суммарные ресурсы активных роботов (Fleet Workload)
                  </h3>
                  <p className="text-xs text-gray-500 dark:text-slate-400">
                    Реальное совокупное потребление вычислительных ресурсов процессами Python в ОС
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-white dark:bg-slate-800 border border-gray-200 dark:border-transparent text-gray-700 dark:text-slate-300 shadow-2xs">
                  <span className={`w-2 h-2 rounded-full ${overview.bots.activeProcesses > 0 ? 'bg-emerald-500 animate-pulse' : 'bg-gray-400'}`} />
                  {overview.bots.activeProcesses} {overview.bots.activeProcesses === 1 ? 'активный процесс' : 'активных процессов'}
                </span>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-1">
              {/* Fleet Total CPU */}
              <div className="bg-white dark:bg-slate-800/60 p-4 rounded-xl border border-gray-200/80 dark:border-transparent">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-gray-600 dark:text-slate-400 flex items-center gap-1.5">
                    <Cpu className="w-4 h-4 text-rose-500" />
                    Суммарный CPU роботов
                  </span>
                  <span className="text-[11px] px-2 py-0.5 rounded-md bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 font-bold font-mono">
                    {overview.bots.totalCpuPercent !== undefined ? `${overview.bots.totalCpuPercent.toFixed(1)}%` : '0.0%'}
                  </span>
                </div>
                <div className="mt-3 flex items-baseline gap-2">
                  <span className="text-3xl font-extrabold text-gray-900 dark:text-white font-mono">
                    {overview.bots.totalCpuPercent !== undefined ? `${overview.bots.totalCpuPercent.toFixed(1)}%` : '0.0%'}
                  </span>
                  <span className="text-xs text-gray-500">
                    от доступных {overview.system.cpuCount} ядер CPU
                  </span>
                </div>
                <div className="mt-2 w-full bg-gray-100 dark:bg-slate-800 h-2 rounded-full overflow-hidden">
                  <div 
                    className="bg-rose-500 h-full rounded-full transition-all duration-500" 
                    style={{ width: `${Math.min(100, Math.max(2, (overview.bots.totalCpuPercent || 0) / (overview.system.cpuCount || 1)))}%` }}
                  />
                </div>
                <div className="mt-2 text-[11px] text-gray-500 flex flex-wrap justify-between gap-1">
                  <span>
                    {overview.bots.activeProcesses > 0
                      ? `~${((overview.bots.totalCpuPercent || 0) / overview.bots.activeProcesses).toFixed(2)}% в среднем на 1 бота`
                      : 'Все торговые роботы остановлены'}
                  </span>
                  <span className="text-gray-400">ядер хоста: {overview.system.cpuCount}</span>
                </div>
              </div>

              {/* Fleet Total RAM */}
              <div className="bg-white dark:bg-slate-800/60 p-4 rounded-xl border border-gray-200/80 dark:border-transparent">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-gray-600 dark:text-slate-400 flex items-center gap-1.5">
                    <Activity className="w-4 h-4 text-indigo-500" />
                    Суммарная RAM роботов
                  </span>
                  <span className="text-[11px] px-2 py-0.5 rounded-md bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 font-bold font-mono">
                    {overview.bots.totalRamMb !== undefined ? `${overview.bots.totalRamMb.toFixed(1)} МБ` : '0.0 МБ'}
                  </span>
                </div>
                <div className="mt-3 flex items-baseline gap-2">
                  <span className="text-3xl font-extrabold text-gray-900 dark:text-white font-mono">
                    {overview.bots.totalRamMb !== undefined ? `${overview.bots.totalRamMb.toFixed(1)} МБ` : '0.0 МБ'}
                  </span>
                  <span className="text-xs text-gray-500">
                    из {overview.system.totalMemMb} МБ сервера ({overview.system.totalMemMb > 0 ? (((overview.bots.totalRamMb || 0) / overview.system.totalMemMb) * 100).toFixed(1) : 0}%)
                  </span>
                </div>
                <div className="mt-2 w-full bg-gray-100 dark:bg-slate-800 h-2 rounded-full overflow-hidden">
                  <div 
                    className="bg-indigo-500 h-full rounded-full transition-all duration-500" 
                    style={{ width: `${Math.min(100, Math.max(2, overview.system.totalMemMb > 0 ? ((overview.bots.totalRamMb || 0) / overview.system.totalMemMb) * 100 : 0))}%` }}
                  />
                </div>
                <div className="mt-2 text-[11px] text-gray-500 flex flex-wrap justify-between gap-1">
                  <span>
                    {overview.bots.activeProcesses > 0
                      ? `~${((overview.bots.totalRamMb || 0) / overview.bots.activeProcesses).toFixed(1)} МБ в среднем на 1 бота`
                      : 'Память процессами не потребляется'}
                  </span>
                  <span className="text-gray-400">доля от RAM: {overview.system.totalMemMb > 0 ? (((overview.bots.totalRamMb || 0) / overview.system.totalMemMb) * 100).toFixed(1) : 0}%</span>
                </div>
              </div>
            </div>
          </div>

          {/* Quick Actions & Fleet Status Preview */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            
            {/* Live Active Fleet Quick List */}
            <div className="lg:col-span-2 bg-white dark:bg-slate-900 p-4 sm:p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs">
              <div className="flex items-start sm:items-center justify-between gap-2 mb-4">
                <div>
                  <h3 className="text-sm font-bold text-gray-900 dark:text-white">Активные торговые процессы сейчас</h3>
                  <p className="text-xs text-gray-500">Процессы martingale_v3.py в операционной системе</p>
                </div>
                <button
                  onClick={() => setActiveTab('fleet')}
                  className="text-xs font-medium text-rose-600 dark:text-rose-400 hover:underline flex items-center gap-1 cursor-pointer shrink-0 ml-2"
                >
                  <span>Весь пул</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>

              {fleet.filter(f => f.isRunning).length === 0 ? (
                <div className="py-10 text-center text-gray-400 text-xs">
                  В данный момент нет запущенных процессов.
                </div>
              ) : (
                <div className="space-y-2.5">
                  {fleet.filter(f => f.isRunning).slice(0, 5).map((b) => (
                    <div key={b.botId} className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3 bg-gray-50 dark:bg-slate-800/60 rounded-xl border border-gray-200 dark:border-transparent text-xs">
                      <div className="flex items-start sm:items-center gap-3 min-w-0 flex-1">
                        <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse shrink-0 mt-1 sm:mt-0" />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                            <span className="font-bold text-gray-900 dark:text-white shrink-0">{b.ticker}</span>
                            <span className="text-gray-400 shrink-0">PID: {b.pid}</span>
                            {b.cpuPercent != null && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 font-mono font-semibold shrink-0">
                                CPU: {b.cpuPercent.toFixed(1)}%
                              </span>
                            )}
                            {b.memoryRssMb != null && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 font-mono font-semibold shrink-0">
                                RAM: {b.memoryRssMb.toFixed(1)} МБ
                              </span>
                            )}
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-200 dark:bg-slate-800 text-gray-600 dark:text-slate-300 truncate max-w-[130px] sm:max-w-[200px]" title={b.userEmail}>
                              {b.userEmail}
                            </span>
                          </div>
                          <div className="text-[11px] text-gray-500 dark:text-slate-400 truncate mt-1" title={b.lastLog || 'Процесс активен'}>
                            {b.lastLog || 'Процесс активен'}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 self-end sm:self-center shrink-0">
                        <button
                          onClick={() => handleInspectLogs(b.botId)}
                          className="px-2.5 py-1 text-xs bg-gray-200 dark:bg-slate-800 hover:bg-gray-300 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-200 rounded-lg cursor-pointer transition-colors"
                        >
                          Логи
                        </button>
                        <button
                          onClick={() => handleStopBot(b.botId)}
                          disabled={actionLoading === `stop-${b.botId}`}
                          className="px-2.5 py-1 text-xs bg-rose-100 dark:bg-rose-950/70 hover:bg-rose-200 text-rose-700 dark:text-rose-300 rounded-lg cursor-pointer transition-colors"
                        >
                          {actionLoading === `stop-${b.botId}` ? '...' : 'Стоп'}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Server Quick Info */}
            <div className="bg-white dark:bg-slate-900 p-4 sm:p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs space-y-4">
              <h3 className="text-sm font-bold text-gray-900 dark:text-white">Спецификация окружения</h3>
              
              <div className="space-y-2.5 text-xs">
                <div className="flex justify-between items-center py-1 border-b border-gray-100 dark:border-transparent gap-2">
                  <span className="text-gray-500 shrink-0">ОС платформы:</span>
                  <span className="font-medium text-gray-800 dark:text-slate-200 text-right truncate max-w-[60%] sm:max-w-[70%]" title={`${overview.system.platform} (${overview.system.osType})`}>
                    {overview.system.platform} ({overview.system.osType})
                  </span>
                </div>
                <div className="flex justify-between items-center py-1 border-b border-gray-100 dark:border-transparent gap-2">
                  <span className="text-gray-500 shrink-0">Ядер CPU:</span>
                  <span className="font-medium text-gray-800 dark:text-slate-200">{overview.system.cpuCount} Core</span>
                </div>
                <div className="flex justify-between items-center py-1 border-b border-gray-100 dark:border-transparent gap-2">
                  <span className="text-gray-500 shrink-0">Load Average (1/5/15м):</span>
                  <span className="font-mono font-medium text-gray-800 dark:text-slate-200">
                    {overview.system.loadAvg.map(n => n.toFixed(2)).join(' / ')}
                  </span>
                </div>
                <div className="flex justify-between items-center py-1 border-b border-gray-100 dark:border-transparent gap-2">
                  <span className="text-gray-500 shrink-0">Свободная RAM хоста:</span>
                  <span className="font-mono font-semibold text-emerald-600 dark:text-emerald-400">{overview.system.freeMemMb} МБ</span>
                </div>
                <div className="flex justify-between items-center py-1 border-b border-gray-100 dark:border-transparent gap-2">
                  <span className="text-gray-500 shrink-0">Память Node RSS:</span>
                  <span className="font-mono font-medium text-gray-800 dark:text-slate-200">{overview.system.processRssMb} МБ</span>
                </div>
                <div className="flex justify-between items-center py-1 border-b border-gray-100 dark:border-transparent gap-2">
                  <span className="text-gray-500 shrink-0">Node.js:</span>
                  <span className="font-mono font-medium text-gray-800 dark:text-slate-200">{overview.system.nodeVersion}</span>
                </div>
                <div className="flex justify-between items-center py-1 gap-2">
                  <span className="text-gray-500 shrink-0">Аптайм сервера:</span>
                  <span className="font-medium text-gray-800 dark:text-slate-200">
                    {Math.floor(overview.system.uptimeSeconds / 3600)} ч {Math.floor((overview.system.uptimeSeconds % 3600) / 60)} мин
                  </span>
                </div>
              </div>

              <div className="pt-2 border-t border-gray-100 dark:border-slate-800/80 space-y-2">
                <div className="text-[11px] font-semibold text-gray-500 dark:text-slate-400 flex items-center gap-1.5">
                  <Database className="w-3.5 h-3.5 text-amber-500" />
                  <span>Рабочие каталоги диска</span>
                </div>
                <div className="grid grid-cols-3 gap-2 text-center">
                  <div className="p-2 rounded-xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200/70 dark:border-transparent">
                    <div className="text-[10px] text-gray-400 font-mono">/bot_data</div>
                    <div className="text-xs font-mono font-bold text-indigo-600 dark:text-indigo-400 mt-0.5">{overview.storage.botDataMb} МБ</div>
                  </div>
                  <div className="p-2 rounded-xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200/70 dark:border-transparent">
                    <div className="text-[10px] text-gray-400 font-mono">/logs</div>
                    <div className="text-xs font-mono font-bold text-amber-600 dark:text-amber-400 mt-0.5">{overview.storage.logsMb} МБ</div>
                  </div>
                  <div className="p-2 rounded-xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200/70 dark:border-transparent">
                    <div className="text-[10px] text-gray-400 font-mono">/state</div>
                    <div className="text-xs font-mono font-bold text-emerald-600 dark:text-emerald-400 mt-0.5">{overview.storage.stateMb} МБ</div>
                  </div>
                </div>
              </div>
            </div>

          </div>
        </div>
      )}

      {/* TAB 2: FLEET POOL */}
      {activeTab === 'fleet' && (
        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs space-y-4">
          
          {/* Controls Bar */}
          <div className="flex flex-col sm:flex-row gap-3 items-center justify-between">
            <div className="relative w-full sm:w-80">
              <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                type="text"
                value={fleetSearch}
                onChange={(e) => setFleetSearch(e.target.value)}
                placeholder="Поиск по тикеру, email, id..."
                className="w-full pl-9 pr-3 py-2 text-xs rounded-xl bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-transparent text-gray-900 dark:text-white focus:outline-none focus:border-rose-500"
              />
            </div>

            <div className="flex items-center gap-2 w-full sm:w-auto">
              <div className="hidden lg:flex items-center gap-2 px-3 py-1.5 rounded-xl bg-gray-100 dark:bg-slate-800 border border-gray-200/80 dark:border-transparent text-[11px]">
                <span className="text-gray-500">Нагрузка активных:</span>
                <span className="font-mono font-semibold text-rose-600 dark:text-rose-400">
                  CPU: {fleet.reduce((acc, f) => acc + (f.isRunning && f.cpuPercent ? f.cpuPercent : 0), 0).toFixed(1)}%
                </span>
                <span className="text-gray-300 dark:text-slate-700">•</span>
                <span className="font-mono font-semibold text-indigo-600 dark:text-indigo-400">
                  RAM: {fleet.reduce((acc, f) => acc + (f.isRunning && f.memoryRssMb ? f.memoryRssMb : 0), 0).toFixed(1)} МБ
                </span>
              </div>

              <span className="text-xs text-gray-500 hidden sm:inline">Статус:</span>
              <div className="flex items-center gap-1 bg-gray-100 dark:bg-slate-800 p-1 rounded-xl text-xs">
                <button
                  onClick={() => setFleetFilterStatus('all')}
                  className={`px-3 py-1 rounded-lg transition-colors cursor-pointer ${fleetFilterStatus === 'all' ? 'bg-white dark:bg-slate-700/80 shadow-2xs font-semibold text-gray-900 dark:text-white' : 'text-gray-500'}`}
                >
                  Все ({fleet.length})
                </button>
                <button
                  onClick={() => setFleetFilterStatus('running')}
                  className={`px-3 py-1 rounded-lg transition-colors cursor-pointer ${fleetFilterStatus === 'running' ? 'bg-white dark:bg-slate-700/80 shadow-2xs font-semibold text-emerald-600' : 'text-gray-500'}`}
                >
                  Онлайн ({fleet.filter(f => f.isRunning).length})
                </button>
                <button
                  onClick={() => setFleetFilterStatus('stopped')}
                  className={`px-3 py-1 rounded-lg transition-colors cursor-pointer ${fleetFilterStatus === 'stopped' ? 'bg-white dark:bg-slate-700/80 shadow-2xs font-semibold text-gray-600 dark:text-slate-300' : 'text-gray-500'}`}
                >
                  Стоп ({fleet.filter(f => !f.isRunning).length})
                </button>
              </div>

              {fleet.filter(f => !f.isRunning).length > 2 && (
                <button
                  onClick={handleCleanGhostBots}
                  disabled={actionLoading === 'clean-ghosts'}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-amber-700 dark:text-amber-300 bg-amber-50 hover:bg-amber-100 dark:bg-amber-950/50 dark:hover:bg-amber-900/60 border border-amber-200 dark:border-amber-800 rounded-xl transition-colors cursor-pointer"
                  title="Удалить неактивные архивные конфигурации ботов, оставив только работающие процессы и шаблоны"
                >
                  <Trash2 className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                  <span>{actionLoading === 'clean-ghosts' ? 'Очистка...' : 'Очистить неактивных'}</span>
                </button>
              )}
            </div>
          </div>

          {/* Fleet Table */}
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-gray-50 dark:bg-slate-800/60 text-gray-500 uppercase tracking-wider font-semibold border-b border-gray-200 dark:border-transparent">
                <tr>
                  <th className="py-3 px-3">Статус</th>
                  <th className="py-3 px-3">Тикер / Имя</th>
                  <th className="py-3 px-3">Владелец</th>
                  <th className="py-3 px-3">PID</th>
                  <th className="py-3 px-3">CPU</th>
                  <th className="py-3 px-3">RAM</th>
                  <th className="py-3 px-3">Параметры</th>
                  <th className="py-3 px-3">Аптайм</th>
                  <th className="py-3 px-3 text-right">Управление</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-slate-800/50">
                {filteredFleet.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="py-8 text-center text-gray-400">
                      Роботы по заданному фильтру не найдены
                    </td>
                  </tr>
                ) : (
                  filteredFleet.map((bot) => (
                    <tr key={bot.botId} className="hover:bg-gray-50/50 dark:hover:bg-slate-800/30 transition-colors">
                      <td className="py-3 px-3 whitespace-nowrap">
                        {bot.isRunning ? (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 border border-emerald-200 dark:border-transparent">
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                            Онлайн
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 border border-gray-200 dark:border-transparent">
                            Остановлен
                          </span>
                        )}
                      </td>
                      
                      <td className="py-3 px-3 whitespace-nowrap">
                        <div className="font-bold text-gray-900 dark:text-white">{bot.ticker}</div>
                        <div className="text-[10px] text-gray-400 truncate max-w-[140px]">{bot.name}</div>
                      </td>

                      <td className="py-3 px-3 whitespace-nowrap">
                        <div className="font-medium text-gray-800 dark:text-slate-200">{bot.userName || 'Пользователь'}</div>
                        <div className="text-[10px] text-gray-400">{bot.userEmail}</div>
                      </td>

                      <td className="py-3 px-3 whitespace-nowrap font-mono text-[11px]">
                        {bot.pid ? (
                          <span className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-slate-800 text-indigo-600 dark:text-indigo-400 font-bold">
                            {bot.pid}
                          </span>
                        ) : (
                          <span className="text-gray-400">—</span>
                        )}
                      </td>

                      <td className="py-3 px-3 whitespace-nowrap font-mono text-[11px]">
                        {bot.isRunning && bot.cpuPercent != null ? (
                          <span className={`inline-flex items-center px-2 py-0.5 rounded font-semibold ${
                            bot.cpuPercent > 10 
                              ? 'bg-amber-100 dark:bg-amber-950/70 text-amber-700 dark:text-amber-300' 
                              : 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300'
                          }`}>
                            {bot.cpuPercent.toFixed(1)}%
                          </span>
                        ) : (
                          <span className="text-gray-400">—</span>
                        )}
                      </td>

                      <td className="py-3 px-3 whitespace-nowrap font-mono text-[11px]">
                        {bot.isRunning && bot.memoryRssMb != null ? (
                          <span className="inline-flex items-center px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 font-semibold">
                            {bot.memoryRssMb.toFixed(1)} МБ
                          </span>
                        ) : (
                          <span className="text-gray-400">—</span>
                        )}
                      </td>

                      <td className="py-3 px-3 whitespace-nowrap text-[11px]">
                        {(bot.botType === 'multik' || bot.botType === 'futures') ? (
                          <div className="flex items-center gap-1.5 flex-wrap max-w-xs">
                            <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider border ${
                              bot.botType === 'futures'
                                ? 'bg-cyan-100 dark:bg-cyan-950/70 text-cyan-700 dark:text-cyan-300 border-cyan-200 dark:border-cyan-800'
                                : 'bg-purple-100 dark:bg-purple-950/70 text-purple-700 dark:text-purple-300 border-purple-200 dark:border-purple-800'
                            }`}>
                              {bot.botType === 'futures' ? `FUTURES ${bot.classCode || 'SPBFUT'}` : 'MULTIK'}
                            </span>
                            <span className="font-semibold text-gray-700 dark:text-slate-300">
                              {bot.timeframe || 'H1'}
                            </span>
                            <span className="text-gray-400">•</span>
                            <span className={`font-semibold ${bot.tradeMode === 'short' ? 'text-rose-600 dark:text-rose-400' : bot.tradeMode === 'both' ? 'text-indigo-600 dark:text-indigo-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                              {(bot.tradeMode || 'BOTH').toUpperCase()}
                            </span>
                            <span className="text-gray-400">•</span>
                            <span className="text-gray-600 dark:text-slate-400" title={`Стратегии: ${(bot.strategies || []).join(', ')}`}>
                              {bot.botType === 'futures' ? 'ГО' : 'Поз'}:{bot.maxPositionPercent ?? 50}%
                            </span>
                            {bot.botType === 'futures' && Boolean(bot.maxContracts && bot.maxContracts > 0) && (
                              <>
                                <span className="text-gray-400">•</span>
                                <span className="text-cyan-700 dark:text-cyan-300">
                                  Макс:{bot.maxContracts}к
                                </span>
                              </>
                            )}
                            {Boolean(bot.dailyLossLimit && bot.dailyLossLimit > 0) && (
                              <>
                                <span className="text-gray-400">•</span>
                                <span className="text-amber-600 dark:text-amber-400" title={`Дневной лимит убытка: ${bot.dailyLossLimit} ₽`}>
                                  Лимит:-{bot.dailyLossLimit}₽
                                </span>
                              </>
                            )}
                          </div>
                        ) : (
                          <span className="text-gray-600 dark:text-slate-400 font-mono">
                            E:{bot.E ? bot.E.toLocaleString('ru-RU') : '0'}₽ • P:{bot.P}% • Z:{bot.Z}% • C:{bot.C}x
                          </span>
                        )}
                      </td>

                      <td className="py-3 px-3 whitespace-nowrap text-gray-500">
                        {bot.isRunning && bot.uptimeSeconds ? `${Math.floor(bot.uptimeSeconds / 60)} мин` : '—'}
                      </td>

                      <td className="py-3 px-3 whitespace-nowrap text-right space-x-1.5">
                        <button
                          onClick={() => handleInspectLogs(bot.botId, bot.ticker)}
                          className="px-2.5 py-1 text-xs bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-300 rounded-lg cursor-pointer transition-colors"
                          title="Просмотреть логи"
                        >
                          Логи
                        </button>

                        <button
                          onClick={() => handleDownloadFullLog(bot.botId, bot.ticker)}
                          disabled={downloadingLogs}
                          className="p-1 text-gray-400 hover:text-indigo-600 dark:text-slate-400 dark:hover:text-indigo-400 rounded-lg cursor-pointer transition-colors inline-flex items-center"
                          title="Скачать полный файл логов (.log)"
                        >
                          <Download className="w-3.5 h-3.5" />
                        </button>

                        {bot.isRunning ? (
                          <button
                            onClick={() => handleStopBot(bot.botId)}
                            disabled={actionLoading === `stop-${bot.botId}`}
                            className="px-2.5 py-1 text-xs bg-rose-50 dark:bg-rose-950/70 hover:bg-rose-100 dark:hover:bg-rose-900 text-rose-700 dark:text-rose-300 font-semibold rounded-lg cursor-pointer transition-colors"
                          >
                            {actionLoading === `stop-${bot.botId}` ? '...' : 'Стоп'}
                          </button>
                        ) : (
                          <button
                            onClick={() => handleStartBot(bot.botId)}
                            disabled={actionLoading === `start-${bot.botId}`}
                            className="px-2.5 py-1 text-xs bg-emerald-50 dark:bg-emerald-950/70 hover:bg-emerald-100 dark:hover:bg-emerald-900 text-emerald-700 dark:text-emerald-300 font-semibold rounded-lg cursor-pointer transition-colors"
                          >
                            {actionLoading === `start-${bot.botId}` ? '...' : 'Старт'}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 3: USERS MANAGEMENT */}
      {activeTab === 'users' && (
        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs space-y-4">
          
          {/* Controls Bar */}
          <div className="flex flex-col sm:flex-row gap-3 items-center justify-between">
            <div className="relative w-full sm:w-80">
              <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                type="text"
                value={userSearch}
                onChange={(e) => setUserSearch(e.target.value)}
                placeholder="Поиск по email или имени..."
                className="w-full pl-9 pr-3 py-2 text-xs rounded-xl bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-transparent text-gray-900 dark:text-white focus:outline-none focus:border-rose-500"
              />
            </div>

            <div className="flex items-center gap-2 w-full sm:w-auto">
              <span className="text-xs text-gray-500 hidden sm:inline">Роль:</span>
              <div className="flex items-center gap-1 bg-gray-100 dark:bg-slate-800 p-1 rounded-xl text-xs">
                <button
                  onClick={() => setUserRoleFilter('all')}
                  className={`px-3 py-1 rounded-lg transition-colors cursor-pointer ${userRoleFilter === 'all' ? 'bg-white dark:bg-slate-700/80 shadow-2xs font-semibold text-gray-900 dark:text-white' : 'text-gray-500'}`}
                >
                  Все ({users.length})
                </button>
                <button
                  onClick={() => setUserRoleFilter('admin')}
                  className={`px-3 py-1 rounded-lg transition-colors cursor-pointer ${userRoleFilter === 'admin' ? 'bg-white dark:bg-slate-700/80 shadow-2xs font-semibold text-rose-600' : 'text-gray-500'}`}
                >
                  Админы ({users.filter(u => u.role === 'admin').length})
                </button>
                <button
                  onClick={() => setUserRoleFilter('pro')}
                  className={`px-3 py-1 rounded-lg transition-colors cursor-pointer ${userRoleFilter === 'pro' ? 'bg-white dark:bg-slate-700/80 shadow-2xs font-semibold text-blue-600' : 'text-gray-500'}`}
                >
                  PRO ({users.filter(u => u.role === 'pro').length})
                </button>
                <button
                  onClick={() => setUserRoleFilter('plus')}
                  className={`px-3 py-1 rounded-lg transition-colors cursor-pointer ${userRoleFilter === 'plus' ? 'bg-white dark:bg-slate-700/80 shadow-2xs font-semibold text-indigo-600 dark:text-indigo-400' : 'text-gray-500'}`}
                >
                  Plus ({users.filter(u => u.role === 'plus').length})
                </button>
                <button
                  onClick={() => setUserRoleFilter('trader')}
                  className={`px-3 py-1 rounded-lg transition-colors cursor-pointer ${userRoleFilter === 'trader' ? 'bg-white dark:bg-slate-700/80 shadow-2xs font-semibold text-gray-600 dark:text-slate-300' : 'text-gray-500'}`}
                >
                  Трейдеры ({users.filter(u => u.role === 'trader').length})
                </button>
              </div>
            </div>
          </div>

          {/* Users Table */}
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-gray-50 dark:bg-slate-800/60 text-gray-500 uppercase tracking-wider font-semibold border-b border-gray-200 dark:border-transparent">
                <tr>
                  <th className="py-3 px-3">Пользователь</th>
                  <th className="py-3 px-3">Текущая роль</th>
                  <th className="py-3 px-3">Мои токены</th>
                  <th className="py-3 px-3">Боты</th>
                  <th className="py-3 px-3">PnL</th>
                  <th className="py-3 px-3">Демо-баланс</th>
                  <th className="py-3 px-3">Дата регистр.</th>
                  <th className="py-3 px-3 text-right">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-slate-800/50">
                {filteredUsers.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-8 text-center text-gray-400">
                      Пользователи не найдены
                    </td>
                  </tr>
                ) : (
                  filteredUsers.map((u) => (
                    <tr key={u.id} className="hover:bg-gray-50/50 dark:hover:bg-slate-800/30 transition-colors">
                      <td className="py-3 px-3 whitespace-nowrap">
                        <div className="font-bold text-gray-900 dark:text-white">{u.email}</div>
                        <div className="text-[10px] text-gray-400">{u.name || 'Без имени'}</div>
                      </td>

                      <td className="py-3 px-3 whitespace-nowrap">
                        <div className="flex flex-col gap-1">
                          <select
                            value={u.role}
                            disabled={actionLoading === `role-${u.id}` || u.id === currentUser.id}
                            onChange={(e) => handleChangeRole(u.id, e.target.value as any)}
                            className={`text-xs font-semibold py-1 px-2 rounded-lg border focus:outline-none cursor-pointer ${
                              u.role === 'admin'
                                ? 'bg-rose-50 dark:bg-rose-950/70 text-rose-700 dark:text-rose-300 border-rose-300 dark:border-transparent'
                                : u.role === 'pro'
                                ? 'bg-blue-50 dark:bg-blue-950/70 text-blue-700 dark:text-blue-300 border-blue-300 dark:border-transparent'
                                : u.role === 'plus'
                                ? 'bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 border-indigo-300 dark:border-transparent'
                                : 'bg-gray-50 dark:bg-slate-800 text-gray-700 dark:text-slate-300 border-gray-300 dark:border-transparent'
                            }`}
                          >
                            <option value="trader">Базовый — 0 ₽/мес (1 бот)</option>
                            <option value="plus">Plus — 500 ₽/мес (до 5 ботов)</option>
                            <option value="pro">PRO — 2 490 ₽/мес (безлимит)</option>
                            <option value="admin">Администратор (Полный доступ)</option>
                          </select>
                          {u.role !== 'trader' && u.role !== 'admin' && (
                            <div className="flex items-center gap-1.5 text-[11px]">
                              {u.planExpiresAt ? (
                                <>
                                  <Clock className="w-3 h-3 text-amber-500 shrink-0" />
                                  <span className="text-gray-500 dark:text-slate-400">
                                    до {new Date(u.planExpiresAt).toLocaleDateString('ru-RU')}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => handleExtendSubscription(u.id, 30)}
                                    disabled={actionLoading === `sub-${u.id}`}
                                    className="text-[10px] text-indigo-600 hover:text-indigo-700 dark:text-indigo-400 font-semibold underline cursor-pointer ml-1"
                                    title="Продлить подписку на 30 дней"
                                  >
                                    {actionLoading === `sub-${u.id}` ? '...' : '+30 дн.'}
                                  </button>
                                </>
                              ) : (
                                <span className="text-gray-400 text-[10px]">Бессрочно</span>
                              )}
                            </div>
                          )}
                        </div>
                      </td>

                      <td className="py-3 px-3 whitespace-nowrap">
                        {u.hasToken ? (
                          <span className="inline-flex items-center gap-1 text-emerald-600 font-medium">
                            <KeyRound className="w-3.5 h-3.5" />
                            <span>Сохранен</span>
                          </span>
                        ) : (
                          <span className="text-gray-400">Не указан</span>
                        )}
                      </td>

                      <td className="py-3 px-3 whitespace-nowrap font-medium text-gray-800 dark:text-slate-200">
                        {u.botsCount} шт.
                      </td>

                      <td className="py-3 px-3 whitespace-nowrap font-mono">
                        {typeof u.totalPnlRub === 'number' ? (
                          <div className="flex flex-col">
                            <span
                              className={`font-bold text-xs ${
                                u.totalPnlRub > 0
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : u.totalPnlRub < 0
                                  ? 'text-rose-600 dark:text-rose-400'
                                  : 'text-gray-500 dark:text-slate-400'
                              }`}
                            >
                              {u.totalPnlRub > 0 ? '+' : ''}
                              {u.totalPnlRub.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₽
                            </span>
                            {u.unrealizedPnlRub && Math.abs(u.unrealizedPnlRub) >= 0.01 ? (
                              <span className="text-[10px] text-gray-400 dark:text-slate-400">
                                плав.: {u.unrealizedPnlRub > 0 ? '+' : ''}{u.unrealizedPnlRub.toFixed(1)} ₽
                              </span>
                            ) : null}
                          </div>
                        ) : (
                          <span className="text-gray-400 font-mono text-xs">0,00 ₽</span>
                        )}
                      </td>

                      <td className="py-3 px-3 whitespace-nowrap">
                        <div className="flex items-center gap-1.5 font-mono">
                          <span>{Number(u.demoBalance || 0).toLocaleString('ru-RU')} ₽</span>
                          <button
                            onClick={() => {
                              setEditingBalanceUser(u);
                              setNewBalanceInput(String(u.demoBalance || 100000));
                            }}
                            className="p-1 hover:bg-gray-100 dark:hover:bg-slate-800 rounded text-gray-400 hover:text-indigo-600 cursor-pointer"
                            title="Изменить баланс"
                          >
                            <Edit2 className="w-3 h-3" />
                          </button>
                        </div>
                      </td>

                      <td className="py-3 px-3 whitespace-nowrap text-gray-400 text-[11px]">
                        {new Date(u.createdAt).toLocaleDateString('ru-RU')}
                      </td>

                      <td className="py-3 px-3 whitespace-nowrap text-right space-x-1.5">
                        {u.id !== currentUser.id && (
                          <button
                            onClick={() => handleDeleteUser(u.id, u.email)}
                            disabled={actionLoading === `del-${u.id}`}
                            className="p-1.5 text-gray-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/50 rounded-lg cursor-pointer transition-colors"
                            title="Удалить пользователя"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}



      {/* TAB: PROMO BANNERS CAROUSEL */}
      {activeTab === 'banners' && currentUser && (
        <AdminBannersView adminUserId={currentUser.id} />
      )}

      {/* TAB: EMAIL BROADCAST */}
      {activeTab === 'broadcast' && (
        <AdminBroadcast
          currentUser={currentUser}
          users={users}
          onRefreshUsers={() => loadData(true)}
        />
      )}

      {/* TAB: VISITOR ANALYTICS */}
      {activeTab === 'analytics' && currentUser && (
        <AdminAnalyticsView adminUserId={currentUser.id} />
      )}

      {/* LOGS MODAL VIEWER */}
      {inspectedBotLogs && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 w-full max-w-3xl rounded-2xl border border-gray-200 dark:border-transparent shadow-2xl flex flex-col max-h-[85vh] overflow-hidden">
            <div className="p-4 border-b border-gray-200 dark:border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Terminal className="w-5 h-5 text-rose-600" />
                <div>
                  <h3 className="font-bold text-sm text-gray-900 dark:text-white flex items-center gap-2">
                    <span>Логи процесса:</span>
                    <span className="font-mono text-indigo-600 dark:text-indigo-400">{inspectedBotLogs.botId}</span>
                    {inspectedBotLogs.ticker && (
                      <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/80 text-indigo-700 dark:text-indigo-300 font-mono text-[11px] font-bold">
                        {inspectedBotLogs.ticker}
                      </span>
                    )}
                  </h3>
                  <div className="text-[11px] text-gray-400">
                    Показаны последние {inspectedBotLogs.logs.length} строк буфера
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={() => handleDownloadFullLog(inspectedBotLogs.botId, inspectedBotLogs.ticker)}
                  disabled={downloadingLogs}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 active:scale-95 rounded-xl transition-all shadow-xs disabled:opacity-50 cursor-pointer"
                  title="Скачать весь файл журнала с сервера без ограничений строк"
                >
                  <Download className={`w-3.5 h-3.5 ${downloadingLogs ? 'animate-bounce' : ''}`} />
                  <span>{downloadingLogs ? 'Скачивание...' : 'Скачать полный лог (.log)'}</span>
                </button>
                <button
                  onClick={() => setInspectedBotLogs(null)}
                  className="p-1 text-gray-400 hover:text-gray-700 dark:hover:text-white rounded-lg cursor-pointer"
                >
                  ✕
                </button>
              </div>
            </div>

            <div className="p-4 flex-1 overflow-y-auto font-mono text-xs bg-slate-950 text-slate-200 space-y-1">
              {loadingLogs ? (
                <div className="py-8 text-center text-slate-500">Загрузка логов процесса...</div>
              ) : inspectedBotLogs.logs.length === 0 ? (
                <div className="py-8 text-center text-slate-500">Журнал пуст или процесс еще не вывел строки в stdout.</div>
              ) : (
                inspectedBotLogs.logs.map((log: any, idx: number) => {
                  const displayTime = log.timestamp 
                    ? (typeof log.timestamp === 'string' && log.timestamp.includes(':') && !log.timestamp.includes('T')
                        ? log.timestamp
                        : !isNaN(new Date(log.timestamp).getTime())
                          ? new Date(log.timestamp).toLocaleTimeString('ru-RU')
                          : log.timestamp)
                    : `[#${idx + 1}]`;

                  return (
                    <div key={idx} className="flex gap-2">
                      <span className="text-slate-500 shrink-0 select-none">
                        {displayTime}
                      </span>
                      <span className={log.level === 'ERROR' ? 'text-rose-400' : 'text-slate-300'}>
                        {log.message || JSON.stringify(log)}
                      </span>
                    </div>
                  );
                })
              )}
            </div>

            <div className="p-3 border-t border-gray-200 dark:border-slate-800 flex items-center justify-between">
              <span className="text-xs text-gray-400">
                Полный файл логов сохраняется на сервере и скачивается напрямую с диска
              </span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => handleDownloadFullLog(inspectedBotLogs.botId, inspectedBotLogs.ticker)}
                  disabled={downloadingLogs}
                  className="px-3 py-1.5 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 rounded-xl cursor-pointer transition-colors inline-flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  Скачать полный лог
                </button>
                <button
                  onClick={() => setInspectedBotLogs(null)}
                  className="px-4 py-1.5 text-xs font-medium bg-gray-100 dark:bg-slate-800 hover:bg-gray-200 dark:hover:bg-slate-700 rounded-xl cursor-pointer"
                >
                  Закрыть
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* EDIT BALANCE MODAL */}
      {editingBalanceUser && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 w-full max-w-md rounded-2xl border border-gray-200 dark:border-transparent shadow-2xl p-6 space-y-4">
            <h3 className="font-bold text-sm text-gray-900 dark:text-white">
              Изменение демо-баланса: {editingBalanceUser.email}
            </h3>
            <p className="text-xs text-gray-500">
              Укажите новый баланс для виртуальной торговли (в рублях):
            </p>
            <input
              type="number"
              value={newBalanceInput}
              onChange={(e) => setNewBalanceInput(e.target.value)}
              className="w-full px-3 py-2 text-sm rounded-xl bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-transparent text-gray-900 dark:text-white focus:outline-none focus:border-rose-500"
            />
            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setEditingBalanceUser(null)}
                className="px-4 py-2 text-xs font-medium text-gray-600 dark:text-slate-400 hover:bg-gray-100 dark:hover:bg-slate-800 rounded-xl cursor-pointer"
              >
                Отмена
              </button>
              <button
                onClick={handleSaveBalance}
                disabled={actionLoading === `balance-${editingBalanceUser.id}`}
                className="px-4 py-2 text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl cursor-pointer"
              >
                {actionLoading === `balance-${editingBalanceUser.id}` ? 'Сохранение...' : 'Сохранить'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: EMERGENCY KILL ALL CONFIRMATION */}
      <EmergencyStopModal
        isOpen={showEmergencyStopModal}
        onClose={() => setShowEmergencyStopModal(false)}
        onConfirm={handleEmergencyStopAll}
        activeProcessesCount={overview?.bots.activeProcesses ?? fleet.filter(f => f.isRunning).length}
        activeUsersCount={Array.from(new Set(fleet.filter(f => f.isRunning).map(f => f.userEmail).filter(Boolean))).length}
        activeTickers={Array.from(new Set(fleet.filter(f => f.isRunning).map(f => f.ticker).filter(Boolean))) as string[]}
        loading={actionLoading === 'emergency-stop'}
      />

    </div>
  );
};
