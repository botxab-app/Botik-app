import React, { useState } from 'react';
import { 
  TrendingUp, 
  TrendingDown, 
  Minus,
  Activity, 
  ShieldAlert,
  Share2,
  ChevronDown,
  Zap,
  SlidersHorizontal
} from 'lucide-react';
import { BotConfig, BotState, ElliottStateSnapshot } from '../../types/bot';
import { BotProcessStatus } from '../../services/botApiService';
import { formatMoexPrice, formatIndicatorValue } from '../../utils/formatPrice';
import { formatElliottPatternName, formatStrategyList } from '../../utils/elliottDisplay';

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
  const isFutures = config.botType === 'futures';
  const qtyUnit = isFutures ? 'контр.' : 'шт.';
  const quoteUnit = isFutures ? 'пт.' : '₽';

  // Extract price metrics
  const price = processInfo?.state?.last_price || state?.currentPrice || 100;
  const scale = processInfo?.state?.scale ?? state?.scale;
  const currentInvested = processInfo?.state?.current_invested ?? state?.currentInvested ?? 0;
  const currentQuantity = processInfo?.state?.current_quantity ?? state?.currentQuantity ?? 0;
  const totalPnlRub = processInfo?.state?.total_realized_profit ?? state?.totalPnlRub ?? 0;
  const tradesCount = processInfo?.state?.cycles_completed ?? state?.tradesCount ?? state?.cyclesCompleted ?? 0;
  const avg = processInfo?.state?.average_price || state?.averagePrice || 0;

  // Extract multik/futures specific state provided by Python ma_bot.py / futures_bot.py
  const multikState = processInfo?.state?.multik_state || state?.multikState || {};
  const futuresState = processInfo?.state?.futures_state || state?.futuresState || {};
  const positionSide: 'long' | 'short' | 'flat' = multikState.position_side || (currentQuantity > 0 ? 'long' : 'flat');
  const activeInvested = positionSide !== 'flat' && currentQuantity > 0 ? currentInvested : 0;

  // FORTS specs & guards (exact keys emitted by trading_bot/futures_bot.py)
  const fortsClassCode = futuresState.class_code || config.classCode || 'SPBFUT';
  const stepPriceVal = Number(futuresState.step_price ?? config.stepPrice ?? config.fallbackStepPrice ?? 0);
  const effectiveMarginVal = Number(futuresState.effective_initial_margin ?? config.initialMargin ?? config.fallbackInitialMargin ?? 0);
  const expirationDate = futuresState.expiration_date ?? config.expirationDate;
  const daysToExpiration = futuresState.days_to_expiration !== undefined && futuresState.days_to_expiration !== null
    ? Number(futuresState.days_to_expiration)
    : null;
  const maxContractsLimit = Number(futuresState.max_contracts ?? config.maxContracts ?? 0);
  const inClearingOrBuffer = Boolean(futuresState.in_clearing_or_buffer);
  const clearingGuardReason = futuresState.clearing_guard_reason as string | undefined;
  const expirationEntryBlocked = Boolean(futuresState.expiration_entry_blocked);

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
  const ew = (multikState.elliott || null) as ElliottStateSnapshot | null;
  const hasElliott = Boolean(
    config.useElliott ||
    multikState.use_elliott ||
    config.strategies?.some(s => String(s).toLowerCase().includes('elliott')) ||
    ew
  );
  const temaValue = multikState.tema_value !== undefined && multikState.tema_value !== null ? Number(multikState.tema_value) : null;
  const temaDirection: 'up' | 'down' | 'flat' | null =
    multikState.tema_direction === 'up' || multikState.tema_direction === 'down' || multikState.tema_direction === 'flat'
      ? multikState.tema_direction
      : null;
  const temaUpBars = Number(multikState.tema_up_bars ?? 0);
  const temaDownBars = Number(multikState.tema_down_bars ?? 0);
  const temaFlatBars = Number(multikState.tema_flat_bars ?? 0);
  const temaConfirmedTrend: 'BUY' | 'SELL' | null =
    multikState.tema_confirmed_trend === 'BUY' || multikState.tema_confirmed_trend === 'SELL'
      ? multikState.tema_confirmed_trend
      : null;
  const temaPeriod = Number(multikState.tema_period ?? config.temaPeriod ?? 9);
  const temaLongBars = Number(multikState.tema_long_bars ?? config.temaLongBars ?? 3);
  const temaShortBars = Number(multikState.tema_short_bars ?? config.temaShortBars ?? 1);
  const temaFlatExitBars = Number(multikState.tema_flat_exit_bars ?? config.temaFlatExitBars ?? 0);
  const hasTema = Boolean(
    config.useTema ||
    multikState.use_tema ||
    config.strategies?.some(s => String(s).toLowerCase() === 'tema') ||
    temaValue !== null
  );
  const useBias = Boolean(config.useBias ?? multikState.use_bias);
  const useTrailingStop = Boolean(config.useTrailingStop ?? multikState.use_trailing_stop);
  const useBreakeven = Boolean(config.useBreakeven ?? multikState.use_breakeven);
  const breakevenPercent = Number(multikState.breakeven_percent ?? config.breakevenPercent ?? 1.5);

  const hasLiveIndicatorData =
    fastMa !== null ||
    slowMa !== null ||
    macdLine !== null ||
    rsiValue !== null ||
    temaValue !== null ||
    Boolean(ew?.pattern_type || ew?.current_wave);

  // Theme tokens: cyan for FuturesBot, purple for Multik
  const radarBoxClass = isFutures
    ? 'bg-cyan-50/40 dark:bg-cyan-950/20 border border-cyan-100/90 dark:border-cyan-900/40'
    : 'bg-purple-50/50 dark:bg-purple-950/20 border border-purple-100 dark:border-purple-900/40';
  const radarTitleClass = isFutures
    ? 'text-cyan-900 dark:text-cyan-200'
    : 'text-purple-900 dark:text-purple-200';
  const radarIconClass = isFutures
    ? 'text-cyan-600 dark:text-cyan-400'
    : 'text-purple-600 dark:text-purple-400';
  const radarBadgeClass = isFutures
    ? 'bg-cyan-100 dark:bg-cyan-900/60 text-cyan-700 dark:text-cyan-300'
    : 'bg-purple-100 dark:bg-purple-900/60 text-purple-700 dark:text-purple-300';
  const chipBorderClass = isFutures
    ? 'border-cyan-100/70 dark:border-cyan-900/30'
    : 'border-purple-100/70 dark:border-purple-900/30';
  const accordionBtnClass = isFutures
    ? 'bg-cyan-100/70 hover:bg-cyan-200/70 dark:bg-cyan-900/30 dark:hover:bg-cyan-900/50 text-cyan-900 dark:text-cyan-200'
    : 'bg-purple-100/70 hover:bg-purple-200/70 dark:bg-purple-900/30 dark:hover:bg-purple-900/50 text-purple-900 dark:text-purple-200';
  const drawerCardBorderClass = isFutures
    ? 'border-cyan-100 dark:border-slate-800'
    : 'border-purple-100 dark:border-slate-800';
  const rsiNeutralTextClass = isFutures
    ? 'text-cyan-700 dark:text-cyan-300'
    : 'text-purple-700 dark:text-purple-300';

  const elliottZigzagPct = Number(multikState.elliott_zigzag_pct ?? config.elliottZigzagPct ?? 1.5);
  const elliottPivotBars = Number(multikState.elliott_pivot_bars ?? config.elliottPivotBars ?? 3);
  const elliottTolerancePct = Number(multikState.elliott_cluster_tolerance_pct ?? config.elliottClusterTolerancePct ?? 0.6);

  const renderElliottCompactStrip = () => {
    if (!hasElliott) return null;
    const dirArrow = ew?.pattern_direction === 'up' ? '↑' : ew?.pattern_direction === 'down' ? '↓' : '';
    const patternLabel = formatElliottPatternName(ew?.pattern_type, ew?.sub_type);
    const waveLabel = ew?.current_wave ? `W${ew.current_wave}` : null;
    const cluster = ew?.primary_cluster;
    return (
      <div className={`p-2 rounded-xl bg-white/80 dark:bg-slate-900/80 border ${chipBorderClass} space-y-1 text-[11px]`}>
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 flex items-center gap-1.5 flex-wrap">
            <span className="text-[9px] font-semibold text-gray-400 dark:text-slate-400 uppercase tracking-wider">
              Эллиотт
            </span>
            <span className="font-semibold text-gray-800 dark:text-slate-200 truncate">
              {patternLabel}{dirArrow ? ` ${dirArrow}` : ''}
            </span>
            {waveLabel && (
              <span className={`px-1.5 py-0.5 rounded font-mono text-[10px] font-bold ${radarBadgeClass}`}>
                {waveLabel}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0 font-mono text-[10px]">
            {ew?.in_cluster && (
              <span className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border border-amber-200/70 dark:border-amber-800/50 font-semibold">
                Кластер
              </span>
            )}
            {ew?.trend_state === 'BUY' ? (
              <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 font-bold">
                BUY
              </span>
            ) : ew?.trend_state === 'SELL' ? (
              <span className="px-1.5 py-0.5 rounded bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 font-bold">
                SELL
              </span>
            ) : (
              <span className="text-gray-400 dark:text-slate-500">Ожидание</span>
            )}
          </div>
        </div>

        {(ew?.invalidation_price != null || cluster || ew?.price_action_confirmed || ew?.divergence_detected || ew?.wave3_max_macd_confirmed) && (
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-[10px] text-gray-500 dark:text-slate-400 font-mono tabular-nums">
            <div className="flex flex-wrap items-center gap-2">
              {ew?.invalidation_price != null && (
                <span>
                  Отмена:{' '}
                  <strong className="text-rose-600 dark:text-rose-400">
                    {formatMoexPrice(ew.invalidation_price, scale)} {quoteUnit}
                  </strong>
                </span>
              )}
              {cluster && (
                <span>
                  Фибо {cluster.target_wave ? `W${cluster.target_wave}` : ''}:{' '}
                  <strong className="text-gray-800 dark:text-slate-200">
                    {formatMoexPrice(cluster.low_price, scale)}–{formatMoexPrice(cluster.high_price, scale)}
                  </strong>
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5 font-sans">
              {ew?.price_action_confirmed && (
                <span className="text-emerald-600 dark:text-emerald-400 font-medium">PA ✓</span>
              )}
              {ew?.divergence_detected && (
                <span className="text-amber-600 dark:text-amber-400 font-medium">MACD див.</span>
              )}
              {ew?.wave3_max_macd_confirmed && (
                <span className="text-indigo-600 dark:text-indigo-400 font-medium">W3 MACD</span>
              )}
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderElliottDetailsBlock = () => {
    if (!hasElliott) return null;
    const cluster = ew?.primary_cluster;
    const ratiosText = cluster?.ratios?.length
      ? cluster.ratios.map((r) => `${Number(r).toFixed(1)}%`).join(' / ')
      : null;

    return (
      <div className={`p-2.5 rounded-xl bg-white/90 dark:bg-slate-900/90 border ${drawerCardBorderClass} space-y-2`}>
        <div className="flex items-center justify-between gap-2 text-[10px] font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wider">
          <span>Волны Эллиотта</span>
          <span className="font-mono normal-case font-medium">
            ZZ {elliottZigzagPct}% • Pivot {elliottPivotBars} • Допуск ±{elliottTolerancePct}%
          </span>
        </div>

        <div className="grid grid-cols-3 gap-1.5 text-center">
          <div className="p-1.5 rounded-lg bg-gray-50 dark:bg-slate-800/60">
            <span className="text-[9px] text-gray-400 dark:text-slate-400 block">Паттерн</span>
            <span className="font-semibold text-gray-800 dark:text-slate-200 text-[11px] block truncate">
              {formatElliottPatternName(ew?.pattern_type, ew?.sub_type)}
            </span>
          </div>
          <div className="p-1.5 rounded-lg bg-gray-50 dark:bg-slate-800/60">
            <span className="text-[9px] text-gray-400 dark:text-slate-400 block">Активная волна</span>
            <span className="font-mono font-bold text-gray-800 dark:text-slate-200 text-xs">
              {ew?.current_wave ? `W${ew.current_wave}` : '—'}{' '}
              {ew?.pattern_direction === 'up' ? '↑' : ew?.pattern_direction === 'down' ? '↓' : ''}
            </span>
          </div>
          <div className="p-1.5 rounded-lg bg-gray-50 dark:bg-slate-800/60">
            <span className="text-[9px] text-gray-400 dark:text-slate-400 block">Отмена разметки</span>
            <span className="font-mono font-bold text-rose-600 dark:text-rose-400 text-xs">
              {ew?.invalidation_price != null ? formatMoexPrice(ew.invalidation_price, scale) : '—'}
            </span>
          </div>
        </div>

        {cluster && (
          <div className="px-2 py-1.5 rounded-lg bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200/70 dark:border-amber-900/40 text-[10px] space-y-0.5">
            <div className="flex items-center justify-between font-mono tabular-nums">
              <span className="font-semibold text-amber-900 dark:text-amber-200">
                Кластер {cluster.role === 'exit' ? 'цели' : 'входа'} {cluster.target_wave ? `(W${cluster.target_wave})` : ''}
              </span>
              <span className="font-bold text-amber-950 dark:text-amber-100">
                {formatMoexPrice(cluster.low_price, scale)} – {formatMoexPrice(cluster.high_price, scale)} {quoteUnit}
              </span>
            </div>
            {ratiosText && (
              <div className="text-[10px] text-amber-800/90 dark:text-amber-300/80 font-mono">
                Совпадения Фибо ({cluster.distinct_sources_count ?? cluster.ratios?.length ?? 1} ист.): {ratiosText}
              </div>
            )}
          </div>
        )}

        {(ew?.extended_wave || ew?.alternation_expected || ew?.divergence_reason) && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-gray-500 dark:text-slate-400">
            {ew?.extended_wave && (
              <span>Удлинение: <strong className="font-mono text-gray-700 dark:text-slate-200">W{ew.extended_wave}</strong></span>
            )}
            {ew?.alternation_expected && (
              <span>Чередование: <strong className="text-gray-700 dark:text-slate-200">{ew.alternation_expected}</strong></span>
            )}
            {ew?.divergence_reason && (
              <span>Дивергенция: <strong className="text-amber-600 dark:text-amber-400">{ew.divergence_reason}</strong></span>
            )}
          </div>
        )}

        {Array.isArray(ew?.notes) && ew.notes.length > 0 && (
          <div className="text-[10px] text-gray-500 dark:text-slate-400 leading-snug space-y-0.5 border-t border-gray-100 dark:border-slate-800 pt-1.5">
            {ew.notes.slice(0, 2).map((note, idx) => (
              <div key={idx} className="truncate" title={note}>• {note}</div>
            ))}
          </div>
        )}
      </div>
    );
  };

  const renderTemaCompactStrip = () => {
    if (!hasTema) return null;
    const isUp = temaDirection === 'up';
    const isDown = temaDirection === 'down';
    const isFlat = temaDirection === 'flat';
    const directionClass = isUp
      ? 'text-emerald-600 dark:text-emerald-400'
      : isDown
        ? 'text-rose-600 dark:text-rose-400'
        : 'text-gray-500 dark:text-slate-400';

    return (
      <div className={`p-2 rounded-xl bg-white/80 dark:bg-slate-900/80 border ${chipBorderClass} flex items-center justify-between gap-2 text-[11px]`}>
        <div className="min-w-0 flex items-center gap-2 flex-wrap">
          <span className="text-[9px] font-semibold text-fuchsia-600 dark:text-fuchsia-400 uppercase tracking-wider">
            TEMA({temaPeriod})
          </span>
          <span className="font-mono tabular-nums font-bold text-gray-800 dark:text-slate-200">
            {temaValue !== null ? `${formatMoexPrice(temaValue, scale)} ${quoteUnit}` : 'Прогрев...'}
          </span>
          {temaValue !== null && (
            <span className={`inline-flex items-center gap-1 font-mono tabular-nums text-[10px] font-semibold ${directionClass}`}>
              {isUp ? (
                <>
                  <TrendingUp className="w-3 h-3" />
                  <span>Рост {temaUpBars}/{temaLongBars}</span>
                </>
              ) : isDown ? (
                <>
                  <TrendingDown className="w-3 h-3" />
                  <span>Падение {temaDownBars}/{temaShortBars}</span>
                </>
              ) : isFlat ? (
                <>
                  <Minus className="w-3 h-3" />
                  <span>
                    Флэт {temaFlatBars}{temaFlatExitBars > 0 ? `/${temaFlatExitBars}` : ''}
                  </span>
                </>
              ) : (
                <span>Ожидание бара</span>
              )}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0 font-mono text-[10px]">
          {temaConfirmedTrend === 'BUY' ? (
            <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 font-bold">
              BUY
            </span>
          ) : temaConfirmedTrend === 'SELL' ? (
            <span className="px-1.5 py-0.5 rounded bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 font-bold">
              SELL
            </span>
          ) : (
            <span className="text-gray-400 dark:text-slate-500">Ожидание</span>
          )}
        </div>
      </div>
    );
  };

  const renderTemaDetailsBlock = () => {
    if (!hasTema) return null;
    return (
      <div className={`p-2.5 rounded-xl bg-white/90 dark:bg-slate-900/90 border ${drawerCardBorderClass} space-y-2`}>
        <div className="flex items-center justify-between gap-2 text-[10px] font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wider">
          <span>TEMA (Тройное эксп. среднее)</span>
          <span className="font-mono tabular-nums normal-case font-medium text-fuchsia-600 dark:text-fuchsia-400">
            Длина {temaPeriod} • L:{temaLongBars} / S:{temaShortBars}{temaFlatExitBars > 0 ? ` • Флэт:${temaFlatExitBars}` : ''}
          </span>
        </div>
        <div className="grid grid-cols-3 gap-1.5 text-center">
          <div className="p-1.5 rounded-lg bg-gray-50 dark:bg-slate-800/60">
            <span className="text-[9px] text-gray-400 dark:text-slate-400 block">Значение TEMA</span>
            <span className="font-mono tabular-nums font-bold text-gray-800 dark:text-slate-200 text-xs">
              {temaValue !== null ? formatMoexPrice(temaValue, scale) : '—'}
            </span>
          </div>
          <div className="p-1.5 rounded-lg bg-gray-50 dark:bg-slate-800/60">
            <span className="text-[9px] text-gray-400 dark:text-slate-400 block">Серия наклона</span>
            <span className={`font-mono tabular-nums font-bold text-xs ${
              temaDirection === 'up'
                ? 'text-emerald-600 dark:text-emerald-400'
                : temaDirection === 'down'
                  ? 'text-rose-600 dark:text-rose-400'
                  : 'text-gray-700 dark:text-slate-300'
            }`}>
              {temaDirection === 'up'
                ? `↑ ${temaUpBars}/${temaLongBars}`
                : temaDirection === 'down'
                  ? `↓ ${temaDownBars}/${temaShortBars}`
                  : temaDirection === 'flat'
                    ? `→ ${temaFlatBars}${temaFlatExitBars > 0 ? `/${temaFlatExitBars}` : ''}`
                    : '—'}
            </span>
          </div>
          <div className="p-1.5 rounded-lg bg-gray-50 dark:bg-slate-800/60">
            <span className="text-[9px] text-gray-400 dark:text-slate-400 block">Флэт-выход</span>
            <span className="font-mono tabular-nums font-bold text-gray-800 dark:text-slate-200 text-xs">
              {temaFlatExitBars > 0 ? `${temaFlatExitBars} бар.` : 'Откл.'}
            </span>
          </div>
        </div>
      </div>
    );
  };

  const renderFortsStripAndAlerts = () => {
    if (!isFutures) return null;
    const hasSpecs = effectiveMarginVal > 0 || stepPriceVal > 0 || Boolean(expirationDate) || maxContractsLimit > 0;
    return (
      <div className="space-y-1.5">
        {hasSpecs && (
          <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono">
            <span className="px-1.5 py-0.5 rounded-md bg-cyan-50 dark:bg-cyan-950/50 text-cyan-700 dark:text-cyan-300 border border-cyan-200/70 dark:border-cyan-800/50 font-semibold">
              {fortsClassCode}
            </span>
            {effectiveMarginVal > 0 && (
              <span className="px-1.5 py-0.5 rounded-md bg-gray-50 dark:bg-slate-800/70 text-gray-700 dark:text-slate-300 border border-gray-200/70 dark:border-slate-700/60">
                ГО: {Math.round(effectiveMarginVal).toLocaleString('ru-RU')} ₽
              </span>
            )}
            {stepPriceVal > 0 && (
              <span className="px-1.5 py-0.5 rounded-md bg-gray-50 dark:bg-slate-800/70 text-gray-700 dark:text-slate-300 border border-gray-200/70 dark:border-slate-700/60">
                Ст. шага: {stepPriceVal.toFixed(2)} ₽
              </span>
            )}
            {maxContractsLimit > 0 && (
              <span className="px-1.5 py-0.5 rounded-md bg-gray-50 dark:bg-slate-800/70 text-gray-700 dark:text-slate-300 border border-gray-200/70 dark:border-slate-700/60">
                Лимит: {maxContractsLimit} контр.
              </span>
            )}
            {expirationDate && (
              <span className={`px-1.5 py-0.5 rounded-md border ${
                daysToExpiration !== null && daysToExpiration <= (config.closeBeforeExpirationDays ?? 1)
                  ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/60'
                  : 'bg-gray-50 dark:bg-slate-800/70 text-gray-700 dark:text-slate-300 border-gray-200/70 dark:border-slate-700/60'
              }`}>
                Эксп: {expirationDate}{daysToExpiration !== null ? ` (${daysToExpiration} дн.)` : ''}
              </span>
            )}
          </div>
        )}

        {inClearingOrBuffer && (
          <div className="flex items-center gap-1.5 p-2 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 text-amber-800 dark:text-amber-300 text-[11px] font-medium">
            <ShieldAlert className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>
              {clearingGuardReason || 'Клиринговое окно FORTS: новые входы временно приостановлены.'}
            </span>
          </div>
        )}

        {expirationEntryBlocked && (
          <div className="flex items-center gap-1.5 p-2 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800/60 text-rose-700 dark:text-rose-300 text-[11px] font-medium">
            <ShieldAlert className="w-4 h-4 shrink-0 text-rose-600 dark:text-rose-400" />
            <span>
              Близка экспирация контракта{expirationDate ? ` (${expirationDate})` : ''}: открытие новых позиций заблокировано.
            </span>
          </div>
        )}
      </div>
    );
  };

  // ==========================================
  // 1. CLASSIC TEMPLATE (PREVIOUS VERSION)
  // ==========================================
  if (template === 'classic') {
    return (
      <div className="p-5 space-y-4">
        {/* 1. PRICE & POSITION STATUS */}
        <div className="grid grid-cols-2 gap-3">
          <div className="p-3 rounded-xl bg-gray-50/80 dark:bg-slate-800/60 border border-gray-200/80 dark:border-transparent">
            <span className="text-[11px] text-gray-500 dark:text-slate-400 block">Текущая котировка:</span>
            <div className="text-lg font-bold text-gray-900 dark:text-white font-mono mt-0.5">
              {formatMoexPrice(price, scale)} {quoteUnit}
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
                  LONG ({currentQuantity} {qtyUnit})
                </span>
              ) : positionSide === 'short' ? (
                <span className="inline-flex items-center gap-1 text-sm font-bold text-rose-600 dark:text-rose-400 font-mono">
                  <TrendingDown className="w-4 h-4" />
                  SHORT ({currentQuantity} {qtyUnit})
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
                ? `Вход: ${formatMoexPrice(avg, scale)} ${quoteUnit}`
                : 'Ожидание сигнала входа'}
            </span>
          </div>
        </div>

        {/* 2. TECHNICAL INDICATORS DASHBOARD WITH ACCORDION */}
        <div className={`rounded-2xl ${radarBoxClass} p-3 space-y-2.5`}>
          <div className="flex items-center justify-between">
            <div className={`flex items-center gap-1.5 text-xs font-semibold ${radarTitleClass}`}>
              <Activity className={`w-3.5 h-3.5 ${radarIconClass}`} />
              <span>Радар сигналов ({multikState.timeframe || config.timeframe || 'M5'})</span>
            </div>
            <div className="flex items-center gap-1">
              {hasElliott && (
                <span className="text-[10px] px-2 py-0.5 rounded-full font-mono font-semibold uppercase bg-amber-100 dark:bg-amber-900/60 text-amber-800 dark:text-amber-300" title="Волны Эллиотта (Фибо-кластеры)">
                  EW{ew?.current_wave ? ` W${ew.current_wave}` : ''}
                </span>
              )}
              {hasTema && (
                <span className="text-[10px] px-2 py-0.5 rounded-full font-mono tabular-nums font-semibold uppercase bg-fuchsia-100 dark:bg-fuchsia-900/60 text-fuchsia-700 dark:text-fuchsia-300" title={`TEMA(${temaPeriod}) L:${temaLongBars} / S:${temaShortBars}`}>
                  TEMA {temaPeriod}
                </span>
              )}
              {useBias && (
                <span className="text-[10px] px-2 py-0.5 rounded-full font-mono font-semibold uppercase bg-indigo-100 dark:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300" title="Вход по текущему тренду (Bias) для первой сделки">
                  BIAS
                </span>
              )}
              <span className={`text-[10px] px-2 py-0.5 rounded-full font-mono font-semibold uppercase ${radarBadgeClass}`}>
                {config.signalCombineMode?.toUpperCase() || 'ANY'}
              </span>
            </div>
          </div>

          {!hasLiveIndicatorData && !isServerProcessRunning ? (
            <div className={`py-2.5 px-3 rounded-xl bg-white/70 dark:bg-slate-900/60 border ${chipBorderClass} text-center space-y-1`}>
              <div className={`text-[11px] font-semibold ${radarTitleClass}`}>
                Стратегия: {formatStrategyList(config.strategies)} ({multikState.timeframe || config.timeframe || 'M5'})
              </div>
              <div className="text-[10px] text-gray-500 dark:text-slate-400">
                Запустите робота для сбора данных и расчёта живых сигналов
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-3 gap-1.5 text-[11px]">
              <div className={`p-2 rounded-xl bg-white/80 dark:bg-slate-900/80 border ${chipBorderClass} flex flex-col justify-between`}>
                <span className="text-[9px] font-medium text-gray-400 dark:text-slate-400 uppercase tracking-wider block">MA Спред</span>
                <div className="my-0.5 font-bold font-mono text-xs">
                  {maSpread !== null ? (
                    <span className={maSpread > 0 ? 'text-emerald-600 dark:text-emerald-400' : maSpread < 0 ? 'text-rose-600 dark:text-rose-400' : 'text-gray-700 dark:text-slate-300'}>
                      {maSpread > 0 ? `+${formatIndicatorValue(maSpread, price)} ${quoteUnit}` : `${formatIndicatorValue(maSpread, price)} ${quoteUnit}`}
                    </span>
                  ) : <span className="text-gray-400">—</span>}
                </div>
                <span className="text-[9px] text-gray-500 dark:text-slate-400 truncate">
                  {maSpread !== null ? (maSpread > 0 ? '🟢 Бычий' : maSpread < 0 ? '🔴 Медвежий' : '⚪ Нейтрально') : 'ожидание'}
                </span>
              </div>

              <div className={`p-2 rounded-xl bg-white/80 dark:bg-slate-900/80 border ${chipBorderClass} flex flex-col justify-between`}>
                <span className="text-[9px] font-medium text-gray-400 dark:text-slate-400 uppercase tracking-wider block">MACD Импульс</span>
                <div className="my-0.5 font-bold font-mono text-xs">
                  {histogram !== null ? (
                    <span className={histogram > 0 ? 'text-emerald-600 dark:text-emerald-400' : histogram < 0 ? 'text-rose-600 dark:text-rose-400' : 'text-gray-700 dark:text-slate-300'}>
                      {histogram > 0 ? `+${formatIndicatorValue(histogram, price)}` : formatIndicatorValue(histogram, price)}
                    </span>
                  ) : <span className="text-gray-400">—</span>}
                </div>
                <span className="text-[9px] text-gray-500 dark:text-slate-400 truncate">
                  {histogram !== null ? (histogram > 0 ? '🟢 Рост' : histogram < 0 ? '🔴 Спад' : '⚪ Нейтрально') : 'ожидание'}
                </span>
              </div>

              <div className={`p-2 rounded-xl bg-white/80 dark:bg-slate-900/80 border ${chipBorderClass} flex flex-col justify-between`}>
                <span className="text-[9px] font-medium text-gray-400 dark:text-slate-400 uppercase tracking-wider block">RSI Осциллятор</span>
                <div className="my-0.5 font-bold font-mono text-xs">
                  {rsiValue !== null ? (
                    <span className={rsiValue >= (config.rsiOverbought || 70) ? 'text-rose-600 dark:text-rose-400' : rsiValue <= (config.rsiOversold || 30) ? 'text-emerald-600 dark:text-emerald-400' : rsiNeutralTextClass}>
                      {rsiValue.toFixed(1)}
                    </span>
                  ) : <span className="text-gray-400">—</span>}
                </div>
                <span className="text-[9px] text-gray-500 dark:text-slate-400 truncate">
                  {rsiValue !== null ? (rsiValue >= (config.rsiOverbought || 70) ? '🔴 Перекуплен' : rsiValue <= (config.rsiOversold || 30) ? '🟢 Перепродан' : isFutures ? '🔵 В норме' : '🟣 В норме') : 'ожидание'}
                </span>
              </div>
            </div>
          )}

          {(hasLiveIndicatorData || isServerProcessRunning) && renderElliottCompactStrip()}
          {(hasLiveIndicatorData || isServerProcessRunning) && renderTemaCompactStrip()}

          <button
            type="button"
            onClick={() => setIsDetailsExpanded(!isDetailsExpanded)}
            className={`w-full flex items-center justify-between px-3 py-2 rounded-xl ${accordionBtnClass} text-[11px] font-semibold transition-colors cursor-pointer`}
          >
            <span className="flex items-center gap-1.5">
              <Activity className={`w-3.5 h-3.5 ${radarIconClass}`} />
              <span>Детализация индикаторов</span>
            </span>
            <span className={`flex items-center gap-1 text-[10px] ${rsiNeutralTextClass} font-medium`}>
              <span>{isDetailsExpanded ? 'Скрыть параметры' : 'Раскрыть подробности'}</span>
              <ChevronDown className={`w-3.5 h-3.5 transition-transform duration-200 ${isDetailsExpanded ? 'rotate-180' : ''}`} />
            </span>
          </button>

          {isDetailsExpanded && (
            <div className="space-y-2 pt-1 animate-in fade-in slide-in-from-top-1 duration-150 text-xs">
              {hasMa && (
                <div className={`p-2.5 rounded-xl bg-white/90 dark:bg-slate-900/90 border ${drawerCardBorderClass} space-y-1.5`}>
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
                      <span className={`font-mono font-bold text-xs ${maSpread !== null && maSpread > 0 ? 'text-emerald-600' : maSpread !== null && maSpread < 0 ? 'text-rose-600' : 'text-gray-700'}`}>
                        {maSpread !== null ? `${maSpread > 0 ? '+' : ''}${formatIndicatorValue(maSpread, price)}` : '—'}
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {hasMacd && (
                <div className={`p-2.5 rounded-xl bg-white/90 dark:bg-slate-900/90 border ${drawerCardBorderClass} space-y-1.5`}>
                  <div className="flex items-center justify-between text-[10px] font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wider">
                    <span>MACD ({multikState.macd_fast || config.macdFast || 12}, {multikState.macd_slow || config.macdSlow || 26}, {multikState.macd_signal || config.macdSignal || 9})</span>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5 text-center">
                    <div className="bg-blue-50/80 dark:bg-blue-950/40 p-1 rounded-lg border border-blue-200/60 dark:border-blue-900/40">
                      <span className="text-[9px] text-blue-600 dark:text-blue-400 block font-medium">MACD</span>
                      <span className="font-mono font-bold text-xs text-blue-700 dark:text-blue-300">
                        {macdLine !== null ? formatIndicatorValue(macdLine, price) : '—'}
                      </span>
                    </div>
                    <div className="bg-amber-50/80 dark:bg-amber-950/40 p-1 rounded-lg border border-amber-200/60 dark:border-amber-900/40">
                      <span className="text-[9px] text-amber-600 dark:text-amber-400 block font-medium">Signal</span>
                      <span className="font-mono font-bold text-xs text-amber-700 dark:text-amber-300">
                        {signalLine !== null ? formatIndicatorValue(signalLine, price) : '—'}
                      </span>
                    </div>
                    <div className="p-1 rounded-lg bg-gray-50 dark:bg-slate-800/40 border border-gray-200/60 dark:border-slate-700">
                      <span className="text-[9px] block font-medium text-gray-500 dark:text-slate-400">Hist (Δ)</span>
                      <span className="font-mono font-bold text-xs">
                        {histogram !== null ? `${histogram > 0 ? '+' : ''}${formatIndicatorValue(histogram, price)}` : '—'}
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {hasRsi && (
                <div className={`p-2.5 rounded-xl bg-white/90 dark:bg-slate-900/90 border ${drawerCardBorderClass} flex items-center justify-between`}>
                  <div>
                    <div className="text-[10px] font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wider">
                      Индекс RSI ({config.rsiPeriod || 14})
                    </div>
                    <div className="text-[10px] text-gray-400 dark:text-slate-500 mt-0.5">
                      Уровни: ≤{config.rsiOversold || 30} • ≥{config.rsiOverbought || 70}
                    </div>
                  </div>
                  <span className={`font-mono font-bold text-sm ${rsiNeutralTextClass}`}>
                    {rsiValue !== null ? rsiValue.toFixed(2) : 'Расчет...'}
                  </span>
                </div>
              )}

              {renderElliottDetailsBlock()}
              {renderTemaDetailsBlock()}
            </div>
          )}
        </div>

        {/* FORTS SPECS & SAFETY BANNERS */}
        {renderFortsStripAndAlerts()}

        {/* 3. RISK MANAGEMENT */}
        <div className="space-y-1.5 text-xs">
          <div className="flex justify-between items-center text-gray-500 dark:text-slate-400">
            <span>{isFutures ? 'ГО в сделке:' : 'Объем в сделке:'} <strong className="text-gray-900 dark:text-slate-200 font-mono">{activeInvested.toFixed(0)} ₽</strong></span>
            <span className="text-[11px]">
              Лимит: <strong className="text-gray-800 dark:text-slate-200">{config.maxPositionPercent || 50}%</strong> {isFutures ? 'ГО' : 'депо'} • Защита: <strong className={`${isFutures ? 'text-cyan-600 dark:text-cyan-400' : 'text-purple-600 dark:text-purple-400'} font-mono`}>{multikState.adverse_exit_percent ?? config.adverseExitPercent ?? 0.7}%{isFutures ? ' ГО' : ''}{useTrailingStop ? ' (Трейлинг)' : ''}</strong>
              {useBreakeven && (
                <> • Breakeven: <strong className="text-emerald-600 dark:text-emerald-400 font-mono">+{breakevenPercent}%{isFutures ? ' ГО' : ''}</strong></>
              )}
            </span>
          </div>
          <div className="flex items-center justify-between text-[11px] text-gray-400 dark:text-slate-400 pt-0.5">
            <span>Стратегии: <strong className="text-gray-700 dark:text-slate-300">{formatStrategyList(config.strategies)}</strong></span>
            {dailyLossLimit > 0 ? (
              <span className="text-rose-600 dark:text-rose-400 font-medium">Лимит дня: -{dailyLossLimit} ₽</span>
            ) : <span>Лимит дня: Без лимита</span>}
          </div>
          {dailyLossExceeded && (
            <div className="flex items-center gap-1.5 p-2 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 text-rose-700 text-[11px] font-medium mt-1">
              <ShieldAlert className="w-4 h-4 shrink-0 text-rose-600" />
              <span>Дневной лимит исчерпан (-{Math.abs(dailyRealizedPl).toFixed(0)} ₽).</span>
            </div>
          )}
        </div>

        {/* 4. PERFORMANCE & TRADES (CLASSIC FOOTER BAR) */}
        <div className="flex items-center justify-between pt-2.5 border-t border-gray-100 dark:border-slate-800 text-xs">
          <div>
            <span className="text-gray-400 dark:text-slate-400 block text-[10px]">Реализованный P&L:</span>
            <div className="flex items-center gap-1.5">
              <span className={`font-bold font-mono text-sm ${totalPnlRub >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                {totalPnlRub >= 0 ? '+' : ''}{totalPnlRub.toFixed(2)} ₽
              </span>
              {onShare && (
                <button
                  type="button"
                  onClick={() => onShare(config, state, processInfo)}
                  className="p-1 rounded-md text-gray-400 hover:text-emerald-600 dark:hover:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/60 transition-all cursor-pointer active:scale-90"
                  title="Поделиться результатом"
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
  // 2. MODERN NEXT-GEN TEMPLATE
  // ==========================================
  return (
    <div className="p-4 sm:p-5 space-y-3">
      
      {/* 1. SIGNAL READINESS & INTERACTIVE ENGINEERING DRAWER */}
      <div className={`rounded-2xl ${radarBoxClass} p-3 space-y-2.5`}>
        
        {/* Readiness Header */}
        <div className="flex items-center justify-between">
          <div className={`flex items-center gap-1.5 text-xs font-bold ${radarTitleClass}`}>
            <Zap className={`w-3.5 h-3.5 ${radarIconClass} fill-current`} />
            <span>Радар сигналов ({multikState.timeframe || config.timeframe || 'M5'})</span>
          </div>
          <div className="flex items-center gap-1 flex-wrap justify-end">
            {hasElliott && (
              <span className="text-[10px] px-2 py-0.5 rounded-full font-mono font-semibold uppercase bg-amber-100 dark:bg-amber-900/60 text-amber-800 dark:text-amber-300" title="Волны Эллиотта (Фибо-кластеры)">
                EW{ew?.current_wave ? ` W${ew.current_wave}` : ''}
              </span>
            )}
            {hasTema && (
              <span className="text-[10px] px-2 py-0.5 rounded-full font-mono tabular-nums font-semibold uppercase bg-fuchsia-100 dark:bg-fuchsia-900/60 text-fuchsia-700 dark:text-fuchsia-300" title={`TEMA(${temaPeriod}) L:${temaLongBars} / S:${temaShortBars}`}>
                TEMA {temaPeriod}
              </span>
            )}
            {useTrailingStop && (
              <span className="text-[10px] px-2 py-0.5 rounded-full font-mono font-semibold uppercase bg-amber-100 dark:bg-amber-900/60 text-amber-700 dark:text-amber-300" title="Трейлинг защитного стопа ADVERSE-EXIT за пиком цены">
                TRAIL
              </span>
            )}
            {useBreakeven && (
              <span className="text-[10px] px-2 py-0.5 rounded-full font-mono font-semibold uppercase bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300" title={`Защита накопленной прибыли (Breakeven): +${breakevenPercent}%${isFutures ? ' от ГО' : ''}`}>
                BE +{breakevenPercent}%{isFutures ? ' ГО' : ''}
              </span>
            )}
            {useBias && (
              <span className="text-[10px] px-2 py-0.5 rounded-full font-mono font-semibold uppercase bg-indigo-100 dark:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300" title="Вход по текущему тренду (Bias) для первой сделки">
                BIAS
              </span>
            )}
            <span className={`text-[10px] px-2 py-0.5 rounded-full font-mono font-semibold uppercase ${radarBadgeClass}`}>
              {config.signalCombineMode?.toUpperCase() || 'ANY'}
            </span>
          </div>
        </div>

        {/* 3 Live Indicator Status Chips */}
        {!hasLiveIndicatorData && !isServerProcessRunning ? (
          <div className={`py-2 px-3 rounded-xl bg-white/70 dark:bg-slate-900/60 border ${chipBorderClass} text-center`}>
            <span className="text-[11px] text-gray-500 dark:text-slate-400">
              Запустите робота для сбора данных и расчёта живых сигналов
            </span>
          </div>
        ) : (
          <div className="grid grid-cols-3 gap-1.5 text-[11px]">
            {/* MA Status */}
            <div className={`p-2 rounded-xl bg-white/80 dark:bg-slate-900/80 border ${chipBorderClass} flex flex-col justify-between`}>
              <span className="text-[9px] font-semibold text-gray-400 dark:text-slate-400 uppercase tracking-wider block">MA Спред</span>
              <div className="my-0.5 font-bold font-mono text-xs">
                {maSpread !== null ? (
                  <span className={maSpread > 0 ? 'text-emerald-600 dark:text-emerald-400' : maSpread < 0 ? 'text-rose-600 dark:text-rose-400' : 'text-gray-700 dark:text-slate-300'}>
                    {maSpread > 0 ? `+${formatIndicatorValue(maSpread, price)} ${quoteUnit}` : `${formatIndicatorValue(maSpread, price)} ${quoteUnit}`}
                  </span>
                ) : <span className="text-gray-400">—</span>}
              </div>
              <span className="text-[9px] text-gray-500 dark:text-slate-400 truncate">
                {maSpread !== null ? (maSpread > 0 ? '🟢 Бычий' : maSpread < 0 ? '🔴 Медвежий' : '⚪ Нейтрально') : 'ожидание'}
              </span>
            </div>

            {/* MACD Status */}
            <div className={`p-2 rounded-xl bg-white/80 dark:bg-slate-900/80 border ${chipBorderClass} flex flex-col justify-between`}>
              <span className="text-[9px] font-semibold text-gray-400 dark:text-slate-400 uppercase tracking-wider block">MACD Импульс</span>
              <div className="my-0.5 font-bold font-mono text-xs">
                {histogram !== null ? (
                  <span className={histogram > 0 ? 'text-emerald-600 dark:text-emerald-400' : histogram < 0 ? 'text-rose-600 dark:text-rose-400' : 'text-gray-700 dark:text-slate-300'}>
                    {histogram > 0 ? `+${formatIndicatorValue(histogram, price)}` : formatIndicatorValue(histogram, price)}
                  </span>
                ) : <span className="text-gray-400">—</span>}
              </div>
              <span className="text-[9px] text-gray-500 dark:text-slate-400 truncate">
                {histogram !== null ? (histogram > 0 ? '🟢 Рост' : histogram < 0 ? '🔴 Спад' : '⚪ Нейтрально') : 'ожидание'}
              </span>
            </div>

            {/* RSI Status */}
            <div className={`p-2 rounded-xl bg-white/80 dark:bg-slate-900/80 border ${chipBorderClass} flex flex-col justify-between`}>
              <span className="text-[9px] font-semibold text-gray-400 dark:text-slate-400 uppercase tracking-wider block">RSI Осциллятор</span>
              <div className="my-0.5 font-bold font-mono text-xs">
                {rsiValue !== null ? (
                  <span className={
                    rsiValue >= (config.rsiOverbought || 70) ? 'text-rose-600 dark:text-rose-400' :
                    rsiValue <= (config.rsiOversold || 30) ? 'text-emerald-600 dark:text-emerald-400' :
                    rsiNeutralTextClass
                  }>
                    {rsiValue.toFixed(1)}
                  </span>
                ) : <span className="text-gray-400">—</span>}
              </div>
              <span className="text-[9px] text-gray-500 dark:text-slate-400 truncate">
                {rsiValue !== null ? (
                  rsiValue >= (config.rsiOverbought || 70) ? '🔴 Перекуплен' :
                  rsiValue <= (config.rsiOversold || 30) ? '🟢 Перепродан' :
                  isFutures ? '🔵 В норме' : '🟣 В норме'
                ) : 'ожидание'}
              </span>
            </div>
          </div>
        )}

        {(hasLiveIndicatorData || isServerProcessRunning) && renderElliottCompactStrip()}
        {(hasLiveIndicatorData || isServerProcessRunning) && renderTemaCompactStrip()}

        {/* ACCORDION TOGGLE BUTTON */}
        <button
          type="button"
          onClick={() => setIsDetailsExpanded(!isDetailsExpanded)}
          className={`w-full flex items-center justify-between px-3 py-2 rounded-xl ${accordionBtnClass} text-[11px] font-semibold transition-colors cursor-pointer`}
        >
          <span className="flex items-center gap-1.5">
            <SlidersHorizontal className={`w-3.5 h-3.5 ${radarIconClass}`} />
            <span>Инженерный пульт индикаторов</span>
          </span>
          <span className={`flex items-center gap-1 text-[10px] ${rsiNeutralTextClass} font-medium`}>
            <span>{isDetailsExpanded ? 'Скрыть параметры' : 'Раскрыть подробности'}</span>
            <ChevronDown className={`w-3.5 h-3.5 transition-transform duration-200 ${isDetailsExpanded ? 'rotate-180' : ''}`} />
          </span>
        </button>

        {/* EXPANDED TECHNICAL DRAWER */}
        {isDetailsExpanded && (
          <div className="space-y-2 pt-1 animate-in fade-in slide-in-from-top-1 duration-150 text-xs">
            {hasMa && (
              <div className={`p-2.5 rounded-xl bg-white/90 dark:bg-slate-900/90 border ${drawerCardBorderClass} space-y-1.5`}>
                <div className="text-[10px] font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wider">
                  Скользящие средние (Fast / Slow MA)
                </div>
                <div className="grid grid-cols-3 gap-2 text-center">
                  <div className="p-1.5 rounded-lg bg-gray-50 dark:bg-slate-800/60">
                    <span className="text-[9px] text-gray-400 dark:text-slate-400 block">Fast ({multikState.fast_period || config.fastPeriod || 9})</span>
                    <span className="font-mono font-bold text-gray-800 dark:text-slate-200 text-xs">
                      {fastMa !== null ? formatMoexPrice(fastMa, scale) : '—'}
                    </span>
                  </div>
                  <div className="p-1.5 rounded-lg bg-gray-50 dark:bg-slate-800/60">
                    <span className="text-[9px] text-gray-400 dark:text-slate-400 block">Slow ({multikState.slow_period || config.slowPeriod || 21})</span>
                    <span className="font-mono font-bold text-gray-800 dark:text-slate-200 text-xs">
                      {slowMa !== null ? formatMoexPrice(slowMa, scale) : '—'}
                    </span>
                  </div>
                  <div className="p-1.5 rounded-lg bg-gray-50 dark:bg-slate-800/60">
                    <span className="text-[9px] text-gray-400 dark:text-slate-400 block">Разница (Δ)</span>
                    <span className={`font-mono font-bold text-xs ${maSpread !== null && maSpread > 0 ? 'text-emerald-600' : maSpread !== null && maSpread < 0 ? 'text-rose-600' : 'text-gray-700'}`}>
                      {maSpread !== null ? `${maSpread > 0 ? '+' : ''}${formatIndicatorValue(maSpread, price)}` : '—'}
                    </span>
                  </div>
                </div>
              </div>
            )}

            {hasMacd && (
              <div className={`p-2.5 rounded-xl bg-white/90 dark:bg-slate-900/90 border ${drawerCardBorderClass} space-y-1.5`}>
                <div className="flex items-center justify-between text-[10px] font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wider">
                  <span>MACD ({multikState.macd_fast || config.macdFast || 12}, {multikState.macd_slow || config.macdSlow || 26}, {multikState.macd_signal || config.macdSignal || 9})</span>
                </div>
                <div className="grid grid-cols-3 gap-1.5 text-center">
                  <div className="bg-blue-50/80 dark:bg-blue-950/40 p-1 rounded-lg border border-blue-200/60 dark:border-blue-900/40">
                    <span className="text-[9px] text-blue-600 dark:text-blue-400 block font-medium">MACD</span>
                    <span className="font-mono font-bold text-xs text-blue-700 dark:text-blue-300">
                      {macdLine !== null ? formatIndicatorValue(macdLine, price) : '—'}
                    </span>
                  </div>
                  <div className="bg-amber-50/80 dark:bg-amber-950/40 p-1 rounded-lg border border-amber-200/60 dark:border-amber-900/40">
                    <span className="text-[9px] text-amber-600 dark:text-amber-400 block font-medium">Signal</span>
                    <span className="font-mono font-bold text-xs text-amber-700 dark:text-amber-300">
                      {signalLine !== null ? formatIndicatorValue(signalLine, price) : '—'}
                    </span>
                  </div>
                  <div className="p-1 rounded-lg bg-gray-50 dark:bg-slate-800/40 border border-gray-200/60 dark:border-slate-700">
                    <span className="text-[9px] block font-medium text-gray-500 dark:text-slate-400">Hist (Δ)</span>
                    <span className="font-mono font-bold text-xs">
                      {histogram !== null ? `${histogram > 0 ? '+' : ''}${formatIndicatorValue(histogram, price)}` : '—'}
                    </span>
                  </div>
                </div>
              </div>
            )}

            {hasRsi && (
              <div className={`p-2.5 rounded-xl bg-white/90 dark:bg-slate-900/90 border ${drawerCardBorderClass} flex items-center justify-between`}>
                <div>
                  <div className="text-[10px] font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wider">
                    Индекс RSI ({config.rsiPeriod || 14})
                  </div>
                  <div className="text-[10px] text-gray-400 dark:text-slate-500 mt-0.5">
                    Уровни: ≤{config.rsiOversold || 30} • ≥{config.rsiOverbought || 70}
                  </div>
                </div>
                <span className={`font-mono font-bold text-sm ${rsiNeutralTextClass}`}>
                  {rsiValue !== null ? rsiValue.toFixed(2) : 'Расчет...'}
                </span>
              </div>
            )}

            {renderElliottDetailsBlock()}
            {renderTemaDetailsBlock()}

            {config.signalCombineMode === 'weighted' && config.strategyWeights && Object.keys(config.strategyWeights).length > 0 && (
              <div className={`p-2 rounded-xl bg-white/80 dark:bg-slate-900/80 border ${drawerCardBorderClass} text-[10px] text-gray-600 dark:text-slate-300 flex items-center justify-between`}>
                <span>Веса сигналов:</span>
                <span className="font-mono font-semibold">
                  {Object.entries(config.strategyWeights).map(([k, v]) => `${k.replace('ma_', '')}: ${v}`).join(' | ')}
                </span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* FORTS SPECS & SAFETY BANNERS */}
      {renderFortsStripAndAlerts()}

      {/* 2. ACTIVE POSITION & DAILY STATUS (IF ACTIVE) */}
      {(activeInvested > 0 || dailyRealizedPl !== 0) && (
        <div className="flex items-center justify-between text-[11px] text-gray-500 dark:text-slate-400 pt-0.5">
          <div className="flex items-center gap-1.5 flex-wrap">
            {activeInvested > 0 && (
              <span className={`px-2 py-0.5 rounded-lg font-mono border ${
                isFutures
                  ? 'bg-cyan-50 dark:bg-cyan-950/40 text-cyan-700 dark:text-cyan-300 border-cyan-200/60 dark:border-cyan-900/40'
                  : 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border-indigo-200/60 dark:border-indigo-900/40'
              }`}>
                {isFutures ? 'ГО в сделке:' : 'В сделке:'} {activeInvested.toFixed(0)} ₽
              </span>
            )}
          </div>

          {dailyRealizedPl !== 0 && (
            <span className="text-[10px] text-gray-400 font-mono shrink-0 ml-auto">
              Сегодня: <strong className={dailyRealizedPl >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}>
                {dailyRealizedPl >= 0 ? '+' : ''}{dailyRealizedPl.toFixed(1)} ₽
              </strong>
            </span>
          )}
        </div>
      )}

      {dailyLossExceeded && (
        <div className="flex items-center gap-1.5 p-2 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 text-rose-700 text-[11px] font-medium">
          <ShieldAlert className="w-4 h-4 shrink-0 text-rose-600" />
          <span>Дневной лимит исчерпан (-{Math.abs(dailyRealizedPl).toFixed(0)} ₽). Входы заблокированы до 03:45 UTC.</span>
        </div>
      )}

    </div>
  );
};
