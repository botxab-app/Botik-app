import React, { useMemo, useRef, useState } from 'react';
import { toBlob, toPng } from 'html-to-image';
import {
  Check,
  Copy,
  Download,
  Image as ImageIcon,
  Loader2,
  TrendingDown,
  TrendingUp,
  X,
} from 'lucide-react';
import { BacktestReport } from '../../types/backtest';

interface BacktestPngCardModalProps {
  isOpen: boolean;
  onClose: () => void;
  report: BacktestReport;
  title?: string;
  authorName?: string;
  startDate?: string;
  endDate?: string;
}

const MODE_SHORT_LABELS: Record<string, string> = {
  tf_closed: 'Свечи ТФ',
  m1_fast: 'M1 Свечи',
  m1_liquidity: 'M1 + Ликвидность',
  ticks_real: 'Тиковый (AllTrades)',
};

export const BacktestPngCardModal: React.FC<BacktestPngCardModalProps> = ({
  isOpen,
  onClose,
  report,
  title,
  authorName,
  startDate,
  endDate,
}) => {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [copiedImage, setCopiedImage] = useState(false);

  const summary = report.summary;
  const dataset = report.dataset;
  const isProfit = summary.net_profit_rub >= 0;

  const resolvedStart =
    startDate || (dataset.start_utc ? dataset.start_utc.slice(0, 10) : '');
  const resolvedEnd =
    endDate || (dataset.end_utc ? dataset.end_utc.slice(0, 10) : '');

  const sparklineGeometry = useMemo(() => {
    const pts = report.equity_curve || [];
    const w = 520;
    const h = 130;
    if (pts.length < 2) {
      return {
        w,
        h,
        line: `0,${h / 2} ${w},${h / 2}`,
        area: `M 0,${h / 2} L ${w},${h / 2} L ${w},${h} L 0,${h} Z`,
        baseY: h / 2,
      };
    }

    const step = Math.max(1, Math.floor(pts.length / 80));
    const sampled = pts.filter((_, idx) => idx % step === 0 || idx === pts.length - 1);
    const values = sampled.map((p) => p.equity);
    const minVal = Math.min(summary.initial_cash, ...values);
    const maxVal = Math.max(summary.initial_cash, ...values);
    const span = Math.max(maxVal - minVal, 1);

    const padY = 10;
    const plotH = h - padY * 2;
    const xAt = (i: number) => (i / (sampled.length - 1)) * w;
    const yAt = (v: number) => padY + plotH - ((v - minVal) / span) * plotH;

    const coords = sampled.map((p, i) => `${xAt(i).toFixed(1)},${yAt(p.equity).toFixed(1)}`);
    const line = coords.join(' ');
    const area = `M 0,${yAt(sampled[0].equity).toFixed(1)} ${sampled
      .slice(1)
      .map((p, i) => `L ${xAt(i + 1).toFixed(1)},${yAt(p.equity).toFixed(1)}`)
      .join(' ')} L ${w},${h} L 0,${h} Z`;

    return {
      w,
      h,
      line,
      area,
      baseY: yAt(summary.initial_cash),
    };
  }, [report.equity_curve, summary.initial_cash]);

  if (!isOpen) return null;

  const fileSlug = `botik-backtest-${(dataset.ticker || 'moex').toLowerCase()}-${report.strategy}`;

  const handleDownloadPng = async () => {
    if (!cardRef.current || isGenerating) return;
    setIsGenerating(true);
    try {
      const dataUrl = await toPng(cardRef.current, {
        cacheBust: true,
        pixelRatio: 2.5,
      });
      const link = document.createElement('a');
      link.download = `${fileSlug}.png`;
      link.href = dataUrl;
      link.click();
    } catch (err) {
      console.warn('Failed to export backtest PNG card:', err);
    } finally {
      setIsGenerating(false);
    }
  };

  const handleCopyPng = async () => {
    if (!cardRef.current || isGenerating) return;
    setIsGenerating(true);
    try {
      const blob = await toBlob(cardRef.current, {
        cacheBust: true,
        pixelRatio: 2.5,
      });
      if (blob && navigator.clipboard && typeof ClipboardItem !== 'undefined') {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        setCopiedImage(true);
        setTimeout(() => setCopiedImage(false), 2500);
        return;
      }
      await handleDownloadPng();
    } catch {
      await handleDownloadPng();
    } finally {
      setIsGenerating(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-4 animate-fadeIn"
      role="dialog"
      aria-modal="true"
      aria-label="Экспорт карточки бэктеста в PNG"
    >
      <div className="w-full max-w-2xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden animate-scaleUp">
        <div className="px-5 py-3.5 border-b border-gray-200 dark:border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-bold text-gray-900 dark:text-white">
            <ImageIcon className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
            <span>Карточка бэктеста для публикации</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-gray-500 hover:text-gray-900 dark:text-slate-400 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 bg-gray-100 dark:bg-slate-950 flex justify-center overflow-x-auto">
          {/* CAPTURE TARGET */}
          <div
            ref={cardRef}
            className="w-[560px] shrink-0 rounded-2xl bg-gradient-to-br from-[#0F172A] via-[#111827] to-[#0B1120] text-white p-6 border border-slate-700/80 shadow-xl space-y-5"
          >
            {/* Card Header */}
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1 min-w-0">
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 rounded-md bg-indigo-500/20 border border-indigo-400/30 text-indigo-300 text-[10px] font-bold tracking-wider uppercase">
                    BOTIK PRO · BACKTEST
                  </span>
                  <span className="text-[11px] text-slate-400 font-mono">
                    {MODE_SHORT_LABELS[report.mode] || report.mode}
                  </span>
                </div>
                <div className="text-lg font-bold text-white truncate">
                  {title ||
                    `${dataset.ticker} • ${
                      report.strategy === 'futures'
                        ? 'Futures'
                        : report.strategy === 'multik'
                          ? 'Multik'
                          : 'Antigeil'
                    }`}
                </div>
                <div className="text-xs text-slate-400 flex items-center gap-2 font-mono">
                  <span className="text-slate-200 font-semibold">
                    {dataset.ticker}
                    {dataset.is_futures || report.strategy === 'futures'
                      ? ` (${dataset.class_code || 'SPBFUT'})`
                      : ''}
                  </span>
                  <span>·</span>
                  <span>{dataset.timeframe}</span>
                  {resolvedStart && resolvedEnd && (
                    <>
                      <span>·</span>
                      <span>
                        {resolvedStart} — {resolvedEnd}
                      </span>
                    </>
                  )}
                </div>
              </div>

              <div className="text-right shrink-0">
                <div className="text-[11px] uppercase tracking-wider text-slate-400">
                  Доходность
                </div>
                <div
                  className={`text-2xl font-extrabold font-mono tabular-nums flex items-center justify-end gap-1 ${
                    isProfit ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  {isProfit ? (
                    <TrendingUp className="w-5 h-5" />
                  ) : (
                    <TrendingDown className="w-5 h-5" />
                  )}
                  <span>
                    {summary.net_profit_pct >= 0 ? '+' : ''}
                    {summary.net_profit_pct.toFixed(2)}%
                  </span>
                </div>
                <div className="text-xs font-mono tabular-nums text-slate-300">
                  {summary.net_profit_rub >= 0 ? '+' : ''}
                  {summary.net_profit_rub.toLocaleString('ru-RU', { maximumFractionDigits: 0 })} ₽
                </div>
              </div>
            </div>

            {/* Equity Sparkline */}
            <div className="rounded-xl bg-slate-900/80 border border-slate-800 p-3">
              <svg
                viewBox={`0 0 ${sparklineGeometry.w} ${sparklineGeometry.h}`}
                className="w-full h-32 overflow-visible"
              >
                <defs>
                  <linearGradient id="bt-share-card-grad" x1="0" y1="0" x2="0" y2="1">
                    <stop
                      offset="0%"
                      stopColor={isProfit ? '#10b981' : '#f43f5e'}
                      stopOpacity="0.35"
                    />
                    <stop
                      offset="100%"
                      stopColor={isProfit ? '#10b981' : '#f43f5e'}
                      stopOpacity="0.02"
                    />
                  </linearGradient>
                </defs>
                <line
                  x1="0"
                  x2={sparklineGeometry.w}
                  y1={sparklineGeometry.baseY}
                  y2={sparklineGeometry.baseY}
                  stroke="#6366f1"
                  strokeDasharray="4 4"
                  strokeWidth="1"
                  opacity="0.55"
                />
                <path d={sparklineGeometry.area} fill="url(#bt-share-card-grad)" />
                <polyline
                  fill="none"
                  stroke={isProfit ? '#10b981' : '#f43f5e'}
                  strokeWidth="2.5"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  points={sparklineGeometry.line}
                />
              </svg>
            </div>

            {/* 4 Metrics Footer */}
            <div className="grid grid-cols-4 gap-3 pt-1">
              <div className="rounded-xl bg-slate-800/50 border border-slate-700/60 p-2.5">
                <div className="text-[10px] text-slate-400">Buy &amp; Hold</div>
                <div className="text-sm font-bold font-mono tabular-nums text-slate-100 mt-0.5">
                  {summary.buy_and_hold_pct >= 0 ? '+' : ''}
                  {summary.buy_and_hold_pct.toFixed(2)}%
                </div>
              </div>
              <div className="rounded-xl bg-slate-800/50 border border-slate-700/60 p-2.5">
                <div className="text-[10px] text-slate-400">Макс. просадка</div>
                <div className="text-sm font-bold font-mono tabular-nums text-rose-400 mt-0.5">
                  -{summary.max_drawdown_pct.toFixed(2)}%
                </div>
              </div>
              <div className="rounded-xl bg-slate-800/50 border border-slate-700/60 p-2.5">
                <div className="text-[10px] text-slate-400">Win Rate / PF</div>
                <div className="text-sm font-bold font-mono tabular-nums text-slate-100 mt-0.5">
                  {summary.win_rate_pct.toFixed(0)}% ·{' '}
                  {summary.profit_factor === 999 ? '∞' : (summary.profit_factor ?? 0).toFixed(1)}
                </div>
              </div>
              <div className="rounded-xl bg-slate-800/50 border border-slate-700/60 p-2.5">
                <div className="text-[10px] text-slate-400">
                  {report.strategy === 'antigeil' ? 'Циклов' : 'Сделок'}
                </div>
                <div className="text-sm font-bold font-mono tabular-nums text-indigo-300 mt-0.5">
                  {report.strategy === 'antigeil'
                    ? summary.cycles_completed ?? summary.total_trades
                    : summary.total_trades}
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between text-[10px] text-slate-500 pt-1 border-t border-slate-800/80">
              <span>
                Капитал: {summary.initial_cash.toLocaleString('ru-RU')} ₽ →{' '}
                {summary.final_equity.toLocaleString('ru-RU', { maximumFractionDigits: 0 })} ₽
              </span>
              <span>{authorName ? `Автор: ${authorName} · ` : ''}botik.online</span>
            </div>
          </div>
        </div>

        <div className="px-5 py-3.5 border-t border-gray-200 dark:border-slate-800 flex items-center justify-end gap-2.5">
          <button
            type="button"
            disabled={isGenerating}
            onClick={handleCopyPng}
            className="px-4 py-2 rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold text-gray-800 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
          >
            {copiedImage ? (
              <>
                <Check className="w-4 h-4 text-emerald-500" />
                <span>Картинка скопирована</span>
              </>
            ) : (
              <>
                <Copy className="w-4 h-4" />
                <span>Копировать в буфер</span>
              </>
            )}
          </button>

          <button
            type="button"
            disabled={isGenerating}
            onClick={handleDownloadPng}
            className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
          >
            {isGenerating ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Download className="w-4 h-4" />
            )}
            <span>Скачать PNG</span>
          </button>
        </div>
      </div>
    </div>
  );
};
