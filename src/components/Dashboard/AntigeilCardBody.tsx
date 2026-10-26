import React from 'react';
import { 
  Target, 
  TrendingDown, 
  Wallet,
  Share2,
  CheckCircle2
} from 'lucide-react';
import { BotConfig, BotState } from '../../types/bot';
import { BotProcessStatus } from '../../services/botApiService';
import { formatMoexPrice } from '../../utils/formatPrice';

interface AntigeilCardBodyProps {
  config: BotConfig;
  state?: BotState;
  processInfo?: BotProcessStatus;
  template?: 'modern' | 'classic';
  onShare?: (config: BotConfig, state?: BotState, processInfo?: BotProcessStatus) => void;
}

export const AntigeilCardBody: React.FC<AntigeilCardBodyProps> = ({
  config,
  state,
  processInfo,
  template = 'modern',
  onShare,
}) => {
  const isServerProcessRunning = processInfo?.status === 'running';

  const price = processInfo?.state?.last_price || state?.currentPrice || 100;
  const avg = processInfo?.state?.average_price || state?.averagePrice || price;
  const scale = processInfo?.state?.scale ?? state?.scale;

  const targetTp = processInfo?.state?.take_profit_price || state?.targetTakeProfitPrice || (avg * (1 + config.Z / 100));
  const dropThresh = processInfo?.state?.next_drop_price || state?.dropThreshold || (state?.lastTradePrice ? state.lastTradePrice * (1 - config.P / 100) : price * (1 - config.P / 100));

  const distanceToTpPct = avg > 0 ? ((targetTp - price) / price) * 100 : config.Z;
  const distanceToDropPct = price > 0 ? ((price - dropThresh) / price) * 100 : config.P;

  const currentInvested = processInfo?.state?.current_invested ?? state?.currentInvested ?? 0;
  const currentQuantity = processInfo?.state?.current_quantity ?? state?.currentQuantity ?? 0;
  const totalPnlRub = processInfo?.state?.total_realized_profit ?? state?.totalPnlRub ?? 0;
  const cyclesCompleted = processInfo?.state?.cycles_completed ?? state?.cyclesCompleted ?? 0;

  const walletUsedPct = config.E > 0 ? (currentInvested / config.E) * 100 : 0;

  // Linear position of price between drop threshold and take profit (0% = at dropThresh, 100% = at targetTp)
  const ladderRange = targetTp - dropThresh;
  const ladderPricePos = ladderRange > 0 ? Math.min(100, Math.max(0, ((price - dropThresh) / ladderRange) * 100)) : 50;

  // ==========================================
  // 1. CLASSIC TEMPLATE
  // ==========================================
  if (template === 'classic') {
    return (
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
            <div className="flex items-center gap-1.5">
              <span className={`font-bold font-mono text-sm ${totalPnlRub >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                {totalPnlRub >= 0 ? '+' : ''}{totalPnlRub.toFixed(2)} ₽ ({config.E > 0 ? ((totalPnlRub / config.E) * 100).toFixed(2) : 0}%)
              </span>
              {onShare && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onShare(config, state, processInfo);
                  }}
                  title="Поделиться результатом робота"
                  className="p-1 rounded-md text-gray-400 hover:text-emerald-600 dark:text-slate-400 dark:hover:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/60 transition-all cursor-pointer active:scale-90 inline-flex items-center justify-center shrink-0"
                  aria-label="Поделиться результатом робота"
                >
                  <Share2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          <div className="text-right">
            <span className="text-gray-400 dark:text-slate-400 block text-[10px]">Закрыто циклов:</span>
            <span className="font-bold text-gray-700 dark:text-slate-300 font-mono text-sm">
              {cyclesCompleted} циклов
            </span>
          </div>
        </div>
      </div>
    );
  }

  // ==========================================
  // 2. MODERN NEXT-GEN TEMPLATE
  // ==========================================
  return (
    <div className="p-4 sm:p-5 space-y-3.5">
      
      {/* 1. UNIFIED QUOTE & POSITION STATUS STRIP */}
      <div className="flex items-center justify-between p-3 rounded-2xl bg-gray-50/90 dark:bg-slate-800/60 border border-gray-200/80 dark:border-slate-800/80">
        <div className="flex items-center gap-2">
          <span className="text-lg font-black font-mono tracking-tight text-gray-900 dark:text-white">
            {formatMoexPrice(price, scale)} ₽
          </span>
          <span className="inline-flex items-center gap-1 text-[10px] text-gray-500 dark:text-slate-400 font-medium">
            <span className={`w-1.5 h-1.5 rounded-full ${isServerProcessRunning ? 'bg-emerald-500 animate-pulse' : 'bg-blue-500'}`} />
            <span>{isServerProcessRunning ? 'Онлайн' : 'MOEX'}</span>
          </span>
        </div>

        <div>
          {currentQuantity > 0 ? (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-xl text-xs font-bold bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border border-indigo-500/20 font-mono">
              <span>В позиции: {currentQuantity} шт. ({formatMoexPrice(avg, scale)} ₽)</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl text-xs font-medium bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 border border-gray-200/60 dark:border-slate-700/60">
              <span>Вне рынка (ожидание входа)</span>
            </span>
          )}
        </div>
      </div>

      {/* 2. DYNAMIC LADDER PROGRESS CARD */}
      <div className="p-3.5 rounded-2xl bg-gray-50/70 dark:bg-slate-800/40 border border-gray-200/70 dark:border-slate-800/80 space-y-2">
        <div className="flex items-center justify-between text-xs font-semibold">
          <span className="text-rose-600 dark:text-rose-400 flex items-center gap-1">
            <TrendingDown className="w-3.5 h-3.5" />
            <span>Докупка (-{config.P}%): <strong className="font-mono">{formatMoexPrice(dropThresh, scale)} ₽</strong></span>
          </span>
          <span className="text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
            <Target className="w-3.5 h-3.5" />
            <span>Тейк (+{config.Z}%): <strong className="font-mono">{formatMoexPrice(targetTp, scale)} ₽</strong></span>
          </span>
        </div>

        {/* Visual Ladder Progress Range */}
        <div className="space-y-1">
          <div className="w-full h-2 bg-gray-200 dark:bg-slate-700 rounded-full relative overflow-hidden">
            <div
              className="h-full bg-gradient-to-r from-rose-500 via-amber-400 to-emerald-500 rounded-full transition-all"
              style={{ width: `${ladderPricePos}%` }}
            />
          </div>
          <div className="flex items-center justify-between text-[10px] text-gray-400 dark:text-slate-400 font-medium font-mono">
            <span>Запас: -{distanceToDropPct.toFixed(2)}%</span>
            <span>{distanceToTpPct > 0 ? `До тейка: +${distanceToTpPct.toFixed(2)}%` : '🎯 Достигнут!'}</span>
          </div>
        </div>
      </div>

      {/* 3. WALLET USAGE PROGRESS */}
      <div className="space-y-1.5">
        <div className="flex justify-between text-xs">
          <span className="text-gray-500 dark:text-slate-400 text-[11px]">
            Занято в позиции: <strong className="text-gray-900 dark:text-slate-200 font-mono">{currentInvested.toFixed(0)} ₽</strong> из {config.E.toLocaleString('ru-RU')} ₽
          </span>
          <span className="font-bold text-gray-700 dark:text-slate-300 font-mono text-xs">
            {walletUsedPct.toFixed(1)}%
          </span>
        </div>
        <div className="w-full h-1.5 bg-gray-100 dark:bg-slate-800 rounded-full overflow-hidden">
          <div
            className={`h-full rounded-full transition-all ${
              walletUsedPct > 85 ? 'bg-rose-500' : walletUsedPct > 50 ? 'bg-amber-500' : 'bg-indigo-600 dark:bg-indigo-500'
            }`}
            style={{ width: `${Math.min(100, Math.max(0, walletUsedPct))}%` }}
          />
        </div>
      </div>

      {/* 4. PERFORMANCE SUMMARY (COMPACT) */}
      <div className="flex items-center justify-between pt-2 border-t border-gray-100 dark:border-slate-800/80 text-xs">
        <div className="text-[11px] text-gray-500 dark:text-slate-400">
          Сетка: шаг <strong className="text-gray-800 dark:text-slate-200">-{config.P}%</strong> • множитель <strong className="text-gray-800 dark:text-slate-200">{config.C}x</strong>
        </div>
        <div className="text-right text-[11px] text-gray-500 dark:text-slate-400">
          Закрыто: <strong className="text-gray-900 dark:text-white font-mono">{cyclesCompleted}</strong> циклов
        </div>
      </div>

    </div>
  );
};
