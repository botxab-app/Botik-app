import React, { useState, useEffect } from 'react';
import { 
  X, 
  BookmarkPlus, 
  Sliders, 
  ShieldCheck, 
  Scale, 
  Zap, 
  Target, 
  Check, 
  Bot,
  AlertCircle,
  Store,
  Sparkles,
  Lock,
  FlaskConical,
  Loader2
} from 'lucide-react';
import { BotConfig, BotState, PresetConfig, VerifiedBacktestSummary } from '../../types/bot';
import { SavedBacktestMeta } from '../../types/backtest';
import { User } from '../../types/auth';
import { botApiService, BotProcessStatus } from '../../services/botApiService';

interface SavePresetModalProps {
  isOpen: boolean;
  onClose: () => void;
  botConfig: BotConfig | null;
  availableBots?: BotConfig[];
  botStates?: Record<string, BotState>;
  processStatuses?: Record<string, BotProcessStatus>;
  currentUser?: User | null;
  onSavePreset: (
    preset: PresetConfig,
    publishToMarketplace?: boolean,
    priceBonus?: number,
    liveMetrics?: { pnlPct?: number; tradesCount?: number; cyclesCompleted?: number }
  ) => void;
}

const BADGE_PRESETS = [
  'Мой сетап',
  'Проверенный',
  'Консервативный',
  'Для волатильности',
  'Скальпинг',
  'Сбалансированный'
];

const PRICE_PRESETS = [0, 15, 25, 50, 100];

const ICONS = [
  { id: 'UserAvatar', label: 'Аватар пользователя', Icon: Sliders, isAvatar: true },
  { id: 'ShieldCheck', label: 'Защита', Icon: ShieldCheck, isAvatar: false },
  { id: 'Scale', label: 'Баланс', Icon: Scale, isAvatar: false },
  { id: 'Zap', label: 'Скорость', Icon: Zap, isAvatar: false },
  { id: 'Target', label: 'Цель', Icon: Target, isAvatar: false }
];

const formatStrategyNames = (strategies?: string[]) => {
  if (!strategies || strategies.length === 0) return 'MA Cross';
  return strategies.map((s) => {
    if (s === 'ma_cross') return 'MA Cross';
    if (s.startsWith('ma_divergence')) return 'MA Расхождение';
    if (s === 'macd') return 'MACD';
    if (s === 'macd_hist') return 'MACD Hist';
    if (s === 'rsi') return 'RSI';
    if (s === 'elliott_wave' || s === 'elliott') return 'Волны Эллиотта';
    if (s === 'tema') return 'TEMA';
    return s;
  }).join(' + ');
};

export const SavePresetModal: React.FC<SavePresetModalProps> = ({
  isOpen,
  onClose,
  botConfig,
  availableBots = [],
  botStates = {},
  processStatuses = {},
  currentUser,
  onSavePreset
}) => {
  const [selectedBotId, setSelectedBotId] = useState<string>('');
  const [name, setName] = useState('');
  const [badge, setBadge] = useState('Мой сетап');
  const [description, setDescription] = useState('');
  const [selectedIcon, setSelectedIcon] = useState('UserAvatar');
  const [riskLevel, setRiskLevel] = useState<'low' | 'medium' | 'high'>('medium');
  const [customTag, setCustomTag] = useState('');
  const [publishToMarketplace, setPublishToMarketplace] = useState<boolean>(false);
  const [priceBonus, setPriceBonus] = useState<number>(25);
  const [savedBacktests, setSavedBacktests] = useState<SavedBacktestMeta[]>([]);
  const [loadingBacktests, setLoadingBacktests] = useState<boolean>(false);
  const [selectedBacktestId, setSelectedBacktestId] = useState<string>('');

  // Determine which bot is currently active
  const effectiveBot = 
    (botConfig) || 
    (availableBots.find(b => b.id === selectedBotId)) || 
    (availableBots.length > 0 ? availableBots[0] : null);

  const isMultik = effectiveBot?.botType === 'multik';
  const isFutures = effectiveBot?.botType === 'futures';
  const isTrendBot = isMultik || isFutures;
  const currentBotState = effectiveBot ? botStates[effectiveBot.id] : undefined;
  const currentProcState = effectiveBot ? processStatuses[effectiveBot.id]?.state : undefined;

  const realizedProfitRub = currentProcState?.total_realized_profit ?? currentBotState?.totalPnlRub ?? 0;
  const currentInvestedRub = currentProcState?.current_invested ?? currentBotState?.currentInvested ?? 0;
  const effectiveCapitalRub = currentProcState?.effective_capital ?? currentBotState?.lastTradeCapital ?? 0;
  const procTotalPnlPct = currentProcState?.total_pnl_pct;

  const effectiveBaseCapital =
    effectiveBot && effectiveBot.E > 0
      ? effectiveBot.E
      : effectiveCapitalRub > 0
        ? effectiveCapitalRub
        : currentInvestedRub > 0
          ? currentInvestedRub
          : 0;

  const computedPnlFromRub =
    !isTrendBot && effectiveBot && effectiveBot.E > 0 && realizedProfitRub !== 0
      ? Number(((realizedProfitRub / effectiveBot.E) * 100).toFixed(2))
      : typeof procTotalPnlPct === 'number' && procTotalPnlPct !== 0
        ? Number(procTotalPnlPct.toFixed(2))
        : effectiveBaseCapital > 0 && realizedProfitRub !== 0
          ? Number(((realizedProfitRub / effectiveBaseCapital) * 100).toFixed(2))
          : undefined;

  const livePnlPct =
    computedPnlFromRub ??
    (typeof procTotalPnlPct === 'number'
      ? Number(procTotalPnlPct.toFixed(2))
      : typeof currentBotState?.totalPnlPct === 'number'
        ? Number(currentBotState.totalPnlPct.toFixed(2))
        : 0);

  const liveTradesCount =
    typeof currentProcState?.multik_state?.trades_count === 'number'
      ? Math.max(0, Math.floor(currentProcState.multik_state.trades_count))
      : typeof (currentProcState as any)?.trades_count === 'number'
        ? Math.max(0, Math.floor((currentProcState as any).trades_count))
        : typeof currentProcState?.cycles_completed === 'number'
          ? Math.max(0, Math.floor(currentProcState.cycles_completed))
          : typeof currentBotState?.tradesCount === 'number' && currentBotState.tradesCount > 0
            ? Math.max(0, Math.floor(currentBotState.tradesCount))
            : typeof currentBotState?.cyclesCompleted === 'number'
              ? Math.max(0, Math.floor(currentBotState.cyclesCompleted))
              : 0;

  const liveCyclesCompleted =
    typeof currentProcState?.cycles_completed === 'number'
      ? Math.max(0, Math.floor(currentProcState.cycles_completed))
      : typeof currentBotState?.cyclesCompleted === 'number'
        ? Math.max(0, Math.floor(currentBotState.cyclesCompleted))
        : 0;

  const hasCompletedActivity = isTrendBot
    ? liveTradesCount >= 1
    : liveCyclesCompleted >= 1 || liveTradesCount >= 1;

  const canPublishToMarketplace = hasCompletedActivity;

  useEffect(() => {
    if (botConfig) {
      setSelectedBotId(botConfig.id);
    } else if (availableBots.length > 0 && !selectedBotId) {
      setSelectedBotId(availableBots[0].id);
    }
  }, [botConfig, availableBots]);

  useEffect(() => {
    if (!canPublishToMarketplace && publishToMarketplace) {
      setPublishToMarketplace(false);
    }
  }, [canPublishToMarketplace, publishToMarketplace]);

  useEffect(() => {
    if (isOpen && effectiveBot) {
      const isBotTrend = effectiveBot.botType === 'multik' || effectiveBot.botType === 'futures';
      setName(`${effectiveBot.name}`);
      setDescription('');
      setSelectedBacktestId('');
      
      if (isBotTrend) {
        setBadge(effectiveBot.botType === 'futures' ? 'Проверенный' : 'Скальпинг');
        setSelectedIcon('UserAvatar');
        if (effectiveBot.timeframe === 'M1' || (effectiveBot.strategies?.length || 0) >= 3) {
          setRiskLevel('high');
        } else if (effectiveBot.timeframe === 'H1' || effectiveBot.timeframe === 'D') {
          setRiskLevel('low');
        } else {
          setRiskLevel('medium');
        }
      } else {
        setBadge('Мой сетап');
        setSelectedIcon('UserAvatar');
        if (effectiveBot.P >= 2.5) {
          setRiskLevel('low');
        } else if (effectiveBot.P <= 1.0) {
          setRiskLevel('high');
        } else {
          setRiskLevel('medium');
        }
      }
    }
  }, [isOpen, effectiveBot?.id, effectiveBot?.botType]);

  useEffect(() => {
    if (!isOpen || !currentUser?.id) {
      setSavedBacktests([]);
      return;
    }
    let cancelled = false;
    setLoadingBacktests(true);
    botApiService.getSavedBacktests().then((res) => {
      if (cancelled) return;
      setLoadingBacktests(false);
      if (res.success && Array.isArray(res.data)) {
        setSavedBacktests(res.data);
      } else {
        setSavedBacktests([]);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen, currentUser?.id]);

  if (!isOpen) return null;

  const sortedBacktests = [...savedBacktests].sort((a, b) => {
    const aScore =
      (effectiveBot?.ticker && a.ticker === effectiveBot.ticker ? 2 : 0) +
      ((effectiveBot?.botType || 'antigeil') === a.strategy ? 1 : 0);
    const bScore =
      (effectiveBot?.ticker && b.ticker === effectiveBot.ticker ? 2 : 0) +
      ((effectiveBot?.botType || 'antigeil') === b.strategy ? 1 : 0);
    if (bScore !== aScore) return bScore - aScore;
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });

  const selectedBacktest = savedBacktests.find((b) => b.id === selectedBacktestId) || null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!effectiveBot) return;

    const isBotMultik = effectiveBot.botType === 'multik';
    const isBotFutures = effectiveBot.botType === 'futures';
    const isBotTrend = isBotMultik || isBotFutures;
    const trimmedName = name.trim() || `Шаблон ${effectiveBot.ticker}`;
    const trimmedBadge = badge.trim() || (isBotFutures ? 'Futures Сетап' : isBotMultik ? 'Multik Сетап' : 'Мой сетап');

    const tags = [effectiveBot.ticker, isBotFutures ? 'FUTURES' : isBotMultik ? 'MULTIK' : 'ANTIGEIL', 'Мой шаблон'];
    if (trimmedBadge && !tags.includes(trimmedBadge)) {
      tags.push(trimmedBadge);
    }
    if (customTag.trim()) {
      tags.push(customTag.trim());
    }

    const stratStr = formatStrategyNames(effectiveBot.strategies);
    const explanationText = isBotFutures
      ? `Пользовательский шаблон срочного рынка FORTS (${effectiveBot.classCode || 'SPBFUT'}) для контракта ${effectiveBot.ticker}. Режим: ${effectiveBot.tradeMode?.toUpperCase() || 'BOTH'}, таймфрейм: ${effectiveBot.timeframe || 'M5'}, стратегии: ${stratStr}, лимит ГО: ${effectiveBot.maxPositionPercent || 50}%, защитный стоп: ${effectiveBot.adverseExitPercent ?? 0.7}% от ГО.`
      : isBotMultik
        ? `Пользовательский шаблон мультистратегии Multik, сформированный на базе конфигурации ${effectiveBot.name} (${effectiveBot.ticker}). Режим: ${effectiveBot.tradeMode?.toUpperCase() || 'BOTH'}, таймфрейм: ${effectiveBot.timeframe || 'M5'}, активные стратегии: ${stratStr}, объединение сигналов: ${effectiveBot.signalCombineMode || 'any'}, защитный стоп: ${effectiveBot.adverseExitPercent ?? 0.7}%.`
        : `Пользовательский шаблон стратегии, сформированный на базе конфигурации ${effectiveBot.name} (${effectiveBot.ticker}). Шаг усреднения: -${effectiveBot.P}%, множитель: ${effectiveBot.C}x, тейк-профит: +${effectiveBot.Z}%, тип заявок: ${effectiveBot.orderType === 'limit' ? 'Лимитные' : 'Рыночные'}.`;

    const effectivePublish = canPublishToMarketplace && publishToMarketplace;
    const attachedSummary: VerifiedBacktestSummary | undefined = selectedBacktest
      ? {
          backtestId: selectedBacktest.id,
          title: selectedBacktest.title,
          ticker: selectedBacktest.ticker,
          strategy: selectedBacktest.strategy,
          timeframe: selectedBacktest.timeframe,
          mode: selectedBacktest.mode,
          startDate: selectedBacktest.startDate,
          endDate: selectedBacktest.endDate,
          netProfitPct: Number(selectedBacktest.summary?.net_profit_pct ?? 0),
          maxDrawdownPct: Number(selectedBacktest.summary?.max_drawdown_pct ?? 0),
          winRatePct: Number(selectedBacktest.summary?.win_rate_pct ?? 0),
          totalTrades: Number(selectedBacktest.summary?.total_trades ?? 0),
          cyclesCompleted:
            typeof selectedBacktest.summary?.cycles_completed === 'number'
              ? selectedBacktest.summary.cycles_completed
              : undefined,
        }
      : undefined;

    const newPreset: PresetConfig = {
      id: `custom-${Date.now()}`,
      name: trimmedName,
      badge: trimmedBadge,
      description: description.trim(),
      icon: selectedIcon,
      authorId: currentUser?.id,
      authorName: currentUser?.name,
      authorAvatar: currentUser?.avatar,
      explanation: explanationText,
      recommendedWallet: effectiveBot.E,
      C: effectiveBot.C,
      P: effectiveBot.P,
      Z: effectiveBot.Z,
      orderType: effectiveBot.orderType,
      riskLevel,
      tags,
      isCustom: true,
      ticker: effectiveBot.ticker,
      sourceBotId: effectiveBot.id,
      botType: effectiveBot.botType || 'antigeil',
      ...(!isBotTrend ? { tradeMode: 'long' as const, riskMode: effectiveBot.riskMode === 'high' ? 'high' : 'low' } : {}),
      createdAt: new Date().toISOString(),
      isMarketplace: effectivePublish,
      priceBonus: effectivePublish ? priceBonus : 0,
      pnlPct: livePnlPct,
      tradesCount: liveTradesCount,
      cyclesCompleted: liveCyclesCompleted,
      ...(selectedBacktest
        ? {
            verifiedBacktestId: selectedBacktest.id,
            verifiedBacktestSummary: attachedSummary,
          }
        : {}),
      ...(isBotTrend ? {
        tradeMode: effectiveBot.tradeMode || 'both',
        timeframe: effectiveBot.timeframe || 'M5',
        maxPositionPercent: effectiveBot.maxPositionPercent || 50,
        dailyLossLimit: effectiveBot.dailyLossLimit,
        adverseExitPercent: effectiveBot.adverseExitPercent,
        useTrailingStop: effectiveBot.useTrailingStop,
        useBreakeven: effectiveBot.useBreakeven,
        breakevenPercent: effectiveBot.breakevenPercent,
        strategies: effectiveBot.strategies,
        signalCombineMode: effectiveBot.signalCombineMode,
        strategyWeights: effectiveBot.strategyWeights,
        useMa: effectiveBot.useMa,
        fastPeriod: effectiveBot.fastPeriod,
        slowPeriod: effectiveBot.slowPeriod,
        maStrategy: effectiveBot.maStrategy,
        divergencePercent: effectiveBot.divergencePercent,
        divergenceEntryDistance: effectiveBot.divergenceEntryDistance,
        maHysteresis: effectiveBot.maHysteresis ?? 0,
        useMacd: effectiveBot.useMacd,
        macdFast: effectiveBot.macdFast,
        macdSlow: effectiveBot.macdSlow,
        macdSignal: effectiveBot.macdSignal,
        macdHysteresis: effectiveBot.macdHysteresis ?? 0,
        useMacdHist: effectiveBot.useMacdHist,
        histBarsThreshold: effectiveBot.histBarsThreshold,
        useRsi: effectiveBot.useRsi,
        rsiPeriod: effectiveBot.rsiPeriod,
        rsiOverbought: effectiveBot.rsiOverbought,
        rsiOversold: effectiveBot.rsiOversold,
        useBias: effectiveBot.useBias,
        useElliott: Boolean(
          effectiveBot.useElliott || effectiveBot.strategies?.some((s) => String(s).toLowerCase().includes('elliott'))
        ),
        elliottZigzagPct: effectiveBot.elliottZigzagPct,
        elliottPivotBars: effectiveBot.elliottPivotBars,
        elliottClusterTolerancePct: effectiveBot.elliottClusterTolerancePct,
        elliottRequireConfirmation: effectiveBot.elliottRequireConfirmation,
        useTema: Boolean(
          effectiveBot.useTema || effectiveBot.strategies?.some((s) => String(s).toLowerCase() === 'tema')
        ),
        temaPeriod: effectiveBot.temaPeriod,
        temaLongBars: effectiveBot.temaLongBars,
        temaShortBars: effectiveBot.temaShortBars,
        temaFlatExitBars: effectiveBot.temaFlatExitBars,
      } : {}),
      ...(isBotFutures ? {
        classCode: effectiveBot.classCode || 'SPBFUT',
        maxContracts: effectiveBot.maxContracts,
        closeBeforeExpirationDays: effectiveBot.closeBeforeExpirationDays,
        autoCloseOnExpiration: effectiveBot.autoCloseOnExpiration ?? true,
        avoidClearingMinutes: effectiveBot.avoidClearingMinutes,
        allowMinOneContract: effectiveBot.allowMinOneContract ?? false,
        fallbackStepPrice: effectiveBot.fallbackStepPrice,
        fallbackInitialMargin: effectiveBot.fallbackInitialMargin,
        stepPrice: effectiveBot.stepPrice,
        initialMargin: effectiveBot.initialMargin,
        expirationDate: effectiveBot.expirationDate,
        basicAsset: effectiveBot.basicAsset,
      } : {})
    };

    onSavePreset(newPreset, effectivePublish, priceBonus, {
      pnlPct: livePnlPct,
      tradesCount: liveTradesCount,
      cyclesCompleted: liveCyclesCompleted
    });
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs animate-in fade-in duration-150">
      <div 
        className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-2xl shadow-xl max-w-lg w-full overflow-hidden flex flex-col max-h-[92vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* HEADER */}
        <div className="p-5 border-b border-gray-100 dark:border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className={`w-10 h-10 rounded-xl flex items-center justify-center border ${
              isFutures
                ? 'bg-cyan-50 dark:bg-cyan-950/70 text-cyan-600 dark:text-cyan-400 border-cyan-100 dark:border-transparent'
                : isMultik 
                  ? 'bg-purple-50 dark:bg-purple-950/70 text-purple-600 dark:text-purple-400 border-purple-100 dark:border-transparent' 
                  : 'bg-indigo-50 dark:bg-indigo-950/70 text-indigo-600 dark:text-indigo-400 border-indigo-100 dark:border-transparent'
            }`}>
              <BookmarkPlus className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-gray-900 dark:text-white">Сохранить шаблон / Маркетплейс</h2>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                Сохраните сетап {isFutures ? 'Futures (FORTS)' : isMultik ? 'Multik' : 'Antigeil'} для себя или выставьте на продажу за бонусы
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* CONTENT FORM */}
        {!effectiveBot ? (
          <div className="p-8 text-center space-y-3">
            <AlertCircle className="w-10 h-10 text-amber-500 mx-auto" />
            <p className="text-sm text-gray-700 dark:text-slate-300">
              Нет доступных роботов для создания шаблона. Сначала создайте робота в системе.
            </p>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 bg-gray-100 dark:bg-slate-800 text-gray-800 dark:text-slate-200 rounded-xl text-xs font-semibold"
            >
              Закрыть
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="p-5 space-y-4 overflow-y-auto flex-1 text-xs">
            
            {/* SOURCE BOT SELECTOR (IF MULTIPLE BOTS EXIST AND NOT PRE-LOCKED) */}
            {!botConfig && availableBots.length > 1 && (
              <div className="space-y-1.5">
                <label className="font-semibold text-gray-700 dark:text-slate-300 flex items-center gap-1.5">
                  <Bot className="w-3.5 h-3.5 text-indigo-500" />
                  <span>Исходный робот:</span>
                </label>
                <select
                  value={selectedBotId}
                  onChange={(e) => setSelectedBotId(e.target.value)}
                  className="w-full px-3 py-2 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white font-medium focus:ring-2 focus:ring-indigo-500 outline-hidden"
                >
                  {availableBots.map((b) => (
                    <option key={b.id} value={b.id}>
                      [{b.botType === 'futures' ? 'FUTURES' : b.botType === 'multik' ? 'MULTIK' : 'ANTIGEIL'}] {b.name} ({b.ticker}) — {(b.botType === 'multik' || b.botType === 'futures') ? `${b.timeframe || 'M5'} • ${b.tradeMode?.toUpperCase() || 'BOTH'}` : `P: -${b.P}%, Z: +${b.Z}%, C: ${b.C}x`}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* PREVIEW OF INHERITED PARAMETERS (POLYMORPHIC: FUTURES / MULTIK VS ANTIGEIL) */}
            {isTrendBot ? (
              <div className={`p-3.5 rounded-xl border space-y-2.5 ${
                isFutures
                  ? 'bg-cyan-50/70 dark:bg-cyan-950/40 border-cyan-100 dark:border-cyan-900/40'
                  : 'bg-purple-50/70 dark:bg-purple-950/40 border-purple-100 dark:border-purple-900/40'
              }`}>
                <div className={`flex items-center justify-between font-semibold ${isFutures ? 'text-cyan-900 dark:text-cyan-200' : 'text-purple-900 dark:text-purple-200'}`}>
                  <span className="flex items-center gap-1.5 min-w-0">
                    <span
                      className="w-2.5 h-2.5 rounded-full shrink-0"
                      style={{ backgroundColor: effectiveBot.color || (isFutures ? '#0891b2' : '#9333ea') }}
                    />
                    <span className="truncate">Базовая конфигурация: {effectiveBot.name} ({effectiveBot.ticker})</span>
                  </span>
                  <span className={`text-[11px] font-mono px-2 py-0.5 rounded font-bold uppercase shrink-0 ${
                    isFutures
                      ? 'bg-cyan-100 dark:bg-cyan-900/60 text-cyan-800 dark:text-cyan-300'
                      : 'bg-purple-100 dark:bg-purple-900/60 text-purple-800 dark:text-purple-300'
                  }`}>
                    {isFutures ? 'FUTURES FORTS' : 'MULTIK PRO'}
                  </span>
                </div>

                <div className="grid grid-cols-4 gap-2 text-center font-mono">
                  <div className={`p-1.5 bg-white dark:bg-slate-900 rounded-lg border ${isFutures ? 'border-cyan-100' : 'border-purple-100'} dark:border-slate-800`}>
                    <span className="text-[9px] text-gray-400 block font-sans">Режим</span>
                    <span className={`font-bold uppercase ${isFutures ? 'text-cyan-600 dark:text-cyan-400' : 'text-purple-600 dark:text-purple-400'}`}>{effectiveBot.tradeMode || 'BOTH'}</span>
                  </div>
                  <div className={`p-1.5 bg-white dark:bg-slate-900 rounded-lg border ${isFutures ? 'border-cyan-100' : 'border-purple-100'} dark:border-slate-800`}>
                    <span className="text-[9px] text-gray-400 block font-sans">Таймфрейм</span>
                    <span className="font-bold text-indigo-600 dark:text-indigo-400">{effectiveBot.timeframe || 'M5'}</span>
                  </div>
                  <div className={`p-1.5 bg-white dark:bg-slate-900 rounded-lg border ${isFutures ? 'border-cyan-100' : 'border-purple-100'} dark:border-slate-800`}>
                    <span className="text-[9px] text-gray-400 block font-sans">Защит. стоп</span>
                    <span className="font-bold text-rose-600 dark:text-rose-400">
                      {effectiveBot.adverseExitPercent ? `-${effectiveBot.adverseExitPercent}%${isFutures ? ' ГО' : ''}` : 'Выкл'}
                    </span>
                  </div>
                  <div className={`p-1.5 bg-white dark:bg-slate-900 rounded-lg border ${isFutures ? 'border-cyan-100' : 'border-purple-100'} dark:border-slate-800`}>
                    <span className="text-[9px] text-gray-400 block font-sans">{isFutures ? 'Лимит ГО' : 'Лимит'}</span>
                    <span className="font-bold text-emerald-600 dark:text-emerald-400">{effectiveBot.maxPositionPercent || 50}%</span>
                  </div>
                </div>
              </div>
            ) : (
              <div className="p-3.5 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/40 border border-indigo-100 dark:border-indigo-900/40 space-y-2">
                <div className="flex items-center justify-between text-indigo-900 dark:text-indigo-200 font-semibold">
                  <span className="flex items-center gap-1.5">
                    <span
                      className="w-2.5 h-2.5 rounded-full"
                      style={{ backgroundColor: effectiveBot.color || '#6366f1' }}
                    />
                    <span>Базовая конфигурация: {effectiveBot.name} ({effectiveBot.ticker})</span>
                  </span>
                  <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-indigo-100 dark:bg-indigo-900/60 text-indigo-800 dark:text-indigo-300 font-bold uppercase">
                    ANTIGEIL
                  </span>
                </div>

                <div className="grid grid-cols-4 gap-2 text-center font-mono">
                  <div className="p-1.5 bg-white dark:bg-slate-900 rounded-lg border border-indigo-100 dark:border-slate-800">
                    <span className="text-[9px] text-gray-400 block font-sans">Шаг P</span>
                    <span className="font-bold text-rose-600 dark:text-rose-400">-{effectiveBot.P}%</span>
                  </div>
                  <div className="p-1.5 bg-white dark:bg-slate-900 rounded-lg border border-indigo-100 dark:border-slate-800">
                    <span className="text-[9px] text-gray-400 block font-sans">Тейк Z</span>
                    <span className="font-bold text-emerald-600 dark:text-emerald-400">+{effectiveBot.Z}%</span>
                  </div>
                  <div className="p-1.5 bg-white dark:bg-slate-900 rounded-lg border border-indigo-100 dark:border-slate-800">
                    <span className="text-[9px] text-gray-400 block font-sans">Множ. C</span>
                    <span className="font-bold text-amber-600 dark:text-amber-400">{effectiveBot.C}x</span>
                  </div>
                  <div className="p-1.5 bg-white dark:bg-slate-900 rounded-lg border border-indigo-100 dark:border-slate-800">
                    <span className="text-[9px] text-gray-400 block font-sans">Бюджет E</span>
                    <span className="font-bold text-indigo-600 dark:text-indigo-400">{Math.round(effectiveBot.E / 1000)}k ₽</span>
                  </div>
                </div>
              </div>
            )}

            {/* MARKETPLACE PUBLISH TOGGLE */}
            <div className={`p-3.5 rounded-2xl border transition-all ${
              publishToMarketplace && canPublishToMarketplace
                ? 'bg-amber-50/70 dark:bg-amber-950/30 border-amber-300 dark:border-amber-800/70'
                : 'bg-gray-50 dark:bg-slate-800/60 border-gray-200 dark:border-slate-700/80'
            }`}>
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <div className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${
                    publishToMarketplace && canPublishToMarketplace
                      ? 'bg-amber-500 text-white shadow-xs'
                      : 'bg-gray-200 dark:bg-slate-700 text-gray-500 dark:text-slate-400'
                  }`}>
                    <Store className="w-4 h-4" />
                  </div>
                  <div>
                    <div className="font-bold text-gray-900 dark:text-white flex items-center gap-1.5 flex-wrap">
                      <span>Выставить на продажу в Маркетплейсе</span>
                      <span className="px-1.5 py-0.5 rounded text-[9px] font-bold uppercase bg-amber-500/20 text-amber-700 dark:text-amber-300">
                        За бонусы
                      </span>
                    </div>
                    <p className="text-[11px] text-gray-500 dark:text-slate-400">
                      Точные параметры стратегии будут скрыты от других участников до покупки
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={!canPublishToMarketplace}
                  onClick={() => canPublishToMarketplace && setPublishToMarketplace(!publishToMarketplace)}
                  title={
                    canPublishToMarketplace
                      ? 'Опубликовать на витрине Маркетплейса'
                      : 'Для публикации в Маркетплейсе робот должен совершить минимум 1 сделку/цикл'
                  }
                  className={`w-11 h-6 rounded-full transition-colors p-0.5 shrink-0 ${
                    !canPublishToMarketplace
                      ? 'bg-gray-200 dark:bg-slate-800 opacity-50 cursor-not-allowed'
                      : publishToMarketplace
                        ? 'bg-amber-500 cursor-pointer'
                        : 'bg-gray-300 dark:bg-slate-700 cursor-pointer'
                  }`}
                >
                  <div className={`w-5 h-5 rounded-full bg-white shadow-xs transform transition-transform ${
                    publishToMarketplace && canPublishToMarketplace ? 'translate-x-5' : 'translate-x-0'
                  }`} />
                </button>
              </div>

              {!canPublishToMarketplace && (
                <div className="mt-2.5 pt-2.5 border-t border-gray-200/80 dark:border-slate-700/80 flex items-start gap-2 text-[11px] text-amber-700 dark:text-amber-400/90">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-500" />
                  <div>
                    <span className="font-semibold">Публикация в Маркетплейсе пока недоступна: </span>
                    <span>
                      у робота сейчас <strong>0 завершенных {isTrendBot ? 'сделок' : 'циклов/сделок'}</strong>. Выставить сетап на витрину можно сразу после того, как робот совершит хотя бы 1 реальную {isTrendBot ? 'сделку' : 'сделку/цикл'} (как с положительным, так и с отрицательным P&amp;L). Для себя шаблон можно сохранить прямо сейчас.
                    </span>
                  </div>
                </div>
              )}

              {publishToMarketplace && canPublishToMarketplace && (
                <div className="mt-3 pt-3 border-t border-amber-200/70 dark:border-amber-900/50 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <label className="font-semibold text-amber-950 dark:text-amber-200 flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-amber-500" />
                      <span>Цена копирования (в бонусных баллах):</span>
                    </label>
                    <span className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400">
                      100% баллов идут вам на баланс
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    {PRICE_PRESETS.map((p) => (
                      <button
                        key={p}
                        type="button"
                        onClick={() => setPriceBonus(p)}
                        className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                          priceBonus === p
                            ? 'bg-amber-500 text-white shadow-xs'
                            : 'bg-white dark:bg-slate-900 text-gray-700 dark:text-slate-300 border border-amber-200 dark:border-slate-700 hover:border-amber-400'
                        }`}
                      >
                        {p === 0 ? 'Бесплатно' : p}
                      </button>
                    ))}
                    <div className="flex items-center gap-1 ml-auto">
                      <input
                        type="number"
                        min={0}
                        value={priceBonus}
                        onChange={(e) => setPriceBonus(Math.max(0, parseInt(e.target.value, 10) || 0))}
                        className="w-24 px-2.5 py-1.5 bg-white dark:bg-slate-900 border border-amber-300 dark:border-slate-700 rounded-xl text-center font-bold text-gray-900 dark:text-white outline-hidden"
                      />
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 text-[11px] text-amber-800 dark:text-amber-300/90 bg-amber-100/60 dark:bg-amber-950/50 px-2.5 py-1.5 rounded-lg">
                    <Lock className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                    <span>
                      На витрине участники увидят реальный результат ({livePnlPct >= 0 ? '+' : ''}{livePnlPct.toFixed(2)}%, {isTrendBot ? `${liveTradesCount} сделок` : `${liveCyclesCompleted} циклов`}), тикер {effectiveBot.ticker}, без раскрытия параметров стратегии.
                    </span>
                  </div>
                </div>
              )}
            </div>

            {/* OPTIONAL ATTACHED BACKTEST SELECTOR */}
            {currentUser?.id && (
              <div className="p-3.5 rounded-2xl border border-indigo-200/80 dark:border-indigo-900/50 bg-indigo-50/40 dark:bg-indigo-950/20 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="font-semibold text-gray-800 dark:text-slate-200 flex items-center gap-1.5">
                    <FlaskConical className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                    <span>Прикрепить бэктест из истории (опционально)</span>
                  </label>
                  {loadingBacktests && <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-500" />}
                </div>

                {savedBacktests.length === 0 && !loadingBacktests ? (
                  <p className="text-[11px] text-gray-500 dark:text-slate-400 leading-relaxed">
                    Сохранённых бэктестов пока нет. Проведите расчёт в окне «Бэктест» и сохраните результат — тогда его можно будет прикрепить к карточке шаблона.
                  </p>
                ) : (
                  <>
                    <select
                      value={selectedBacktestId}
                      onChange={(e) => setSelectedBacktestId(e.target.value)}
                      className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white text-xs font-medium focus:ring-2 focus:ring-indigo-500 outline-hidden"
                    >
                      <option value="">Не прикреплять бэктест</option>
                      {sortedBacktests.map((bt) => {
                        const pnl = Number(bt.summary?.net_profit_pct ?? 0);
                        const dd = Number(bt.summary?.max_drawdown_pct ?? 0);
                        return (
                          <option key={bt.id} value={bt.id}>
                            [{bt.ticker} · {bt.timeframe}] {bt.title} ({pnl >= 0 ? '+' : ''}{pnl.toFixed(2)}%, DD -{dd.toFixed(2)}%)
                          </option>
                        );
                      })}
                    </select>

                    {selectedBacktest && (
                      <div className="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-indigo-100 dark:border-slate-800 space-y-1.5 text-[11px]">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-gray-800 dark:text-slate-200 truncate">
                            {selectedBacktest.ticker} · {selectedBacktest.startDate} — {selectedBacktest.endDate}
                          </span>
                          <span
                            className={`font-mono font-bold ${
                              (selectedBacktest.summary?.net_profit_pct ?? 0) >= 0
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-rose-600 dark:text-rose-400'
                            }`}
                          >
                            {(selectedBacktest.summary?.net_profit_pct ?? 0) >= 0 ? '+' : ''}
                            {(selectedBacktest.summary?.net_profit_pct ?? 0).toFixed(2)}%
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-gray-500 dark:text-slate-400 font-mono">
                          <span>Просадка: -{(selectedBacktest.summary?.max_drawdown_pct ?? 0).toFixed(2)}%</span>
                          <span>WinRate: {(selectedBacktest.summary?.win_rate_pct ?? 0).toFixed(1)}%</span>
                          <span>Сделок: {selectedBacktest.summary?.total_trades ?? 0}</span>
                        </div>
                        <div className="text-[10px] text-indigo-700 dark:text-indigo-300/90 pt-0.5 flex items-center gap-1">
                          <Lock className="w-3 h-3 shrink-0" />
                          <span>
                            В Маркетплейсе покупатели смогут посмотреть графики и журнал сделок без раскрытия параметров стратегии.
                          </span>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {/* TEMPLATE NAME */}
            <div className="space-y-1.5">
              <label className="font-semibold text-gray-700 dark:text-slate-300">
                Название шаблона (на карточке) *
              </label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Например: Быстрый Скальпер"
                required
                className="w-full px-3 py-2 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white placeholder-gray-400 focus:ring-2 focus:ring-indigo-500 outline-hidden font-medium"
              />
            </div>

            {/* BADGE CHIPS */}
            <div className="space-y-1.5">
              <label className="font-semibold text-gray-700 dark:text-slate-300">
                Бейдж / Метка категории
              </label>
              <div className="flex flex-wrap gap-1.5 mb-1.5">
                {BADGE_PRESETS.map((bp) => (
                  <button
                    key={bp}
                    type="button"
                    onClick={() => setBadge(bp)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer ${
                      badge === bp
                        ? 'bg-indigo-600 text-white shadow-2xs'
                        : 'bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 hover:bg-gray-200 dark:hover:bg-slate-700'
                    }`}
                  >
                    {bp}
                  </button>
                ))}
              </div>
            </div>

            {/* RISK LEVEL & ICON */}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="font-semibold text-gray-700 dark:text-slate-300">
                  Уровень риска
                </label>
                <select
                  value={riskLevel}
                  onChange={(e) => setRiskLevel(e.target.value as any)}
                  className="w-full px-3 py-2 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white outline-hidden"
                >
                  <option value="low">Низкий (Консервативный)</option>
                  <option value="medium">Средний (Сбалансированный)</option>
                  <option value="high">Высокий (Агрессивный)</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="font-semibold text-gray-700 dark:text-slate-300">
                  Иконка карточки
                </label>
                <div className="flex gap-1.5">
                  {ICONS.map(({ id, label, Icon, isAvatar }) => (
                    <button
                      key={id}
                      type="button"
                      title={label}
                      onClick={() => setSelectedIcon(id)}
                      className={`flex-1 p-1.5 rounded-xl border flex items-center justify-center transition-colors cursor-pointer ${
                        selectedIcon === id
                          ? 'border-indigo-600 bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 ring-1 ring-indigo-500/40'
                          : 'border-gray-200 dark:border-slate-700 bg-gray-50 dark:bg-slate-800 text-gray-500 dark:text-slate-400 hover:border-gray-300'
                      }`}
                    >
                      {isAvatar ? (
                        <div className="w-5 h-5 rounded-full bg-gradient-to-tr from-cyan-500 to-blue-600 text-white font-bold text-[10px] flex items-center justify-center overflow-hidden shrink-0">
                          {currentUser?.avatar ? (
                            <img
                              src={currentUser.avatar}
                              alt={currentUser.name || 'Аватар'}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            (currentUser?.name || currentUser?.email || 'U').charAt(0).toUpperCase()
                          )}
                        </div>
                      ) : (
                        <Icon className="w-4 h-4" />
                      )}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* DESCRIPTION */}
            <div className="space-y-1.5">
              <label className="font-semibold text-gray-700 dark:text-slate-300">
                Заметки / Описание сетапа
              </label>
              <textarea
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Кратко опишите, в каких рыночных условиях или на каких бумагах лучше всего работает данный шаблон..."
                className="w-full px-3 py-2 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white placeholder-gray-400 focus:ring-2 focus:ring-indigo-500 outline-hidden resize-none"
              />
            </div>

            {/* MODAL ACTIONS */}
            <div className="pt-2 flex items-center justify-end gap-2 border-t border-gray-100 dark:border-slate-800">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-xl text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors font-semibold cursor-pointer"
              >
                Отмена
              </button>
              <button
                type="submit"
                className={`flex items-center gap-1.5 px-4 py-2 rounded-xl text-white font-semibold shadow-sm transition-all cursor-pointer ${
                  publishToMarketplace
                    ? 'bg-amber-500 hover:bg-amber-600'
                    : 'bg-indigo-600 hover:bg-indigo-700'
                }`}
              >
                {publishToMarketplace ? (
                  <>
                    <Store className="w-4 h-4" />
                    <span>Опубликовать в Маркетплейсе</span>
                  </>
                ) : (
                  <>
                    <Check className="w-4 h-4" />
                    <span>Сохранить в шаблоны</span>
                  </>
                )}
              </button>
            </div>

          </form>
        )}
      </div>
    </div>
  );
};
