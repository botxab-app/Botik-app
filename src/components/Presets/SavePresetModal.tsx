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
  Lock
} from 'lucide-react';
import { BotConfig, BotState, PresetConfig } from '../../types/bot';
import { BotProcessStatus } from '../../services/botApiService';

interface SavePresetModalProps {
  isOpen: boolean;
  onClose: () => void;
  botConfig: BotConfig | null;
  availableBots?: BotConfig[];
  botStates?: Record<string, BotState>;
  processStatuses?: Record<string, BotProcessStatus>;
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
  { id: 'Sliders', label: 'Ползунки', Icon: Sliders },
  { id: 'ShieldCheck', label: 'Защита', Icon: ShieldCheck },
  { id: 'Scale', label: 'Баланс', Icon: Scale },
  { id: 'Zap', label: 'Скорость', Icon: Zap },
  { id: 'Target', label: 'Цель', Icon: Target }
];

const formatStrategyNames = (strategies?: string[]) => {
  if (!strategies || strategies.length === 0) return 'MA Cross';
  return strategies.map((s) => {
    if (s === 'ma_cross') return 'MA Cross';
    if (s.startsWith('ma_divergence')) return 'MA Расхождение';
    if (s === 'macd') return 'MACD';
    if (s === 'macd_hist') return 'MACD Hist';
    if (s === 'rsi') return 'RSI';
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
  onSavePreset
}) => {
  const [selectedBotId, setSelectedBotId] = useState<string>('');
  const [name, setName] = useState('');
  const [badge, setBadge] = useState('Мой сетап');
  const [description, setDescription] = useState('');
  const [selectedIcon, setSelectedIcon] = useState('Sliders');
  const [riskLevel, setRiskLevel] = useState<'low' | 'medium' | 'high'>('medium');
  const [customTag, setCustomTag] = useState('');
  const [publishToMarketplace, setPublishToMarketplace] = useState<boolean>(false);
  const [priceBonus, setPriceBonus] = useState<number>(25);

  // Determine which bot is currently active
  const effectiveBot = 
    (botConfig) || 
    (availableBots.find(b => b.id === selectedBotId)) || 
    (availableBots.length > 0 ? availableBots[0] : null);

  const isMultik = effectiveBot?.botType === 'multik';
  const currentBotState = effectiveBot ? botStates[effectiveBot.id] : undefined;
  const currentProcState = effectiveBot ? processStatuses[effectiveBot.id]?.state : undefined;

  useEffect(() => {
    if (botConfig) {
      setSelectedBotId(botConfig.id);
    } else if (availableBots.length > 0 && !selectedBotId) {
      setSelectedBotId(availableBots[0].id);
    }
  }, [botConfig, availableBots]);

  useEffect(() => {
    if (isOpen && effectiveBot) {
      const isBotMultik = effectiveBot.botType === 'multik';
      setName(`${effectiveBot.name}`);
      
      if (isBotMultik) {
        const stratStr = formatStrategyNames(effectiveBot.strategies);
        setDescription(`Мультистратегия Multik (${effectiveBot.timeframe || 'M5'}, ${effectiveBot.tradeMode?.toUpperCase() || 'BOTH'}, ${stratStr}) на базе ${effectiveBot.ticker}`);
        setBadge('Скальпинг');
        setSelectedIcon('Zap');
        if (effectiveBot.timeframe === 'M1' || (effectiveBot.strategies?.length || 0) >= 3) {
          setRiskLevel('high');
        } else if (effectiveBot.timeframe === 'H1' || effectiveBot.timeframe === 'D') {
          setRiskLevel('low');
        } else {
          setRiskLevel('medium');
        }
      } else {
        setDescription(`Стратегия Martingale v3 на основе робота ${effectiveBot.ticker} (P: -${effectiveBot.P}%, Z: +${effectiveBot.Z}%, C: ${effectiveBot.C}x)`);
        setBadge('Мой сетап');
        setSelectedIcon('Sliders');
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

  if (!isOpen) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!effectiveBot) return;

    const isBotMultik = effectiveBot.botType === 'multik';
    const trimmedName = name.trim() || `Шаблон ${effectiveBot.ticker}`;
    const trimmedBadge = badge.trim() || (isBotMultik ? 'Multik Сетап' : 'Мой сетап');

    const tags = [effectiveBot.ticker, isBotMultik ? 'MULTIK' : 'ANTIGEIL', 'Мой шаблон'];
    if (trimmedBadge && !tags.includes(trimmedBadge)) {
      tags.push(trimmedBadge);
    }
    if (customTag.trim()) {
      tags.push(customTag.trim());
    }

    const stratStr = formatStrategyNames(effectiveBot.strategies);
    const explanationText = isBotMultik
      ? `Пользовательский шаблон мультистратегии Multik, сформированный на базе конфигурации ${effectiveBot.name} (${effectiveBot.ticker}). Режим: ${effectiveBot.tradeMode?.toUpperCase() || 'BOTH'}, таймфрейм: ${effectiveBot.timeframe || 'M5'}, активные стратегии: ${stratStr}, объединение сигналов: ${effectiveBot.signalCombineMode || 'any'}, защитный стоп: ${effectiveBot.adverseExitPercent ?? 0.7}%.`
      : `Пользовательский шаблон стратегии, сформированный на базе конфигурации ${effectiveBot.name} (${effectiveBot.ticker}). Шаг усреднения: -${effectiveBot.P}%, множитель: ${effectiveBot.C}x, тейк-профит: +${effectiveBot.Z}%, тип заявок: ${effectiveBot.orderType === 'limit' ? 'Лимитные' : 'Рыночные'}.`;

    const realizedProfitRub = currentProcState?.total_realized_profit ?? currentBotState?.totalPnlRub ?? 0;
    const computedPnlFromRub = effectiveBot.E > 0 && realizedProfitRub > 0
      ? Number(((realizedProfitRub / effectiveBot.E) * 100).toFixed(2))
      : undefined;

    const livePnlPct = computedPnlFromRub ?? (
      currentBotState?.totalPnlPct && currentBotState.totalPnlPct > 0
        ? Number(currentBotState.totalPnlPct.toFixed(2))
        : undefined
    );
    const liveTradesCount =
      (currentProcState?.multik_state?.trades_count && currentProcState.multik_state.trades_count > 0
        ? currentProcState.multik_state.trades_count
        : undefined) ??
      (currentBotState?.tradesCount && currentBotState.tradesCount > 0
        ? currentBotState.tradesCount
        : undefined);
    const liveCyclesCompleted =
      (currentProcState?.cycles_completed && currentProcState.cycles_completed > 0
        ? currentProcState.cycles_completed
        : undefined) ??
      (currentBotState?.cyclesCompleted && currentBotState.cyclesCompleted > 0
        ? currentBotState.cyclesCompleted
        : undefined);

    const newPreset: PresetConfig = {
      id: `custom-${Date.now()}`,
      name: trimmedName,
      badge: trimmedBadge,
      description: description.trim() || (isBotMultik ? `Шаблон Multik для ${effectiveBot.ticker}` : `Шаблон на базе параметров ${effectiveBot.ticker}`),
      icon: selectedIcon,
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
      createdAt: new Date().toISOString(),
      isMarketplace: publishToMarketplace,
      priceBonus: publishToMarketplace ? priceBonus : 0,
      pnlPct: livePnlPct,
      tradesCount: liveTradesCount,
      cyclesCompleted: liveCyclesCompleted,
      ...(isBotMultik ? {
        tradeMode: effectiveBot.tradeMode || 'both',
        timeframe: effectiveBot.timeframe || 'M5',
        maxPositionPercent: effectiveBot.maxPositionPercent || 50,
        dailyLossLimit: effectiveBot.dailyLossLimit,
        adverseExitPercent: effectiveBot.adverseExitPercent,
        strategies: effectiveBot.strategies,
        signalCombineMode: effectiveBot.signalCombineMode,
        strategyWeights: effectiveBot.strategyWeights,
        useMa: effectiveBot.useMa,
        fastPeriod: effectiveBot.fastPeriod,
        slowPeriod: effectiveBot.slowPeriod,
        maStrategy: effectiveBot.maStrategy,
        divergencePercent: effectiveBot.divergencePercent,
        divergenceEntryDistance: effectiveBot.divergenceEntryDistance,
        useMacd: effectiveBot.useMacd,
        macdFast: effectiveBot.macdFast,
        macdSlow: effectiveBot.macdSlow,
        macdSignal: effectiveBot.macdSignal,
        useMacdHist: effectiveBot.useMacdHist,
        histBarsThreshold: effectiveBot.histBarsThreshold,
        useRsi: effectiveBot.useRsi,
        rsiPeriod: effectiveBot.rsiPeriod,
        rsiOverbought: effectiveBot.rsiOverbought,
        rsiOversold: effectiveBot.rsiOversold,
        openTestPosition: effectiveBot.openTestPosition,
      } : {})
    };

    onSavePreset(newPreset, publishToMarketplace, priceBonus, {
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
              isMultik 
                ? 'bg-purple-50 dark:bg-purple-950/70 text-purple-600 dark:text-purple-400 border-purple-100 dark:border-transparent' 
                : 'bg-indigo-50 dark:bg-indigo-950/70 text-indigo-600 dark:text-indigo-400 border-indigo-100 dark:border-transparent'
            }`}>
              <BookmarkPlus className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-gray-900 dark:text-white">Сохранить шаблон / Маркетплейс</h2>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                Сохраните сетап {isMultik ? 'Multik' : 'Antigeil'} для себя или выставьте на продажу за бонусы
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
                      [{b.botType === 'multik' ? 'MULTIK' : 'ANTIGEIL'}] {b.name} ({b.ticker}) — {b.botType === 'multik' ? `${b.timeframe || 'M5'} • ${b.tradeMode?.toUpperCase() || 'BOTH'}` : `P: -${b.P}%, Z: +${b.Z}%, C: ${b.C}x`}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* PREVIEW OF INHERITED PARAMETERS (POLYMORPHIC: MULTIK VS ANTIGEIL) */}
            {isMultik ? (
              <div className="p-3.5 rounded-xl bg-purple-50/70 dark:bg-purple-950/40 border border-purple-100 dark:border-purple-900/40 space-y-2.5">
                <div className="flex items-center justify-between text-purple-900 dark:text-purple-200 font-semibold">
                  <span className="flex items-center gap-1.5 min-w-0">
                    <span
                      className="w-2.5 h-2.5 rounded-full shrink-0"
                      style={{ backgroundColor: effectiveBot.color || '#9333ea' }}
                    />
                    <span className="truncate">Базовая конфигурация: {effectiveBot.name} ({effectiveBot.ticker})</span>
                  </span>
                  <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-purple-100 dark:bg-purple-900/60 text-purple-800 dark:text-purple-300 font-bold uppercase shrink-0">
                    MULTIK PRO
                  </span>
                </div>

                <div className="grid grid-cols-4 gap-2 text-center font-mono">
                  <div className="p-1.5 bg-white dark:bg-slate-900 rounded-lg border border-purple-100 dark:border-slate-800">
                    <span className="text-[9px] text-gray-400 block font-sans">Режим</span>
                    <span className="font-bold text-purple-600 dark:text-purple-400 uppercase">{effectiveBot.tradeMode || 'BOTH'}</span>
                  </div>
                  <div className="p-1.5 bg-white dark:bg-slate-900 rounded-lg border border-purple-100 dark:border-slate-800">
                    <span className="text-[9px] text-gray-400 block font-sans">Таймфрейм</span>
                    <span className="font-bold text-indigo-600 dark:text-indigo-400">{effectiveBot.timeframe || 'M5'}</span>
                  </div>
                  <div className="p-1.5 bg-white dark:bg-slate-900 rounded-lg border border-purple-100 dark:border-slate-800">
                    <span className="text-[9px] text-gray-400 block font-sans">Защит. стоп</span>
                    <span className="font-bold text-rose-600 dark:text-rose-400">
                      {effectiveBot.adverseExitPercent ? `-${effectiveBot.adverseExitPercent}%` : 'Выкл'}
                    </span>
                  </div>
                  <div className="p-1.5 bg-white dark:bg-slate-900 rounded-lg border border-purple-100 dark:border-slate-800">
                    <span className="text-[9px] text-gray-400 block font-sans">Лимит</span>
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
              publishToMarketplace
                ? 'bg-amber-50/70 dark:bg-amber-950/30 border-amber-300 dark:border-amber-800/70'
                : 'bg-gray-50 dark:bg-slate-800/60 border-gray-200 dark:border-slate-700/80'
            }`}>
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <div className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${
                    publishToMarketplace
                      ? 'bg-amber-500 text-white shadow-xs'
                      : 'bg-gray-200 dark:bg-slate-700 text-gray-500 dark:text-slate-400'
                  }`}>
                    <Store className="w-4 h-4" />
                  </div>
                  <div>
                    <div className="font-bold text-gray-900 dark:text-white flex items-center gap-1.5">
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
                  onClick={() => setPublishToMarketplace(!publishToMarketplace)}
                  className={`w-11 h-6 rounded-full transition-colors p-0.5 cursor-pointer shrink-0 ${
                    publishToMarketplace ? 'bg-amber-500' : 'bg-gray-300 dark:bg-slate-700'
                  }`}
                >
                  <div className={`w-5 h-5 rounded-full bg-white shadow-xs transform transition-transform ${
                    publishToMarketplace ? 'translate-x-5' : 'translate-x-0'
                  }`} />
                </button>
              </div>

              {publishToMarketplace && (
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
                        {p === 0 ? 'Бесплатно' : `${p} б.`}
                      </button>
                    ))}
                    <div className="flex items-center gap-1 ml-auto">
                      <input
                        type="number"
                        min={0}
                        max={2000}
                        value={priceBonus}
                        onChange={(e) => setPriceBonus(Math.max(0, parseInt(e.target.value, 10) || 0))}
                        className="w-20 px-2.5 py-1.5 bg-white dark:bg-slate-900 border border-amber-300 dark:border-slate-700 rounded-xl text-center font-bold text-gray-900 dark:text-white outline-hidden"
                      />
                      <span className="text-gray-500 dark:text-slate-400 font-semibold">б.</span>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 text-[11px] text-amber-800 dark:text-amber-300/90 bg-amber-100/60 dark:bg-amber-950/50 px-2.5 py-1.5 rounded-lg">
                    <Lock className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                    <span>
                      На витрине участники увидят только карточку с PnL%, тикером {effectiveBot.ticker}, числом {isMultik ? 'сделок и лимитом депозита' : 'циклов и бюджетом E'}.
                    </span>
                  </div>
                </div>
              )}
            </div>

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
                  {ICONS.map(({ id, Icon }) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setSelectedIcon(id)}
                      className={`flex-1 p-2 rounded-xl border flex items-center justify-center transition-colors cursor-pointer ${
                        selectedIcon === id
                          ? 'border-indigo-600 bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400'
                          : 'border-gray-200 dark:border-slate-700 bg-gray-50 dark:bg-slate-800 text-gray-500 dark:text-slate-400 hover:border-gray-300'
                      }`}
                    >
                      <Icon className="w-4 h-4" />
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
