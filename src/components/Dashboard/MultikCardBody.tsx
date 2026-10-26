import React, { useState } from 'react';
import { 
  TrendingUp, 
  TrendingDown, 
  Minus,
  Activity, 
  ShieldAlert,
  Share2,
  ChevronDown
} from 'lucide-react';
import { BotConfig, BotState } from '../../types/bot';
import { BotProcessStatus } from '../../services/botApiService';
import { formatMoexPrice, formatIndicatorValue } from '../../utils/formatPrice';

interface MultikCardBodyProps {
  config: BotConfig;
  state?: BotState;
  processInfo?: BotProcessStatus;
  template?: 'modern' | 'classic';
  onShare?: (config: BotConfig, state?: BotState, processInfo?: BotProcessStatus) => void;
}

export const MultikCardBody: React.FC<MultikCardBodyProps> = ({
  config,
  state,
  processInfo,
  template = 'modern',
  onShare,
}) => {
  const [isDetailsExpanded, setIsDetailsExpanded] = useState(false);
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

  const dailyRealizedPl = multikState.daily_realized_pl !== undefined && multikState.daily_realized_pl !== null 
    ? Number(multikState.daily_realized_pl) 
    : 0;
  const dailyLossLimit = multikState.daily_loss_limit !== undefined && multikState.daily_loss_limit !== null
    ? Number(multikState.daily_loss_limit)
    : Number(config.dailyLossLimit || 0);
  const dailyLossExceeded = Boolean(multikState.daily_loss_exceeded);

  // Indicators
  const fastMa = multikState.fast_ma !== undefined && multikState.fast_ma !== null ? multikState.fast_ma : null;
  const slowMa = multikState.slow_ma !== undefined && multikState.slow_ma !== null ? multikState.slow_ma : null;
  const maSpread = multikState.ma_spread !== undefined && multikState.ma_spread !== null ? multikState.ma_spread : null;
  const macdLine = multikState.macd_line !== undefined && multikState.macd_line !== null ? multikState.macd_line : null;
  const signalLine = multikState.signal_line !== undefined && multikState.signal_line !== null ? multikState.signal_line : null;
  const histogram = multikState.histogram !== undefined && multikState.histogram !== null ? multikState.histogram : null;
  const rsiValue = multikState.rsi_value !== undefined && multikState.rsi_value !== null ? multikState.rsi_value : null;

  // Indicator usages configured
  const hasMa = Boolean(
    config.useMa !== false && (config.useMa || config.strategies?.some(s => s.toLowerCase().startsWith('ma_')) || (fastMa !== null && slowMa !== null))
  );
  const hasMacd = Boolean(
    config.useMacd || 
    config.strategies?.some(s => s.toLowerCase().includes('macd')) ||
    (macdLine !== null && histogram !== null)
  );
  const hasRsi = Boolean(
    config.useRsi || 
    config.strategies?.some(s => s.toLowerCase().includes('rsi')) ||
    rsiValue !== null
  );

  const hasLiveIndicatorData = fastMa !== null || slowMa !== null || macdLine !== null || rsiValue !== null;

  // ==========================================
  // 1. CLASSIC TEMPLATE (PRESERVED 100%)
  // ==========================================
  if (template === 'classic') {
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
                ? (processInfo?.state?.bcs_ws_connected || ['bcs_ws', 'tbank_ws', 'alor_ws'].includes(processInfo?.state?.price_source || '')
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
              Индикаторы ({multikState.timeframe || config.timeframe || 'M5'}):
            </span>
            <span className="text-[10px] font-mono text-purple-700 dark:text-purple-400 uppercase">
              Комбинатор: {config.signalCombineMode?.toUpperCase() || 'ANY'}
              {config.signalCombineMode === 'weighted' && config.strategyWeights && Object.keys(config.strategyWeights).length > 0 && (
                <span className="ml-1 text-[9px] lowercase font-sans text-purple-600 dark:text-purple-300 font-semibold">
                  ({Object.entries(config.strategyWeights).map(([k, v]) => `${k.replace('ma_', '')}:${v}`).join(', ')})
                </span>
              )}
            </span>
          </div>

          {/* MA row */}
          {hasMa ? (
            <div className="grid grid-cols-3 gap-2 text-center text-xs">
              <div className="bg-white/80 dark:bg-slate-900/80 p-1.5 rounded-lg border border-purple-100 dark:border-slate-800">
                <span className="text-[10px] text-gray-400 dark:text-slate-400 block">Fast MA ({multikState.fast_period || config.fastPeriod || 9})</span>
                <span className="font-mono font-bold text-gray-800 dark:text-slate-200 text-xs">
                  {fastMa !== null ? formatMoexPrice(fastMa, scale) : '—'}
                </span>
              </div>
              <div className="bg-white/80 dark:bg-slate-900/80 p-1.5 rounded-lg border border-purple-100 dark:border-slate-800">
                <span className="text-[10px] text-gray-400 dark:text-slate-400 block">Slow MA ({multikState.slow_period || config.slowPeriod || 21})</span>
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
                  {maSpread !== null ? `${maSpread > 0 ? '+' : ''}${formatIndicatorValue(maSpread, price)} ₽` : '—'}
                </span>
              </div>
            </div>
          ) : (
            <div className="bg-white/60 dark:bg-slate-900/60 py-1.5 px-2.5 rounded-lg border border-dashed border-gray-300 dark:border-slate-700 text-center text-[11px] text-gray-500 dark:text-slate-400">
              Скользящие средние (MA) отключены • Сигналы формируются по осцилляторам
            </div>
          )}

          {/* Optional MACD / RSI Sub-metrics */}
          {(hasMacd || hasRsi) && (
            <div className="space-y-2 pt-1 border-t border-purple-100/80 dark:purple-900/30 text-xs">
              {hasMacd && (
                <div className="bg-white/80 dark:bg-slate-900/80 p-2 rounded-lg border border-purple-100 dark:border-slate-800 space-y-1.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-gray-600 dark:text-slate-300 font-semibold flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full bg-blue-500 inline-block"></span>
                      MACD ({multikState.macd_fast || config.macdFast || 12}, {multikState.macd_slow || config.macdSlow || 26}, {multikState.macd_signal || config.macdSignal || 9}):
                      {(config.useMacdHist || config.strategies?.includes('macd_hist')) && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-cyan-100 dark:bg-cyan-950 text-cyan-700 dark:text-cyan-300 font-semibold">
                          Hist ({config.histBarsThreshold || 3}б)
                        </span>
                      )}
                    </span>
                    <span className={`font-mono font-bold text-xs ${
                      histogram !== null && histogram > 0
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : histogram !== null && histogram < 0
                        ? 'text-rose-600 dark:text-rose-400'
                        : 'text-gray-700 dark:text-slate-300'
                    }`}>
                      {histogram !== null ? `Hist: ${histogram > 0 ? '+' : ''}${formatIndicatorValue(histogram, price)}` : 'Расчет...'}
                    </span>
                  </div>
                  
                  {/* 3 mini-badges: MACD Line (Blue), Signal Line (Orange), Hist (Green/Red) */}
                  <div className="grid grid-cols-3 gap-1.5 text-center">
                    <div className="bg-blue-50/80 dark:bg-blue-950/40 px-1.5 py-1 rounded-md border border-blue-200/70 dark:border-blue-900/40">
                      <span className="text-[9px] text-blue-600 dark:text-blue-400 block font-medium">MACD</span>
                      <span className="font-mono font-bold text-xs text-blue-700 dark:text-blue-300">
                        {macdLine !== null ? formatIndicatorValue(macdLine, price) : '—'}
                      </span>
                    </div>
                    <div className="bg-amber-50/80 dark:bg-amber-950/40 px-1.5 py-1 rounded-md border border-amber-200/70 dark:border-amber-900/40">
                      <span className="text-[9px] text-amber-600 dark:text-amber-400 block font-medium">Signal</span>
                      <span className="font-mono font-bold text-xs text-amber-700 dark:text-amber-300">
                        {signalLine !== null ? formatIndicatorValue(signalLine, price) : '—'}
                      </span>
                    </div>
                    <div className={`px-1.5 py-1 rounded-md border ${
                      histogram !== null && histogram > 0
                        ? 'bg-emerald-50/80 dark:bg-emerald-950/40 border-emerald-200/70 dark:border-emerald-900/40 text-emerald-700 dark:text-emerald-300'
                        : histogram !== null && histogram < 0
                        ? 'bg-rose-50/80 dark:bg-rose-950/40 border-rose-200/70 dark:border-rose-900/40 text-rose-700 dark:text-rose-300'
                        : 'bg-gray-50/80 dark:bg-slate-800/40 border-gray-200/70 dark:border-slate-700 text-gray-700 dark:text-slate-300'
                    }`}>
                      <span className="text-[9px] block font-medium text-gray-500 dark:text-slate-400">Hist (Δ)</span>
                      <span className="font-mono font-bold text-xs">
                        {histogram !== null ? `${histogram > 0 ? '+' : ''}${formatIndicatorValue(histogram, price)}` : '—'}
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {hasRsi && (
                <div className="bg-white/80 dark:bg-slate-900/80 p-2 rounded-lg border border-purple-100 dark:border-slate-800 flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px] text-gray-600 dark:text-slate-300 font-semibold">RSI ({config.rsiPeriod || 14}):</span>
                    {rsiValue !== null && (
                      <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
                        rsiValue >= (config.rsiOverbought || 70)
                          ? 'bg-rose-100 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300'
                          : rsiValue <= (config.rsiOversold || 30)
                          ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                          : 'bg-purple-100/60 dark:bg-purple-950/40 text-purple-700 dark:text-purple-300'
                      }`}>
                        {rsiValue >= (config.rsiOverbought || 70) ? 'Перекуплен' : rsiValue <= (config.rsiOversold || 30) ? 'Перепродан' : 'Нейтрально'}
                      </span>
                    )}
                  </div>
                  <span className={`font-mono font-bold text-xs ${
                    rsiValue !== null && rsiValue >= (config.rsiOverbought || 70)
                      ? 'text-rose-600 dark:text-rose-400'
                      : rsiValue !== null && rsiValue <= (config.rsiOversold || 30)
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-purple-700 dark:text-purple-300'
                  }`}>
                    {rsiValue !== null ? rsiValue.toFixed(2) : 'Расчет...'}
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
              Лимит: <strong className="text-gray-800 dark:text-slate-200">{config.maxPositionPercent || 50}%</strong> депозита • Защита: <strong className="text-purple-600 dark:text-purple-400 font-mono">{multikState.adverse_exit_percent ?? config.adverseExitPercent ?? 0.7}%</strong>
            </span>
          </div>
          <div className="flex items-center justify-between text-[11px] text-gray-400 dark:text-slate-400 pt-0.5">
            <span>Стратегии: <strong className="text-gray-700 dark:text-slate-300">{config.strategies?.join(', ') || 'MA Cross'}</strong></span>
            {dailyLossLimit > 0 ? (
              <span className="text-rose-600 dark:text-rose-400 font-medium">Лимит дня: -{dailyLossLimit} ₽</span>
            ) : (
              <span>Лимит дня: Без лимита</span>
            )}
          </div>

          {dailyLossExceeded && (
            <div className="flex items-center gap-1.5 p-2 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/50 text-rose-700 dark:text-rose-300 text-[11px] font-medium mt-1">
              <ShieldAlert className="w-4 h-4 shrink-0 text-rose-600 dark:text-rose-400" />
              <span>Дневной лимит исчерпан (-{Math.abs(dailyRealizedPl).toFixed(0)} ₽). Входы заблокированы до 03:45 UTC.</span>
            </div>
          )}
        </div>

        {/* 4. PERFORMANCE & TRADES */}
        <div className="flex items-center justify-between pt-2 border-t border-gray-100 dark:border-slate-800 text-xs">
          <div>
            <span className="text-gray-400 dark:text-slate-400 block text-[10px]">
              Реализованный P&L {dailyLossLimit > 0 ? `(сегодня: ${dailyRealizedPl >= 0 ? '+' : ''}${dailyRealizedPl.toFixed(2)} ₽)` : ''}:
            </span>
            <div className="flex items-center gap-1.5">
              <span className={`font-bold font-mono text-sm ${totalPnlRub >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                {totalPnlRub >= 0 ? '+' : ''}{totalPnlRub.toFixed(2)} ₽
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
            <span className="text-gray-400 dark:text-slate-400 block text-[10px]">Исполнено сделок:</span>
            <span className="font-bold text-gray-700 dark:text-slate-300 font-mono text-sm">
              {tradesCount} сделок
            </span>
          </div>
        </div>
      </div>
    );
  }

  // ==========================================
  // 2. MODERN TEMPLATE (NEW DEFAULT)
  // ==========================================
  return (
    <div className="p-5 space-y-4">
      
      {/* 1. PRICE & POSITION HERO */}
      <div className="grid grid-cols-2 gap-3">
        {/* Real-time Market Quote */}
        <div className="p-3.5 rounded-2xl bg-gray-50/80 dark:bg-slate-800/50 border border-gray-200/80 dark:border-slate-800/80 flex flex-col justify-between">
          <span className="text-[11px] text-gray-500 dark:text-slate-400 font-medium">Текущая цена:</span>
          <div className="text-xl font-extrabold text-gray-900 dark:text-white font-mono tracking-tight my-1">
            {formatMoexPrice(price, scale)} ₽
          </div>
          <div className="flex items-center gap-1.5 text-[10px] text-gray-500 dark:text-slate-400 font-medium">
            <span className={`w-1.5 h-1.5 rounded-full ${isServerProcessRunning ? 'bg-emerald-500 animate-pulse' : 'bg-blue-500'}`} />
            <span className="truncate">
              {isServerProcessRunning
                ? (processInfo?.state?.bcs_ws_connected || ['bcs_ws', 'tbank_ws', 'alor_ws'].includes(processInfo?.state?.price_source || '')
                    ? 'WebSocket онлайн'
                    : 'Python Daemon')
                : state?.wsConnected ? 'WebSocket онлайн' : 'MOEX ISS'}
            </span>
          </div>
        </div>

        {/* Position / Trend Status */}
        <div className={`p-3.5 rounded-2xl border flex flex-col justify-between transition-colors ${
          positionSide === 'long'
            ? 'bg-emerald-50/60 dark:bg-emerald-950/30 border-emerald-200/80 dark:border-emerald-900/50'
            : positionSide === 'short'
            ? 'bg-rose-50/60 dark:bg-rose-950/30 border-rose-200/80 dark:border-rose-900/50'
            : 'bg-gray-50/80 dark:bg-slate-800/50 border-gray-200/80 dark:border-slate-800/80'
        }`}>
          <span className="text-[11px] text-gray-500 dark:text-slate-400 font-medium">Позиция по тренду:</span>
          
          <div className="my-1">
            {positionSide === 'long' ? (
              <div className="flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400 font-bold font-mono text-sm">
                <TrendingUp className="w-4 h-4 shrink-0" />
                <span>LONG ({currentQuantity} шт.)</span>
              </div>
            ) : positionSide === 'short' ? (
              <div className="flex items-center gap-1.5 text-rose-700 dark:text-rose-400 font-bold font-mono text-sm">
                <TrendingDown className="w-4 h-4 shrink-0" />
                <span>SHORT ({currentQuantity} шт.)</span>
              </div>
            ) : (
              <div className="flex items-center gap-1.5 text-gray-600 dark:text-slate-300 font-semibold text-xs">
                <Minus className="w-3.5 h-3.5 shrink-0 text-gray-400" />
                <span>Вне рынка (FLAT)</span>
              </div>
            )}
          </div>

          <div className="text-[10px] text-gray-500 dark:text-slate-400 font-medium truncate">
            {currentQuantity > 0 && avg > 0
              ? `Вход: ${formatMoexPrice(avg, scale)} ₽`
              : 'Ожидание сигнала входа'}
          </div>
        </div>
      </div>

      {/* 2. SYNTHESIZED SIGNAL RADAR & EXPANDABLE INDICATORS */}
      <div className="rounded-2xl bg-purple-50/40 dark:bg-purple-950/20 border border-purple-100/90 dark:border-purple-900/40 p-3 space-y-2.5">
        
        {/* Radar Header */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-purple-900 dark:text-purple-200">
            <Activity className="w-3.5 h-3.5 text-purple-600 dark:text-purple-400" />
            <span>Радар сигналов ({multikState.timeframe || config.timeframe || 'M5'})</span>
          </div>
          <span className="text-[10px] px-2 py-0.5 rounded-full font-mono font-semibold uppercase bg-purple-100 dark:bg-purple-900/60 text-purple-700 dark:text-purple-300">
            {config.signalCombineMode?.toUpperCase() || 'ANY'}
          </span>
        </div>

        {/* Synthesized Chips (or Offline Notice if stopped without data) */}
        {!hasLiveIndicatorData && !isServerProcessRunning ? (
          <div className="py-2.5 px-3 rounded-xl bg-white/70 dark:bg-slate-900/60 border border-purple-100/70 dark:border-purple-900/30 text-center space-y-1">
            <div className="text-[11px] font-semibold text-purple-900 dark:text-purple-200">
              Стратегия: {config.strategies?.join(' + ') || 'MA Cross'} ({multikState.timeframe || config.timeframe || 'M5'})
            </div>
            <div className="text-[10px] text-gray-500 dark:text-slate-400">
              Запустите робота для сбора данных и расчёта живых сигналов
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-3 gap-1.5 text-[11px]">
            {/* MA Signal Chip */}
            <div className="p-2 rounded-xl bg-white/80 dark:bg-slate-900/80 border border-purple-100/70 dark:border-purple-900/30 flex flex-col justify-between">
              <span className="text-[9px] font-medium text-gray-400 dark:text-slate-400 uppercase tracking-wider block">
                MA Спред
              </span>
              <div className="my-0.5 font-bold font-mono text-xs">
                {maSpread !== null ? (
                  <span className={maSpread > 0 ? 'text-emerald-600 dark:text-emerald-400' : maSpread < 0 ? 'text-rose-600 dark:text-rose-400' : 'text-gray-700 dark:text-slate-300'}>
                    {maSpread > 0 ? `+${formatIndicatorValue(maSpread, price)} ₽` : `${formatIndicatorValue(maSpread, price)} ₽`}
                  </span>
                ) : (
                  <span className="text-gray-400 dark:text-slate-500">—</span>
                )}
              </div>
              <span className="text-[9px] text-gray-500 dark:text-slate-400 truncate">
                {maSpread !== null ? (maSpread > 0 ? '🟢 Бычий' : maSpread < 0 ? '🔴 Медвежий' : '⚪ Нейтрально') : 'ожидание'}
              </span>
            </div>

            {/* MACD Signal Chip */}
            <div className="p-2 rounded-xl bg-white/80 dark:bg-slate-900/80 border border-purple-100/70 dark:border-purple-900/30 flex flex-col justify-between">
              <span className="text-[9px] font-medium text-gray-400 dark:text-slate-400 uppercase tracking-wider block">
                MACD Импульс
              </span>
              <div className="my-0.5 font-bold font-mono text-xs">
                {histogram !== null ? (
                  <span className={histogram > 0 ? 'text-emerald-600 dark:text-emerald-400' : histogram < 0 ? 'text-rose-600 dark:text-rose-400' : 'text-gray-700 dark:text-slate-300'}>
                    {histogram > 0 ? `+${formatIndicatorValue(histogram, price)}` : formatIndicatorValue(histogram, price)}
                  </span>
                ) : (
                  <span className="text-gray-400 dark:text-slate-500">—</span>
                )}
              </div>
              <span className="text-[9px] text-gray-500 dark:text-slate-400 truncate">
                {histogram !== null ? (histogram > 0 ? '🟢 Рост' : histogram < 0 ? '🔴 Спад' : '⚪ Нейтрально') : 'ожидание'}
              </span>
            </div>

            {/* RSI Signal Chip */}
            <div className="p-2 rounded-xl bg-white/80 dark:bg-slate-900/80 border border-purple-100/70 dark:border-purple-900/30 flex flex-col justify-between">
              <span className="text-[9px] font-medium text-gray-400 dark:text-slate-400 uppercase tracking-wider block">
                RSI Осциллятор
              </span>
              <div className="my-0.5 font-bold font-mono text-xs">
                {rsiValue !== null ? (
                  <span className={
                    rsiValue >= (config.rsiOverbought || 70)
                      ? 'text-rose-600 dark:text-rose-400'
                      : rsiValue <= (config.rsiOversold || 30)
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-purple-700 dark:text-purple-300'
                  }>
                    {rsiValue.toFixed(1)}
                  </span>
                ) : (
                  <span className="text-gray-400 dark:text-slate-500">—</span>
                )}
              </div>
              <span className="text-[9px] text-gray-500 dark:text-slate-400 truncate">
                {rsiValue !== null ? (
                  rsiValue >= (config.rsiOverbought || 70) ? '🔴 Перекуплен' :
                  rsiValue <= (config.rsiOversold || 30) ? '🟢 Перепродан' :
                  '🟣 В норме'
                ) : 'ожидание'}
              </span>
            </div>
          </div>
        )}

        {/* INTERACTIVE DETAILS ACCORDION BUTTON */}
        <button
          type="button"
          onClick={() => setIsDetailsExpanded(!isDetailsExpanded)}
          className="w-full flex items-center justify-between px-3 py-2 rounded-xl bg-purple-100/70 hover:bg-purple-200/70 dark:bg-purple-900/30 dark:hover:bg-purple-900/50 text-[11px] font-semibold text-purple-800 dark:text-purple-200 transition-colors cursor-pointer"
          aria-expanded={isDetailsExpanded}
        >
          <span className="flex items-center gap-1.5">
            <Activity className="w-3.5 h-3.5 text-purple-600 dark:text-purple-400" />
            <span>Детализация индикаторов</span>
          </span>
          <span className="flex items-center gap-1 text-[10px] text-purple-700 dark:text-purple-300 font-medium">
            <span>{isDetailsExpanded ? 'Скрыть параметры' : 'Раскрыть подробности'}</span>
            <ChevronDown className={`w-3.5 h-3.5 transition-transform duration-200 ${isDetailsExpanded ? 'rotate-180' : ''}`} />
          </span>
        </button>

        {/* EXPANDABLE CONTENT */}
        {isDetailsExpanded && (
          <div className="space-y-2 pt-1 animate-in fade-in slide-in-from-top-1 duration-150 text-xs">
            
            {/* MA DETAILS */}
            {hasMa && (
              <div className="p-2.5 rounded-xl bg-white/90 dark:bg-slate-900/90 border border-purple-100 dark:border-slate-800 space-y-1.5">
                <div className="text-[10px] font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wider">
                  Скользящие средние (MA)
                </div>
                <div className="grid grid-cols-3 gap-2 text-center">
                  <div className="p-1 rounded-lg bg-gray-50 dark:bg-slate-800/60">
                    <span className="text-[9px] text-gray-400 dark:text-slate-400 block">Fast ({multikState.fast_period || config.fastPeriod || 9})</span>
                    <span className="font-mono font-bold text-gray-800 dark:text-slate-200 text-xs">
                      {fastMa !== null ? formatMoexPrice(fastMa, scale) : '—'}
                    </span>
                  </div>
                  <div className="p-1 rounded-lg bg-gray-50 dark:bg-slate-800/60">
                    <span className="text-[9px] text-gray-400 dark:text-slate-400 block">Slow ({multikState.slow_period || config.slowPeriod || 21})</span>
                    <span className="font-mono font-bold text-gray-800 dark:text-slate-200 text-xs">
                      {slowMa !== null ? formatMoexPrice(slowMa, scale) : '—'}
                    </span>
                  </div>
                  <div className="p-1 rounded-lg bg-gray-50 dark:bg-slate-800/60">
                    <span className="text-[9px] text-gray-400 dark:text-slate-400 block">Разница (Δ)</span>
                    <span className={`font-mono font-bold text-xs ${
                      maSpread !== null && maSpread > 0 
                        ? 'text-emerald-600 dark:text-emerald-400' 
                        : maSpread !== null && maSpread < 0 
                        ? 'text-rose-600 dark:text-rose-400' 
                        : 'text-gray-700 dark:text-slate-300'
                    }`}>
                      {maSpread !== null ? `${maSpread > 0 ? '+' : ''}${formatIndicatorValue(maSpread, price)}` : '—'}
                    </span>
                  </div>
                </div>
              </div>
            )}

            {/* MACD DETAILS */}
            {hasMacd && (
              <div className="p-2.5 rounded-xl bg-white/90 dark:bg-slate-900/90 border border-purple-100 dark:border-slate-800 space-y-1.5">
                <div className="flex items-center justify-between text-[10px] font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wider">
                  <span>MACD ({multikState.macd_fast || config.macdFast || 12}, {multikState.macd_slow || config.macdSlow || 26}, {multikState.macd_signal || config.macdSignal || 9})</span>
                  {(config.useMacdHist || config.strategies?.includes('macd_hist')) && (
                    <span className="text-[9px] px-1.5 py-0.2 rounded bg-cyan-100 dark:bg-cyan-950 text-cyan-700 dark:text-cyan-300 font-medium">
                      Порог гистограммы: {config.histBarsThreshold || 3}б
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-3 gap-1.5 text-center">
                  <div className="bg-blue-50/80 dark:bg-blue-950/40 p-1 rounded-lg border border-blue-200/60 dark:border-blue-900/40">
                    <span className="text-[9px] text-blue-600 dark:text-blue-400 block font-medium">Линия MACD</span>
                    <span className="font-mono font-bold text-xs text-blue-700 dark:text-blue-300">
                      {macdLine !== null ? formatIndicatorValue(macdLine, price) : '—'}
                    </span>
                  </div>
                  <div className="bg-amber-50/80 dark:bg-amber-950/40 p-1 rounded-lg border border-amber-200/60 dark:border-amber-900/40">
                    <span className="text-[9px] text-amber-600 dark:text-amber-400 block font-medium">Сигнальная</span>
                    <span className="font-mono font-bold text-xs text-amber-700 dark:text-amber-300">
                      {signalLine !== null ? formatIndicatorValue(signalLine, price) : '—'}
                    </span>
                  </div>
                  <div className={`p-1 rounded-lg border ${
                    histogram !== null && histogram > 0
                      ? 'bg-emerald-50/80 dark:bg-emerald-950/40 border-emerald-200/60 dark:border-emerald-900/40 text-emerald-700 dark:text-emerald-300'
                      : histogram !== null && histogram < 0
                      ? 'bg-rose-50/80 dark:bg-rose-950/40 border-rose-200/60 dark:border-rose-900/40 text-rose-700 dark:text-rose-300'
                      : 'bg-gray-50/80 dark:bg-slate-800/40 border-gray-200/60 dark:border-slate-700 text-gray-700 dark:text-slate-300'
                  }`}>
                    <span className="text-[9px] block font-medium text-gray-500 dark:text-slate-400">Гистограмма (Δ)</span>
                    <span className="font-mono font-bold text-xs">
                      {histogram !== null ? `${histogram > 0 ? '+' : ''}${formatIndicatorValue(histogram, price)}` : '—'}
                    </span>
                  </div>
                </div>
              </div>
            )}

            {/* RSI DETAILS */}
            {hasRsi && (
              <div className="p-2.5 rounded-xl bg-white/90 dark:bg-slate-900/90 border border-purple-100 dark:border-slate-800 flex items-center justify-between">
                <div>
                  <div className="text-[10px] font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wider">
                    Индекс RSI ({config.rsiPeriod || 14})
                  </div>
                  <div className="text-[10px] text-gray-400 dark:text-slate-500 mt-0.5">
                    Уровни: Перепродан ≤{config.rsiOversold || 30} • Перекуплен ≥{config.rsiOverbought || 70}
                  </div>
                </div>
                <div className="text-right">
                  <span className={`font-mono font-bold text-sm ${
                    rsiValue !== null && rsiValue >= (config.rsiOverbought || 70)
                      ? 'text-rose-600 dark:text-rose-400'
                      : rsiValue !== null && rsiValue <= (config.rsiOversold || 30)
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-purple-700 dark:text-purple-300'
                  }`}>
                    {rsiValue !== null ? rsiValue.toFixed(2) : 'Расчет...'}
                  </span>
                </div>
              </div>
            )}

            {/* STRATEGY WEIGHTS (IF WEIGHTED MODE) */}
            {config.signalCombineMode === 'weighted' && config.strategyWeights && Object.keys(config.strategyWeights).length > 0 && (
              <div className="p-2 rounded-xl bg-white/80 dark:bg-slate-900/80 border border-purple-100 dark:border-slate-800 text-[10px] text-gray-600 dark:text-slate-300 flex items-center justify-between">
                <span>Веса сигналов:</span>
                <span className="font-mono font-semibold">
                  {Object.entries(config.strategyWeights).map(([k, v]) => `${k.replace('ma_', '')}: ${v}`).join(' | ')}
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
            Лимит: <strong className="text-gray-800 dark:text-slate-200">{config.maxPositionPercent || 50}%</strong> депо • Защита: <strong className="text-purple-600 dark:text-purple-400 font-mono">{multikState.adverse_exit_percent ?? config.adverseExitPercent ?? 0.7}%</strong>
          </span>
        </div>
        <div className="flex items-center justify-between text-[11px] text-gray-400 dark:text-slate-400 pt-0.5">
          <span>Стратегии: <strong className="text-gray-700 dark:text-slate-300">{config.strategies?.join(', ') || 'MA Cross'}</strong></span>
          {dailyLossLimit > 0 ? (
            <span className="text-rose-600 dark:text-rose-400 font-medium">Лимит дня: -{dailyLossLimit} ₽</span>
          ) : (
            <span>Лимит дня: Без лимита</span>
          )}
        </div>

        {dailyLossExceeded && (
          <div className="flex items-center gap-1.5 p-2 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/50 text-rose-700 dark:text-rose-300 text-[11px] font-medium mt-1">
            <ShieldAlert className="w-4 h-4 shrink-0 text-rose-600 dark:text-rose-400" />
            <span>Дневной лимит исчерпан (-{Math.abs(dailyRealizedPl).toFixed(0)} ₽). Входы заблокированы до 03:45 UTC.</span>
          </div>
        )}
      </div>

      {/* 4. PERFORMANCE & TRADES */}
      <div className="flex items-center justify-between pt-2.5 border-t border-gray-100 dark:border-slate-800 text-xs">
        <div>
          <span className="text-gray-400 dark:text-slate-400 block text-[10px]">
            Реализованный P&L {dailyLossLimit > 0 ? `(сегодня: ${dailyRealizedPl >= 0 ? '+' : ''}${dailyRealizedPl.toFixed(2)} ₽)` : ''}:
          </span>
          <div className="flex items-center gap-1.5">
            <span className={`font-bold font-mono text-sm ${totalPnlRub >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
              {totalPnlRub >= 0 ? '+' : ''}{totalPnlRub.toFixed(2)} ₽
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
          <span className="text-gray-400 dark:text-slate-400 block text-[10px]">Исполнено сделок:</span>
          <span className="font-bold text-gray-700 dark:text-slate-300 font-mono text-sm">
            {tradesCount} сделок
          </span>
        </div>
      </div>

    </div>
  );
};
