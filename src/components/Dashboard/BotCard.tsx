import React from 'react';
import { 
  Play, 
  Square, 
  Pause, 
  Terminal, 
  Edit3, 
  Trash2, 
  TrendingUp, 
  TrendingDown, 
  Target, 
  Wallet, 
  Layers, 
  RefreshCw,
  Sparkles,
  ArrowUpRight,
  ArrowDownRight,
  Info,
  Cpu,
  BookmarkPlus
} from 'lucide-react';
import { BotConfig, BotState } from '../../types/bot';
import { BotProcessStatus } from '../../services/botApiService';
import { formatMoexPrice } from '../../utils/formatPrice';

interface BotCardProps {
  config: BotConfig;
  state?: BotState;
  processInfo?: BotProcessStatus;
  hasValidToken?: boolean;
  isAdmin?: boolean;
  onStart: (id: string) => void;
  onStop: (id: string) => void;
  onPause: (id: string) => void;
  onOpenEdit: (config: BotConfig) => void;
  onOpenLogs: (config: BotConfig) => void;
  onDelete: (id: string) => void;
  onExport?: (config: BotConfig) => void;
  onSaveAsPreset?: (config: BotConfig) => void;
  onSimulatePriceChange?: (configId: string, changePct: number) => void;
}

export const BotCard: React.FC<BotCardProps> = ({
  config,
  state,
  processInfo,
  hasValidToken,
  isAdmin,
  onStart,
  onStop,
  onPause,
  onOpenEdit,
  onOpenLogs,
  onDelete,
  onExport,
  onSaveAsPreset,
}) => {
  const isServerProcessRunning = processInfo?.status === 'running';
  const isRunning = isServerProcessRunning || state?.status === 'running' || state?.status === 'take_profit';
  const isPaused = state?.status === 'paused';

  // Distance calculations
  const price = processInfo?.state?.last_price || state?.currentPrice || 100;
  const avg = processInfo?.state?.average_price || state?.averagePrice || price;
  const targetTp = processInfo?.state?.take_profit_price || state?.targetTakeProfitPrice || (avg * (1 + config.Z / 100));
  const dropThresh = processInfo?.state?.next_drop_price || state?.dropThreshold || (state?.lastTradePrice ? state.lastTradePrice * (1 - config.P / 100) : price * (1 - config.P / 100));

  const distanceToTpPct = avg > 0 ? ((targetTp - price) / price) * 100 : config.Z;
  const distanceToDropPct = price > 0 ? ((price - dropThresh) / price) * 100 : config.P;

  const currentInvested = processInfo?.state?.current_invested ?? state?.currentInvested ?? 0;
  const currentQuantity = processInfo?.state?.current_quantity ?? state?.currentQuantity ?? 0;
  const totalPnlRub = processInfo?.state?.total_realized_profit ?? state?.totalPnlRub ?? 0;
  const cyclesCompleted = processInfo?.state?.cycles_completed ?? state?.cyclesCompleted ?? 0;
  const scale = processInfo?.state?.scale ?? state?.scale;

  const walletUsedPct = config.E > 0 ? (currentInvested / config.E) * 100 : 0;

  return (
    <div className="bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-2xl overflow-hidden shadow-xs hover:shadow-md transition-all flex flex-col justify-between">
      
      {/* CARD TOP HEADER */}
      <div className="p-5 border-b border-gray-100 dark:border-transparent">
        <div className="flex items-center justify-between gap-3">
          
          <div className="flex items-center gap-2.5 min-w-0">
            <span
              className="w-3 h-3 rounded-full shrink-0"
              style={{ backgroundColor: config.color || '#4f46e5' }}
            />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="font-bold text-base text-gray-900 dark:text-white tracking-tight truncate">
                  {config.name}
                </span>
                <span className="px-2 py-0.5 rounded-md bg-gray-100 dark:bg-slate-800 border border-gray-200 dark:border-transparent text-gray-700 dark:text-slate-300 text-xs font-mono font-bold shrink-0">
                  {config.ticker}
                </span>
                {config.botType === 'multik' ? (
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-purple-100 dark:bg-purple-950 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-800 shrink-0">
                    MULTIK
                  </span>
                ) : (
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 shrink-0">
                    ANTIGEIL
                  </span>
                )}
              </div>
              {config.botType === 'multik' ? (
                <p className="text-xs text-gray-500 dark:text-slate-400 truncate mt-0.5">
                  Multik: <strong className="text-purple-600 dark:text-purple-400 font-semibold">{config.tradeMode?.toUpperCase() || 'BOTH'} ({config.timeframe || 'M5'})</strong> • <strong className="text-gray-800 dark:text-slate-200">{config.strategies?.join(' + ') || 'MA Cross'}</strong>
                </p>
              ) : (
                <p className="text-xs text-gray-500 dark:text-slate-400 truncate mt-0.5">
                  Кошелек E: <strong className="text-gray-800 dark:text-slate-200">{config.E.toLocaleString('ru-RU')} ₽</strong> • Мартингейл: <strong className="text-gray-800 dark:text-slate-200">-{config.P}% / {config.C}x / +{config.Z}%</strong>
                </p>
              )}
            </div>
          </div>

          {/* STATUS BADGE */}
          <div className="shrink-0 flex items-center gap-1.5 flex-wrap justify-end">
            {processInfo?.state?.is_live_broker ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-transparent" title="Прямая отправка в биржевой стакан БКС через REST API">
                ⚡ БКС LIVE
              </span>
            ) : isRunning ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800" title="Виртуальный симулятор: реальные заявки на биржу не отправляются">
                🎮 Симуляция
              </span>
            ) : !hasValidToken ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-medium bg-gray-100 dark:bg-slate-800 text-gray-500 dark:text-slate-400 border border-gray-200 dark:border-slate-700" title="Токен БКС не подключен (при запуске будет работать в симуляции)">
                🧪 Демо
              </span>
            ) : null}
            {isRunning ? (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-transparent">
                <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                <span>{processInfo?.pid ? `PID ${processInfo.pid}` : currentQuantity > 0 ? 'В позиции' : 'Активен'}</span>
              </span>
            ) : isPaused ? (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-transparent">
                <span className="w-2 h-2 rounded-full bg-amber-500" />
                <span>Пауза</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 border border-gray-200 dark:border-transparent">
                <span className="w-2 h-2 rounded-full bg-gray-400 dark:bg-slate-500" />
                <span>Остановлен</span>
              </span>
            )}
          </div>
        </div>
      </div>

      {/* CARD BODY METRICS */}
      <div className="p-5 space-y-4">
        
        {/* PRICE & POSITION SUMMARY */}
        <div className="grid grid-cols-2 gap-3">
          <div className="p-3 rounded-xl bg-gray-50/80 dark:bg-slate-800/60 border border-gray-200/80 dark:border-transparent">
            <span className="text-[11px] text-gray-500 dark:text-slate-400 block">Текущая цена:</span>
            <div className="text-lg font-bold text-gray-900 dark:text-white font-mono mt-0.5">
              {formatMoexPrice(price, scale)} ₽
            </div>
            <span className="text-[10px] text-gray-400 dark:text-slate-400 font-medium">
              {isServerProcessRunning
                ? (processInfo?.state?.bcs_ws_connected || processInfo?.state?.price_source === 'bcs_ws'
                    ? '🟢 WebSocket БКС (M1)'
                    : '🟢 Python Daemon (MOEX)')
                : state?.wsConnected ? '🟢 WebSocket онлайн' : '🔵 REST MOEX'}
            </span>
          </div>

          <div className="p-3 rounded-xl bg-gray-50/80 dark:bg-slate-800/60 border border-gray-200/80 dark:border-transparent">
            <span className="text-[11px] text-gray-500 dark:text-slate-400 block">Средняя цена входа:</span>
            <div className="text-lg font-bold text-indigo-600 dark:text-indigo-400 font-mono mt-0.5">
              {currentQuantity > 0 ? `${formatMoexPrice(avg, scale)} ₽` : '—'}
            </div>
            <span className="text-[10px] text-gray-400 dark:text-slate-400 font-medium">
              {currentQuantity > 0 ? `${currentQuantity} шт. в портфеле` : 'Позиция не открыта'}
            </span>
          </div>
        </div>

        {/* LADDER TRIGGERS (TAKE PROFIT & DROP THRESHOLD) */}
        <div className="grid grid-cols-2 gap-2 text-xs">
          <div className="p-2.5 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/40 border border-emerald-200/60 dark:border-transparent flex flex-col justify-between">
            <div className="flex items-center justify-between text-emerald-700 dark:text-emerald-400 font-semibold">
              <span className="flex items-center gap-1">
                <Target className="w-3.5 h-3.5" />
                <span>Тейк-профит (+{config.Z}%):</span>
              </span>
            </div>
            <div className="text-sm font-bold text-gray-900 dark:text-white font-mono mt-1">
              {formatMoexPrice(targetTp, scale)} ₽
            </div>
            <span className="text-[10px] text-emerald-700 dark:text-emerald-400 font-medium mt-0.5">
              {distanceToTpPct > 0 ? `Осталось +${distanceToTpPct.toFixed(2)}%` : '🎯 Достигнут!'}
            </span>
          </div>

          <div className="p-2.5 rounded-xl bg-rose-50/70 dark:bg-rose-950/40 border border-rose-200/60 dark:border-transparent flex flex-col justify-between">
            <div className="flex items-center justify-between text-rose-700 dark:text-rose-400 font-semibold">
              <span className="flex items-center gap-1">
                <TrendingDown className="w-3.5 h-3.5" />
                <span>Докупка (-{config.P}%):</span>
              </span>
            </div>
            <div className="text-sm font-bold text-gray-900 dark:text-white font-mono mt-1">
              {formatMoexPrice(dropThresh, scale)} ₽
            </div>
            <span className="text-[10px] text-rose-700 dark:text-rose-400 font-medium mt-0.5">
              {distanceToDropPct > 0 ? `Запас -${distanceToDropPct.toFixed(2)}%` : '⚡ Порог усреднения!'}
            </span>
          </div>
        </div>

        {/* WALLET USAGE BAR */}
        <div className="space-y-1.5">
          <div className="flex justify-between text-xs">
            <span className="text-gray-500 dark:text-slate-400">
              Занято в позиции: <strong className="text-gray-900 dark:text-slate-200">{currentInvested.toFixed(0)} ₽</strong> из {config.E.toLocaleString('ru-RU')} ₽
            </span>
            <span className="font-bold text-gray-700 dark:text-slate-300 font-mono">
              {walletUsedPct.toFixed(1)}%
            </span>
          </div>
          <div className="w-full h-2 bg-gray-100 dark:bg-slate-800 rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full transition-all ${
                walletUsedPct > 85
                  ? 'bg-rose-500'
                  : walletUsedPct > 50
                  ? 'bg-amber-500'
                  : 'bg-indigo-600 dark:bg-indigo-500'
              }`}
              style={{ width: `${Math.min(100, Math.max(0, walletUsedPct))}%` }}
            />
          </div>
        </div>

        {/* P&L & STATS BAR */}
        <div className="flex items-center justify-between pt-2 border-t border-gray-100 dark:border-slate-800 text-xs">
          <div>
            <span className="text-gray-400 dark:text-slate-400 block text-[10px]">Прибыль (Total P&L):</span>
            <span className={`font-bold font-mono text-sm ${totalPnlRub >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
              {totalPnlRub >= 0 ? '+' : ''}{totalPnlRub.toFixed(2)} ₽ ({config.E > 0 ? ((totalPnlRub / config.E) * 100).toFixed(2) : 0}%)
            </span>
          </div>

          <div className="text-right">
            <span className="text-gray-400 dark:text-slate-400 block text-[10px]">Закрыто циклов:</span>
            <span className="font-bold text-gray-700 dark:text-slate-300 font-mono text-sm">
              {cyclesCompleted} циклов
            </span>
          </div>
        </div>

      </div>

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
              onClick={() => onStart(config.id)}
              className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 dark:bg-indigo-600 dark:hover:bg-indigo-500 text-white font-medium text-xs shadow-sm transition-all cursor-pointer"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>Запустить робота</span>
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
