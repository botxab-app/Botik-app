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
  Download, 
  Sparkles,
  Bot,
  AlertCircle,
  Cpu,
  Terminal,
  RefreshCw,
  CheckCircle2
} from 'lucide-react';
import { BotConfig, BotState } from '../../types/bot';
import { BotCard } from './BotCard';
import { ServerSystemInfo, BotProcessStatus } from '../../services/botApiService';

interface DashboardProps {
  configs: BotConfig[];
  states: Record<string, BotState>;
  serverInfo: ServerSystemInfo | null;
  processStatuses: Record<string, BotProcessStatus>;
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
  onSimulatePriceChange: (configId: string, changePct: number) => void;
  onSyncConfigFile?: () => void;
}

export const Dashboard: React.FC<DashboardProps> = ({
  configs,
  states,
  serverInfo,
  processStatuses,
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
  onSimulatePriceChange,
  onSyncConfigFile,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'stopped'>('all');
  const [syncedToast, setSyncedToast] = useState(false);

  // Aggregated calculations
  const stateList = Object.values(states || {}) as BotState[];
  const totalAllocatedE = (configs || []).reduce((acc, c) => acc + (c?.E || 0), 0);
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
      return (c.name || '').toLowerCase().includes(q) || (c.ticker || '').toLowerCase().includes(q);
    }
    return true;
  });

  return (
    <div className="max-w-7xl mx-auto py-6 px-4 sm:px-6 lg:px-8 space-y-6">
      
      {/* SERVER PYTHON BACKGROUND RUNNER HERO PANEL */}
      <div className="p-4 sm:p-5 rounded-2xl bg-white border border-gray-200/90 shadow-xs flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div className="flex items-start sm:items-center gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-600 shrink-0">
            <Cpu className="w-5 h-5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-bold text-gray-900">
                Серверный запуск Python-процессов
              </h2>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                <span>Python 3.10 Engine онлайн</span>
              </span>
              {runningPythonProcesses > 0 && (
                <span className="px-2 py-0.5 rounded-md bg-indigo-50 text-indigo-700 text-xs font-mono font-bold border border-indigo-100">
                  {runningPythonProcesses} активных фоновых PID
                </span>
              )}
            </div>
            <p className="text-xs text-gray-500 mt-0.5">
              Прямой запуск <code>martingale_v3.py</code> в фоне контейнера через <code>child_process.spawn</code> с захватом логов и сохранением состояния.
            </p>
          </div>
        </div>

        {/* Action buttons on banner */}
        <div className="flex items-center gap-2 shrink-0 self-stretch sm:self-auto justify-end">
          <button
            onClick={handleSyncClick}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold text-gray-700 bg-gray-50 hover:bg-gray-100 border border-gray-200 transition-colors cursor-pointer"
            title="Обновить long_bot_config.json на сервере"
          >
            {syncedToast ? (
              <>
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                <span className="text-emerald-700 font-bold">Синхронизировано!</span>
              </>
            ) : (
              <>
                <RefreshCw className="w-3.5 h-3.5 text-gray-500" />
                <span>Синхронизировать .json</span>
              </>
            )}
          </button>

          <button
            onClick={onStartAll}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 shadow-sm transition-all cursor-pointer"
          >
            <Play className="w-3.5 h-3.5 fill-current" />
            <span>Запустить всех в Python</span>
          </button>
        </div>
      </div>

      {/* TOP AGGREGATE STATS CARDS */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 sm:gap-4">
        
        {/* TOTAL BUDGET E */}
        <div className="p-4 sm:p-5 rounded-2xl bg-white border border-gray-200/80 shadow-xs flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-indigo-50 flex items-center justify-center text-indigo-600 shrink-0">
            <Wallet className="w-5 h-5" />
          </div>
          <div>
            <span className="text-xs text-gray-500 font-medium block">Выделенный бюджет (E):</span>
            <span className="text-lg sm:text-xl font-bold text-gray-900 font-mono">
              {totalAllocatedE.toLocaleString('ru-RU')} ₽
            </span>
          </div>
        </div>

        {/* CURRENT INVESTED */}
        <div className="p-4 sm:p-5 rounded-2xl bg-white border border-gray-200/80 shadow-xs flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-blue-50 flex items-center justify-center text-blue-600 shrink-0">
            <Layers className="w-5 h-5" />
          </div>
          <div>
            <span className="text-xs text-gray-500 font-medium block">В позициях сейчас:</span>
            <span className="text-lg sm:text-xl font-bold text-gray-900 font-mono">
              {totalInvested.toLocaleString('ru-RU')} ₽
            </span>
          </div>
        </div>

        {/* TOTAL P&L */}
        <div className="p-4 sm:p-5 rounded-2xl bg-white border border-gray-200/80 shadow-xs flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-emerald-50 flex items-center justify-center text-emerald-600 shrink-0">
            <TrendingUp className="w-5 h-5" />
          </div>
          <div>
            <span className="text-xs text-gray-500 font-medium block">Общий профит (P&L):</span>
            <span className={`text-lg sm:text-xl font-bold font-mono ${totalPnlRub >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
              {totalPnlRub >= 0 ? '+' : ''}{totalPnlRub.toFixed(2)} ₽
            </span>
          </div>
        </div>

        {/* ACTIVE INSTANCES & CYCLES */}
        <div className="p-4 sm:p-5 rounded-2xl bg-white border border-gray-200/80 shadow-xs flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-purple-50 flex items-center justify-center text-purple-600 shrink-0">
            <Activity className="w-5 h-5" />
          </div>
          <div>
            <span className="text-xs text-gray-500 font-medium block">Работает роботов:</span>
            <span className="text-lg sm:text-xl font-bold text-gray-900 font-mono">
              {activeBots} из {configs.length} <span className="text-xs font-normal text-gray-400">({totalCycles} тейков)</span>
            </span>
          </div>
        </div>
      </div>

      {/* TOOLBAR: SEARCH, FILTERS & BATCH ACTIONS */}
      <div className="p-4 bg-white border border-gray-200/80 rounded-2xl shadow-xs flex flex-wrap items-center justify-between gap-3">
        
        {/* Search & Filter */}
        <div className="flex items-center gap-2 flex-1 min-w-[240px]">
          <div className="relative w-full max-w-xs">
            <Search className="w-4 h-4 text-gray-400 absolute left-3 top-3" />
            <input
              type="text"
              placeholder="Поиск по тикеру или имени..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-9 pr-3 py-2 bg-gray-50 border border-gray-200 rounded-xl text-xs text-gray-800 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:bg-white transition-all"
            />
          </div>

          <div className="flex items-center gap-1 bg-gray-100 p-1 rounded-xl border border-gray-200/60">
            {(['all', 'active', 'stopped'] as const).map((mode) => (
              <button
                key={mode}
                onClick={() => setStatusFilter(mode)}
                className={`px-3 py-1 text-xs font-medium rounded-lg transition-all capitalize ${
                  statusFilter === mode
                    ? 'bg-white text-indigo-700 font-semibold shadow-2xs'
                    : 'text-gray-500 hover:text-gray-900'
                }`}
              >
                {mode === 'all' ? 'Все' : mode === 'active' ? 'Активные' : 'Остановлены'}
              </button>
            ))}
          </div>
        </div>

        {/* Batch buttons & Add new */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={onStartAll}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 transition-colors"
          >
            <Play className="w-3.5 h-3.5 fill-current" />
            <span>Запустить всех</span>
          </button>

          <button
            onClick={onStopAll}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 transition-colors"
          >
            <Square className="w-3.5 h-3.5" />
            <span>Остановить всех</span>
          </button>

          <button
            onClick={onOpenCreate}
            className="flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-700 shadow-sm transition-all cursor-pointer"
          >
            <Plus className="w-4 h-4 stroke-[2.5]" />
            <span>Добавить робота</span>
          </button>
        </div>
      </div>

      {/* BOTS GRID */}
      {filteredConfigs.length === 0 ? (
        <div className="p-12 text-center bg-white border border-gray-200/80 rounded-2xl shadow-xs space-y-4">
          <div className="w-14 h-14 mx-auto rounded-2xl bg-indigo-50 flex items-center justify-center text-indigo-600">
            <Bot className="w-7 h-7" />
          </div>
          <div>
            <h3 className="text-base font-bold text-gray-900">Роботы не найдены</h3>
            <p className="text-sm text-gray-500 mt-1 max-w-md mx-auto">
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
              onStart={onStart}
              onStop={onStop}
              onPause={onPause}
              onOpenEdit={onOpenEdit}
              onOpenLogs={onOpenLogs}
              onDelete={onDelete}
              onExport={onExport}
              onSimulatePriceChange={onSimulatePriceChange}
            />
          ))}
        </div>
      )}

    </div>
  );
};
