import React from 'react';
import { 
  TrendingUp, 
  TrendingDown, 
  Layers, 
  Sliders, 
  Activity, 
  ShieldAlert, 
  BarChart2, 
  Check, 
  Cpu, 
  Info,
  Clock,
  ArrowUpDown,
  Zap,
  Scale,
  CalendarClock
} from 'lucide-react';
import { MoexSecurity } from '../../types/bot';

interface MultikStepProps {
  botType?: 'multik' | 'futures';
  tradeMode: 'long' | 'short' | 'both';
  setTradeMode: (mode: 'long' | 'short' | 'both') => void;
  timeframe: string;
  setTimeframe: (tf: string) => void;
  orderType: 'market' | 'limit';
  setOrderType: (ot: 'market' | 'limit') => void;
  
  strategies: string[];
  setStrategies: React.Dispatch<React.SetStateAction<string[]>>;
  strategyWeights: Record<string, number>;
  setStrategyWeights: React.Dispatch<React.SetStateAction<Record<string, number>>>;
  useMa: boolean;
  setUseMa: (v: boolean) => void;
  fastPeriod: number;
  setFastPeriod: (v: number) => void;
  slowPeriod: number;
  setSlowPeriod: (v: number) => void;
  maStrategy: 'cross' | 'divergence' | 'divergence_v2_price';
  setMaStrategy: (v: 'cross' | 'divergence' | 'divergence_v2_price') => void;
  divergenceEntryDistance: number;
  setDivergenceEntryDistance: (v: number) => void;
  maHysteresis: number;
  setMaHysteresis: (v: number) => void;
  
  useMacd: boolean;
  setUseMacd: (v: boolean) => void;
  macdFast: number;
  setMacdFast: (v: number) => void;
  macdSlow: number;
  setMacdSlow: (v: number) => void;
  macdSignal: number;
  setMacdSignal: (v: number) => void;
  macdHysteresis: number;
  setMacdHysteresis: (v: number) => void;
  
  useMacdHist: boolean;
  setUseMacdHist: (v: boolean) => void;
  histBarsThreshold: number;
  setHistBarsThreshold: (v: number) => void;
  
  useRsi: boolean;
  setUseRsi: (v: boolean) => void;
  rsiPeriod: number;
  setRsiPeriod: (v: number) => void;
  rsiOverbought: number;
  setRsiOverbought: (v: number) => void;
  rsiOversold: number;
  setRsiOversold: (v: number) => void;
  
  signalCombineMode: 'any' | 'all' | 'majority' | 'weighted';
  setSignalCombineMode: (v: 'any' | 'all' | 'majority' | 'weighted') => void;
  maxPositionPercent: number;
  setMaxPositionPercent: (v: number) => void;
  dailyLossLimit: number;
  setDailyLossLimit: (v: number) => void;
  adverseExitPercent?: number;
  setAdverseExitPercent?: (v: number) => void;
  useTrailingStop?: boolean;
  setUseTrailingStop?: (v: boolean) => void;
  useBreakeven?: boolean;
  setUseBreakeven?: (v: boolean) => void;
  breakevenPercent?: number;
  setBreakevenPercent?: (v: number) => void;
  useBias?: boolean;
  setUseBias?: (v: boolean) => void;
  useElliott?: boolean;
  setUseElliott?: (v: boolean) => void;
  elliottZigzagPct?: number;
  setElliottZigzagPct?: (v: number) => void;
  elliottPivotBars?: number;
  setElliottPivotBars?: (v: number) => void;
  elliottClusterTolerancePct?: number;
  setElliottClusterTolerancePct?: (v: number) => void;
  elliottRequireConfirmation?: boolean;
  setElliottRequireConfirmation?: (v: boolean) => void;
  useTema?: boolean;
  setUseTema?: (v: boolean) => void;
  temaPeriod?: number;
  setTemaPeriod?: (v: number) => void;
  temaLongBars?: number;
  setTemaLongBars?: (v: number) => void;
  temaShortBars?: number;
  setTemaShortBars?: (v: number) => void;
  temaFlatExitBars?: number;
  setTemaFlatExitBars?: (v: number) => void;
  // Специфичные настройки для FORTS (Futures)
  maxContracts?: number;
  setMaxContracts?: (v: number | undefined) => void;
  avoidClearingMinutes?: number;
  setAvoidClearingMinutes?: (v: number) => void;
  closeBeforeExpirationDays?: number;
  setCloseBeforeExpirationDays?: (v: number) => void;
  autoCloseOnExpiration?: boolean;
  setAutoCloseOnExpiration?: (v: boolean) => void;
  allowMinOneContract?: boolean;
  setAllowMinOneContract?: (v: boolean) => void;
  fallbackStepPrice?: number;
  setFallbackStepPrice?: (v: number | undefined) => void;
  fallbackInitialMargin?: number;
  setFallbackInitialMargin?: (v: number | undefined) => void;
  selectedSecurity?: MoexSecurity | null;
}

export const MultikStep2ModeTimeframe: React.FC<Pick<MultikStepProps, 'botType' | 'tradeMode' | 'setTradeMode' | 'timeframe' | 'setTimeframe'>> = ({
  botType = 'multik',
  tradeMode,
  setTradeMode,
  timeframe,
  setTimeframe,
}) => {
  const isFutures = botType === 'futures';
  const assetNoun = isFutures ? 'фьючерсных контрактов' : 'акций';
  const timeframes = [
    { id: 'M1', label: '1 мин (M1)', desc: 'Скальпинг, очень частые сигналы' },
    { id: 'M5', label: '5 мин (M5)', desc: 'Оптимально для внутридневной торговли' },
    { id: 'M15', label: '15 мин (M15)', desc: 'Умеренная частота, меньше ложных шумов' },
    { id: 'M30', label: '30 мин (M30)', desc: 'Среднесрочные внутридневные тренды' },
    { id: 'H1', label: '1 час (H1)', desc: 'Надежные трендовые сигналы' },
    { id: 'H4', label: '4 часа (H4)', desc: 'Среднесрочные тренды, минимум шума' },
    { id: 'D', label: '1 день (D)', desc: 'Позиционная торговля (swing)' },
    { id: 'W', label: '1 неделя (W)', desc: 'Долгосрочная позиционная торговля' },
  ];

  return (
    <div className="space-y-6">
      <div>
        <div className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full border text-xs font-medium mb-2 ${
          isFutures
            ? 'bg-cyan-50 dark:bg-cyan-950/70 text-cyan-700 dark:text-cyan-300 border-cyan-100 dark:border-cyan-800/80'
            : 'bg-purple-50 dark:bg-purple-950/70 text-purple-700 dark:text-purple-300 border-purple-100 dark:border-purple-800/80'
        }`}>
          Шаг 2 из 5 ({isFutures ? 'Futures' : 'Multik'})
        </div>
        <h2 className="text-xl font-bold text-gray-900 dark:text-white">Режим торговли и таймфрейм свечей</h2>
        <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
          Настройте направление сделок и рабочий интервал свечей для расчета индикаторов.
        </p>
      </div>

      {/* Trade Mode Selection */}
      <div className="space-y-2">
        <label className="text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400">
          Направление торговли (Trade Mode)
        </label>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <button
            type="button"
            onClick={() => setTradeMode('long')}
            className={`p-4 rounded-2xl border text-left transition-all cursor-pointer ${
              tradeMode === 'long'
                ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-500 text-emerald-900 dark:text-emerald-200 shadow-xs'
                : 'bg-white dark:bg-slate-800/60 border-gray-200 dark:border-slate-700 hover:border-gray-300 dark:hover:border-slate-600'
            }`}
          >
            <div className="flex items-center gap-2 mb-1.5">
              <TrendingUp className="w-5 h-5 text-emerald-600" />
              <span className="font-bold text-sm text-gray-900 dark:text-white">Только LONG</span>
            </div>
            <p className="text-xs text-gray-500 dark:text-slate-400">
              Покупка {assetNoun} на откатах и закрытие в прибыль. Без открытия коротких позиций.
            </p>
          </button>

          <button
            type="button"
            onClick={() => setTradeMode('short')}
            className={`p-4 rounded-2xl border text-left transition-all cursor-pointer ${
              tradeMode === 'short'
                ? 'bg-rose-50 dark:bg-rose-950/50 border-rose-500 text-rose-900 dark:text-rose-200 shadow-xs'
                : 'bg-white dark:bg-slate-800/60 border-gray-200 dark:border-slate-700 hover:border-gray-300 dark:hover:border-slate-600'
            }`}
          >
            <div className="flex items-center gap-2 mb-1.5">
              <TrendingDown className="w-5 h-5 text-rose-600" />
              <span className="font-bold text-sm text-gray-900 dark:text-white">Только SHORT</span>
            </div>
            <p className="text-xs text-gray-500 dark:text-slate-400">
              Продажа {assetNoun} (шорт) на локальных вершинах с откупом дешевле.
            </p>
          </button>

          <button
            type="button"
            onClick={() => setTradeMode('both')}
            className={`p-4 rounded-2xl border text-left transition-all cursor-pointer ${
              tradeMode === 'both'
                ? isFutures
                  ? 'bg-cyan-50 dark:bg-cyan-950/50 border-cyan-500 text-cyan-900 dark:text-cyan-200 shadow-xs'
                  : 'bg-purple-50 dark:bg-purple-950/50 border-purple-500 text-purple-900 dark:text-purple-200 shadow-xs'
                : 'bg-white dark:bg-slate-800/60 border-gray-200 dark:border-slate-700 hover:border-gray-300 dark:hover:border-slate-600'
            }`}
          >
            <div className="flex items-center gap-2 mb-1.5">
              <ArrowUpDown className={`w-5 h-5 ${isFutures ? 'text-cyan-600' : 'text-purple-600'}`} />
              <span className="font-bold text-sm text-gray-900 dark:text-white">Оба направления (BOTH)</span>
            </div>
            <p className="text-xs text-gray-500 dark:text-slate-400">
              Полный реверсивный цикл: переворот из лонга в шорт и обратно по сигналам.
            </p>
          </button>
        </div>
      </div>

      {/* Timeframe */}
      <div className="space-y-2">
        <label className="text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400 flex items-center gap-1.5">
          <Clock className="w-4 h-4 text-purple-600" />
          Рабочий таймфрейм свечей (Live WebSocket)
        </label>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          {timeframes.map((tf) => {
            const isSel = timeframe === tf.id;
            return (
              <button
                key={tf.id}
                type="button"
                onClick={() => setTimeframe(tf.id)}
                className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                  isSel
                    ? isFutures
                      ? 'bg-cyan-50 dark:bg-cyan-950/60 border-cyan-500 text-cyan-950 dark:text-cyan-200'
                      : 'bg-purple-50 dark:bg-purple-950/60 border-purple-500 text-purple-950 dark:text-purple-200'
                    : 'bg-white dark:bg-slate-800/50 border-gray-200 dark:border-slate-700 hover:bg-gray-50 dark:hover:bg-slate-800'
                }`}
              >
                <div className="font-bold text-sm text-gray-900 dark:text-white">{tf.label}</div>
                <div className="text-[11px] text-gray-500 dark:text-slate-400 mt-0.5">{tf.desc}</div>
              </button>
            );
          })}
        </div>
        {isFutures && timeframe === 'W' && (
          <div className="flex items-start gap-2.5 p-3 rounded-xl bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 text-xs text-amber-900 dark:text-amber-200">
            <Info className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <span>
              Квартальные фьючерсы обычно торгуются 3–6 месяцев (12–25 недельных свечей), чего может не хватить для прогрева длинных индикаторов (MACD 26, MA 50, Волны Эллиотта). Недельный таймфрейм <strong>W</strong> оптимален для вечных фьючерсов (<span className="font-mono">CNYRUBF</span>, <span className="font-mono">USDRUBF</span>, <span className="font-mono">IMOEXF</span> и др.).
            </span>
          </div>
        )}
      </div>
    </div>
  );
};

export const MultikStep3Indicators: React.FC<Pick<MultikStepProps,
  'botType' |
  'strategies' | 'setStrategies' | 'useMa' | 'setUseMa' | 'fastPeriod' | 'setFastPeriod' | 'slowPeriod' | 'setSlowPeriod' | 
  'maStrategy' | 'setMaStrategy' | 'divergenceEntryDistance' | 'setDivergenceEntryDistance' | 'maHysteresis' | 'setMaHysteresis' |
  'useMacd' | 'setUseMacd' | 'macdFast' | 'setMacdFast' | 'macdSlow' | 'setMacdSlow' | 'macdSignal' | 'setMacdSignal' | 'macdHysteresis' | 'setMacdHysteresis' |
  'useMacdHist' | 'setUseMacdHist' | 'histBarsThreshold' | 'setHistBarsThreshold' |
  'useRsi' | 'setUseRsi' | 'rsiPeriod' | 'setRsiPeriod' | 'rsiOverbought' | 'setRsiOverbought' | 'rsiOversold' | 'setRsiOversold' |
  'useElliott' | 'setUseElliott' | 'elliottZigzagPct' | 'setElliottZigzagPct' | 'elliottPivotBars' | 'setElliottPivotBars' |
  'elliottClusterTolerancePct' | 'setElliottClusterTolerancePct' | 'elliottRequireConfirmation' | 'setElliottRequireConfirmation' |
  'useTema' | 'setUseTema' | 'temaPeriod' | 'setTemaPeriod' | 'temaLongBars' | 'setTemaLongBars' |
  'temaShortBars' | 'setTemaShortBars' | 'temaFlatExitBars' | 'setTemaFlatExitBars'>> = ({
  botType = 'multik',
  strategies,
  setStrategies,
  useMa,
  setUseMa,
  fastPeriod,
  setFastPeriod,
  slowPeriod,
  setSlowPeriod,
  maStrategy,
  setMaStrategy,
  divergenceEntryDistance,
  setDivergenceEntryDistance,
  maHysteresis = 0,
  setMaHysteresis,
  useMacd,
  setUseMacd,
  macdFast,
  setMacdFast,
  macdSlow,
  setMacdSlow,
  macdSignal,
  setMacdSignal,
  macdHysteresis = 0,
  setMacdHysteresis,
  useMacdHist,
  setUseMacdHist,
  histBarsThreshold,
  setHistBarsThreshold,
  useRsi,
  setUseRsi,
  rsiPeriod,
  setRsiPeriod,
  rsiOverbought,
  setRsiOverbought,
  rsiOversold,
  setRsiOversold,
  useElliott = false,
  setUseElliott,
  elliottZigzagPct = 0.8,
  setElliottZigzagPct,
  elliottPivotBars = 3,
  setElliottPivotBars,
  elliottClusterTolerancePct = 0.45,
  setElliottClusterTolerancePct,
  elliottRequireConfirmation = true,
  setElliottRequireConfirmation,
  useTema = false,
  setUseTema,
  temaPeriod = 9,
  setTemaPeriod,
  temaLongBars = 3,
  setTemaLongBars,
  temaShortBars = 1,
  setTemaShortBars,
  temaFlatExitBars = 0,
  setTemaFlatExitBars,
}) => {
  const isFutures = botType === 'futures';
  const toggleStrategy = (name: string) => {
    setStrategies((prev) => 
      prev.includes(name) ? prev.filter((s) => s !== name) : [...prev, name]
    );
  };

  return (
    <div className="space-y-6">
      <div>
        <div className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full border text-xs font-medium mb-2 ${
          isFutures
            ? 'bg-cyan-50 dark:bg-cyan-950/70 text-cyan-700 dark:text-cyan-300 border-cyan-100 dark:border-cyan-800/80'
            : 'bg-purple-50 dark:bg-purple-950/70 text-purple-700 dark:text-purple-300 border-purple-100 dark:border-purple-800/80'
        }`}>
          Шаг 3 из 5 ({isFutures ? 'Futures' : 'Multik'})
        </div>
        <h2 className="text-xl font-bold text-gray-900 dark:text-white">Индикаторы и стратегии входа</h2>
        <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
          Выберите математические модели анализа свечей: скользящие средние MA, MACD и осциллятор RSI.
        </p>
      </div>

      {/* 1. MOVING AVERAGES (MA) */}
      <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/50 border border-gray-200 dark:border-slate-700 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Sliders className="w-5 h-5 text-indigo-600" />
            <div>
              <div className="flex items-center gap-2">
                <h3 className="font-bold text-base text-gray-900 dark:text-white">Скользящие средние (MA)</h3>
                <span className="text-[11px] px-2 py-0.5 rounded bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 font-semibold">
                  Тренд
                </span>
              </div>
              <p className="text-xs text-gray-500 dark:text-slate-400">Трендовый фильтр и вход по пересечению или дивергенции скользящих</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              const next = !useMa;
              setUseMa(next);
              if (next) {
                if (!strategies.some(s => s.startsWith('ma_'))) {
                  const stratToAdd = maStrategy === 'cross' ? 'ma_cross' : 'ma_divergence_v2_price';
                  setStrategies(prev => [...prev.filter(s => !s.startsWith('ma_')), stratToAdd]);
                }
              } else {
                setStrategies(prev => prev.filter(s => !s.startsWith('ma_')));
              }
            }}
            className={`px-3 py-1 rounded-full text-xs font-bold transition-all cursor-pointer ${
              useMa
                ? 'bg-indigo-600 text-white shadow-xs'
                : 'bg-gray-200 dark:bg-slate-700 text-gray-600 dark:text-slate-300'
            }`}
          >
            {useMa ? '✓ Включен' : '+ Включить MA'}
          </button>
        </div>

        {useMa && (
          <div className="space-y-4 pt-2 border-t border-gray-200/60 dark:border-slate-700/60">
            {/* MA Strategy Mode */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => {
                  setMaStrategy('cross');
                  if (!strategies.includes('ma_cross')) setStrategies(prev => [...prev.filter(s => !s.startsWith('ma_')), 'ma_cross']);
                }}
                className={`p-3.5 rounded-xl border text-left cursor-pointer transition-all ${
                  maStrategy === 'cross'
                    ? 'bg-white dark:bg-slate-800 border-indigo-500 ring-1 ring-indigo-500/20 text-indigo-950 dark:text-indigo-200 shadow-2xs'
                    : 'bg-transparent border-gray-200 dark:border-slate-700 hover:bg-white/50 dark:hover:bg-slate-800/50'
                }`}
              >
                <div className="flex items-center gap-1.5 mb-1">
                  <span className="font-bold text-xs text-gray-900 dark:text-white">MA Cross (Пересечение)</span>
                  {maStrategy === 'cross' && (
                    <span className="text-[10px] px-1.5 py-0.2 rounded bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 font-bold">
                      Активен
                    </span>
                  )}
                </div>
                <span className="text-[11px] text-gray-500 dark:text-slate-400 block leading-tight">
                  Вход на пересечении быстрой и медленной MA (Golden / Death Cross)
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setMaStrategy('divergence_v2_price');
                  if (!strategies.includes('ma_divergence_v2_price')) setStrategies(prev => [...prev.filter(s => !s.startsWith('ma_')), 'ma_divergence_v2_price']);
                }}
                className={`p-3.5 rounded-xl border text-left cursor-pointer transition-all ${
                  maStrategy === 'divergence_v2_price' || maStrategy === 'divergence'
                    ? 'bg-white dark:bg-slate-800 border-indigo-500 ring-1 ring-indigo-500/20 text-indigo-950 dark:text-indigo-200 shadow-2xs'
                    : 'bg-transparent border-gray-200 dark:border-slate-700 hover:bg-white/50 dark:hover:bg-slate-800/50'
                }`}
              >
                <div className="flex items-center gap-1.5 mb-1">
                  <span className="font-bold text-xs text-gray-900 dark:text-white">MA Divergence (Схождение спреда)</span>
                  {(maStrategy === 'divergence_v2_price' || maStrategy === 'divergence') && (
                    <span className="text-[10px] px-1.5 py-0.2 rounded bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 font-bold">
                      Активен
                    </span>
                  )}
                </div>
                <span className="text-[11px] text-gray-500 dark:text-slate-400 block leading-tight">
                  Вход при сужении спреда средних после пика расхождения ({isFutures ? 'дистанция в пунктах' : 'дистанция в ₽'})
                </span>
              </button>
            </div>

            {/* Periods */}
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <div>
                <label className="text-xs text-gray-500 dark:text-slate-400 block mb-1">Быстрая MA (период):</label>
                <input
                  type="number"
                  min={2}
                  max={100}
                  value={fastPeriod}
                  onChange={(e) => setFastPeriod(Math.max(2, parseInt(e.target.value) || 2))}
                  className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono"
                />
              </div>
              <div>
                <label className="text-xs text-gray-500 dark:text-slate-400 block mb-1">Медленная MA (период):</label>
                <input
                  type="number"
                  min={3}
                  max={300}
                  value={slowPeriod}
                  onChange={(e) => setSlowPeriod(Math.max(3, parseInt(e.target.value) || 3))}
                  className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono"
                />
              </div>
              {maStrategy === 'cross' && (
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs text-gray-500 dark:text-slate-400 font-semibold block">
                      Порог гистерезиса (±{isFutures ? 'пт.' : '₽'}):
                    </label>
                    <span className="text-[10px] text-indigo-600 dark:text-indigo-400 font-mono font-medium">
                      0 = откл.
                    </span>
                  </div>
                  <input
                    type="number"
                    step="0.000001"
                    min="0"
                    placeholder="0"
                    value={maHysteresis}
                    onChange={(e) => {
                      const val = parseFloat(e.target.value);
                      if (!isNaN(val)) {
                        setMaHysteresis(Math.max(0, val));
                      } else if (e.target.value === '') {
                        setMaHysteresis(0);
                      }
                    }}
                    onBlur={() => {
                      setMaHysteresis(Math.max(0, Number(maHysteresis) || 0));
                    }}
                    className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono"
                  />
                  <span className="text-[10px] text-gray-400 dark:text-slate-500 mt-1 block leading-snug">
                    {isFutures
                      ? 'Симметричная буферная зона ±пт. после пересечения MA (игнорируется при начальном входе; сбрасывается после выхода за предел)'
                      : 'Симметричная буферная зона ±₽ после пересечения MA (до 6 знаков; игнорируется до пересечения и сбрасывается после выхода)'}
                  </span>
                </div>
              )}
              {(maStrategy === 'divergence_v2_price' || maStrategy === 'divergence') && (
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs text-gray-500 dark:text-slate-400 font-semibold block">
                      Дистанция входа ({isFutures ? 'пт.' : '₽'}):
                    </label>
                    <span className="text-[10px] text-indigo-600 dark:text-indigo-400 font-mono font-medium">
                      до 6 знаков
                    </span>
                  </div>
                  <input
                    type="number"
                    step="0.000001"
                    min="0.000001"
                    placeholder="0.000010"
                    value={divergenceEntryDistance}
                    onChange={(e) => {
                      const val = parseFloat(e.target.value);
                      if (!isNaN(val)) {
                        setDivergenceEntryDistance(val);
                      } else if (e.target.value === '') {
                        setDivergenceEntryDistance(0);
                      }
                    }}
                    onBlur={() => {
                      setDivergenceEntryDistance(prev => Math.max(0.000001, prev || 0.000001));
                    }}
                    className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono"
                  />
                  <span className="text-[10px] text-gray-400 dark:text-slate-500 mt-1 block">
                    {isFutures
                      ? 'В пунктах котировки контракта (например, 10–150 пт. для Si / MIX или 0.05 пт. для BR / NG)'
                      : 'Микрошаг до 0.000001 ₽ (актуально для недорогих акций MOEX: VTBR, FEES)'}
                  </span>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 2. MACD */}
      <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/50 border border-gray-200 dark:border-slate-700 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <BarChart2 className="w-5 h-5 text-purple-600" />
            <div>
              <h3 className="font-bold text-base text-gray-900 dark:text-white">Индикатор MACD</h3>
              <p className="text-xs text-gray-500 dark:text-slate-400">Схождение/расхождение скользящих средних</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              const next = !useMacd;
              setUseMacd(next);
              if (next && !strategies.includes('macd')) setStrategies(prev => [...prev, 'macd']);
              if (!next) setStrategies(prev => prev.filter(s => !s.includes('macd')));
            }}
            className={`px-3 py-1 rounded-full text-xs font-bold transition-all cursor-pointer ${
              useMacd
                ? 'bg-purple-600 text-white shadow-xs'
                : 'bg-gray-200 dark:bg-slate-700 text-gray-600 dark:text-slate-300'
            }`}
          >
            {useMacd ? '✓ Включен' : '+ Включить MACD'}
          </button>
        </div>

        {useMacd && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-gray-200/60 dark:border-slate-700/60">
            <div>
              <label className="text-xs text-gray-500 dark:text-slate-400 block mb-1">Fast EMA:</label>
              <input
                type="number"
                min={2}
                max={50}
                value={macdFast}
                onChange={(e) => setMacdFast(Math.max(2, parseInt(e.target.value) || 12))}
                className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono"
              />
            </div>
            <div>
              <label className="text-xs text-gray-500 dark:text-slate-400 block mb-1">Slow EMA:</label>
              <input
                type="number"
                min={5}
                max={100}
                value={macdSlow}
                onChange={(e) => setMacdSlow(Math.max(5, parseInt(e.target.value) || 26))}
                className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono"
              />
            </div>
            <div>
              <label className="text-xs text-gray-500 dark:text-slate-400 block mb-1">Signal EMA:</label>
              <input
                type="number"
                min={2}
                max={50}
                value={macdSignal}
                onChange={(e) => setMacdSignal(Math.max(2, parseInt(e.target.value) || 9))}
                className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono"
              />
            </div>
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs text-gray-500 dark:text-slate-400 font-semibold block">
                  Гистерезис (±{isFutures ? 'пт.' : '₽'}):
                </label>
                <span className="text-[10px] text-purple-600 dark:text-purple-400 font-mono font-medium">
                  0 = откл.
                </span>
              </div>
              <input
                type="number"
                step="0.000001"
                min="0"
                placeholder="0"
                value={macdHysteresis}
                onChange={(e) => {
                  const val = parseFloat(e.target.value);
                  if (!isNaN(val)) {
                    setMacdHysteresis(Math.max(0, val));
                  } else if (e.target.value === '') {
                    setMacdHysteresis(0);
                  }
                }}
                onBlur={() => {
                  setMacdHysteresis(Math.max(0, Number(macdHysteresis) || 0));
                }}
                className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono"
              />
              <span className="text-[10px] text-gray-400 dark:text-slate-500 mt-1 block leading-snug">
                Симметричный коридор разницы MACD−Signal ({isFutures ? '±пт.' : '±₽'}) после пересечения
              </span>
            </div>
          </div>
        )}
      </div>

      {/* 3. MACD HISTOGRAM */}
      <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/50 border border-gray-200 dark:border-slate-700 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Layers className="w-5 h-5 text-cyan-600 dark:text-cyan-400" />
            <div>
              <div className="flex items-center gap-2">
                <h3 className="font-bold text-base text-gray-900 dark:text-white">Гистограмма MACD (Histogram)</h3>
                <span className="text-[11px] px-2 py-0.5 rounded bg-cyan-100 dark:bg-cyan-950 text-cyan-700 dark:text-cyan-300 font-semibold">
                  Импульс
                </span>
              </div>
              <p className="text-xs text-gray-500 dark:text-slate-400">Сигналы по затуханию импульса и развороту столбиков гистограммы</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              const next = !useMacdHist;
              setUseMacdHist(next);
              if (next) {
                // Гистограмма вычисляется из MACD: автоматически активируем расчет MACD
                if (!useMacd) {
                  setUseMacd(true);
                }
                if (!strategies.includes('macd_hist')) {
                  setStrategies(prev => [...prev, 'macd_hist']);
                }
              } else {
                setStrategies(prev => prev.filter(s => s !== 'macd_hist'));
              }
            }}
            className={`px-3 py-1 rounded-full text-xs font-bold transition-all cursor-pointer ${
              useMacdHist
                ? 'bg-cyan-600 text-white shadow-xs'
                : 'bg-gray-200 dark:bg-slate-700 text-gray-600 dark:text-slate-300'
            }`}
          >
            {useMacdHist ? '✓ Включена' : '+ Включить гистограмму'}
          </button>
        </div>

        {useMacdHist && (
          <div className="space-y-3 pt-2 border-t border-gray-200/60 dark:border-slate-700/60">
            <div>
              <label className="text-xs text-gray-700 dark:text-slate-300 font-semibold block mb-1">
                Порог баров подтверждения разворота (Threshold):
              </label>
              <div className="flex items-center gap-3">
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={histBarsThreshold}
                  onChange={(e) => setHistBarsThreshold(Math.max(1, Math.min(10, parseInt(e.target.value) || 3)))}
                  className="w-32 px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono"
                />
                <span className="text-xs text-gray-500 dark:text-slate-400">
                  баров подряд (рекомендуется: 2–3 бара для надёжности)
                </span>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
              <div className="p-2.5 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200/60 dark:border-emerald-900/40 text-xs">
                <span className="font-bold text-emerald-800 dark:text-emerald-300 block mb-0.5">
                  🟢 Сигнал BUY (Покупка / Выход из шорта)
                </span>
                <span className="text-emerald-700 dark:text-emerald-400 text-[11px] leading-relaxed">
                  Гистограмма ниже 0. При смене цвета с красного на розовый единичный сигнал формируется строго на {histBarsThreshold}-м баре роста подряд (далее сигнал None до новой смены цвета).
                </span>
              </div>

              <div className="p-2.5 rounded-xl bg-rose-50/70 dark:bg-rose-950/30 border border-rose-200/60 dark:border-rose-900/40 text-xs">
                <span className="font-bold text-rose-800 dark:text-rose-300 block mb-0.5">
                  🔴 Сигнал SELL (Шорт / Выход из лонга)
                </span>
                <span className="text-rose-700 dark:text-rose-400 text-[11px] leading-relaxed">
                  Гистограмма выше 0. При смене цвета с тёмно-зелёного на светло-зелёный единичный сигнал формируется строго на {histBarsThreshold}-м баре снижения подряд (далее сигнал None до новой смены цвета).
                </span>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 4. RSI */}
      <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/50 border border-gray-200 dark:border-slate-700 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Activity className="w-5 h-5 text-emerald-600" />
            <div>
              <h3 className="font-bold text-base text-gray-900 dark:text-white">Осциллятор RSI</h3>
              <p className="text-xs text-gray-500 dark:text-slate-400">Индекс относительной силы (зоны перекупленности и перепроданности)</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              const next = !useRsi;
              setUseRsi(next);
              if (next && !strategies.includes('rsi')) setStrategies(prev => [...prev, 'rsi']);
              if (!next) setStrategies(prev => prev.filter(s => !s.includes('rsi')));
            }}
            className={`px-3 py-1 rounded-full text-xs font-bold transition-all cursor-pointer ${
              useRsi
                ? 'bg-emerald-600 text-white shadow-xs'
                : 'bg-gray-200 dark:bg-slate-700 text-gray-600 dark:text-slate-300'
            }`}
          >
            {useRsi ? '✓ Включен' : '+ Включить RSI'}
          </button>
        </div>

        {useRsi && (
          <div className="grid grid-cols-3 gap-3 pt-2 border-t border-gray-200/60 dark:border-slate-700/60">
            <div>
              <label className="text-xs text-gray-500 dark:text-slate-400 block mb-1">Период RSI:</label>
              <input
                type="number"
                min={2}
                max={50}
                value={rsiPeriod}
                onChange={(e) => setRsiPeriod(Math.max(2, parseInt(e.target.value) || 14))}
                className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono"
              />
            </div>
            <div>
              <label className="text-xs text-gray-500 dark:text-slate-400 block mb-1">Перекупленность:</label>
              <input
                type="number"
                min={50}
                max={95}
                value={rsiOverbought}
                onChange={(e) => setRsiOverbought(Math.min(95, Math.max(50, parseInt(e.target.value) || 70)))}
                className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono"
              />
            </div>
            <div>
              <label className="text-xs text-gray-500 dark:text-slate-400 block mb-1">Перепроданность:</label>
              <input
                type="number"
                min={5}
                max={50}
                value={rsiOversold}
                onChange={(e) => setRsiOversold(Math.min(50, Math.max(5, parseInt(e.target.value) || 30)))}
                className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono"
              />
            </div>
          </div>
        )}
      </div>

      {/* 5. ELLIOTT WAVE THEORY + FIBONACCI CLUSTERS */}
      <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/50 border border-gray-200 dark:border-slate-700 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <TrendingUp className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0" />
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="font-bold text-base text-gray-900 dark:text-white">Волны Эллиотта (Elliott Wave)</h3>
                <span className="text-[11px] font-medium text-amber-700 dark:text-amber-300">
                  Волны · Кластеры Фибоначчи
                </span>
              </div>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                Анализ 7 волновых моделей, ортодоксальных точек, дивергенции MACD и схождения уровней Фибоначчи (прогрев 600 свечей)
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              const next = !useElliott;
              setUseElliott?.(next);
              if (next) {
                if (!strategies.includes('elliott_wave')) {
                  setStrategies(prev => [...prev, 'elliott_wave']);
                }
              } else {
                setStrategies(prev => prev.filter(s => s !== 'elliott_wave'));
              }
            }}
            className={`px-3 py-1 rounded-full text-xs font-bold transition-all cursor-pointer whitespace-nowrap shrink-0 ${
              useElliott
                ? 'bg-amber-600 text-white shadow-xs'
                : 'bg-gray-200 dark:bg-slate-700 text-gray-600 dark:text-slate-300'
            }`}
          >
            {useElliott ? '✓ Включена' : '+ Включить Эллиотта'}
          </button>
        </div>

        {useElliott && (
          <div className="space-y-4 pt-3 border-t border-gray-200/60 dark:border-slate-700/60">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs text-gray-500 dark:text-slate-400 font-semibold block">
                    Мин. шаг Зигзага (%):
                  </label>
                  <span className="text-[10px] text-amber-600 dark:text-amber-400 font-mono">0.05–20%</span>
                </div>
                <input
                  type="number"
                  step="0.05"
                  min={0.05}
                  max={20}
                  value={elliottZigzagPct}
                  onChange={(e) => {
                    const val = parseFloat(e.target.value);
                    if (!isNaN(val)) {
                      setElliottZigzagPct?.(Math.min(20, Math.max(0.05, val)));
                    }
                  }}
                  className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono tabular-nums"
                />
                <span className="text-[10px] text-gray-400 dark:text-slate-500 mt-1 block leading-snug">
                  Минимальный разворот цены для фиксации свинга волны (0.8% по умолчанию)
                </span>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs text-gray-500 dark:text-slate-400 font-semibold block">
                    Баров подтверждения:
                  </label>
                  <span className="text-[10px] text-amber-600 dark:text-amber-400 font-mono">1–20</span>
                </div>
                <input
                  type="number"
                  min={1}
                  max={20}
                  step={1}
                  value={elliottPivotBars}
                  onChange={(e) => {
                    const val = parseInt(e.target.value, 10);
                    if (!isNaN(val)) {
                      setElliottPivotBars?.(Math.min(20, Math.max(1, val)));
                    }
                  }}
                  className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono tabular-nums"
                />
                <span className="text-[10px] text-gray-400 dark:text-slate-500 mt-1 block leading-snug">
                  Глубина подтверждения экстремума справа/слева (без перерисовки)
                </span>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs text-gray-500 dark:text-slate-400 font-semibold block">
                    Допуск Фибо-кластера (%):
                  </label>
                  <span className="text-[10px] text-amber-600 dark:text-amber-400 font-mono">0.05–10%</span>
                </div>
                <input
                  type="number"
                  step="0.05"
                  min={0.05}
                  max={10}
                  value={elliottClusterTolerancePct}
                  onChange={(e) => {
                    const val = parseFloat(e.target.value);
                    if (!isNaN(val)) {
                      setElliottClusterTolerancePct?.(Math.min(10, Math.max(0.05, val)));
                    }
                  }}
                  className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono tabular-nums"
                />
                <span className="text-[10px] text-gray-400 dark:text-slate-500 mt-1 block leading-snug">
                  Ширина зоны схождения сеток и расширений Фибоначчи
                </span>
              </div>
            </div>

            <label className="p-3 rounded-xl bg-white dark:bg-slate-900/80 border border-gray-200 dark:border-slate-700 flex items-start justify-between gap-3 cursor-pointer">
              <div className="space-y-0.5">
                <span className="font-bold text-xs text-gray-900 dark:text-white block">
                  Подтверждение Price Action и дивергенции MACD перед входом в кластере
                </span>
                <span className="text-[11px] text-gray-500 dark:text-slate-400 block leading-snug">
                  В точке разворота коррекции (волны 2, 4, C, Y, E) алгоритм дожидается разворотного паттерна (пин-бар / поглощение) или дивергенции MACD вместо слепого лимитного касания уровня.
                </span>
              </div>
              <input
                type="checkbox"
                checked={Boolean(elliottRequireConfirmation)}
                onChange={(e) => setElliottRequireConfirmation?.(e.target.checked)}
                className="w-4 h-4 mt-0.5 accent-amber-600 rounded cursor-pointer shrink-0"
              />
            </label>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-[11px]">
              <div className="p-2.5 rounded-xl bg-white/80 dark:bg-slate-900/60 border border-gray-200/80 dark:border-slate-700/70">
                <span className="font-bold text-gray-900 dark:text-white block mb-0.5">
                  Модели и правила разметки
                </span>
                <span className="text-gray-600 dark:text-slate-400 leading-relaxed">
                  Распознаёт импульс, начальную/конечную диагонали, зигзаг, двойной зигзаг, флет (обычный/расширенный/бегущий) и треугольники с контролем правил непересечения и уровня отмены.
                </span>
              </div>
              <div className="p-2.5 rounded-xl bg-white/80 dark:bg-slate-900/60 border border-gray-200/80 dark:border-slate-700/70">
                <span className="font-bold text-gray-900 dark:text-white block mb-0.5">
                  Автостоп отмены и цели 3 / 5 / C
                </span>
                <span className="text-gray-600 dark:text-slate-400 leading-relaxed">
                  При пробое уровня отмены волнового сценария позиция закрывается автоматически, а в целевом кластере Фибоначчи при дивергенции фиксируется окончание импульса.
                </span>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* TEMA Block */}
      <div className={`p-5 rounded-2xl border transition-all ${useTema ? 'bg-fuchsia-50/50 dark:bg-fuchsia-950/20 border-fuchsia-300 dark:border-fuchsia-800/70' : 'bg-gray-50 dark:bg-slate-800/40 border-gray-200 dark:border-slate-700'}`}>
        <div className="flex items-center justify-between gap-3 mb-3">
          <div className="flex items-center gap-2">
            <TrendingUp className="w-5 h-5 text-fuchsia-600 dark:text-fuchsia-400 shrink-0" />
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="font-bold text-base text-gray-900 dark:text-white">TEMA (Тройное эксп. среднее)</h3>
                <span className="text-[11px] font-medium text-fuchsia-700 dark:text-fuchsia-300">
                  Только закрытые бары · Раздельно Long / Short
                </span>
              </div>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                Вход и разворот по наклону линии TEMA с раздельным подтверждением баров для лонга/шорта и опциональным выходом при флэте
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              const next = !useTema;
              setUseTema?.(next);
              if (next) {
                if (!strategies.includes('tema')) {
                  setStrategies(prev => [...prev, 'tema']);
                }
              } else {
                setStrategies(prev => prev.filter(s => s !== 'tema'));
              }
            }}
            className={`px-3 py-1 rounded-full text-xs font-bold transition-all cursor-pointer whitespace-nowrap shrink-0 ${
              useTema
                ? 'bg-fuchsia-600 text-white shadow-xs'
                : 'bg-gray-200 dark:bg-slate-700 text-gray-600 dark:text-slate-300'
            }`}
          >
            {useTema ? '✓ Включена' : '+ Включить TEMA'}
          </button>
        </div>

        {useTema && (
          <div className="space-y-4 pt-3 border-t border-gray-200/60 dark:border-slate-700/60">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs text-gray-500 dark:text-slate-400 font-semibold block">
                    Длина линии TEMA:
                  </label>
                  <span className="text-[10px] text-fuchsia-600 dark:text-fuchsia-400 font-mono tabular-nums">1–50</span>
                </div>
                <input
                  type="number"
                  min={1}
                  max={50}
                  step={1}
                  value={temaPeriod}
                  onChange={(e) => {
                    const val = parseInt(e.target.value, 10);
                    if (!isNaN(val)) {
                      setTemaPeriod?.(Math.min(50, Math.max(1, val)));
                    }
                  }}
                  className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono tabular-nums"
                />
                <span className="text-[10px] text-gray-400 dark:text-slate-500 mt-1 block leading-snug">
                  Период сглаживания (9 по умолчанию)
                </span>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs text-gray-500 dark:text-slate-400 font-semibold block">
                    Баров для LONG:
                  </label>
                  <span className="text-[10px] text-emerald-600 dark:text-emerald-400 font-mono tabular-nums">1–10</span>
                </div>
                <input
                  type="number"
                  min={1}
                  max={10}
                  step={1}
                  value={temaLongBars}
                  onChange={(e) => {
                    const val = parseInt(e.target.value, 10);
                    if (!isNaN(val)) {
                      setTemaLongBars?.(Math.min(10, Math.max(1, val)));
                    }
                  }}
                  className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono tabular-nums"
                />
                <span className="text-[10px] text-gray-400 dark:text-slate-500 mt-1 block leading-snug">
                  Закрытых баров роста подряд для входа в лонг
                </span>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs text-gray-500 dark:text-slate-400 font-semibold block">
                    Баров для SHORT:
                  </label>
                  <span className="text-[10px] text-rose-600 dark:text-rose-400 font-mono tabular-nums">1–10</span>
                </div>
                <input
                  type="number"
                  min={1}
                  max={10}
                  step={1}
                  value={temaShortBars}
                  onChange={(e) => {
                    const val = parseInt(e.target.value, 10);
                    if (!isNaN(val)) {
                      setTemaShortBars?.(Math.min(10, Math.max(1, val)));
                    }
                  }}
                  className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono tabular-nums"
                />
                <span className="text-[10px] text-gray-400 dark:text-slate-500 mt-1 block leading-snug">
                  Закрытых баров падения подряд для входа в шорт
                </span>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs text-gray-500 dark:text-slate-400 font-semibold block">
                    Выход при флэте:
                  </label>
                  <span className="text-[10px] text-gray-500 dark:text-slate-400 font-mono tabular-nums">0–10</span>
                </div>
                <input
                  type="number"
                  min={0}
                  max={10}
                  step={1}
                  value={temaFlatExitBars}
                  onChange={(e) => {
                    const val = parseInt(e.target.value, 10);
                    if (!isNaN(val)) {
                      setTemaFlatExitBars?.(Math.min(10, Math.max(0, val)));
                    }
                  }}
                  className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono tabular-nums"
                />
                <span className="text-[10px] text-gray-400 dark:text-slate-500 mt-1 block leading-snug">
                  Горизонтальных баров до выхода в кэш (0 = откл.)
                </span>
              </div>
            </div>

            <div className="p-2.5 rounded-xl bg-white/80 dark:bg-slate-900/60 border border-gray-200/80 dark:border-slate-700/70 text-[11px] text-gray-600 dark:text-slate-400 leading-relaxed">
              Сигнал формируется строго на закрытии N-го подтверждающего бара и действует до открытия следующего бара. В режиме <strong className="text-gray-800 dark:text-slate-200">Both</strong> противоположный сигнал разворачивает позицию, а выход при флэте закрывает её в кэш без разворота. Для <strong className="text-gray-800 dark:text-slate-200">Bias</strong> проверяется полная серия последних N баров наклона.
            </div>
          </div>
        )}
      </div>

      {/* Warning when no indicators are active */}
      {strategies.length === 0 && (
        <div className="p-4 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200 flex items-start gap-3 shadow-xs">
          <ShieldAlert className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
          <div className="text-xs space-y-1">
            <span className="font-bold text-sm block text-amber-900 dark:text-amber-100">
              Внимание: Все индикаторы отключены
            </span>
            <p className="text-amber-800 dark:text-amber-300">
              Для генерации торговых сигналов включите хотя бы одну стратегию (Скользящие средние MA, MACD, Гистограмму MACD, RSI, Волны Эллиотта или TEMA). Без активных стратегий робот не сможет совершать сделки.
            </p>
          </div>
        </div>
      )}
    </div>
  );
};

export const MultikStep4SignalsRisk: React.FC<Pick<MultikStepProps,
  'botType' |
  'strategies' | 'strategyWeights' | 'setStrategyWeights' | 'signalCombineMode' | 'setSignalCombineMode' | 
  'maxPositionPercent' | 'setMaxPositionPercent' | 'dailyLossLimit' | 'setDailyLossLimit' | 'adverseExitPercent' | 'setAdverseExitPercent' |
  'useTrailingStop' | 'setUseTrailingStop' | 'useBreakeven' | 'setUseBreakeven' | 'breakevenPercent' | 'setBreakevenPercent' |
  'useBias' | 'setUseBias' |
  'maxContracts' | 'setMaxContracts' | 'avoidClearingMinutes' | 'setAvoidClearingMinutes' |
  'closeBeforeExpirationDays' | 'setCloseBeforeExpirationDays' | 'autoCloseOnExpiration' | 'setAutoCloseOnExpiration' |
  'selectedSecurity'>> = ({
  botType = 'multik',
  strategies = [],
  strategyWeights = {},
  setStrategyWeights,
  signalCombineMode,
  setSignalCombineMode,
  maxPositionPercent,
  setMaxPositionPercent,
  dailyLossLimit,
  setDailyLossLimit,
  adverseExitPercent = 0.7,
  setAdverseExitPercent,
  useTrailingStop = false,
  setUseTrailingStop,
  useBreakeven = false,
  setUseBreakeven,
  breakevenPercent = 1.5,
  setBreakevenPercent,
  useBias = false,
  setUseBias,
  maxContracts,
  setMaxContracts,
  avoidClearingMinutes = 2,
  setAvoidClearingMinutes,
  closeBeforeExpirationDays = 1,
  setCloseBeforeExpirationDays,
  autoCloseOnExpiration = true,
  setAutoCloseOnExpiration,
  allowMinOneContract = false,
  setAllowMinOneContract,
  selectedSecurity,
}) => {
  const isFutures = botType === 'futures';
  const modes = [
    { id: 'any', label: 'ANY (Любой импульс)', desc: 'Срабатывает при сигнале любого одного индикатора (для фильтрации пилы задайте гистерезис в MA Cross / MACD)' },
    { id: 'all', label: 'ALL (Полное согласие)', desc: 'Импульс индикатора должен быть подтверждён трендовыми состояниями всех остальных активных стратегий' },
    { id: 'majority', label: 'MAJORITY (Голосование по тренду)', desc: 'Импульс индикатора вступает в силу, если большинство активных стратегий подтверждают это направление по тренду' },
    { id: 'weighted', label: 'WEIGHTED (Взвешенный)', desc: 'Сумма весов импульса и подтверждающих трендов активных стратегий превышает порог уверенности' },
  ];

  const getStrategyMeta = (strat: string) => {
    if (strat.startsWith('ma_')) {
      return {
        name: strat === 'ma_cross' ? 'MA Cross (Пересечение)' : `MA Divergence (Дистанция в ${isFutures ? 'пт.' : '₽'})`,
        category: 'Скользящие средние',
        icon: Sliders,
        color: 'text-indigo-600 dark:text-indigo-400',
      };
    }
    if (strat === 'macd') {
      return {
        name: 'MACD (Линии тренда)',
        category: 'Схождение / Расхождение',
        icon: BarChart2,
        color: 'text-purple-600 dark:text-purple-400',
      };
    }
    if (strat === 'macd_hist') {
      return {
        name: 'MACD Histogram (Гистограмма)',
        category: 'Импульс разворота',
        icon: Layers,
        color: 'text-cyan-600 dark:text-cyan-400',
      };
    }
    if (strat === 'rsi') {
      return {
        name: 'RSI (Осциллятор)',
        category: 'Зоны перекупленности',
        icon: Activity,
        color: 'text-emerald-600 dark:text-emerald-400',
      };
    }
    if (strat === 'elliott_wave' || strat === 'elliott') {
      return {
        name: 'Волны Эллиотта (Фибо-кластеры)',
        category: 'Волновой анализ + MACD',
        icon: TrendingUp,
        color: 'text-amber-600 dark:text-amber-400',
      };
    }
    if (strat === 'tema') {
      return {
        name: 'TEMA (Тройное эксп. среднее)',
        category: 'Наклон по закрытым барам',
        icon: TrendingUp,
        color: 'text-fuchsia-600 dark:text-fuchsia-400',
      };
    }
    return {
      name: strat,
      category: 'Индикатор',
      icon: Scale,
      color: 'text-gray-600 dark:text-slate-400',
    };
  };

  const activeStrategies = Array.isArray(strategies) ? strategies : [];
  const safeWeights = strategyWeights || {};
  const totalWeight = activeStrategies.reduce((sum, s) => sum + (safeWeights[s] !== undefined ? safeWeights[s] : 1), 0);

  return (
    <div className="space-y-6">
      <div>
        <div className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full border text-xs font-medium mb-2 ${
          isFutures
            ? 'bg-cyan-50 dark:bg-cyan-950/70 text-cyan-700 dark:text-cyan-300 border-cyan-100 dark:border-cyan-800/80'
            : 'bg-purple-50 dark:bg-purple-950/70 text-purple-700 dark:text-purple-300 border-purple-100 dark:border-purple-800/80'
        }`}>
          Шаг 4 из 5 ({isFutures ? 'Futures' : 'Multik'})
        </div>
        <h2 className="text-xl font-bold text-gray-900 dark:text-white">Комбинация сигналов и риск-менеджмент</h2>
        <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
          {isFutures
            ? 'Задайте логику голосования, долю ГО от депозита и защитные правила срочного рынка FORTS.'
            : 'Задайте логику голосования между стратегиями и ограничения по размеру позиции.'}
        </p>
      </div>

      {/* Signal combiner mode */}
      <div className="space-y-2">
        <label className="text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400">
          Логика объединения сигналов (Signal Combiner)
        </label>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {modes.map((m) => {
            const isSel = signalCombineMode === m.id;
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => setSignalCombineMode(m.id as any)}
                className={`p-3.5 rounded-2xl border text-left transition-all cursor-pointer ${
                  isSel
                    ? 'bg-purple-50 dark:bg-purple-950/60 border-purple-500 text-purple-950 dark:text-purple-200'
                    : 'bg-white dark:bg-slate-800/50 border-gray-200 dark:border-slate-700 hover:bg-gray-50 dark:hover:bg-slate-800'
                }`}
              >
                <div className="font-bold text-sm text-gray-900 dark:text-white">{m.label}</div>
                <div className="text-xs text-gray-500 dark:text-slate-400 mt-1">{m.desc}</div>
              </button>
            );
          })}
        </div>
      </div>

      {/* WEIGHTED SETTINGS BLOCK */}
      {signalCombineMode === 'weighted' && (
        <div className="p-4 rounded-2xl bg-purple-50/60 dark:bg-purple-950/30 border border-purple-200/80 dark:border-purple-900/50 space-y-3.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Scale className="w-5 h-5 text-purple-600 dark:text-purple-400 shrink-0" />
              <div>
                <h3 className="font-bold text-sm text-gray-900 dark:text-white">
                  Веса активных стратегий (Strategy Weights)
                </h3>
                <p className="text-xs text-gray-500 dark:text-slate-400">
                  Задайте относительную важность (вес от 1 до 5) для каждого активного индикатора. Сигнал с большим весом имеет решающий голос.
                </p>
              </div>
            </div>
            <span className="text-xs font-mono font-bold px-2.5 py-1 rounded-full bg-purple-100 dark:bg-purple-900/60 text-purple-700 dark:text-purple-300 shrink-0">
              Сумма весов: {totalWeight}
            </span>
          </div>

          {activeStrategies.length === 0 ? (
            <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-xs text-amber-800 dark:text-amber-300 flex items-start gap-2.5">
              <ShieldAlert className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div>
                <span className="font-bold block">На Шаге 3 не включен ни один индикатор!</span>
                Вернитесь назад на Шаг 3 и включите хотя бы один индикатор (Скользящие средние MA, MACD, Гистограмму MACD или RSI), чтобы настроить их веса.
              </div>
            </div>
          ) : (
            <div className="space-y-2.5 pt-1">
              {activeStrategies.map((strat) => {
                const meta = getStrategyMeta(strat);
                const currentWeight = safeWeights[strat] !== undefined ? safeWeights[strat] : 1;
                const weightPct = totalWeight > 0 ? Math.round((currentWeight / totalWeight) * 100) : 0;
                const IconComp = meta.icon;

                return (
                  <div
                    key={strat}
                    className="p-3.5 rounded-xl bg-white dark:bg-slate-900 border border-purple-200/60 dark:border-slate-800 shadow-2xs space-y-2.5"
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <IconComp className={`w-4 h-4 ${meta.color}`} />
                        <div>
                          <span className="font-bold text-xs text-gray-900 dark:text-white block">
                            {meta.name}
                          </span>
                          <span className="text-[10px] text-gray-400 dark:text-slate-400">
                            {meta.category}
                          </span>
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-mono font-bold px-2 py-0.5 rounded-lg bg-purple-50 dark:bg-purple-950/60 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-800">
                          Вес: {currentWeight}
                        </span>
                        <span className="text-[11px] font-mono font-bold text-purple-600 dark:text-purple-400 w-12 text-right">
                          {weightPct}%
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-3">
                      <input
                        type="range"
                        min={1}
                        max={5}
                        step={1}
                        value={currentWeight}
                        onChange={(e) => {
                          const val = Math.max(1, Math.min(5, parseInt(e.target.value) || 1));
                          setStrategyWeights?.((prev) => ({ ...(prev || {}), [strat]: val }));
                        }}
                        className="flex-1 h-2 bg-gray-200 dark:bg-slate-700 rounded-lg appearance-none cursor-pointer accent-purple-600"
                      />
                      <div className="flex items-center gap-1 shrink-0">
                        {[1, 2, 3, 4, 5].map((w) => (
                          <button
                            key={w}
                            type="button"
                            onClick={() => setStrategyWeights?.((prev) => ({ ...(prev || {}), [strat]: w }))}
                            className={`w-6 h-6 rounded-md text-[11px] font-bold font-mono transition-all cursor-pointer ${
                              currentWeight === w
                                ? 'bg-purple-600 text-white shadow-xs'
                                : 'bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 hover:bg-purple-100 dark:hover:bg-purple-950/50'
                            }`}
                          >
                            {w}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                );
              })}

              {activeStrategies.length === 1 && (
                <p className="text-[11px] text-gray-500 dark:text-slate-400 italic pt-1">
                  💡 Совет: Сейчас включен только один индикатор (100% голоса). Для взвешенного голосования включите 2 или более индикаторов на Шаге 3.
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {/* Position size, Daily Loss Limit & Adverse Exit */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/50 border border-gray-200 dark:border-slate-700 space-y-2">
          <label className="text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400 block">
            {isFutures ? 'Макс. позиция (% ГО от депо)' : 'Макс. позиция (% баланса)'}
          </label>
          <div className="flex items-center gap-3">
            <input
              type="range"
              min={5}
              max={100}
              step={5}
              value={maxPositionPercent}
              onChange={(e) => setMaxPositionPercent(Number(e.target.value))}
              className={`flex-1 ${isFutures ? 'accent-cyan-600' : 'accent-purple-600'}`}
            />
            <span className={`font-mono font-bold text-base w-12 text-right ${
              isFutures ? 'text-cyan-600 dark:text-cyan-400' : 'text-purple-600 dark:text-purple-400'
            }`}>
              {maxPositionPercent}%
            </span>
          </div>
          <p className="text-[11px] text-gray-400 dark:text-slate-500">
            {isFutures
              ? `Доля свободного депозита под ГО${selectedSecurity?.initialMargin ? ` (ГО 1 контр. ≈ ${Math.round(selectedSecurity.initialMargin).toLocaleString('ru-RU')} ₽)` : ''}. Если лимит меньше ГО 1 контракта, вход пропускается.`
              : 'Доля депозита на одну открытую сделку.'}
          </p>
          {isFutures && (
            <label className="pt-1 flex items-start gap-2 text-[11px] text-gray-600 dark:text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={Boolean(allowMinOneContract)}
                onChange={(e) => setAllowMinOneContract?.(e.target.checked)}
                className="w-3.5 h-3.5 mt-0.5 accent-cyan-600 rounded cursor-pointer shrink-0"
              />
              <span className="leading-snug">
                Разрешить минимум 1 контракт (игнорировать % лимит при нехватке доли, если хватает депозита на ГО)
              </span>
            </label>
          )}
        </div>

        <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/50 border border-gray-200 dark:border-slate-700 space-y-2">
          <label className="text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400 block">
            Лимит убытка (₽)
          </label>
          <input
            type="number"
            min={0}
            step={500}
            value={dailyLossLimit}
            onChange={(e) => setDailyLossLimit(Math.max(0, parseInt(e.target.value) || 0))}
            placeholder="0 = без лимита"
            className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono"
          />
          <p className="text-[11px] text-gray-400 dark:text-slate-500">
            Заморозка торговли до следующих суток.
          </p>
        </div>

        <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/50 border border-gray-200 dark:border-slate-700 space-y-2">
          <div className="flex items-center justify-between">
            <label className="text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400 block">
              {isFutures ? 'Защита против тренда (% от ГО)' : 'Защита против тренда (%)'}
            </label>
            <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded-full bg-purple-100 dark:bg-purple-900/60 text-purple-700 dark:text-purple-300">
              {adverseExitPercent}%{isFutures ? ' ГО' : ''}
            </span>
          </div>
          <input
            type="number"
            min={0.1}
            max={isFutures ? 1000.0 : 100.0}
            step={isFutures ? 0.5 : 0.1}
            value={adverseExitPercent}
            onChange={(e) => {
              const val = parseFloat(e.target.value);
              const maxVal = isFutures ? 1000.0 : 100.0;
              if (!isNaN(val)) {
                setAdverseExitPercent?.(Math.min(maxVal, Math.max(0.1, val)));
              }
            }}
            className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono"
          />
          <p className="text-[11px] text-gray-400 dark:text-slate-500">
            {isFutures
              ? 'Порог защитного стоп-выхода ADVERSE-EXIT в % от ГО (ROE, без верхнего ограничения при гэпах). Рекомендуется 5–15% ГО (при плече ~10x это ~0.5–1.5% цены).'
              : 'Порог защитного стоп-выхода ADVERSE-EXIT (после срабатывания блокирует повторный вход в ту же сторону до новой свечи).'}
          </p>
          {isFutures && adverseExitPercent < 2.0 && (
            <p className="text-[11px] text-amber-600 dark:text-amber-400 font-medium">
              Внимание: при пороге &lt; 2% от ГО и плече ~10x стоп соответствует движению цены &lt; 0.2% и может часто срабатывать от шума.
            </p>
          )}
        </div>
      </div>

      {/* Trailing Stop & Breakeven Profit Protection */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {/* Trailing Stop */}
        <div className={`p-4 rounded-2xl border transition-all ${
          useTrailingStop
            ? 'bg-indigo-50/70 dark:bg-indigo-950/40 border-indigo-400 dark:border-indigo-700 shadow-2xs'
            : 'bg-white dark:bg-slate-800/60 border-gray-200 dark:border-slate-700'
        }`}>
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-bold text-sm text-gray-900 dark:text-white">
                  Трейлинг ADVERSE-EXIT
                </span>
                <span className="text-[10px] px-2 py-0.5 rounded-full font-bold uppercase bg-indigo-100 dark:bg-indigo-900/70 text-indigo-700 dark:text-indigo-300">
                  Стоп за пиком
                </span>
              </div>
              <p className="text-xs text-gray-500 dark:text-slate-400 leading-relaxed">
                Подтягивает порог защитного выхода ({adverseExitPercent}%{isFutures ? ' от ГО' : ''}) вслед за лучшей достигнутой ценой в сделке только в сторону уменьшения риска. При закрытии по Трейлингу включаются кулдаун и блокировка повторного входа в ту же сторону до открытия новой свечи.
              </p>
            </div>
            <input
              type="checkbox"
              checked={Boolean(useTrailingStop)}
              onChange={(e) => setUseTrailingStop?.(e.target.checked)}
              className="w-5 h-5 mt-0.5 accent-indigo-600 rounded cursor-pointer shrink-0"
            />
          </div>
        </div>

        {/* Breakeven / Intra-trend Take-Profit */}
        <div className={`p-4 rounded-2xl border transition-all space-y-3 ${
          useBreakeven
            ? 'bg-emerald-50/70 dark:bg-emerald-950/40 border-emerald-400 dark:border-emerald-700 shadow-2xs'
            : 'bg-white dark:bg-slate-800/60 border-gray-200 dark:border-slate-700'
        }`}>
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-bold text-sm text-gray-900 dark:text-white">
                  Защита накопленной прибыли (Breakeven)
                </span>
                <span className="text-[10px] px-2 py-0.5 rounded-full font-bold uppercase bg-emerald-100 dark:bg-emerald-900/70 text-emerald-700 dark:text-emerald-300">
                  {isFutures ? '0.1% – 1000% ГО' : '0.1% – 100%'}
                </span>
              </div>
              <p className="text-xs text-gray-500 dark:text-slate-400 leading-relaxed">
                {isFutures
                  ? <>Фиксирует прибыль внутри тренда при достижении заданного % от ГО (ROE, например 10–30% ГО при плече ~10x). Выход по Breakeven работает <strong>без кулдауна</strong> и позволяет дальше заходить в любом направлении по Post-Adverse Bias.</>
                  : <>Фиксирует прибыль внутри тренда при достижении заданного % (эффективно в боковике 1–2%). Выход по Breakeven работает <strong>без кулдауна</strong> и позволяет дальше заходить в любом направлении по Post-Adverse Bias.</>}
              </p>
            </div>
            <input
              type="checkbox"
              checked={Boolean(useBreakeven)}
              onChange={(e) => setUseBreakeven?.(e.target.checked)}
              className="w-5 h-5 mt-0.5 accent-emerald-600 rounded cursor-pointer shrink-0"
            />
          </div>

          {useBreakeven && (
            <div className="pt-2 border-t border-emerald-200/60 dark:border-emerald-800/60 flex items-center justify-between gap-3">
              <label className="text-xs font-semibold text-gray-700 dark:text-slate-300">
                {isFutures ? 'Порог фиксации прибыли (% от ГО):' : 'Порог фиксации прибыли (%):'}
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={0.1}
                  max={isFutures ? 1000.0 : 100.0}
                  step={isFutures ? 0.5 : 0.1}
                  value={breakevenPercent}
                  onChange={(e) => {
                    const val = parseFloat(e.target.value);
                    const maxVal = isFutures ? 1000.0 : 100.0;
                    if (!isNaN(val)) {
                      setBreakevenPercent?.(Math.min(maxVal, Math.max(0.1, val)));
                    }
                  }}
                  className="w-28 px-3 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-emerald-300 dark:border-emerald-700 text-sm font-bold font-mono text-emerald-700 dark:text-emerald-300 text-right"
                />
                <span className="text-xs font-mono font-bold text-emerald-600 dark:text-emerald-400">
                  {isFutures ? '% ГО' : '%'}
                </span>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* First-Trade Bias Entry */}
      <div className={`p-4 rounded-2xl border transition-all ${
        useBias
          ? 'bg-purple-50/70 dark:bg-purple-950/40 border-purple-400 dark:border-purple-700 shadow-2xs'
          : 'bg-white dark:bg-slate-800/60 border-gray-200 dark:border-slate-700'
      }`}>
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-bold text-sm text-gray-900 dark:text-white">
                Вход по текущему тренду (Bias) для первой сделки
              </span>
              <span className="text-[10px] px-2 py-0.5 rounded-full font-bold uppercase bg-purple-100 dark:bg-purple-900/70 text-purple-700 dark:text-purple-300">
                1-я сделка
              </span>
            </div>
            <p className="text-xs text-gray-500 dark:text-slate-400 leading-relaxed">
              Не ждать нового пересечения линий при запуске: если активные индикаторы MA и MACD вместе показывают бычий тренд (Bullish) — сразу дать сигнал <strong>BUY</strong>, если медвежий (Bearish) — сигнал <strong>SELL</strong>. Если настроен только один параметр, вход выполняется по его текущему тренду. Действует строго на первую сделку.
            </p>
          </div>
          <input
            type="checkbox"
            checked={Boolean(useBias)}
            onChange={(e) => setUseBias?.(e.target.checked)}
            className="w-5 h-5 mt-0.5 accent-purple-600 rounded cursor-pointer shrink-0"
          />
        </div>
      </div>

      {/* FORTS Futures Risk & Clearing Controls */}
      {isFutures && (
        <div className="p-4 rounded-2xl bg-cyan-50/70 dark:bg-cyan-950/25 border border-cyan-200 dark:border-cyan-800/60 space-y-4">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="flex items-center gap-2">
              <CalendarClock className="w-5 h-5 text-cyan-600 dark:text-cyan-400 shrink-0" />
              <div>
                <h3 className="font-bold text-sm text-gray-900 dark:text-white">
                  Параметры срочного рынка FORTS (SPBFUT)
                </h3>
                <p className="text-xs text-gray-500 dark:text-slate-400">
                  Ограничения по контрактам, клирингу и экспирации фьючерса
                </p>
              </div>
            </div>
            {selectedSecurity && (
              <div className="flex items-center gap-2 text-[11px] font-mono bg-white/80 dark:bg-slate-900/70 px-2.5 py-1 rounded-xl border border-cyan-200/80 dark:border-cyan-800/60 text-cyan-800 dark:text-cyan-200">
                <span>ГО: {selectedSecurity.initialMargin ? `${Math.round(selectedSecurity.initialMargin).toLocaleString('ru-RU')} ₽` : 'авто'}</span>
                <span>•</span>
                <span>Ст. шага: {selectedSecurity.stepPrice ? `${selectedSecurity.stepPrice} ₽` : 'авто'}</span>
                {selectedSecurity.expirationDate && (
                  <>
                    <span>•</span>
                    <span>Эксп.: {selectedSecurity.expirationDate}</span>
                  </>
                )}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="p-3.5 rounded-xl bg-white dark:bg-slate-900/80 border border-cyan-200/70 dark:border-slate-700 space-y-1.5">
              <label className="text-xs font-bold text-gray-700 dark:text-slate-200 block">
                Макс. контрактов (лимит):
              </label>
              <input
                type="number"
                min={0}
                step={1}
                value={maxContracts ?? ''}
                onChange={(e) => {
                  const raw = parseInt(e.target.value, 10);
                  setMaxContracts?.(Number.isFinite(raw) && raw > 0 ? raw : undefined);
                }}
                placeholder="Без лимита"
                className="w-full px-3 py-1.5 rounded-xl bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono"
              />
              <span className="text-[10px] text-gray-400 dark:text-slate-500 block">
                Пусто или 0 — расчёт автоматически от ГО и % баланса.
              </span>
            </div>

            <div className="p-3.5 rounded-xl bg-white dark:bg-slate-900/80 border border-cyan-200/70 dark:border-slate-700 space-y-1.5">
              <label className="text-xs font-bold text-gray-700 dark:text-slate-200 block">
                Буфер до клиринга (мин.):
              </label>
              <input
                type="number"
                min={0}
                max={15}
                step={1}
                value={avoidClearingMinutes}
                onChange={(e) => {
                  const raw = parseInt(e.target.value, 10);
                  setAvoidClearingMinutes?.(Number.isFinite(raw) ? Math.min(15, Math.max(0, raw)) : 2);
                }}
                className="w-full px-3 py-1.5 rounded-xl bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono"
              />
              <span className="text-[10px] text-gray-400 dark:text-slate-500 block">
                Пауза новых входов перед 14:00 и 18:50 МСК (0–15 мин).
              </span>
            </div>

            <div className="p-3.5 rounded-xl bg-white dark:bg-slate-900/80 border border-cyan-200/70 dark:border-slate-700 space-y-1.5">
              <label className="text-xs font-bold text-gray-700 dark:text-slate-200 block">
                Запрет входа до экспирации (дн.):
              </label>
              <input
                type="number"
                min={0}
                max={30}
                step={1}
                value={closeBeforeExpirationDays}
                onChange={(e) => {
                  const raw = parseInt(e.target.value, 10);
                  setCloseBeforeExpirationDays?.(Number.isFinite(raw) ? Math.min(30, Math.max(0, raw)) : 1);
                }}
                className="w-full px-3 py-1.5 rounded-xl bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-sm font-bold font-mono"
              />
              <span className="text-[10px] text-gray-400 dark:text-slate-500 block">
                Блокирует новые входы (и запускает автозакрытие, если оно включено) за N дней до экспирации.
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-stretch">
            <label className="p-3.5 rounded-xl bg-white dark:bg-slate-900/80 border border-cyan-200/70 dark:border-slate-700 flex items-start justify-between gap-3 cursor-pointer">
              <div>
                <div className="font-bold text-xs text-gray-900 dark:text-white">
                  Автозакрытие за N дн. до экспирации
                </div>
                <p className="text-[10px] text-gray-400 dark:text-slate-500 mt-0.5 leading-snug">
                  Принудительно закроет открытую позицию за {closeBeforeExpirationDays} дн. до экспирации (совпадает с порогом запрета входов). Рекомендуется держать включённым.
                </p>
              </div>
              <input
                type="checkbox"
                checked={Boolean(autoCloseOnExpiration)}
                onChange={(e) => setAutoCloseOnExpiration?.(e.target.checked)}
                className="w-4 h-4 mt-0.5 accent-cyan-600 rounded cursor-pointer shrink-0"
              />
            </label>

            <div className="p-3.5 rounded-xl bg-white dark:bg-slate-900/80 border border-cyan-200/70 dark:border-slate-700 flex flex-col justify-between gap-1.5">
              <div className="font-bold text-xs text-gray-900 dark:text-white">
                Биржевая спецификация контракта (автоматически)
              </div>
              <p className="text-[10px] text-gray-400 dark:text-slate-500 leading-snug">
                Шаг цены, стоимость шага и ГО получаются строго от брокера и MOEX ISS. Без актуальной биржевой спецификации выставление заявок блокируется во избежание реджектов.
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
