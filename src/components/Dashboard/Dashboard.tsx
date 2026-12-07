import React, { useState, useRef, useEffect } from 'react';
import { 
  Plus, 
  Play, 
  Square, 
  Layers, 
  Wallet, 
  TrendingUp, 
  Activity, 
  Search, 
  Filter, 
  Sparkles,
  Bot,
  AlertCircle,
  Cpu,
  Terminal, 
  RefreshCw,
  CheckCircle2,
  KeyRound,
  ArrowRight,
  LayoutGrid,
  List,
  ChevronDown,
  X,
  SlidersHorizontal,
  ArrowUpDown,
  Share2,
  Check,
  Store,
  BarChart3,
  FlaskConical
} from 'lucide-react';
import { BotConfig, BotState } from '../../types/bot';
import { BotCard } from './BotCard';
import { ServerSystemInfo, BotProcessStatus } from '../../services/botApiService';
import { User } from '../../types/auth';
import { getTariffByRole } from '../../types/tariff';
import { StopAllConfirmModal } from '../Modals/StopAllConfirmModal';
import { EditActiveBotModal } from '../Modals/EditActiveBotModal';
import { SharePnlModal, ShareBotTarget } from '../Modals/SharePnlModal';
import { BacktestModal } from '../Modals/BacktestModal';
import { PromoBannerCarousel } from '../Banners/PromoBannerCarousel';
import { BannerInternalTarget } from '../../types/banner';

interface DashboardProps {
  configs: BotConfig[];
  states: Record<string, BotState>;
  serverInfo: ServerSystemInfo | null;
  processStatuses: Record<string, BotProcessStatus>;
  currentUser?: User | null;
  hasValidToken?: boolean;
  onNavigateToToken?: () => void;
  onNavigateToPresets?: () => void;
  onStart: (id: string) => void;
  onStop: (id: string) => void;
  onPause: (id: string) => void;
  onStartAll: () => void;
  onStopAll: () => void;
  onOpenCreate: () => void;
  onOpenEdit: (config: BotConfig) => void;
  onOpenLogs: (config: BotConfig) => void;
  onDelete: (id: string) => void;
  onExport: (config: BotConfig) => void;
  onSaveAsPreset?: (config: BotConfig) => void;
  onSimulatePriceChange: (configId: string, changePct: number) => void;
  onSyncConfigFile?: () => void;
  onRequireProModal?: (botName: string) => void;
  onOpenStatistics?: (botId: string) => void;
  onBannerNavigate?: (target: BannerInternalTarget) => void;
}

export const Dashboard: React.FC<DashboardProps> = ({
  configs,
  states,
  serverInfo,
  processStatuses,
  currentUser,
  hasValidToken,
  onNavigateToToken,
  onNavigateToPresets,
  onStart,
  onStop,
  onPause,
  onStartAll,
  onStopAll,
  onOpenCreate,
  onOpenEdit,
  onOpenLogs,
  onDelete,
  onExport,
  onSaveAsPreset,
  onSimulatePriceChange,
  onSyncConfigFile,
  onRequireProModal,
  onOpenStatistics,
  onBannerNavigate,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [isSearchExpanded, setIsSearchExpanded] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'stopped'>('all');
  const [strategyFilter, setStrategyFilter] = useState<'all' | 'antigeil' | 'multik' | 'futures'>('all');
  const [sortBy, setSortBy] = useState<'status' | 'pnl_desc' | 'pnl_asc' | 'name' | 'ticker'>(() => {
    try {
      const saved = localStorage.getItem('botik_sort_by');
      if (saved === 'status' || saved === 'pnl_desc' || saved === 'pnl_asc' || saved === 'name' || saved === 'ticker') {
        return saved;
      }
      return 'ticker';
    } catch {
      return 'ticker';
    }
  });
  const [viewMode, setViewMode] = useState<'grid' | 'compact'>('grid');
  const [cardTemplate, setCardTemplate] = useState<'modern' | 'classic'>(() => {
    try {
      return (localStorage.getItem('botik_card_template') as 'modern' | 'classic') || 'modern';
    } catch {
      return 'modern';
    }
  });
  const [isActionsOpen, setIsActionsOpen] = useState(false);
  const actionsMenuRef = useRef<HTMLDivElement>(null);

  const [syncedToast, setSyncedToast] = useState(false);
  const [isStopAllModalOpen, setIsStopAllModalOpen] = useState(false);
  const [activeBotToEdit, setActiveBotToEdit] = useState<BotConfig | null>(null);
  const [isSharePnlModalOpen, setIsSharePnlOpen] = useState(false);
  const [shareBotTarget, setShareBotTarget] = useState<ShareBotTarget | null>(null);
  const [backtestTarget, setBacktestTarget] = useState<BotConfig | null>(null);
  const [pnlPercentByBot, setPnlPercentByBot] = useState<Record<string, boolean>>({});

  // Close actions dropdown on click outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (actionsMenuRef.current && !actionsMenuRef.current.contains(event.target as Node)) {
        setIsActionsOpen(false);
      }
    };
    if (isActionsOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isActionsOpen]);

  const handleCardEditClick = (config: BotConfig) => {
    const pInfo = processStatuses[config.id];
    const bState = states[config.id];
    const isRunning = pInfo?.status === 'running' || bState?.status === 'running' || bState?.status === 'take_profit';

    if (isRunning) {
      setActiveBotToEdit(config);
    } else {
      onOpenEdit(config);
    }
  };

  // Aggregated calculations
  const stateList = Object.values(states || {}) as BotState[];
  const antigeilConfigs = (configs || []).filter(c => (c?.botType || 'antigeil') === 'antigeil');
  const multikConfigs = (configs || []).filter(c => c?.botType === 'multik');
  const futuresConfigs = (configs || []).filter(c => c?.botType === 'futures');
  const totalAllocatedE = antigeilConfigs.reduce((acc, c) => acc + (c?.E || 0), 0);
  const totalInvested = stateList.reduce((acc, s) => acc + (s?.currentInvested || 0), 0);
  const totalPnlRub = stateList.reduce((acc, s) => acc + (s?.totalPnlRub || 0), 0);
  const totalCycles = stateList.reduce((acc, s) => acc + (s?.cyclesCompleted || 0), 0);
  
  // Count active bots from both state and server processes
  const activeBots = (configs || []).filter((c) => {
    if (!c) return false;
    const s = states?.[c.id];
    const proc = processStatuses?.[c.id];
    return (s?.status === 'running' || s?.status === 'take_profit' || proc?.status === 'running');
  }).length;

  const stoppedBots = Math.max(0, configs.length - activeBots);
  const antigeilCount = antigeilConfigs.length;
  const multikCount = multikConfigs.length;
  const futuresCount = futuresConfigs.length;

  const runningPythonProcesses = (Object.values(processStatuses || {}) as BotProcessStatus[]).filter(p => p?.status === 'running').length;

  const userRole = currentUser?.role || 'trader';
  const currentTariff = getTariffByRole(userRole);
  const maxBotsLimit = currentTariff.maxBots === 'unlimited' ? Infinity : currentTariff.maxBots;
  const isLimitReached = activeBots >= maxBotsLimit;

  const handleSyncClick = () => {
    if (onSyncConfigFile) {
      onSyncConfigFile();
      setSyncedToast(true);
      setTimeout(() => setSyncedToast(false), 2500);
    }
  };

  const filteredConfigs = (configs || [])
    .filter((c) => {
      if (!c) return false;
      const s = states?.[c.id];
      const proc = processStatuses?.[c.id];
      const isBotActive = s?.status === 'running' || s?.status === 'take_profit' || proc?.status === 'running';

      if (statusFilter === 'active' && !isBotActive) return false;
      if (statusFilter === 'stopped' && isBotActive) return false;

      const botType = c.botType || 'antigeil';
      if (strategyFilter !== 'all' && botType !== strategyFilter) return false;

      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        return (
          (c.name || '').toLowerCase().includes(q) ||
          (c.ticker || '').toLowerCase().includes(q) ||
          botType.toLowerCase().includes(q) ||
          (c.broker || '').toLowerCase().includes(q)
        );
      }
      return true;
    })
    .sort((a, b) => {
      const stateA = states?.[a.id];
      const stateB = states?.[b.id];
      const procA = processStatuses?.[a.id];
      const procB = processStatuses?.[b.id];
      const isRunningA = stateA?.status === 'running' || stateA?.status === 'take_profit' || procA?.status === 'running';
      const isRunningB = stateB?.status === 'running' || stateB?.status === 'take_profit' || procB?.status === 'running';

      if (sortBy === 'status') {
        if (isRunningA && !isRunningB) return -1;
        if (!isRunningA && isRunningB) return 1;
        return (a.name || '').localeCompare(b.name || '');
      }
      if (sortBy === 'pnl_desc') {
        const pnlA = stateA?.totalPnlRub || 0;
        const pnlB = stateB?.totalPnlRub || 0;
        return pnlB - pnlA;
      }
      if (sortBy === 'pnl_asc') {
        const pnlA = stateA?.totalPnlRub || 0;
        const pnlB = stateB?.totalPnlRub || 0;
        return pnlA - pnlB;
      }
      if (sortBy === 'name') {
        return (a.name || '').localeCompare(b.name || '');
      }
      if (sortBy === 'ticker') {
        return (a.ticker || '').localeCompare(b.ticker || '');
      }
      return 0;
    });

  return (
    <div className="max-w-7xl mx-auto py-6 px-4 sm:px-6 lg:px-8 space-y-6">
      
      {/* PROMO BANNER CAROUSEL */}
      <PromoBannerCarousel
        placement="dashboard"
        onInternalNavigate={onBannerNavigate}
      />

      {/* TOP AGGREGATE STATS CARDS */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-4">
        
        {/* TOTAL BUDGET E */}
        <div className="p-3 sm:p-4 xl:p-5 rounded-2xl bg-white dark:bg-slate-900 border border-gray-200/80 dark:border-transparent shadow-xs flex items-center gap-2.5 sm:gap-3.5 min-w-0 overflow-hidden transition-colors">
          <div className="w-9 h-9 sm:w-11 sm:h-11 rounded-xl bg-indigo-50 dark:bg-indigo-950/80 flex items-center justify-center text-indigo-600 dark:text-indigo-400 shrink-0">
            <Wallet className="w-4 h-4 sm:w-5 sm:h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <span className="text-[11px] sm:text-xs text-gray-500 dark:text-slate-400 font-medium block leading-tight">Выделенный бюджет (E):</span>
            <div className="flex items-baseline gap-1.5 sm:gap-2 flex-wrap mt-0.5">
              <span className="text-base sm:text-lg xl:text-xl font-bold text-gray-900 dark:text-white font-mono whitespace-nowrap">
                {totalAllocatedE.toLocaleString('ru-RU')} ₽
              </span>
              {(multikCount > 0 || futuresCount > 0) && (
                <span className="text-[10px] sm:text-[11px] text-gray-400 dark:text-slate-500 font-normal whitespace-nowrap" title={`${multikCount + futuresCount} роботов торгуют с лимитом от депозита`}>
                  {multikCount > 0 && futuresCount > 0
                    ? `+${multikCount} Multik, +${futuresCount} Futures`
                    : futuresCount > 0
                      ? `+${futuresCount} Futures (% ГО)`
                      : `+${multikCount} Multik (% депо)`}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* CURRENT INVESTED */}
        <div className="p-3 sm:p-4 xl:p-5 rounded-2xl bg-white dark:bg-slate-900 border border-gray-200/80 dark:border-transparent shadow-xs flex items-center gap-2.5 sm:gap-3.5 min-w-0 overflow-hidden transition-colors">
          <div className="w-9 h-9 sm:w-11 sm:h-11 rounded-xl bg-blue-50 dark:bg-blue-950/80 flex items-center justify-center text-blue-600 dark:text-blue-400 shrink-0">
            <Layers className="w-4 h-4 sm:w-5 sm:h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <span className="text-[11px] sm:text-xs text-gray-500 dark:text-slate-400 font-medium block leading-tight">В позициях сейчас:</span>
            <span className="text-base sm:text-lg xl:text-xl font-bold text-gray-900 dark:text-white font-mono whitespace-nowrap block mt-0.5">
              {Math.round(totalInvested).toLocaleString('ru-RU')} ₽
            </span>
          </div>
        </div>

        {/* TOTAL P&L */}
        <div className="p-3 sm:p-4 xl:p-5 rounded-2xl bg-white dark:bg-slate-900 border border-gray-200/80 dark:border-transparent shadow-xs flex items-center gap-2.5 sm:gap-3.5 min-w-0 overflow-hidden transition-colors">
          <div className="w-9 h-9 sm:w-11 sm:h-11 rounded-xl bg-emerald-50 dark:bg-emerald-950/80 flex items-center justify-center text-emerald-600 dark:text-emerald-400 shrink-0">
            <TrendingUp className="w-4 h-4 sm:w-5 sm:h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <span className="text-[11px] sm:text-xs text-gray-500 dark:text-slate-400 font-medium block leading-tight">
              Общий профит (P&L):
            </span>
            <div className="flex items-center gap-1 sm:gap-1.5 mt-0.5">
              <span className={`text-base sm:text-lg xl:text-xl font-bold font-mono whitespace-nowrap ${totalPnlRub >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                {totalPnlRub >= 0 ? '+' : ''}{totalPnlRub.toFixed(2)} ₽
              </span>
              <button
                type="button"
                onClick={() => setIsSharePnlOpen(true)}
                title="Поделиться результатом P&L (скачать баннер)"
                className="p-1 rounded-lg text-gray-400 hover:text-emerald-600 dark:text-slate-400 dark:hover:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/60 transition-all cursor-pointer active:scale-90 inline-flex items-center justify-center shrink-0"
                aria-label="Поделиться результатом P&L"
              >
                <Share2 className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
              </button>
            </div>
          </div>
        </div>

        {/* ACTIVE INSTANCES & CYCLES */}
        <div className="p-3 sm:p-4 xl:p-5 rounded-2xl bg-white dark:bg-slate-900 border border-gray-200/80 dark:border-transparent shadow-xs flex items-center gap-2.5 sm:gap-3.5 min-w-0 overflow-hidden transition-colors">
          <div className="w-9 h-9 sm:w-11 sm:h-11 rounded-xl bg-purple-50 dark:bg-purple-950/80 flex items-center justify-center text-purple-600 dark:text-purple-400 shrink-0">
            <Activity className="w-4 h-4 sm:w-5 sm:h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-[11px] sm:text-xs text-gray-500 dark:text-slate-400 font-medium block leading-tight">Работает роботов:</span>
              {maxBotsLimit !== Infinity && (
                <span className={`text-[10px] font-bold font-mono px-1.5 py-0.5 rounded-md whitespace-nowrap ${
                  isLimitReached 
                    ? 'bg-amber-100 dark:bg-amber-950/80 text-amber-700 dark:text-amber-400' 
                    : 'bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400'
                }`}>
                  лимит {maxBotsLimit}
                </span>
              )}
            </div>
            <div className="flex items-baseline gap-1.5 flex-wrap mt-0.5">
              <span className="text-base sm:text-lg xl:text-xl font-bold text-gray-900 dark:text-white font-mono whitespace-nowrap">
                {activeBots} из {configs.length}
              </span>
              <span className="text-[11px] sm:text-xs font-normal text-gray-400 dark:text-slate-400 whitespace-nowrap">
                ({totalCycles} тейков)
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Role Limit Banners */}
      {userRole === 'plus' && isLimitReached && (
        <div className="p-3.5 sm:p-4 rounded-2xl bg-indigo-50/70 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-900/50 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-indigo-950 dark:text-indigo-200">
          <div className="flex items-center gap-2.5">
            <AlertCircle className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
            <div>
              <strong>Достигнут лимит тарифа Plus (5 из 5 роботов):</strong> Одновременно могут работать не более 5 экземпляров. Чтобы запустить следующего робота, остановите одного из запущенных или перейдите на тариф PRO.
            </div>
          </div>
        </div>
      )}

      {userRole === 'trader' && isLimitReached && (
        <div className="p-3.5 sm:p-4 rounded-2xl bg-amber-50/70 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/50 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-950 dark:text-amber-200">
          <div className="flex items-center gap-2.5">
            <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
            <div>
              <strong>Достигнут лимит тарифа Трейдер (1 из 1 робота):</strong> В базовом тарифе активным может быть только 1 робот. Для одновременного запуска нескольких алгоритмов перейдите на тариф Plus (до 5 ботов) или PRO (безлимит).
            </div>
          </div>
        </div>
      )}

      {/* Simulation / No Token Banner */}
      {!hasValidToken && (
        <div className="p-3.5 sm:p-4 rounded-2xl bg-gradient-to-r from-amber-500/10 via-amber-500/5 to-transparent border border-amber-300/80 dark:border-amber-700/60 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-950 dark:text-amber-200">
          <div className="flex items-start sm:items-center gap-3">
            <div className="w-8 h-8 rounded-xl bg-amber-500/20 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
              <KeyRound className="w-4 h-4" />
            </div>
            <div>
              <div className="font-bold text-gray-900 dark:text-white text-xs sm:text-sm">
                Роботы работают в режиме симуляции (демо)
              </div>
              <p className="text-gray-600 dark:text-slate-300 mt-0.5 text-[11px] sm:text-xs">
                API-токен брокера не подключен. Запущенные алгоритмы тренируются на реальных котировках MOEX без риска деньгами.
              </p>
            </div>
          </div>
          {onNavigateToToken && (
            <button
              type="button"
              onClick={onNavigateToToken}
              className="shrink-0 px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-medium text-xs flex items-center justify-center gap-1.5 shadow-2xs transition-colors cursor-pointer"
            >
              <span>Подключить токен брокера</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}

      {/* MOBILE-ONLY PROMINENT CREATE BOT CTA ABOVE SEARCH */}
      <button
        type="button"
        onClick={onOpenCreate}
        className="sm:hidden w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-700 active:scale-[0.99] text-white font-semibold text-xs shadow-sm shadow-indigo-500/20 transition-all cursor-pointer"
      >
        <Plus className="w-4 h-4 stroke-[2.5]" />
        <span>Добавить нового робота</span>
      </button>

      {/* FRAMELESS SEAMLESS TOOLBAR */}
      <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-2.5 pt-0.5">
        
        {/* LEFT: STATUS TABS WITH LIVE COUNTS, COLLAPSIBLE SEARCH & STRATEGY FILTER */}
        <div className="flex items-center justify-start gap-1.5 sm:gap-2 flex-1 min-w-0 min-h-[34px]">
          {/* Segmented Status Tabs with Counter Badges (Ghost Style) - hidden on mobile while search is expanded */}
          <div className={`${(isSearchExpanded || searchQuery.length > 0) ? 'hidden sm:inline-flex' : 'inline-flex'} items-center gap-1 shrink-0`}>
            <button
              type="button"
              onClick={() => setStatusFilter('all')}
              className={`flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 text-xs rounded-xl transition-all cursor-pointer whitespace-nowrap ${
                statusFilter === 'all'
                  ? 'text-indigo-600 dark:text-indigo-400 font-semibold bg-indigo-50/80 dark:bg-indigo-950/60'
                  : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100/70 dark:hover:bg-slate-800/50'
              }`}
            >
              <span>Все</span>
              <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono font-medium ${
                statusFilter === 'all' 
                  ? 'bg-indigo-100 dark:bg-indigo-900/80 text-indigo-700 dark:text-indigo-300' 
                  : 'bg-gray-200/70 dark:bg-slate-800 text-gray-600 dark:text-slate-400'
              }`}>
                {configs.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setStatusFilter('active')}
              className={`flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 text-xs rounded-xl transition-all cursor-pointer whitespace-nowrap ${
                statusFilter === 'active'
                  ? 'text-emerald-600 dark:text-emerald-400 font-semibold bg-emerald-50/80 dark:bg-emerald-950/60'
                  : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100/70 dark:hover:bg-slate-800/50'
              }`}
            >
              {activeBots > 0 && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>}
              <span>Активные</span>
              <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono font-medium ${
                statusFilter === 'active' 
                  ? 'bg-emerald-100 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-300' 
                  : 'bg-gray-200/70 dark:bg-slate-800 text-gray-600 dark:text-slate-400'
              }`}>
                {activeBots}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setStatusFilter('stopped')}
              className={`flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 text-xs rounded-xl transition-all cursor-pointer whitespace-nowrap ${
                statusFilter === 'stopped'
                  ? 'text-gray-900 dark:text-white font-semibold bg-gray-200/80 dark:bg-slate-800'
                  : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100/70 dark:hover:bg-slate-800/50'
              }`}
            >
              <span>Остановлены</span>
              <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono font-medium ${
                statusFilter === 'stopped' 
                  ? 'bg-gray-300/80 dark:bg-slate-700 text-gray-900 dark:text-white' 
                  : 'bg-gray-200/70 dark:bg-slate-800 text-gray-600 dark:text-slate-400'
              }`}>
                {stoppedBots}
              </span>
            </button>
          </div>

          {/* Collapsible Search Trigger (Mobile & Tablet < lg) / Always-Visible Input (Desktop lg+) */}
          <div className={`${(isSearchExpanded || searchQuery.length > 0) ? 'block flex-1 sm:flex-initial sm:w-52' : 'hidden lg:block'} relative lg:w-64 group transition-all duration-150`}>
            <Search className={`w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none transition-colors ${
              searchQuery.length > 0
                ? 'text-indigo-500 dark:text-indigo-400'
                : 'text-gray-400 dark:text-slate-400 group-focus-within:text-indigo-500 dark:group-focus-within:text-indigo-400'
            }`} />
            <input
              ref={searchInputRef}
              type="text"
              placeholder="Поиск по тикеру, имени, брокеру..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onBlur={() => {
                if (!searchQuery.trim()) {
                  setIsSearchExpanded(false);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setSearchQuery('');
                  setIsSearchExpanded(false);
                  searchInputRef.current?.blur();
                }
              }}
              className="w-full pl-8 pr-8 py-1.5 bg-white dark:bg-slate-900 border border-gray-200/80 dark:border-slate-800 focus:border-indigo-300 dark:focus:border-indigo-500/50 rounded-xl text-xs text-gray-800 dark:text-slate-200 placeholder-gray-400 dark:placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500 shadow-2xs transition-all"
            />
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setSearchQuery('');
                setIsSearchExpanded(false);
              }}
              className={`${searchQuery.length > 0 ? 'block' : 'lg:hidden'} absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 dark:hover:text-slate-200 p-1 rounded-lg hover:bg-gray-100 dark:hover:bg-slate-800 cursor-pointer transition-colors`}
              title="Очистить поиск"
              aria-label="Очистить поиск"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          {!(isSearchExpanded || searchQuery.length > 0) && (
            <button
              type="button"
              onClick={() => {
                setIsSearchExpanded(true);
                setTimeout(() => searchInputRef.current?.focus(), 10);
              }}
              className="lg:hidden p-1.5 rounded-xl text-gray-500 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-gray-100/70 dark:hover:bg-slate-800/60 transition-all cursor-pointer shrink-0"
              title="Поиск по тикеру, имени, брокеру"
              aria-label="Открыть поиск"
            >
              <Search className="w-4 h-4" />
            </button>
          )}

          {/* Strategy Filter (Antigeil vs Multik vs Futures) */}
          {[antigeilCount, multikCount, futuresCount].filter(cnt => cnt > 0).length >= 2 && (
            <div className="hidden xl:inline-flex items-center gap-1 shrink-0 pl-1 border-l border-gray-200 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setStrategyFilter('all')}
                className={`px-2.5 py-1.5 text-xs rounded-xl transition-all cursor-pointer whitespace-nowrap ${
                  strategyFilter === 'all'
                    ? 'text-indigo-600 dark:text-indigo-400 font-semibold bg-indigo-50/80 dark:bg-indigo-950/60'
                    : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100/70 dark:hover:bg-slate-800/50'
                }`}
              >
                Все типы
              </button>
              {antigeilCount > 0 && (
                <button
                  type="button"
                  onClick={() => setStrategyFilter('antigeil')}
                  className={`px-2.5 py-1.5 text-xs rounded-xl transition-all cursor-pointer whitespace-nowrap flex items-center gap-1 ${
                    strategyFilter === 'antigeil'
                      ? 'text-indigo-600 dark:text-indigo-400 font-semibold bg-indigo-50/80 dark:bg-indigo-950/60'
                      : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100/70 dark:hover:bg-slate-800/50'
                  }`}
                >
                  <span>Antigeil</span>
                  <span className="text-[10px] opacity-75 font-mono">({antigeilCount})</span>
                </button>
              )}
              {multikCount > 0 && (
                <button
                  type="button"
                  onClick={() => setStrategyFilter('multik')}
                  className={`px-2.5 py-1.5 text-xs rounded-xl transition-all cursor-pointer whitespace-nowrap flex items-center gap-1 ${
                    strategyFilter === 'multik'
                      ? 'text-purple-600 dark:text-purple-400 font-semibold bg-purple-50/80 dark:bg-purple-950/60'
                      : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100/70 dark:hover:bg-slate-800/50'
                  }`}
                >
                  <span>Multik</span>
                  <span className="text-[10px] opacity-75 font-mono">({multikCount})</span>
                </button>
              )}
              {futuresCount > 0 && (
                <button
                  type="button"
                  onClick={() => setStrategyFilter('futures')}
                  className={`px-2.5 py-1.5 text-xs rounded-xl transition-all cursor-pointer whitespace-nowrap flex items-center gap-1 ${
                    strategyFilter === 'futures'
                      ? 'text-cyan-700 dark:text-cyan-300 font-semibold bg-cyan-50/80 dark:bg-cyan-950/60'
                      : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100/70 dark:hover:bg-slate-800/50'
                  }`}
                >
                  <span>Futures</span>
                  <span className="text-[10px] opacity-75 font-mono">({futuresCount})</span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* RIGHT: SORTING, VIEW TOGGLE & PROTECTED BATCH ACTIONS */}
        <div className="flex items-center justify-between sm:justify-end gap-1.5 sm:gap-2 shrink-0">
          
          {/* Sort Selector (Ghost Style) */}
          <div className="flex items-center gap-1.5 px-2 py-1.5 text-xs text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-slate-200 hover:bg-gray-100/70 dark:hover:bg-slate-800/50 rounded-xl transition-colors cursor-pointer">
            <ArrowUpDown className="w-3.5 h-3.5 text-gray-400 dark:text-slate-400 shrink-0" />
            <select
              value={sortBy}
              onChange={(e) => {
                const val = e.target.value as 'status' | 'pnl_desc' | 'pnl_asc' | 'name' | 'ticker';
                setSortBy(val);
                try {
                  localStorage.setItem('botik_sort_by', val);
                } catch {}
              }}
              aria-label="Сортировка роботов"
              className="bg-transparent border-none text-xs font-medium text-gray-700 dark:text-slate-300 focus:outline-none cursor-pointer pr-1"
            >
              <option value="ticker" className="bg-white dark:bg-slate-900 text-gray-800 dark:text-slate-200">По тикеру</option>
              <option value="status" className="bg-white dark:bg-slate-900 text-gray-800 dark:text-slate-200">Сначала активные</option>
              <option value="pnl_desc" className="bg-white dark:bg-slate-900 text-gray-800 dark:text-slate-200">Доходность (макс)</option>
              <option value="pnl_asc" className="bg-white dark:bg-slate-900 text-gray-800 dark:text-slate-200">Доходность (мин)</option>
              <option value="name" className="bg-white dark:bg-slate-900 text-gray-800 dark:text-slate-200">По имени (А-Я)</option>
            </select>
          </div>

          {/* View Mode Toggle (Ghost Style) */}
          <div className="inline-flex items-center gap-0.5">
            <button
              type="button"
              onClick={() => setViewMode('grid')}
              className={`p-1.5 rounded-lg transition-all cursor-pointer ${
                viewMode === 'grid'
                  ? 'text-indigo-600 dark:text-indigo-400 bg-gray-200/80 dark:bg-slate-800'
                  : 'text-gray-400 hover:text-gray-700 dark:text-slate-400 dark:hover:text-slate-200 hover:bg-gray-100/70 dark:hover:bg-slate-800/50'
              }`}
              title="Отображение плиткой (сетка)"
              aria-label="Отображение плиткой"
            >
              <LayoutGrid className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setViewMode('compact')}
              className={`p-1.5 rounded-lg transition-all cursor-pointer ${
                viewMode === 'compact'
                  ? 'text-indigo-600 dark:text-indigo-400 bg-gray-200/80 dark:bg-slate-800'
                  : 'text-gray-400 hover:text-gray-700 dark:text-slate-400 dark:hover:text-slate-200 hover:bg-gray-100/70 dark:hover:bg-slate-800/50'
              }`}
              title="Отображение списком (таблица)"
              aria-label="Отображение списком"
            >
              <List className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Batch / System Actions Dropdown Menu (Ghost Style) */}
          <div className="relative" ref={actionsMenuRef}>
            <button
              type="button"
              onClick={() => setIsActionsOpen(!isActionsOpen)}
              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-medium transition-colors cursor-pointer ${
                isActionsOpen
                  ? 'bg-gray-200/80 dark:bg-slate-800 text-gray-900 dark:text-white'
                  : 'text-gray-600 dark:text-slate-300 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100/70 dark:hover:bg-slate-800/50'
              }`}
              title="Массовые и системные действия"
            >
              <span>Действия</span>
              <ChevronDown className={`w-3.5 h-3.5 text-gray-400 transition-transform ${isActionsOpen ? 'rotate-180' : ''}`} />
            </button>

            {isActionsOpen && (
              <div className="absolute right-0 mt-1.5 w-60 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-2xl shadow-xl py-1.5 z-30 animate-in fade-in zoom-in-95 duration-100">
                <div className="px-3 py-1.5 text-[10px] font-semibold text-gray-400 dark:text-slate-400 uppercase tracking-wider border-b border-gray-100 dark:border-slate-800">
                  Управление алгоритмами
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setIsActionsOpen(false);
                    onStartAll();
                  }}
                  disabled={stoppedBots === 0 || isLimitReached}
                  className="w-full px-3 py-2 text-left text-xs text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 flex items-center gap-2.5 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 fill-current shrink-0" />
                  <div>
                    <div className="font-semibold">Запустить всех ({stoppedBots})</div>
                    <div className="text-[10px] text-emerald-600/80 dark:text-emerald-500/80">Старт остановленных алгоритмов</div>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setIsActionsOpen(false);
                    setIsStopAllModalOpen(true);
                  }}
                  disabled={activeBots === 0}
                  className="w-full px-3 py-2 text-left text-xs text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 flex items-center gap-2.5 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <Square className="w-3.5 h-3.5 shrink-0" />
                  <div>
                    <div className="font-semibold">Остановить всех ({activeBots})</div>
                    <div className="text-[10px] text-rose-600/80 dark:text-rose-500/80">Безопасная остановка со снятием ордеров</div>
                  </div>
                </button>

                {onSyncConfigFile && (
                  <>
                    <div className="my-1 border-t border-gray-100 dark:border-slate-800"></div>
                    <button
                      type="button"
                      onClick={() => {
                        setIsActionsOpen(false);
                        handleSyncClick();
                      }}
                      className="w-full px-3 py-2 text-left text-xs text-gray-700 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-800 flex items-center gap-2.5 cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5 text-gray-400 shrink-0" />
                      <div>
                        <div className="font-medium">Синхронизировать конфиг</div>
                        <div className="text-[10px] text-gray-400 dark:text-slate-400">Обновить trading_config.json</div>
                      </div>
                    </button>
                  </>
                )}

                <div className="my-1 border-t border-gray-100 dark:border-slate-800"></div>
                <div className="px-3 py-1.5 text-[10px] font-semibold text-gray-400 dark:text-slate-400 uppercase tracking-wider">
                  Шаблон карточек
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setCardTemplate('modern');
                    try { localStorage.setItem('botik_card_template', 'modern'); } catch {}
                    setIsActionsOpen(false);
                  }}
                  className={`w-full px-3 py-2 text-left text-xs flex items-center justify-between cursor-pointer transition-colors ${
                    cardTemplate === 'modern'
                      ? 'bg-indigo-50/70 dark:bg-indigo-950/40 text-indigo-900 dark:text-indigo-300 font-semibold'
                      : 'text-gray-700 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-800'
                  }`}
                >
                  <div className="min-w-0 pr-2">
                    <div className="flex items-center gap-1.5">
                      <span>Современный</span>
                      <span className="text-[9px] px-1.5 py-0.2 rounded bg-indigo-100 dark:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 font-normal">По умолчанию</span>
                    </div>
                    <div className="text-[10px] text-gray-400 dark:text-slate-400 truncate">Hero P&L, радар сигналов и меню действий</div>
                  </div>
                  {cardTemplate === 'modern' && <Check className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setCardTemplate('classic');
                    try { localStorage.setItem('botik_card_template', 'classic'); } catch {}
                    setIsActionsOpen(false);
                  }}
                  className={`w-full px-3 py-2 text-left text-xs flex items-center justify-between cursor-pointer transition-colors ${
                    cardTemplate === 'classic'
                      ? 'bg-indigo-50/70 dark:bg-indigo-950/40 text-indigo-900 dark:text-indigo-300 font-semibold'
                      : 'text-gray-700 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-800'
                  }`}
                >
                  <div className="min-w-0 pr-2">
                    <div className="font-semibold">Классический</div>
                    <div className="text-[10px] text-gray-400 dark:text-slate-400 truncate">Привычный вид с полной сеткой параметров</div>
                  </div>
                  {cardTemplate === 'classic' && <Check className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />}
                </button>
              </div>
            )}
          </div>

        </div>
      </div>

      {/* BOTS CONTAINER: EMPTY STATE / GRID VIEW / COMPACT LIST VIEW */}
      {filteredConfigs.length === 0 ? (
        configs.length > 0 ? (
          <div className="p-12 text-center bg-white dark:bg-slate-900 border border-gray-200/80 dark:border-transparent rounded-2xl shadow-xs space-y-4 transition-colors">
            <div className="w-14 h-14 mx-auto rounded-2xl bg-indigo-50 dark:bg-indigo-950/80 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
              <Search className="w-6 h-6" />
            </div>
            <div>
              <h3 className="text-base font-bold text-gray-900 dark:text-white">Роботы не найдены</h3>
              <p className="text-sm text-gray-500 dark:text-slate-400 mt-1 max-w-md mx-auto">
                По вашему запросу или выбранным фильтрам ничего не найдено. Попробуйте сбросить параметры фильтрации.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setIsSearchExpanded(false);
                setStatusFilter('all');
                setStrategyFilter('all');
              }}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-200 font-medium text-xs transition-all cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
              <span>Сбросить фильтры</span>
            </button>
          </div>
        ) : (
          <div className="p-12 text-center bg-white dark:bg-slate-900 border border-gray-200/80 dark:border-transparent rounded-2xl shadow-xs space-y-5 transition-colors">
            <div className="w-14 h-14 mx-auto rounded-2xl bg-indigo-50 dark:bg-indigo-950/80 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
              <Bot className="w-7 h-7" />
            </div>
            <div>
              <h3 className="text-base font-bold text-gray-900 dark:text-white">
                У вас пока нет активных роботов
              </h3>
              <p className="text-sm text-gray-500 dark:text-slate-400 mt-1.5 max-w-lg mx-auto leading-relaxed">
                Соберите собственную стратегию с нуля за 2 минуты или выберите проверенного робота с готовыми настройками из каталога.
              </p>
            </div>
            <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-1">
              <button
                type="button"
                onClick={onOpenCreate}
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium text-sm shadow-sm transition-all cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>Создать с нуля</span>
              </button>
              <button
                type="button"
                onClick={() => (onNavigateToPresets ? onNavigateToPresets() : onOpenCreate())}
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-gray-100 hover:bg-gray-200/80 dark:bg-slate-800/90 dark:hover:bg-slate-800 text-gray-800 dark:text-slate-200 border border-gray-200/80 dark:border-slate-700/80 hover:border-indigo-500/40 dark:hover:border-indigo-500/50 font-medium text-sm transition-all cursor-pointer"
              >
                <Store className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                <span>Выбрать готового из шаблонов</span>
              </button>
            </div>
          </div>
        )
      ) : viewMode === 'compact' ? (
        /* COMPACT TABLE VIEW */
        <div className="bg-white dark:bg-slate-900 border border-gray-200/80 dark:border-slate-800 rounded-2xl shadow-xs overflow-hidden transition-colors">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-gray-100 dark:border-slate-800/80 bg-gray-50/70 dark:bg-slate-800/50 text-[11px] font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wider">
                  <th className="py-3 px-4">Робот / Инструмент</th>
                  <th className="py-3 px-4">Стратегия</th>
                  <th className="py-3 px-4">Статус</th>
                  <th className="py-3 px-4">Циклы / Сделки</th>
                  <th className="py-3 px-4">В позиции</th>
                  <th className="py-3 px-4">Общий P&L</th>
                  <th className="py-3 px-4 text-right">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-slate-800/60 font-mono">
                {filteredConfigs.map((config) => {
                  const state = states[config.id];
                  const proc = processStatuses[config.id];
                  const isRunning = proc?.status === 'running' || state?.status === 'running' || state?.status === 'take_profit';
                  const botType = config.botType || 'antigeil';
                  const isMultik = botType === 'multik';
                  const isFutures = botType === 'futures';
                  const isTrendBot = isMultik || isFutures;
                  const pnl = proc?.state?.total_realized_profit ?? state?.totalPnlRub ?? 0;
                  const currentInvested = proc?.state?.current_invested ?? state?.currentInvested ?? 0;
                  const effectiveCap = proc?.state?.effective_capital ?? state?.lastTradeCapital ?? 0;
                  const directPnlPct = proc?.state?.total_pnl_pct ?? state?.totalPnlPct;
                  const baseDeposit = config.E && config.E > 0
                    ? config.E
                    : (effectiveCap > 0 ? effectiveCap : (currentInvested > 0 ? currentInvested : 0));
                  const pnlPct = isTrendBot && typeof directPnlPct === 'number' && directPnlPct !== 0
                    ? directPnlPct
                    : baseDeposit > 0
                      ? (pnl / baseDeposit) * 100
                      : (typeof directPnlPct === 'number' ? directPnlPct : 0);
                  const showPnlPercent = Boolean(pnlPercentByBot[config.id]);
                  const price = proc?.state?.last_price || state?.currentPrice;
                  const cycles = proc?.state?.cycles_completed ?? state?.cyclesCompleted ?? 0;
                  const trades = proc?.state?.cycles_completed ?? state?.tradesCount ?? state?.cyclesCompleted ?? 0;
                  const isProOrAdmin = currentUser?.role === 'pro' || currentUser?.role === 'admin';

                  return (
                    <tr 
                      key={config.id}
                      className="hover:bg-gray-50/70 dark:hover:bg-slate-800/40 transition-colors"
                    >
                      <td className="py-3 px-4 font-sans">
                        <div className="flex items-center gap-2">
                          <span className={`w-2 h-2 rounded-full shrink-0 ${isRunning ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400'}`}></span>
                          <div>
                            <div className="font-semibold text-gray-900 dark:text-white flex items-center gap-1.5">
                              <span>{config.name || config.ticker}</span>
                              <span className="text-[10px] px-1.5 py-0.2 rounded bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 font-mono">
                                {config.ticker}
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5 text-[11px] text-gray-400 dark:text-slate-400 mt-0.5">
                              {price !== undefined && price !== null && (
                                <>
                                  <span className="font-mono text-gray-700 dark:text-slate-300 font-medium">
                                    {price.toFixed(2)} {isFutures ? 'пт.' : '₽'}
                                  </span>
                                  <span>•</span>
                                </>
                              )}
                              <span>
                                {config.broker === 'tinkoff' ? 'Т-Банк' : config.broker === 'bcs' ? 'БКС' : config.broker === 'finam' ? 'Финам' : config.broker === 'alor' ? 'Алор' : 'Демо'}
                              </span>
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="py-3 px-4 font-sans">
                        <span className={`px-2 py-0.5 rounded-md text-[10px] font-bold uppercase ${
                          isFutures
                            ? 'bg-cyan-50 dark:bg-cyan-950/70 text-cyan-700 dark:text-cyan-300 border border-cyan-200/60 dark:border-cyan-800/50'
                            : isMultik
                              ? 'bg-purple-50 dark:bg-purple-950/70 text-purple-700 dark:text-purple-300 border border-purple-200/60 dark:border-purple-800/50'
                              : 'bg-blue-50 dark:bg-blue-950/70 text-blue-700 dark:text-blue-300 border border-blue-200/60 dark:border-blue-800/50'
                        }`}>
                          {botType}
                        </span>
                      </td>
                      <td className="py-3 px-4 font-sans">
                        {isRunning ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200/80 dark:border-emerald-800/60">
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                            <span>Активен</span>
                            {proc?.pid && <span className="font-mono text-[9px] opacity-75">#{proc.pid}</span>}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-gray-100 dark:bg-slate-800 text-gray-500 dark:text-slate-400">
                            <span>Остановлен</span>
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4 font-sans">
                        {botType === 'antigeil' ? (
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono font-semibold text-gray-900 dark:text-white text-xs">
                              {cycles}
                            </span>
                            <span className="text-[11px] text-gray-400 dark:text-slate-400">
                              {cycles === 1 ? 'цикл' : (cycles >= 2 && cycles <= 4) ? 'цикла' : 'циклов'}
                            </span>
                          </div>
                        ) : (
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono font-semibold text-gray-900 dark:text-white text-xs">
                              {trades}
                            </span>
                            <span className="text-[11px] text-gray-400 dark:text-slate-400">
                              {trades === 1 ? 'сделка' : (trades >= 2 && trades <= 4) ? 'сделки' : 'сделок'}
                            </span>
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono text-gray-800 dark:text-slate-200">
                        {currentInvested ? `${Math.round(currentInvested).toLocaleString('ru-RU')} ₽` : '0 ₽'}
                      </td>
                      <td className="py-3 px-4 font-mono font-semibold">
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              setPnlPercentByBot((prev) => ({
                                ...prev,
                                [config.id]: !prev[config.id],
                              }))
                            }
                            title={showPnlPercent ? 'Нажмите, чтобы показать P&L в рублях (₽)' : 'Нажмите, чтобы показать P&L в процентах (%)'}
                            className={`font-mono font-semibold cursor-pointer select-none transition-opacity hover:opacity-80 active:scale-[0.98] ${
                              pnl >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                            }`}
                          >
                            {showPnlPercent
                              ? `${pnl >= 0 ? '+' : ''}${pnlPct.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} %`
                              : `${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} ₽`}
                          </button>
                          <button
                            type="button"
                            onClick={() => setShareBotTarget({ config, state, processInfo: proc })}
                            className="p-1 rounded-md text-gray-400 hover:text-emerald-600 dark:text-slate-400 dark:hover:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/60 transition-all cursor-pointer active:scale-90 inline-flex items-center justify-center shrink-0"
                            title="Поделиться результатом робота"
                            aria-label="Поделиться результатом робота"
                          >
                            <Share2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                      <td className="py-3 px-4 text-right">
                        <div className="flex items-center justify-end gap-1 font-sans">
                          {isRunning ? (
                            <button
                              type="button"
                              onClick={() => onStop(config.id)}
                              className="p-1.5 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/50 rounded-lg transition-colors cursor-pointer"
                              title="Остановить робота"
                            >
                              <Square className="w-3.5 h-3.5 fill-current" />
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                if (isTrendBot && !isProOrAdmin) {
                                  onRequireProModal?.(config.name || config.ticker);
                                  return;
                                }
                                onStart(config.id);
                              }}
                              className="p-1.5 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/50 rounded-lg transition-colors cursor-pointer"
                              title="Запустить робота"
                            >
                              <Play className="w-3.5 h-3.5 fill-current" />
                            </button>
                          )}
                          {currentUser?.role === 'admin' && (
                            <button
                              type="button"
                              onClick={() => onOpenLogs(config)}
                              className="p-1.5 text-gray-500 dark:text-slate-400 hover:bg-gray-100 dark:hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
                              title="Логи процесса"
                            >
                              <Terminal className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setBacktestTarget(config)}
                            className="p-1.5 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 rounded-lg transition-colors cursor-pointer"
                            title="Бэктест на истории"
                          >
                            <FlaskConical className="w-3.5 h-3.5" />
                          </button>
                          {onOpenStatistics && (
                            <button
                              type="button"
                              onClick={() => onOpenStatistics(config.id)}
                              className="p-1.5 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/50 rounded-lg transition-colors cursor-pointer"
                              title="Статистика и сделки робота"
                            >
                              <BarChart3 className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleCardEditClick(config)}
                            className="p-1.5 text-gray-500 dark:text-slate-400 hover:bg-gray-100 dark:hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
                            title="Редактировать параметры"
                          >
                            <SlidersHorizontal className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onDelete(config.id)}
                            className="p-1.5 text-gray-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-lg transition-colors cursor-pointer"
                            title="Удалить робота"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        /* GRID VIEW */
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
          {filteredConfigs.map((config) => (
            <BotCard
              key={config.id}
              template={cardTemplate}
              config={config}
              state={states[config.id]}
              processInfo={processStatuses[config.id]}
              hasValidToken={hasValidToken}
              isAdmin={currentUser?.role === 'admin'}
              userRole={currentUser?.role}
              onStart={onStart}
              onStop={onStop}
              onPause={onPause}
              onOpenEdit={handleCardEditClick}
              onOpenLogs={onOpenLogs}
              onDelete={onDelete}
              onExport={onExport}
              onSaveAsPreset={onSaveAsPreset}
              onSimulatePriceChange={onSimulatePriceChange}
              onRequireProModal={onRequireProModal}
              onShare={(cfg, st, pi) => setShareBotTarget({ config: cfg, state: st, processInfo: pi })}
              onOpenStatistics={onOpenStatistics}
              onOpenBacktest={(cfg) => setBacktestTarget(cfg)}
            />
          ))}
        </div>
      )}

      {/* MODAL: EDIT ACTIVE BOT WARNING */}
      <EditActiveBotModal
        isOpen={Boolean(activeBotToEdit)}
        onClose={() => setActiveBotToEdit(null)}
        config={activeBotToEdit}
        processInfo={activeBotToEdit ? processStatuses[activeBotToEdit.id] : undefined}
        onProceedEdit={(cfg) => {
          setActiveBotToEdit(null);
          onOpenEdit(cfg);
        }}
        onStopAndEdit={(cfg) => {
          setActiveBotToEdit(null);
          onStop(cfg.id);
          onOpenEdit(cfg);
        }}
      />

      {/* MODAL: STOP ALL ROBOTS CONFIRMATION */}
      <StopAllConfirmModal
        isOpen={isStopAllModalOpen}
        onClose={() => setIsStopAllModalOpen(false)}
        onConfirm={onStopAll}
        activeBotsCount={activeBots}
        totalBotsCount={configs.length}
        totalInvestedRub={totalInvested}
      />

      {/* MODAL: SHARE P&L BANNER */}
      <SharePnlModal
        isOpen={isSharePnlModalOpen || Boolean(shareBotTarget)}
        onClose={() => {
          setIsSharePnlOpen(false);
          setShareBotTarget(null);
        }}
        targetBot={shareBotTarget}
        totalPnlRub={totalPnlRub}
        totalInvested={totalInvested}
        totalCycles={totalCycles}
        activeBots={activeBots}
        configs={configs}
        currentUser={currentUser}
      />

      {/* MODAL: HISTORICAL BACKTEST */}
      <BacktestModal
        isOpen={Boolean(backtestTarget)}
        onClose={() => setBacktestTarget(null)}
        config={backtestTarget || {}}
        sourceBotId={backtestTarget?.id}
      />

    </div>
  );
};
