import React, { useState, useEffect } from 'react';
import { 
  Calculator, 
  TrendingDown, 
  Target, 
  Wallet, 
  ShieldCheck, 
  AlertTriangle, 
  Sparkles, 
  ArrowRight,
  Sliders,
  DollarSign,
  Play,
  Layers,
  FlaskConical
} from 'lucide-react';
import { POPULAR_MOEX_STOCKS, fetchMoexTickerInfo } from '../../services/moexApi';
import { simulateMartingaleGrid } from '../../services/martingaleCalculator';
import { MoexSecurity, BotConfig } from '../../types/bot';
import { formatMoexPrice } from '../../utils/formatPrice';
import { BacktestModal } from '../Modals/BacktestModal';

interface MartingaleVisualizerProps {
  onUseConfig: (config: Partial<BotConfig>) => void;
  embedded?: boolean;
  onBacktestConfig?: (config: Partial<BotConfig>) => void;
}

export const MartingaleVisualizer: React.FC<MartingaleVisualizerProps> = ({
  onUseConfig,
  embedded = false,
  onBacktestConfig,
}) => {
  const [selectedTicker, setSelectedTicker] = useState('SBER');
  const [currentPrice, setCurrentPrice] = useState(269.52);
  const [lotSize, setLotSize] = useState(1);
  const [tickerScale, setTickerScale] = useState<number | undefined>(undefined);
  const [E, setE] = useState(50000);
  const [C, setC] = useState(0.8);
  const [P, setP] = useState(1.5);
  const [Z, setZ] = useState(0.8);

  const [hypotheticalDropPct, setHypotheticalDropPct] = useState(6.0);
  const [showBacktestModal, setShowBacktestModal] = useState(false);

  // Update price when ticker changes
  useEffect(() => {
    let isMounted = true;
    const found = POPULAR_MOEX_STOCKS.find((s) => s.ticker === selectedTicker);
    if (found) {
      setCurrentPrice(found.lastPrice);
      setLotSize(found.lotSize);
      setTickerScale(found.scale ?? found.decimals);
    }
    fetchMoexTickerInfo(selectedTicker).then((sec) => {
      if (isMounted && sec && sec.lastPrice) {
        setCurrentPrice(sec.lastPrice);
        setLotSize(sec.lotSize || 1);
        setTickerScale(sec.scale ?? sec.decimals);
      }
    });
    return () => { isMounted = false; };
  }, [selectedTicker]);

  const simulation = simulateMartingaleGrid(
    selectedTicker,
    E,
    C,
    P,
    Z,
    currentPrice,
    lotSize
  );

  const handleRunHistoryCheck = () => {
    const calcConfig: Partial<BotConfig> = {
      ticker: selectedTicker,
      botType: 'antigeil',
      name: `Калькулятор ${selectedTicker}`,
      E,
      C,
      P,
      Z,
      orderType: 'market',
    };
    if (onBacktestConfig) {
      onBacktestConfig(calcConfig);
    } else {
      setShowBacktestModal(true);
    }
  };

  return (
    <div className={embedded ? 'space-y-6' : 'max-w-7xl mx-auto py-6 px-4 sm:px-6 lg:px-8 space-y-6'}>
      
      {/* HEADER */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          {embedded ? (
            <h2 className="text-lg font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <Calculator className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
              <span>Калькулятор лесенки Антигейл</span>
            </h2>
          ) : (
            <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2.5">
              <Calculator className="w-6 h-6 text-indigo-600 dark:text-indigo-400" />
              <span>Калькулятор лесенки Антигейл</span>
            </h1>
          )}
          <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
            Наглядный расчет всех шагов усреднения, средней цены и фиксации прибыли на ваш бюджет E
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={handleRunHistoryCheck}
            className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white dark:bg-slate-800 hover:bg-gray-50 dark:hover:bg-slate-700 text-indigo-600 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-800/70 font-medium text-sm shadow-2xs transition-all whitespace-nowrap cursor-pointer"
          >
            <FlaskConical className="w-4 h-4" />
            <span>Проверить на истории</span>
          </button>

          <button
            onClick={() =>
              onUseConfig({
                ticker: selectedTicker,
                E,
                C,
                P,
                Z,
                name: `Робот ${selectedTicker} (${E.toLocaleString()} ₽)`
              })
            }
            className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 dark:bg-indigo-600 dark:hover:bg-indigo-500 text-white font-medium text-sm shadow-sm active:scale-[0.98] transition-all whitespace-nowrap cursor-pointer"
          >
            <Sparkles className="w-4 h-4" />
            <span>Создать робота с этими параметрами</span>
          </button>
        </div>
      </div>

      {/* CONTROLS BAR */}
      <div className="p-6 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-3xl grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4 shadow-xs transition-colors">
        
        {/* Ticker & Price */}
        <div>
          <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-2">
            Акция:
          </label>
          <select
            value={selectedTicker}
            onChange={(e) => setSelectedTicker(e.target.value)}
            className="w-full px-3 py-2.5 rounded-xl bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-gray-900 dark:text-slate-100 font-bold text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:bg-white dark:focus:bg-slate-800"
          >
            {POPULAR_MOEX_STOCKS.map((s) => (
              <option key={s.ticker} value={s.ticker}>
                {s.ticker} ({s.shortName}) — {formatMoexPrice(s.lastPrice, s.scale ?? s.decimals)} ₽
              </option>
            ))}
          </select>
          <div className="text-[11px] text-gray-500 dark:text-slate-400 mt-1">
            1 лот = {lotSize} шт. ({formatMoexPrice(lotSize * currentPrice, tickerScale)} ₽)
          </div>
        </div>

        {/* Wallet E */}
        <div>
          <div className="flex justify-between items-center mb-2">
            <label className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400">
              Кошелек E (₽):
            </label>
            <span className="text-xs font-bold text-indigo-600 dark:text-indigo-400 font-mono">
              {E.toLocaleString('ru-RU')} ₽
            </span>
          </div>
          <input
            type="range"
            min={10000}
            max={300000}
            step={5000}
            value={E}
            onChange={(e) => setE(Number(e.target.value))}
            className="w-full h-2 bg-gray-200 dark:bg-slate-700 rounded-lg appearance-none cursor-pointer accent-indigo-600"
          />
          <div className="flex justify-between text-[10px] text-gray-400 dark:text-slate-400 mt-1">
            <span>10 тыс ₽</span>
            <span>300 тыс ₽</span>
          </div>
        </div>

        {/* Drop P% */}
        <div>
          <div className="flex justify-between items-center mb-2">
            <label className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400">
              Шаг падения (P%):
            </label>
            <span className="text-xs font-bold text-rose-600 dark:text-rose-400 font-mono">
              -{P.toFixed(1)}%
            </span>
          </div>
          <input
            type="range"
            min={0.5}
            max={5.0}
            step={0.1}
            value={P}
            onChange={(e) => setP(Number(e.target.value))}
            className="w-full h-2 bg-gray-200 dark:bg-slate-700 rounded-lg appearance-none cursor-pointer accent-rose-600"
          />
          <div className="flex justify-between text-[10px] text-gray-400 dark:text-slate-400 mt-1">
            <span>0.5%</span>
            <span>5.0%</span>
          </div>
        </div>

        {/* Multiplier C */}
        <div>
          <div className="flex justify-between items-center mb-2">
            <label className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400">
              Множитель (C):
            </label>
            <span className="text-xs font-bold text-amber-600 dark:text-amber-400 font-mono">
              {C.toFixed(2)}x
            </span>
          </div>
          <input
            type="range"
            min={0.1}
            max={1.0}
            step={0.05}
            value={C}
            onChange={(e) => setC(Number(e.target.value))}
            className="w-full h-2 bg-gray-200 dark:bg-slate-700 rounded-lg appearance-none cursor-pointer accent-amber-600"
          />
          <div className="flex justify-between text-[10px] text-gray-400 dark:text-slate-400 mt-1">
            <span>0.1x</span>
            <span>1.0x</span>
          </div>
        </div>

        {/* Take Profit Z% */}
        <div>
          <div className="flex justify-between items-center mb-2">
            <label className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400">
              Тейк-профит (Z%):
            </label>
            <span className="text-xs font-bold text-emerald-600 dark:text-emerald-400 font-mono">
              +{Z.toFixed(1)}%
            </span>
          </div>
          <input
            type="range"
            min={0.2}
            max={5.0}
            step={0.1}
            value={Z}
            onChange={(e) => setZ(Number(e.target.value))}
            className="w-full h-2 bg-gray-200 dark:bg-slate-700 rounded-lg appearance-none cursor-pointer accent-emerald-600"
          />
          <div className="flex justify-between text-[10px] text-gray-400 dark:text-slate-400 mt-1">
            <span>0.2%</span>
            <span>5.0%</span>
          </div>
        </div>

      </div>

      {/* SUMMARY DIAGNOSTICS */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        
        <div className="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent shadow-xs space-y-2 transition-colors">
          <span className="text-xs text-gray-500 dark:text-slate-400 font-semibold uppercase tracking-wider">
            Запас прочности стратегии:
          </span>
          <div className="text-2xl font-bold text-emerald-600 dark:text-emerald-400 font-mono">
            {simulation.maxSteps} усреднений
          </div>
          <p className="text-xs text-gray-600 dark:text-slate-400">
            Робот выдержит непрерывное падение цены на{' '}
            <strong className="text-gray-900 dark:text-white">-{simulation.maxDropAllowedPct.toFixed(1)}%</strong> без превышения кошелька E.
          </p>
        </div>

        <div className="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent shadow-xs space-y-2 transition-colors">
          <span className="text-xs text-gray-500 dark:text-slate-400 font-semibold uppercase tracking-wider">
            Стартовый вход (M):
          </span>
          <div className="text-2xl font-bold text-gray-900 dark:text-white font-mono">
            {simulation.initialM.toFixed(0)} ₽
          </div>
          <p className="text-xs text-gray-600 dark:text-slate-400">
            Покупка <strong className="text-gray-900 dark:text-white">{simulation.firstQuantity} акций</strong> ({Math.floor(simulation.firstQuantity / lotSize)} лот) на сумму {simulation.firstCost.toFixed(2)} ₽.
          </p>
        </div>

        <div className="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent shadow-xs space-y-2 transition-colors">
          <span className="text-xs text-gray-500 dark:text-slate-400 font-semibold uppercase tracking-wider">
            Потенциал прибыли за 1 цикл:
          </span>
          <div className="text-2xl font-bold text-indigo-600 dark:text-indigo-400 font-mono">
            +{simulation.steps[0]?.profitIfHit.toFixed(2)} ₽ .. +{(simulation.steps[simulation.steps.length - 1]?.profitIfHit || 0).toFixed(2)} ₽
          </div>
          <p className="text-xs text-gray-600 dark:text-slate-400">
            Каждый закрытый тейк-профит приносит чистую прибыль и мгновенно перезапускает новый цикл.
          </p>
        </div>
      </div>

      {/* LADDER TABLE */}
      <div className="p-6 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-3xl shadow-xs space-y-4 transition-colors">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-bold text-gray-900 dark:text-white flex items-center gap-2">
            <Layers className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
            <span>Таблица шагов усреднения и снижения средней цены</span>
          </h2>
          <span className="text-xs text-gray-500 dark:text-slate-400">
            Алгоритм строго соответствует Python LongBot
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-gray-50 dark:bg-slate-800/80 text-gray-500 dark:text-slate-400 uppercase tracking-wider border-b border-gray-200 dark:border-slate-700">
              <tr>
                <th className="py-3 px-4">Шаг</th>
                <th className="py-3 px-4">Цена акции</th>
                <th className="py-3 px-4">Падение от старта</th>
                <th className="py-3 px-4">Докупка</th>
                <th className="py-3 px-4">Всего акций</th>
                <th className="py-3 px-4">Средняя цена</th>
                <th className="py-3 px-4 text-emerald-700 dark:text-emerald-400">Тейк-профит (+{Z}%)</th>
                <th className="py-3 px-4 text-right">Профит цикла</th>
                <th className="py-3 px-4 text-right">Занято в E</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-slate-800 font-mono">
              {simulation.steps.map((st) => (
                <tr
                  key={st.step}
                  className={`hover:bg-gray-50 dark:hover:bg-slate-800/60 transition-colors ${
                    st.step === 0 ? 'bg-indigo-50/40 dark:bg-indigo-950/40' : ''
                  }`}
                >
                  <td className="py-3 px-4 font-bold text-gray-700 dark:text-slate-300">
                    {st.step === 0 ? 'Старт' : `#${st.step}`}
                  </td>
                  <td className="py-3 px-4 text-gray-900 dark:text-white font-semibold">
                    {formatMoexPrice(st.price, tickerScale)} ₽
                  </td>
                  <td className="py-3 px-4 text-rose-600 dark:text-rose-400">
                    {st.totalDropPct === 0 ? '0.0%' : `-${st.totalDropPct.toFixed(1)}%`}
                  </td>
                  <td className="py-3 px-4 text-gray-700 dark:text-slate-300">
                    +{st.buyQuantity} шт. ({st.buyCost.toFixed(0)} ₽)
                  </td>
                  <td className="py-3 px-4 text-gray-600 dark:text-slate-400">
                    {st.totalQuantity} шт. ({st.totalInvested.toFixed(0)} ₽)
                  </td>
                  <td className="py-3 px-4 text-indigo-600 dark:text-indigo-400 font-bold">
                    {formatMoexPrice(st.averagePrice, tickerScale)} ₽
                  </td>
                  <td className="py-3 px-4 text-emerald-600 dark:text-emerald-400 font-bold">
                    {formatMoexPrice(st.takeProfitPrice, tickerScale)} ₽
                  </td>
                  <td className="py-3 px-4 text-right text-emerald-600 dark:text-emerald-400 font-bold">
                    +{st.profitIfHit.toFixed(2)} ₽
                  </td>
                  <td className="py-3 px-4 text-right text-gray-500 dark:text-slate-400">
                    {st.walletUsedPct.toFixed(1)}%
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {!onBacktestConfig && (
        <BacktestModal
          isOpen={showBacktestModal}
          onClose={() => setShowBacktestModal(false)}
          config={{
            ticker: selectedTicker,
            botType: 'antigeil',
            name: `Калькулятор ${selectedTicker}`,
            E,
            C,
            P,
            Z,
            orderType: 'market',
          }}
        />
      )}

    </div>
  );
};
