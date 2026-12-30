import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Layers,
  ShieldCheck,
} from 'lucide-react';
import { AntigeilRiskMode } from '../../types/bot';
import { POPULAR_MOEX_STOCKS, fetchMoexTickerInfo } from '../../services/moexApi';
import { simulateMartingaleGrid } from '../../services/martingaleCalculator';
import { formatMoexPrice } from '../../utils/formatPrice';

interface AntigeilForwardGridCardProps {
  ticker: string;
  E: number;
  P: number;
  Z: number;
  C: number;
  riskMode: AntigeilRiskMode;
  referencePrice?: number;
}

export const AntigeilForwardGridCard: React.FC<AntigeilForwardGridCardProps> = ({
  ticker,
  E,
  P,
  Z,
  C,
  riskMode,
  referencePrice,
}) => {
  const cleanTicker = (ticker || 'SBER').trim().toUpperCase();
  const initialStock = POPULAR_MOEX_STOCKS.find((s) => s.ticker === cleanTicker);

  const [currentPrice, setCurrentPrice] = useState<number>(
    referencePrice && referencePrice > 0
      ? referencePrice
      : initialStock?.lastPrice || 100
  );
  const [lotSize, setLotSize] = useState<number>(initialStock?.lotSize || 1);
  const [priceScale, setPriceScale] = useState<number | undefined>(
    initialStock?.scale ?? initialStock?.decimals
  );
  const [isPriceLive, setIsPriceLive] = useState<boolean>(false);
  const [expanded, setExpanded] = useState<boolean>(false);

  useEffect(() => {
    let active = true;
    const preset = POPULAR_MOEX_STOCKS.find((s) => s.ticker === cleanTicker);
    if (preset) {
      setCurrentPrice(preset.lastPrice);
      setLotSize(preset.lotSize || 1);
      setPriceScale(preset.scale ?? preset.decimals);
      setIsPriceLive(false);
    } else if (referencePrice && referencePrice > 0) {
      setCurrentPrice(referencePrice);
      setIsPriceLive(false);
    }

    fetchMoexTickerInfo(cleanTicker)
      .then((sec) => {
        if (!active || !sec || !sec.lastPrice || sec.lastPrice <= 0) return;
        setCurrentPrice(sec.lastPrice);
        setLotSize(sec.lotSize || 1);
        setPriceScale(sec.scale ?? sec.decimals);
        setIsPriceLive(true);
      })
      .catch(() => {
        // Keep fallback price silently
      });

    return () => {
      active = false;
    };
  }, [cleanTicker]);

  useEffect(() => {
    if (!isPriceLive && referencePrice && referencePrice > 0) {
      setCurrentPrice(referencePrice);
    }
  }, [isPriceLive, referencePrice]);

  const effectiveC = riskMode === 'high' ? 1.0 : C;

  const simulation = useMemo(
    () =>
      simulateMartingaleGrid(
        cleanTicker,
        Math.max(1000, E || 50000),
        effectiveC,
        P,
        Z,
        Math.max(0.01, currentPrice),
        Math.max(1, lotSize),
        riskMode
      ),
    [cleanTicker, E, effectiveC, P, Z, currentPrice, lotSize, riskMode]
  );

  const lastStep =
    simulation.steps.length > 0
      ? simulation.steps[simulation.steps.length - 1]
      : null;

  const bounceFromBottomPct =
    lastStep && lastStep.price > 0
      ? ((lastStep.takeProfitPrice - lastStep.price) / lastStep.price) * 100
      : Z;

  const usedWalletPct = lastStep ? Math.round(lastStep.walletUsedPct) : 0;
  const isCappedPreview =
    riskMode === 'low' &&
    simulation.maxSteps >= 20 &&
    lastStep !== null &&
    lastStep.walletUsedPct < 95;
  const dropMetricLabel =
    riskMode === 'high'
      ? 'Глубина сетки (4 шага)'
      : isCappedPreview
        ? 'Падение за 20 шагов'
        : 'Запас падения до исчерпания E';

  return (
    <div
      data-testid="antigeil-forward-grid-card"
      className="rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden"
    >
      {/* Header */}
      <div className="px-4 py-3 border-b border-gray-200/80 dark:border-slate-800 bg-gray-50/70 dark:bg-slate-800/40 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-bold text-gray-900 dark:text-white flex items-center gap-1.5">
            <Layers className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
            <span>Будущая сетка усреднения от текущей цены ({cleanTicker})</span>
          </div>
          <p className="text-[11px] text-gray-500 dark:text-slate-400 mt-0.5">
            Карта риска на случай падения от сегодняшней цены — независимо от прошлого тренда бумаги
          </p>
        </div>

        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:border-indigo-400 text-xs font-medium text-gray-700 dark:text-slate-200 transition-colors cursor-pointer whitespace-nowrap"
        >
          <span>
            {expanded
              ? 'Скрыть шаги сетки'
              : `Показать шаги (${simulation.steps.length})`}
          </span>
          {expanded ? (
            <ChevronUp className="w-3.5 h-3.5" />
          ) : (
            <ChevronDown className="w-3.5 h-3.5" />
          )}
        </button>
      </div>

      {/* 4-column Key Risk Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-px bg-gray-200/80 dark:bg-slate-800 text-xs">
        <div className="p-3 bg-white dark:bg-slate-900">
          <div className="text-[11px] text-gray-500 dark:text-slate-400">
            Опорная цена (Шаг 0)
          </div>
          <div className="text-sm font-bold font-mono tabular-nums text-gray-900 dark:text-white mt-0.5">
            {formatMoexPrice(currentPrice, priceScale)} ₽
          </div>
          <div className="text-[11px] font-mono tabular-nums text-gray-500 dark:text-slate-400">
            Старт: {simulation.firstCost.toLocaleString('ru-RU', { maximumFractionDigits: 0 })} ₽ ({simulation.firstQuantity} шт.)
          </div>
        </div>

        <div className="p-3 bg-white dark:bg-slate-900">
          <div className="text-[11px] text-gray-500 dark:text-slate-400">
            {dropMetricLabel}
          </div>
          <div className="text-sm font-bold font-mono tabular-nums text-rose-600 dark:text-rose-400 mt-0.5">
            −{simulation.maxDropAllowedPct.toFixed(2)}%
          </div>
          <div className="text-[11px] font-mono tabular-nums text-gray-500 dark:text-slate-400">
            {lastStep
              ? `До ${formatMoexPrice(lastStep.price, priceScale)} ₽ · занято ${usedWalletPct}% E`
              : 'Только 1 шаг'}
          </div>
        </div>

        <div className="p-3 bg-white dark:bg-slate-900">
          <div className="text-[11px] text-gray-500 dark:text-slate-400">
            Глубина сетки
          </div>
          <div className="text-sm font-bold font-mono tabular-nums text-indigo-600 dark:text-indigo-400 mt-0.5">
            {simulation.maxSteps} усредн. ({simulation.steps.length} покупок)
          </div>
          <div className="text-[11px] font-mono tabular-nums text-gray-500 dark:text-slate-400">
            {riskMode === 'high' ? 'Высокий риск (до 4 шагов)' : `Шаг −${P}% · C=${effectiveC}x`}
          </div>
        </div>

        <div className="p-3 bg-white dark:bg-slate-900">
          <div className="text-[11px] text-gray-500 dark:text-slate-400">
            Отскок с дна сетки для TP (+{Z}%)
          </div>
          <div className="text-sm font-bold font-mono tabular-nums text-emerald-600 dark:text-emerald-400 mt-0.5">
            +{bounceFromBottomPct.toFixed(2)}%
          </div>
          <div className="text-[11px] font-mono tabular-nums text-gray-500 dark:text-slate-400">
            {lastStep
              ? `Выход @ ${formatMoexPrice(lastStep.takeProfitPrice, priceScale)} ₽`
              : '—'}
          </div>
        </div>
      </div>

      {simulation.warning && (
        <div className="px-4 py-2 border-t border-amber-200/80 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/25 text-[11px] text-amber-900 dark:text-amber-200 flex items-center gap-2">
          <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
          <span>{simulation.warning}</span>
        </div>
      )}

      {expanded && simulation.steps.length > 0 && (
        <div className="border-t border-gray-200 dark:border-slate-800 overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-gray-50/80 dark:bg-slate-800/60 text-[11px] text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-800">
                <th className="py-2 px-3 font-medium">Шаг</th>
                <th className="py-2 px-3 font-medium">Падение</th>
                <th className="py-2 px-3 font-medium">Цена входа</th>
                <th className="py-2 px-3 font-medium">Докупка</th>
                <th className="py-2 px-3 font-medium">Вложено / E</th>
                <th className="py-2 px-3 font-medium">Средняя</th>
                <th className="py-2 px-3 font-medium">Цель TP (+{Z}%)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-slate-800/80 font-mono tabular-nums">
              {simulation.steps.map((s) => (
                <tr
                  key={s.step}
                  className="hover:bg-gray-50/70 dark:hover:bg-slate-800/40"
                >
                  <td className="py-2 px-3 font-semibold text-gray-900 dark:text-white">
                    {s.step === 0 ? 'Старт (#0)' : `Шаг #${s.step}`}
                  </td>
                  <td className="py-2 px-3 text-rose-600 dark:text-rose-400">
                    {s.step === 0 ? '0.00%' : `−${s.totalDropPct.toFixed(2)}%`}
                  </td>
                  <td className="py-2 px-3 text-gray-900 dark:text-white">
                    {formatMoexPrice(s.price, priceScale)} ₽
                  </td>
                  <td className="py-2 px-3 text-gray-700 dark:text-slate-300">
                    {s.buyCost.toLocaleString('ru-RU', { maximumFractionDigits: 0 })} ₽ ({s.buyLots} л.)
                  </td>
                  <td className="py-2 px-3 text-gray-700 dark:text-slate-300">
                    {s.totalInvested.toLocaleString('ru-RU', { maximumFractionDigits: 0 })} ₽ ({s.walletUsedPct.toFixed(0)}%)
                  </td>
                  <td className="py-2 px-3 text-gray-900 dark:text-white">
                    {formatMoexPrice(s.averagePrice, priceScale)} ₽
                  </td>
                  <td className="py-2 px-3 text-emerald-600 dark:text-emerald-400 font-semibold">
                    {formatMoexPrice(s.takeProfitPrice, priceScale)} ₽
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="px-3 py-2 bg-gray-50/50 dark:bg-slate-800/30 border-t border-gray-200/70 dark:border-slate-800 text-[11px] text-gray-500 dark:text-slate-400 flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span>
              Ниже показан лёгкий годовой стресс-тест на часовых свечах H1 — используйте его для проверки максимального шага и длительности зависаний.
            </span>
          </div>
        </div>
      )}
    </div>
  );
};
