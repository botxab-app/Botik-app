import React from 'react';
import { 
  Play, 
  Square, 
  Pause, 
  Terminal, 
  Edit3, 
  Trash2, 
  BookmarkPlus,
  Lock,
  Crown
} from 'lucide-react';
import { BotConfig, BotState, SUPPORTED_BROKERS, BrokerType } from '../../types/bot';
import { UserRole } from '../../types/auth';
import { BotProcessStatus } from '../../services/botApiService';
import { AntigeilCardBody } from './AntigeilCardBody';
import { MultikCardBody } from './MultikCardBody';
import { loadBrokerKeysCache } from '../../services/botStorage';

interface BotCardProps {
  config: BotConfig;
  state?: BotState;
  processInfo?: BotProcessStatus;
  template?: 'modern' | 'classic';
  hasValidToken?: boolean;
  isAdmin?: boolean;
  userRole?: UserRole;
  onStart: (id: string) => void;
  onStop: (id: string) => void;
  onPause: (id: string) => void;
  onOpenEdit: (config: BotConfig) => void;
  onOpenLogs: (config: BotConfig) => void;
  onDelete: (id: string) => void;
  onExport?: (config: BotConfig) => void;
  onSaveAsPreset?: (config: BotConfig) => void;
  onSimulatePriceChange?: (configId: string, changePct: number) => void;
  onRequireProModal?: (botName: string) => void;
  onShare?: (config: BotConfig, state?: BotState, processInfo?: BotProcessStatus) => void;
}

export const BotCard: React.FC<BotCardProps> = ({
  config,
  state,
  processInfo,
  template = 'modern',
  hasValidToken,
  isAdmin,
  userRole,
  onStart,
  onStop,
  onPause,
  onOpenEdit,
  onOpenLogs,
  onDelete,
  onExport,
  onSaveAsPreset,
  onRequireProModal,
  onShare,
}) => {
  const isServerProcessRunning = processInfo?.status === 'running';
  const isRunning = isServerProcessRunning || state?.status === 'running' || state?.status === 'take_profit';
  const isPaused = state?.status === 'paused';
  const currentQuantity = processInfo?.state?.current_quantity ?? state?.currentQuantity ?? 0;
  const isMultik = config.botType === 'multik';
  const isProOrAdmin = userRole === 'pro' || userRole === 'admin' || Boolean(isAdmin);

  return (
    <div className="bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-2xl overflow-hidden shadow-xs hover:shadow-md transition-all flex flex-col justify-between">
      
      {/* CARD TOP HEADER */}
      <div className="p-4 sm:p-5 border-b border-gray-100 dark:border-slate-800/80">
        {/* ROW 1: PRIMARY IDENTITY & STATUS */}
        <div className="flex items-center justify-between gap-3">
          {/* Left: Indicator dot + Bot Name + Ticker */}
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <span
              className="w-2.5 h-2.5 rounded-full shrink-0 ring-4 ring-gray-100 dark:ring-slate-800/60"
              style={{ backgroundColor: config.color || (isMultik ? '#9333ea' : '#4f46e5') }}
              title="Цветовой маркер бота"
            />
            <div className="flex items-center gap-2 min-w-0">
              <span className="font-bold text-base text-gray-900 dark:text-white tracking-tight truncate" title={config.name}>
                {config.name || config.ticker}
              </span>
              <span className="px-2 py-0.5 rounded-md bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300 text-xs font-mono font-bold shrink-0 border border-gray-200/60 dark:border-slate-700/60">
                {config.ticker}
              </span>
            </div>
          </div>

          {/* Right: Operational Status Pill */}
          <div className="shrink-0 flex items-center">
            {isRunning ? (
              <span 
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/50"
                title={processInfo?.pid ? `Процесс Python активен (PID: ${processInfo.pid})` : 'Бот активен'}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                <span>
                  {template === 'classic' && processInfo?.pid
                    ? `PID ${processInfo.pid}`
                    : currentQuantity > 0 ? 'В позиции' : 'Активен'}
                </span>
              </span>
            ) : isPaused ? (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/50">
                <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                <span>Пауза</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 border border-gray-200 dark:border-slate-700/60">
                <span className="w-1.5 h-1.5 rounded-full bg-gray-400 dark:text-slate-500" />
                <span>Остановлен</span>
              </span>
            )}
          </div>
        </div>

        {/* ROW 2: STRATEGY BADGE, BROKER CONNECTOR & METADATA */}
        <div className="mt-3 flex items-center justify-between gap-2">
          {/* Strategy Type & Broker tags */}
          <div className="flex items-center gap-1.5 shrink-0">
            {isMultik ? (
              <div className="flex items-center gap-1">
                <span className="px-2 py-0.5 rounded-md text-[10px] font-bold tracking-wide uppercase bg-purple-500/10 text-purple-600 dark:text-purple-300 border border-purple-500/20">
                  MULTIK
                </span>
                {!isProOrAdmin && (
                  <span 
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[9px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30"
                    title="Запуск Multik доступен только для пользователей тарифа PRO и Администратор"
                  >
                    <Lock className="w-2.5 h-2.5" />
                    <span>PRO</span>
                  </span>
                )}
              </div>
            ) : (
              <span className="px-2 py-0.5 rounded-md text-[10px] font-bold tracking-wide uppercase bg-indigo-500/10 text-indigo-600 dark:text-indigo-300 border border-indigo-500/20">
                ANTIGEIL
              </span>
            )}

            {/* Broker Tag */}
            {(() => {
              const brokerId = (processInfo?.state?.broker || config.broker || (processInfo?.state?.is_live_broker ? 'bcs' : 'paper')) as BrokerType;
              const brokerInfo = SUPPORTED_BROKERS[brokerId] || SUPPORTED_BROKERS.bcs;
              const cachedKeys = loadBrokerKeysCache();
              const assignedKey = config.keyId ? cachedKeys.find(k => k.id === config.keyId) : undefined;

              return (
                <div className="flex items-center gap-1">
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-semibold border ${brokerInfo.badgeColor}`}
                    title={`Коннектор адаптера: ${brokerInfo.name}`}
                  >
                    <span className="text-[11px] leading-none">{brokerId === 'paper' ? '🎮' : '⚡'}</span>
                    <span>{brokerInfo.shortName}</span>
                  </span>
                  {assignedKey && (
                    <span
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-medium bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300 border border-gray-200 dark:border-slate-700 max-w-[120px] truncate"
                      title={`Привязан ключ: «${assignedKey.name}»${assignedKey.accountId ? ` (Счёт: ${assignedKey.accountId})` : ''}`}
                    >
                      <span className="truncate">🔑 {assignedKey.name}</span>
                    </span>
                  )}
                </div>
              );
            })()}
          </div>

          {/* Quick Strategy Parameters */}
          <div className="min-w-0 text-right truncate">
            {isMultik ? (
              <span className="text-[11px] text-gray-500 dark:text-slate-400 truncate block" title={`${config.tradeMode?.toUpperCase() || 'BOTH'} (${config.timeframe || 'M5'}) • ${config.strategies?.join(' + ') || 'MA Cross'}`}>
                <span className="text-purple-600 dark:text-purple-400 font-semibold">{config.tradeMode?.toUpperCase() || 'BOTH'}</span>
                <span className="text-gray-400 dark:text-slate-500 mx-1">({config.timeframe || 'M5'})</span>
                <span className="text-gray-700 dark:text-slate-300 font-medium truncate">• {config.strategies?.join(' + ') || 'MA Cross'}</span>
              </span>
            ) : (
              <span className="text-[11px] text-gray-500 dark:text-slate-400 truncate block" title={`Кошелек: ${(config.E || 50000).toLocaleString('ru-RU')} ₽ | Мартингейл: -${config.P}% / ${config.C}x / +${config.Z}%`}>
                <span className="text-gray-700 dark:text-slate-300 font-medium font-mono">{(config.E || 50000).toLocaleString('ru-RU')} ₽</span>
                <span className="text-gray-400 dark:text-slate-500 mx-1">•</span>
                <span className="text-indigo-600 dark:text-indigo-400 font-medium">-{config.P}% / {config.C}x</span>
              </span>
            )}
          </div>
        </div>
      </div>

      {/* CARD BODY METRICS - POLYMORPHIC FOR ANTIGEIL VS MULTIK */}
      {isMultik ? (
        <MultikCardBody
          config={config}
          state={state}
          processInfo={processInfo}
          template={template}
          onShare={onShare}
        />
      ) : (
        <AntigeilCardBody
          config={config}
          state={state}
          processInfo={processInfo}
          template={template}
          onShare={onShare}
        />
      )}

      {/* CARD FOOTER CONTROLS */}
      <div className="p-3.5 bg-gray-50/80 dark:bg-slate-800/60 border-t border-gray-100 dark:border-slate-800 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          {isRunning ? (
            <>
              <button
                type="button"
                onClick={() => onPause(config.id)}
                title="Пауза"
                className="p-2 rounded-xl bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/60 border border-amber-200 dark:border-amber-800/60 transition-colors cursor-pointer"
              >
                <Pause className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => onStop(config.id)}
                title="Остановить Python процесс"
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/60 border border-rose-200 dark:border-rose-800/60 font-semibold text-xs transition-colors cursor-pointer"
              >
                <Square className="w-3.5 h-3.5" />
                <span>Остановить</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => {
                if (isMultik && !isProOrAdmin) {
                  onRequireProModal?.(config.name || config.ticker);
                  return;
                }
                onStart(config.id);
              }}
              className={`flex items-center gap-1.5 px-4 py-2 rounded-xl text-white font-medium text-xs shadow-sm transition-all cursor-pointer ${
                isMultik
                  ? !isProOrAdmin
                    ? 'bg-gradient-to-r from-purple-600 via-indigo-600 to-amber-600 hover:from-purple-700 hover:via-indigo-700 hover:to-amber-700'
                    : 'bg-purple-600 hover:bg-purple-700 dark:bg-purple-600 dark:hover:bg-purple-500'
                  : 'bg-indigo-600 hover:bg-indigo-700 dark:bg-indigo-600 dark:hover:bg-indigo-500'
              }`}
              title={isMultik && !isProOrAdmin ? 'Запуск доступен только для пользователей тарифа PRO и Администратор' : 'Запустить робота'}
            >
              {isMultik && !isProOrAdmin ? (
                <>
                  <Lock className="w-3.5 h-3.5 text-amber-300" />
                  <span>Запуск (Тариф PRO)</span>
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>Запустить робота</span>
                </>
              )}
            </button>
          )}

          {isAdmin && (
            <button
              type="button"
              onClick={() => onOpenLogs(config)}
              title="Открыть логи терминала"
              className="p-2 rounded-xl text-gray-600 dark:text-slate-300 hover:text-gray-900 dark:hover:text-white bg-white dark:bg-slate-800 hover:bg-gray-100 dark:hover:bg-slate-700 border border-gray-200 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
            >
              <Terminal className="w-4 h-4" />
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {onSaveAsPreset && (
            <button
              type="button"
              onClick={() => onSaveAsPreset(config)}
              title="Сохранить настройки как шаблон"
              className="p-2 rounded-xl text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300 bg-white dark:bg-slate-800 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 border border-gray-200 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
            >
              <BookmarkPlus className="w-4 h-4" />
            </button>
          )}

          <button
            type="button"
            onClick={() => onOpenEdit(config)}
            title="Редактировать параметры"
            className="p-2 rounded-xl text-gray-600 dark:text-slate-300 hover:text-gray-900 dark:hover:text-white bg-white dark:bg-slate-800 hover:bg-gray-100 dark:hover:bg-slate-700 border border-gray-200 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
          >
            <Edit3 className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => onDelete(config.id)}
            title="Удалить робота"
            className="p-2 rounded-xl text-gray-400 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 bg-white dark:bg-slate-800 hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-gray-200 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </div>
      </div>

    </div>
  );
};
