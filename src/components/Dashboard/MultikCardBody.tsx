import React from 'react';
import { 
  TrendingUp, 
  TrendingDown, 
  Minus,
  Activity, 
  Layers, 
  ShieldAlert,
  Cpu,
  BarChart2,
  CheckCircle2
} from 'lucide-react';
import { BotConfig, BotState } from '../../types/bot';
import { BotProcessStatus } from '../../services/botApiService';
import { formatMoexPrice } from '../../utils/formatPrice';

interface MultikCardBodyProps {
  config: BotConfig;
  state?: BotState;
  processInfo?: BotProcessStatus;
}

export const MultikCardBody: React.FC<MultikCardBodyProps> = ({
  config,
  state,
  processInfo,
}) => {
  const isServerProcessRunning = processInfo?.status === 'running';

  // Extract price metrics
  const price = processInfo?.state?.last_price || state?.currentPrice || 100;
  const scale = processInfo?.state?.scale ?? state?.scale;
  const currentInvested = processInfo?.state?.current_invested ?? state?.currentInvested ?? 0;
  const currentQuantity = processInfo?.state?.current_quantity ?? state?.currentQuantity ?? 0;
  const totalPnlRub = processInfo?.state?.total_realized_profit ?? state?.totalPnlRub ?? 0;
  const tradesCount = processInfo?.state?.cycles_completed ?? state?.tradesCount ?? state?.cyclesCompleted ?? 0;
  const avg = processInfo?.state?.average_price || state?.averagePrice || 0;

  // Extract multik specific state provided by Python ma_bot.py
  const multikState = processInfo?.state?.multik_state || state?.multikState || {};
  const positionSide: 'long' | 'short' | 'flat' = multikState.position_side || (currentQuantity > 0 ? 'long' : 'flat');

  // Indicators
  const fastMa = multikState.fast_ma !== undefined && multikState.fast_ma !== null ? multikState.fast_ma : null;
  const slowMa = multikState.slow_ma !== undefined && multikState.slow_ma !== null ? multikState.slow_ma : null;
  const maSpread = multikState.ma_spread !== undefined && multikState.ma_spread !== null ? multikState.ma_spread : null;
  const macdLine = multikState.macd_line !== undefined && multikState.macd_line !== null ? multikState.macd_line : null;
  const signalLine = multikState.signal_line !== undefined && multikState.signal_line !== null ? multikState.signal_line : null;
  const histogram = multikState.histogram !== undefined && multikState.histogram !== null ? multikState.histogram : null;
  const rsiValue = multikState.rsi_value !== undefined && multikState.rsi_value !== null ? multikState.rsi_value : null;

  // Indicator usages configured
  const hasMacd = Boolean(config.useMacd || config.strategies?.some(s => s.toLowerCase().includes('macd')));
  const hasRsi = Boolean(config.useRsi || config.strategies?.some(s => s.toLowerCase().includes('rsi')));

  return (
    <div className="p-5 space-y-4">
      
      {/* 1. PRICE & POSITION STATUS */}
      <div className="grid grid-cols-2 gap-3">
        <div className="p-3 rounded-xl bg-gray-50/80 dark:bg-slate-800/60 border border-gray-200/80 dark:border-transparent">
          <span className="text-[11px] text-gray-500 dark:text-slate-400 block">Текущая котировка:</span>
          <div className="text-lg font-bold text-gray-900 dark:text-white font-mono mt-0.5">
            {formatMoexPrice(price, scale)} ₽
          </div>
          <span className="text-[10px] text-gray-400 dark:text-slate-400 font-medium">
            {isServerProcessRunning
              ? (processInfo?.state?.price_source === 'bcs_ws' || processInfo?.state?.bcs_ws_connected
                  ? '🟢 WebSocket онлайн'
                  : '🟢 Python Daemon')
              : state?.wsConnected ? '🟢 WebSocket онлайн' : '🔵 MOEX ISS'}
          </span>
        </div>

        <div className="p-3 rounded-xl bg-gray-50/80 dark:bg-slate-800/60 border border-gray-200/80 dark:border-transparent">
          <span className="text-[11px] text-gray-500 dark:text-slate-400 block">Позиция по тренду:</span>
          <div className="flex items-center gap-1.5 mt-0.5">
            {positionSide === 'long' ? (
              <span className="inline-flex items-center gap-1 text-sm font-bold text-emerald-600 dark:text-emerald-400 font-mono">
                <TrendingUp className="w-4 h-4" />
                LONG ({currentQuantity} шт.)
              </span>
            ) : positionSide === 'short' ? (
              <span className="inline-flex items-center gap-1 text-sm font-bold text-rose-600 dark:text-rose-400 font-mono">
                <TrendingDown className="w-4 h-4" />
                SHORT ({currentQuantity} шт.)
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-sm font-medium text-gray-500 dark:text-slate-400">
                <Minus className="w-4 h-4" />
                Вне рынка (FLAT)
              </span>
            )}
          </div>
          <span className="text-[10px] text-gray-400 dark:text-slate-400 font-medium">
            {currentQuantity > 0 && avg > 0
              ? `Вход: ${formatMoexPrice(avg, scale)} ₽`
              : 'Ожидание сигнала входа'}
          </span>
        </div>
      </div>

      {/* 2. TECHNICAL INDICATORS DASHBOARD */}
      <div className="p-3 rounded-xl bg-purple-50/50 dark:bg-purple-950/20 border border-purple-100 dark:border-purple-900/40 space-y-2.5">
        <div className="flex items-center justify-between text-xs">
          <span className="font-semibold text-purple-900 dark:text-purple-300 flex items-center gap-1.5 text-[11px]">
            <Activity className="w-3.5 h-3.5 text-purple-600 dark:text-purple-400" />
            Индикаторы ({config.timeframe || 'M5'}):
          </span>
          <span className="text-[10px] font-mono text-purple-700 dark:text-purple-400 uppercase">
            Комбинатор: {config.signalCombineMode?.toUpperCase() || 'ANY'}
          </span>
        </div>

        {/* MA row */}
        <div className="grid grid-cols-3 gap-2 text-center text-xs">
          <div className="bg-white/80 dark:bg-slate-900/80 p-1.5 rounded-lg border border-purple-100 dark:border-slate-800">
            <span className="text-[10px] text-gray-400 dark:text-slate-400 block">Fast MA ({config.fastPeriod || 9})</span>
            <span className="font-mono font-bold text-gray-800 dark:text-slate-200 text-xs">
              {fastMa !== null ? formatMoexPrice(fastMa, scale) : '—'}
            </span>
          </div>
          <div className="bg-white/80 dark:bg-slate-900/80 p-1.5 rounded-lg border border-purple-100 dark:border-slate-800">
            <span className="text-[10px] text-gray-400 dark:text-slate-400 block">Slow MA ({config.slowPeriod || 21})</span>
            <span className="font-mono font-bold text-gray-800 dark:text-slate-200 text-xs">
              {slowMa !== null ? formatMoexPrice(slowMa, scale) : '—'}
            </span>
          </div>
          <div className="bg-white/80 dark:bg-slate-900/80 p-1.5 rounded-lg border border-purple-100 dark:border-slate-800">
            <span className="text-[10px] text-gray-400 dark:text-slate-400 block">Спред MA</span>
            <span className={`font-mono font-bold text-xs ${
              maSpread !== null && maSpread > 0 
                ? 'text-emerald-600 dark:text-emerald-400' 
                : maSpread !== null && maSpread < 0 
                ? 'text-rose-600 dark:text-rose-400' 
                : 'text-gray-700 dark:text-slate-300'
            }`}>
              {maSpread !== null ? `${maSpread > 0 ? '+' : ''}${formatMoexPrice(maSpread, scale)} ₽` : '—'}
            </span>
          </div>
        </div>

        {/* Optional MACD / RSI Sub-metrics */}
        {(hasMacd || hasRsi) && (
          <div className="grid grid-cols-2 gap-2 pt-1 border-t border-purple-100/80 dark:border-purple-900/30 text-xs">
            {hasMacd && (
              <div className="bg-white/80 dark:bg-slate-900/80 p-1.5 rounded-lg border border-purple-100 dark:border-slate-800 flex items-center justify-between">
                <span className="text-[10px] text-gray-400 dark:text-slate-400 font-sans">MACD Hist:</span>
                <span className={`font-mono font-bold text-xs ${
                  histogram !== null && histogram > 0
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : histogram !== null && histogram < 0
                    ? 'text-rose-600 dark:text-rose-400'
                    : 'text-gray-700 dark:text-slate-300'
                }`}>
                  {histogram !== null ? `${histogram > 0 ? '+' : ''}${histogram.toFixed(4)}` : 'Расчет...'}
                </span>
              </div>
            )}

            {hasRsi && (
              <div className="bg-white/80 dark:bg-slate-900/80 p-1.5 rounded-lg border border-purple-100 dark:border-slate-800 flex items-center justify-between">
                <span className="text-[10px] text-gray-400 dark:text-slate-400 font-sans">RSI ({config.rsiPeriod || 14}):</span>
                <span className={`font-mono font-bold text-xs ${
                  rsiValue !== null && rsiValue >= (config.rsiOverbought || 70)
                    ? 'text-rose-600 dark:text-rose-400'
                    : rsiValue !== null && rsiValue <= (config.rsiOversold || 30)
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-indigo-600 dark:text-indigo-400'
                }`}>
                  {rsiValue !== null ? rsiValue.toFixed(1) : 'Расчет...'}
                </span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 3. RISK MANAGEMENT & POSITION EXPOSURE */}
      <div className="space-y-1.5 text-xs">
        <div className="flex justify-between items-center text-gray-500 dark:text-slate-400">
          <span>
            Объем в сделке: <strong className="text-gray-900 dark:text-slate-200 font-mono">{currentInvested.toFixed(0)} ₽</strong>
          </span>
          <span className="text-[11px] text-gray-500 dark:text-slate-400">
            Лимит: <strong className="text-gray-800 dark:text-slate-200">{config.maxPositionPercent || 50}%</strong> депозита
          </span>
        </div>
        <div className="flex items-center justify-between text-[11px] text-gray-400 dark:text-slate-400 pt-0.5">
          <span>Стратегии: <strong className="text-gray-700 dark:text-slate-300">{config.strategies?.join(', ') || 'MA Cross'}</strong></span>
          {config.dailyLossLimit ? (
            <span className="text-rose-600 dark:text-rose-400 font-medium">Стоп-лосс дня: -{config.dailyLossLimit}%</span>
          ) : (
            <span>Стоп-лосс: Без лимита</span>
          )}
        </div>
      </div>

      {/* 4. PERFORMANCE & TRADES */}
      <div className="flex items-center justify-between pt-2 border-t border-gray-100 dark:border-slate-800 text-xs">
        <div>
          <span className="text-gray-400 dark:text-slate-400 block text-[10px]">Реализованный P&L:</span>
          <span className={`font-bold font-mono text-sm ${totalPnlRub >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
            {totalPnlRub >= 0 ? '+' : ''}{totalPnlRub.toFixed(2)} ₽
          </span>
        </div>

        <div className="text-right">
          <span className="text-gray-400 dark:text-slate-400 block text-[10px]">Исполнено сделок:</span>
          <span className="font-bold text-gray-700 dark:text-slate-300 font-mono text-sm">
            {tradesCount} сделок
          </span>
        </div>
      </div>

    </div>
  );
};
