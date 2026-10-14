import React, { useState } from 'react';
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
  ArrowRight
} from 'lucide-react';
import { BotConfig, BotState } from '../../types/bot';
import { BotCard } from './BotCard';
import { ServerSystemInfo, BotProcessStatus } from '../../services/botApiService';
import { User } from '../../types/auth';
import { getTariffByRole } from '../../types/tariff';
import { StopAllConfirmModal } from '../Modals/StopAllConfirmModal';
import { EditActiveBotModal } from '../Modals/EditActiveBotModal';

interface DashboardProps {
  configs: BotConfig[];
  states: Record<string, BotState>;
  serverInfo: ServerSystemInfo | null;
  processStatuses: Record<string, BotProcessStatus>;
  currentUser?: User | null;
  hasValidToken?: boolean;
  onNavigateToToken?: () => void;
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
}

export const Dashboard: React.FC<DashboardProps> = ({
  configs,
  states,
  serverInfo,
  processStatuses,
  currentUser,
  hasValidToken,
  onNavigateToToken,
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
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'stopped'>('all');
  const [syncedToast, setSyncedToast] = useState(false);
  const [isStopAllModalOpen, setIsStopAllModalOpen] = useState(false);
  const [activeBotToEdit, setActiveBotToEdit] = useState<BotConfig | null>(null);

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

  const filteredConfigs = (configs || []).filter((c) => {
    if (!c) return false;
    const s = states?.[c.id];
    const proc = processStatuses?.[c.id];
    const isBotActive = s?.status === 'running' || s?.status === 'take_profit' || proc?.status === 'running';

    if (statusFilter === 'active' && !isBotActive) return false;
    if (statusFilter === 'stopped' && isBotActive) return false;

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      return (
        (c.name || '').toLowerCase().includes(q) ||
        (c.ticker || '').toLowerCase().includes(q) ||
        (c.botType || 'antigeil').toLowerCase().includes(q)
      );
    }
    return true;
  });

  return (
    <div className="max-w-7xl mx-auto py-6 px-4 sm:px-6 lg:px-8 space-y-6">
      
      {/* TOP AGGREGATE STATS CARDS */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 sm:gap-4">
        
        {/* TOTAL BUDGET E */}
        <div className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-900 border border-gray-200/80 dark:border-transparent shadow-xs flex items-center gap-3.5 transition-colors">
          <div className="w-11 h-11 rounded-xl bg-indigo-50 dark:bg-indigo-950/80 flex items-center justify-center text-indigo-600 dark:text-indigo-400 shrink-0">
            <Wallet className="w-5 h-5" />
          </div>
          <div>
            <span className="text-xs text-gray-500 dark:text-slate-400 font-medium block">Выделенный бюджет (E):</span>
            <div className="flex items-baseline gap-2 flex-wrap">
              <span className="text-lg sm:text-xl font-bold text-gray-900 dark:text-white font-mono">
                {totalAllocatedE.toLocaleString('ru-RU')} ₽
              </span>
              {multikConfigs.length > 0 && (
                <span className="text-[11px] text-gray-400 dark:text-slate-500 font-normal" title={`${multikConfigs.length} ${multikConfigs.length === 1 ? 'робот торгует' : 'робота торгуют'} с лимитом от депозита`}>
                  +{multikConfigs.length} Multik (% депо)
                </span>
              )}
            </div>
          </div>
        </div>

        {/* CURRENT INVESTED */}
        <div className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-900 border border-gray-200/80 dark:border-transparent shadow-xs flex items-center gap-3.5 transition-colors">
          <div className="w-11 h-11 rounded-xl bg-blue-50 dark:bg-blue-950/80 flex items-center justify-center text-blue-600 dark:text-blue-400 shrink-0">
            <Layers className="w-5 h-5" />
          </div>
          <div>
            <span className="text-xs text-gray-500 dark:text-slate-400 font-medium block">В позициях сейчас:</span>
            <span className="text-lg sm:text-xl font-bold text-gray-900 dark:text-white font-mono">
              {totalInvested.toLocaleString('ru-RU')} ₽
            </span>
          </div>
        </div>

        {/* TOTAL P&L */}
        <div className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-900 border border-gray-200/80 dark:border-transparent shadow-xs flex items-center gap-3.5 transition-colors">
          <div className="w-11 h-11 rounded-xl bg-emerald-50 dark:bg-emerald-950/80 flex items-center justify-center text-emerald-600 dark:text-emerald-400 shrink-0">
            <TrendingUp className="w-5 h-5" />
          </div>
          <div>
            <span className="text-xs text-gray-500 dark:text-slate-400 font-medium block">Общий профит (P&L):</span>
            <span className={`text-lg sm:text-xl font-bold font-mono ${totalPnlRub >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
              {totalPnlRub >= 0 ? '+' : ''}{totalPnlRub.toFixed(2)} ₽
            </span>
          </div>
        </div>

        {/* ACTIVE INSTANCES & CYCLES */}
        <div className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-900 border border-gray-200/80 dark:border-transparent shadow-xs flex items-center gap-3.5 transition-colors">
          <div className="w-11 h-11 rounded-xl bg-purple-50 dark:bg-purple-950/80 flex items-center justify-center text-purple-600 dark:text-purple-400 shrink-0">
            <Activity className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-gray-500 dark:text-slate-400 font-medium block">Работает роботов:</span>
              {maxBotsLimit !== Infinity && (
                <span className={`text-[10px] font-bold font-mono px-1.5 py-0.5 rounded-md ${
                  isLimitReached 
                    ? 'bg-amber-100 dark:bg-amber-950/80 text-amber-700 dark:text-amber-400' 
                    : 'bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400'
                }`}>
                  лимит {maxBotsLimit}
                </span>
              )}
            </div>
            <span className="text-lg sm:text-xl font-bold text-gray-900 dark:text-white font-mono">
              {activeBots} из {configs.length} <span className="text-xs font-normal text-gray-400 dark:text-slate-400">({totalCycles} тейков)</span>
            </span>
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

      {/* TOOLBAR: SEARCH, FILTERS & BATCH ACTIONS */}
      <div className="p-3.5 sm:p-4 bg-white dark:bg-slate-900 border border-gray-200/80 dark:border-transparent rounded-2xl shadow-xs flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3 transition-colors">
        
        {/* Search & Filter */}
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 flex-1 min-w-0">
          <div className="relative w-full sm:max-w-xs flex-1">
            <Search className="w-4 h-4 text-gray-400 dark:text-slate-400 absolute left-3 top-2.5" />
            <input
              type="text"
              placeholder="Поиск по тикеру или имени..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-9 pr-3 py-2 bg-gray-50 dark:bg-slate-800/90 border border-gray-200 dark:border-transparent rounded-xl text-xs text-gray-800 dark:text-slate-200 placeholder-gray-400 dark:placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:bg-white dark:focus:bg-slate-800 transition-all"
            />
          </div>

          <div className="flex items-center justify-between sm:justify-start gap-1 bg-gray-100 dark:bg-slate-800 p-1 rounded-xl border border-gray-200/60 dark:border-transparent shrink-0">
            {(['all', 'active', 'stopped'] as const).map((mode) => (
              <button
                key={mode}
                onClick={() => setStatusFilter(mode)}
                className={`flex-1 sm:flex-initial px-2.5 sm:px-3 py-1 text-xs font-medium rounded-lg transition-all capitalize whitespace-nowrap ${
                  statusFilter === mode
                    ? 'bg-white dark:bg-slate-700 text-indigo-700 dark:text-indigo-300 font-semibold shadow-2xs'
                    : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
                }`}
              >
                {mode === 'all' ? 'Все' : mode === 'active' ? 'Активные' : 'Остановлены'}
              </button>
            ))}
          </div>
        </div>

        {/* Batch buttons & Add new */}
        <div className="grid grid-cols-3 sm:flex sm:items-center gap-1.5 sm:gap-2 shrink-0 w-full md:w-auto">
          <button
            onClick={onStartAll}
            className="flex items-center justify-center gap-1 sm:gap-1.5 px-2 sm:px-3 py-2 rounded-xl text-[11px] sm:text-xs font-semibold text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/60 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 border border-emerald-200 dark:border-transparent transition-colors whitespace-nowrap cursor-pointer"
            title="Запустить всех роботов"
          >
            <Play className="w-3.5 h-3.5 fill-current shrink-0" />
            <span className="hidden sm:inline">Запустить всех</span>
            <span className="inline sm:hidden">Старт все</span>
          </button>

          <button
            onClick={() => setIsStopAllModalOpen(true)}
            className="flex items-center justify-center gap-1 sm:gap-1.5 px-2 sm:px-3 py-2 rounded-xl text-[11px] sm:text-xs font-semibold text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/60 hover:bg-rose-100 dark:hover:bg-rose-900/60 border border-rose-200 dark:border-transparent transition-colors whitespace-nowrap cursor-pointer"
            title="Остановить всех роботов"
          >
            <Square className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden sm:inline">Остановить всех</span>
            <span className="inline sm:hidden">Стоп все</span>
          </button>

          <button
            onClick={onOpenCreate}
            className="flex items-center justify-center gap-1 sm:gap-1.5 px-2 sm:px-4 py-2 rounded-xl text-[11px] sm:text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-700 dark:bg-indigo-600 dark:hover:bg-indigo-500 shadow-sm transition-all cursor-pointer whitespace-nowrap"
            title="Добавить нового торгового робота"
          >
            <Plus className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[2.5] shrink-0" />
            <span className="hidden sm:inline">Добавить робота</span>
            <span className="inline sm:hidden">+ Робот</span>
          </button>
        </div>
      </div>

      {/* BOTS GRID */}
      {filteredConfigs.length === 0 ? (
        <div className="p-12 text-center bg-white dark:bg-slate-900 border border-gray-200/80 dark:border-transparent rounded-2xl shadow-xs space-y-4 transition-colors">
          <div className="w-14 h-14 mx-auto rounded-2xl bg-indigo-50 dark:bg-indigo-950/80 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
            <Bot className="w-7 h-7" />
          </div>
          <div>
            <h3 className="text-base font-bold text-gray-900 dark:text-white">Роботы не найдены</h3>
            <p className="text-sm text-gray-500 dark:text-slate-400 mt-1 max-w-md mx-auto">
              {searchQuery ? 'Попробуйте изменить запрос поиска или сбросить фильтры.' : 'Вы еще не создали ни одного экземпляра робота. Нажмите кнопку ниже, чтобы настроить первого робота за 2 минуты!'}
            </p>
          </div>
          {!searchQuery && (
            <button
              onClick={onOpenCreate}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-medium text-sm shadow-sm transition-all cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>Создать первого робота</span>
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
          {filteredConfigs.map((config) => (
            <BotCard
              key={config.id}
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

    </div>
  );
};
