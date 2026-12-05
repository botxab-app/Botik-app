import React, { useMemo, useState } from 'react';
import {
  BacktestCandlePoint,
  BacktestEquityPoint,
  BacktestFillRecord,
} from '../../types/backtest';
import { formatMoexPrice } from '../../utils/formatPrice';

function formatMskShort(isoOrMs: string | number): string {
  try {
    const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
    if (Number.isNaN(d.getTime())) return String(isoOrMs);
    return d.toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Europe/Moscow',
    });
  } catch {
    return String(isoOrMs);
  }
}

interface EquityDrawdownChartProps {
  points: BacktestEquityPoint[];
  initialCash: number;
  priceScale?: number;
}

export const EquityDrawdownChart: React.FC<EquityDrawdownChartProps> = ({
  points,
  initialCash,
  priceScale = 2,
}) => {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const chartData = useMemo(() => {
    if (!points || points.length === 0) return null;
    const width = 880;
    const eqHeight = 220;
    const ddHeight = 68;
    const padL = 68;
    const padR = 16;
    const padT = 14;
    const gap = 16;
    const padB = 26;
    const totalHeight = padT + eqHeight + gap + ddHeight + padB;
    const plotW = width - padL - padR;

    const equities = points.map((p) => p.equity);
    const minEqRaw = Math.min(initialCash, ...equities);
    const maxEqRaw = Math.max(initialCash, ...equities);
    const spanEq = Math.max(maxEqRaw - minEqRaw, Math.max(10, initialCash * 0.01));
    const minEq = minEqRaw - spanEq * 0.08;
    const maxEq = maxEqRaw + spanEq * 0.08;

    const maxDd = Math.max(1, ...points.map((p) => p.drawdown_pct || 0));

    const xAt = (i: number) =>
      points.length === 1 ? padL + plotW / 2 : padL + (i / (points.length - 1)) * plotW;

    const yEqAt = (v: number) =>
      padT + eqHeight - ((v - minEq) / Math.max(1e-6, maxEq - minEq)) * eqHeight;

    const ddTop = padT + eqHeight + gap;
    const yDdAt = (ddPct: number) =>
      ddTop + (Math.min(maxDd, Math.max(0, ddPct)) / maxDd) * ddHeight;

    const eqLinePts = points.map((p, i) => `${xAt(i).toFixed(1)},${yEqAt(p.equity).toFixed(1)}`).join(' ');
    const baseEqY = yEqAt(initialCash);
    const firstX = xAt(0).toFixed(1);
    const lastX = xAt(points.length - 1).toFixed(1);
    const eqAreaPath = `M ${firstX},${yEqAt(points[0].equity).toFixed(1)} ${points
      .slice(1)
      .map((p, idx) => `L ${xAt(idx + 1).toFixed(1)},${yEqAt(p.equity).toFixed(1)}`)
      .join(' ')} L ${lastX},${(padT + eqHeight).toFixed(1)} L ${firstX},${(padT + eqHeight).toFixed(1)} Z`;

    const ddAreaPath = `M ${firstX},${ddTop.toFixed(1)} ${points
      .map((p, idx) => `L ${xAt(idx).toFixed(1)},${yDdAt(p.drawdown_pct || 0).toFixed(1)}`)
      .join(' ')} L ${lastX},${ddTop.toFixed(1)} Z`;

    const finalEquity = points[points.length - 1].equity;
    const isProfitable = finalEquity >= initialCash;

    return {
      width,
      totalHeight,
      padL,
      padR,
      padT,
      eqHeight,
      ddTop,
      ddHeight,
      plotW,
      minEq,
      maxEq,
      maxDd,
      baseEqY,
      eqLinePts,
      eqAreaPath,
      ddAreaPath,
      isProfitable,
      xAt,
      yEqAt,
      yDdAt,
    };
  }, [points, initialCash]);

  if (!chartData || points.length === 0) {
    return (
      <div className="h-64 flex items-center justify-center text-sm text-gray-500 dark:text-slate-400">
        Недостаточно данных для построения кривой доходности.
      </div>
    );
  }

  const activePoint = hoverIdx !== null && points[hoverIdx] ? points[hoverIdx] : points[points.length - 1];
  const activeIdx = hoverIdx !== null && points[hoverIdx] ? hoverIdx : points.length - 1;
  const activeDelta = activePoint.equity - initialCash;
  const activeDeltaPct = initialCash > 0 ? (activeDelta / initialCash) * 100 : 0;

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const relX = ((e.clientX - rect.left) / rect.width) * chartData.width;
    const clamped = Math.max(chartData.padL, Math.min(chartData.padL + chartData.plotW, relX));
    const ratio = (clamped - chartData.padL) / Math.max(1, chartData.plotW);
    const idx = Math.max(0, Math.min(points.length - 1, Math.round(ratio * (points.length - 1))));
    setHoverIdx(idx);
  };

  return (
    <div className="space-y-3">
      {/* Live inspection strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 rounded-xl bg-gray-50 dark:bg-slate-800/70 border border-gray-200/80 dark:border-slate-700/80 text-xs">
        <div className="flex flex-wrap items-center gap-3 text-gray-600 dark:text-slate-300 font-mono tabular-nums">
          <span className="font-semibold text-gray-900 dark:text-white">
            {formatMskShort(activePoint.time || activePoint.ts_ms)} МСК
          </span>
          <span aria-hidden="true" className="text-gray-300 dark:text-slate-600">·</span>
          <span>
            Капитал:{' '}
            <strong className="text-gray-900 dark:text-white">
              {activePoint.equity.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽
            </strong>
          </span>
          <span className={activeDelta >= 0 ? 'text-emerald-600 dark:text-emerald-400 font-semibold' : 'text-rose-600 dark:text-rose-400 font-semibold'}>
            ({activeDelta >= 0 ? '+' : ''}{activeDelta.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽ / {activeDeltaPct >= 0 ? '+' : ''}{activeDeltaPct.toFixed(2)}%)
          </span>
        </div>
        <div className="flex items-center gap-3 font-mono tabular-nums text-gray-500 dark:text-slate-400">
          <span>
            Цена: <strong className="text-gray-800 dark:text-slate-200">{formatMoexPrice(activePoint.price, priceScale)} ₽</strong>
          </span>
          <span aria-hidden="true" className="text-gray-300 dark:text-slate-600">·</span>
          <span>
            Просадка:{' '}
            <strong className="text-rose-600 dark:text-rose-400">
              -{activePoint.drawdown_pct.toFixed(2)}%
            </strong>
          </span>
        </div>
      </div>

      {/* SVG Equity + Drawdown */}
      <div className="w-full overflow-hidden">
        <svg
          viewBox={`0 0 ${chartData.width} ${chartData.totalHeight}`}
          className="w-full h-auto select-none cursor-crosshair"
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoverIdx(null)}
        >
          <defs>
            <linearGradient id="bt-equity-grad" x1="0" y1="0" x2="0" y2="1">
              <stop
                offset="0%"
                stopColor={chartData.isProfitable ? '#10b981' : '#f43f5e'}
                stopOpacity="0.28"
              />
              <stop
                offset="100%"
                stopColor={chartData.isProfitable ? '#10b981' : '#f43f5e'}
                stopOpacity="0.01"
              />
            </linearGradient>
          </defs>

          {/* Horizontal Y gridlines (Equity) */}
          {[0, 0.25, 0.5, 0.75, 1].map((t) => {
            const val = chartData.minEq + t * (chartData.maxEq - chartData.minEq);
            const y = chartData.yEqAt(val);
            return (
              <g key={t}>
                <line
                  x1={chartData.padL}
                  x2={chartData.padL + chartData.plotW}
                  y1={y}
                  y2={y}
                  stroke="currentColor"
                  className="text-gray-200 dark:text-slate-800"
                  strokeWidth="1"
                />
                <text
                  x={chartData.padL - 8}
                  y={y + 3.5}
                  textAnchor="end"
                  className="fill-gray-400 dark:fill-slate-500 text-[10px] font-mono"
                >
                  {val >= 1000 ? `${(val / 1000).toFixed(1)}k` : val.toFixed(0)}
                </text>
              </g>
            );
          })}

          {/* Baseline Initial Cash */}
          <line
            x1={chartData.padL}
            x2={chartData.padL + chartData.plotW}
            y1={chartData.baseEqY}
            y2={chartData.baseEqY}
            stroke="#6366f1"
            strokeDasharray="4 4"
            strokeWidth="1.2"
            opacity="0.7"
          />

          {/* Equity area + line */}
          <path d={chartData.eqAreaPath} fill="url(#bt-equity-grad)" />
          <polyline
            fill="none"
            stroke={chartData.isProfitable ? '#10b981' : '#f43f5e'}
            strokeWidth="2.2"
            strokeLinejoin="round"
            strokeLinecap="round"
            points={chartData.eqLinePts}
          />

          {/* Drawdown panel */}
          <line
            x1={chartData.padL}
            x2={chartData.padL + chartData.plotW}
            y1={chartData.ddTop}
            y2={chartData.ddTop}
            stroke="currentColor"
            className="text-gray-200 dark:text-slate-700"
            strokeWidth="1"
          />
          <text
            x={chartData.padL - 8}
            y={chartData.ddTop + 10}
            textAnchor="end"
            className="fill-gray-400 dark:fill-slate-500 text-[9px] font-mono"
          >
            0%
          </text>
          <text
            x={chartData.padL - 8}
            y={chartData.ddTop + chartData.ddHeight}
            textAnchor="end"
            className="fill-rose-500 dark:fill-rose-400 text-[9px] font-mono"
          >
            -{chartData.maxDd.toFixed(1)}%
          </text>
          <path d={chartData.ddAreaPath} fill="#f43f5e" fillOpacity="0.24" stroke="#f43f5e" strokeWidth="1" />

          {/* Hover vertical crosshair */}
          <line
            x1={chartData.xAt(activeIdx)}
            x2={chartData.xAt(activeIdx)}
            y1={chartData.padT}
            y2={chartData.ddTop + chartData.ddHeight}
            stroke="#64748b"
            strokeDasharray="3 3"
            strokeWidth="1"
            opacity={hoverIdx !== null ? 0.85 : 0.25}
          />
          <circle
            cx={chartData.xAt(activeIdx)}
            cy={chartData.yEqAt(activePoint.equity)}
            r="4"
            fill={chartData.isProfitable ? '#10b981' : '#f43f5e'}
            stroke="#ffffff"
            strokeWidth="1.5"
          />

          {/* X axis labels */}
          {[0, 0.5, 1].map((frac, idx) => {
            const ptIdx = Math.min(points.length - 1, Math.round(frac * (points.length - 1)));
            const pt = points[ptIdx];
            return (
              <text
                key={idx}
                x={chartData.xAt(ptIdx)}
                y={chartData.totalHeight - 6}
                textAnchor={idx === 0 ? 'start' : idx === 2 ? 'end' : 'middle'}
                className="fill-gray-400 dark:fill-slate-500 text-[10px] font-mono"
              >
                {formatMskShort(pt.time || pt.ts_ms)}
              </text>
            );
          })}
        </svg>
      </div>
    </div>
  );
};

interface PriceCandlesTradesChartProps {
  candles: BacktestCandlePoint[];
  fills: BacktestFillRecord[];
  priceScale?: number;
}

export const PriceCandlesTradesChart: React.FC<PriceCandlesTradesChartProps> = ({
  candles,
  fills,
  priceScale = 2,
}) => {
  const [windowMode, setWindowMode] = useState<'all' | 'last120' | 'last60'>(() =>
    candles.length > 160 ? 'last120' : 'all'
  );
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const visibleCandles = useMemo(() => {
    if (!candles || candles.length === 0) return [];
    let sliced = candles;
    if (windowMode === 'last60' && candles.length > 60) {
      sliced = candles.slice(-60);
    } else if (windowMode === 'last120' && candles.length > 120) {
      sliced = candles.slice(-120);
    }
    // Thin out if extremely many candles to keep SVG ultra crisp
    if (sliced.length <= 220) {
      return sliced;
    }
    const stride = Math.ceil(sliced.length / 220);
    const compressed: BacktestCandlePoint[] = [];
    for (let i = 0; i < sliced.length; i += stride) {
      const chunk = sliced.slice(i, i + stride);
      const highs = chunk.map((c) => c.high);
      const lows = chunk.map((c) => c.low);
      const last = chunk[chunk.length - 1];
      compressed.push({
        time: chunk[0].time,
        open: chunk[0].open,
        high: Math.max(...highs),
        low: Math.min(...lows),
        close: last.close,
        volume: chunk.reduce((acc, c) => acc + (c.volume || 0), 0),
        fast_ma: last.fast_ma,
        slow_ma: last.slow_ma,
      });
    }
    return compressed;
  }, [candles, windowMode]);

  const mappedFillsByCandle = useMemo(() => {
    const map = new Map<number, BacktestFillRecord[]>();
    if (!visibleCandles.length || !fills?.length) return map;

    const candleTimes = visibleCandles.map((c) => Date.parse(c.time));
    const firstMs = candleTimes[0];
    const lastMs = candleTimes[candleTimes.length - 1] + 60 * 60 * 1000;

    for (const fl of fills) {
      const fMs = fl.ts_ms || Date.parse(fl.time || fl.createdAt || '');
      if (Number.isNaN(fMs) || fMs < firstMs - 60_000 || fMs > lastMs) continue;

      let bestIdx = 0;
      for (let i = 0; i < candleTimes.length; i++) {
        if (candleTimes[i] <= fMs) {
          bestIdx = i;
        } else {
          break;
        }
      }
      const list = map.get(bestIdx) || [];
      list.push(fl);
      map.set(bestIdx, list);
    }
    return map;
  }, [visibleCandles, fills]);

  const layout = useMemo(() => {
    if (!visibleCandles.length) return null;
    const width = 880;
    const height = 310;
    const padL = 68;
    const padR = 16;
    const padT = 16;
    const padB = 28;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;

    const prices: number[] = [];
    for (const c of visibleCandles) {
      prices.push(c.low, c.high);
      if (typeof c.fast_ma === 'number') prices.push(c.fast_ma);
      if (typeof c.slow_ma === 'number') prices.push(c.slow_ma);
    }
    const minP = Math.min(...prices);
    const maxP = Math.max(...prices);
    const span = Math.max(maxP - minP, minP * 0.004 || 0.1);
    const yMin = minP - span * 0.08;
    const yMax = maxP + span * 0.08;

    const stepX = plotW / Math.max(1, visibleCandles.length);
    const bodyW = Math.max(2, Math.min(11, stepX * 0.64));
    const xAt = (i: number) => padL + (i + 0.5) * stepX;
    const yAt = (p: number) => padT + plotH - ((p - yMin) / Math.max(1e-9, yMax - yMin)) * plotH;

    const buildMaPoints = (key: 'fast_ma' | 'slow_ma') =>
      visibleCandles
        .map((c, idx) => (typeof c[key] === 'number' ? `${xAt(idx).toFixed(1)},${yAt(c[key] as number).toFixed(1)}` : null))
        .filter(Boolean)
        .join(' ');

    return {
      width,
      height,
      padL,
      padT,
      plotW,
      plotH,
      yMin,
      yMax,
      stepX,
      bodyW,
      xAt,
      yAt,
      fastMaPts: buildMaPoints('fast_ma'),
      slowMaPts: buildMaPoints('slow_ma'),
    };
  }, [visibleCandles]);

  if (!layout || !visibleCandles.length) {
    return (
      <div className="h-64 flex items-center justify-center text-sm text-gray-500 dark:text-slate-400">
        Нет свечных данных для отображения.
      </div>
    );
  }

  const activeIdx = hoverIdx !== null && visibleCandles[hoverIdx] ? hoverIdx : visibleCandles.length - 1;
  const activeCandle = visibleCandles[activeIdx];
  const activeFills = mappedFillsByCandle.get(activeIdx) || [];

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const relX = ((e.clientX - rect.left) / rect.width) * layout.width;
    const idx = Math.floor((relX - layout.padL) / layout.stepX);
    if (idx >= 0 && idx < visibleCandles.length) {
      setHoverIdx(idx);
    }
  };

  return (
    <div className="space-y-3">
      {/* Toolbar & OHLC readout */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 rounded-xl bg-gray-50 dark:bg-slate-800/70 border border-gray-200/80 dark:border-slate-700/80 text-xs">
        <div className="flex flex-wrap items-center gap-2.5 font-mono tabular-nums text-gray-700 dark:text-slate-200">
          <span className="font-semibold text-gray-900 dark:text-white">
            {formatMskShort(activeCandle.time)} МСК
          </span>
          <span className="text-gray-300 dark:text-slate-600">·</span>
          <span>O {formatMoexPrice(activeCandle.open, priceScale)}</span>
          <span>H {formatMoexPrice(activeCandle.high, priceScale)}</span>
          <span>L {formatMoexPrice(activeCandle.low, priceScale)}</span>
          <span className="font-semibold">C {formatMoexPrice(activeCandle.close, priceScale)}</span>
          {typeof activeCandle.fast_ma === 'number' && (
            <span className="text-indigo-600 dark:text-indigo-400">
              MA1 {formatMoexPrice(activeCandle.fast_ma, priceScale)}
            </span>
          )}
          {typeof activeCandle.slow_ma === 'number' && (
            <span className="text-amber-600 dark:text-amber-400">
              MA2 {formatMoexPrice(activeCandle.slow_ma, priceScale)}
            </span>
          )}
          {activeFills.length > 0 && (
            <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
              {activeFills.map((f) => `${f.side} ${f.quantity} @ ${formatMoexPrice(f.price, priceScale)}`).join(', ')}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 bg-white dark:bg-slate-900 p-0.5 rounded-lg border border-gray-200 dark:border-slate-700 shrink-0">
          {(
            [
              { id: 'last60', label: '60 баров' },
              { id: 'last120', label: '120 баров' },
              { id: 'all', label: 'Весь период' },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setWindowMode(opt.id)}
              className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors whitespace-nowrap cursor-pointer ${
                windowMode === opt.id
                  ? 'bg-indigo-600 text-white'
                  : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Candlestick + MA + Fills SVG */}
      <div className="w-full overflow-hidden">
        <svg
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          className="w-full h-auto select-none cursor-crosshair"
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoverIdx(null)}
        >
          {/* Horizontal gridlines */}
          {[0, 0.25, 0.5, 0.75, 1].map((t) => {
            const p = layout.yMin + t * (layout.yMax - layout.yMin);
            const y = layout.yAt(p);
            return (
              <g key={t}>
                <line
                  x1={layout.padL}
                  x2={layout.padL + layout.plotW}
                  y1={y}
                  y2={y}
                  stroke="currentColor"
                  className="text-gray-200 dark:text-slate-800"
                  strokeWidth="1"
                />
                <text
                  x={layout.padL - 8}
                  y={y + 3.5}
                  textAnchor="end"
                  className="fill-gray-400 dark:fill-slate-500 text-[10px] font-mono"
                >
                  {formatMoexPrice(p, priceScale)}
                </text>
              </g>
            );
          })}

          {/* Hover vertical guide */}
          {hoverIdx !== null && (
            <line
              x1={layout.xAt(activeIdx)}
              x2={layout.xAt(activeIdx)}
              y1={layout.padT}
              y2={layout.padT + layout.plotH}
              stroke="#64748b"
              strokeDasharray="3 3"
              strokeWidth="1"
            />
          )}

          {/* Candlesticks */}
          {visibleCandles.map((c, idx) => {
            const cx = layout.xAt(idx);
            const isUp = c.close >= c.open;
            const color = isUp ? '#10b981' : '#f43f5e';
            const yHigh = layout.yAt(c.high);
            const yLow = layout.yAt(c.low);
            const yOpen = layout.yAt(c.open);
            const yClose = layout.yAt(c.close);
            const bodyTop = Math.min(yOpen, yClose);
            const bodyH = Math.max(1.5, Math.abs(yClose - yOpen));
            return (
              <g key={idx}>
                <line x1={cx} x2={cx} y1={yHigh} y2={yLow} stroke={color} strokeWidth="1.2" />
                <rect
                  x={cx - layout.bodyW / 2}
                  y={bodyTop}
                  width={layout.bodyW}
                  height={bodyH}
                  fill={color}
                  rx="0.8"
                />
              </g>
            );
          })}

          {/* MA Overlays */}
          {layout.slowMaPts && (
            <polyline
              fill="none"
              stroke="#f59e0b"
              strokeWidth="1.6"
              opacity="0.9"
              points={layout.slowMaPts}
            />
          )}
          {layout.fastMaPts && (
            <polyline
              fill="none"
              stroke="#6366f1"
              strokeWidth="1.6"
              opacity="0.95"
              points={layout.fastMaPts}
            />
          )}

          {/* Buy / Sell Trade Markers */}
          {Array.from(mappedFillsByCandle.entries()).map(([idx, list]) => {
            const cx = layout.xAt(idx);
            return list.map((fl, fIdx) => {
              const isBuy = fl.side === 'BUY';
              const py = layout.yAt(fl.price);
              const dy = fIdx * 9;
              if (isBuy) {
                const tipY = Math.min(layout.padT + layout.plotH - 2, py + 4 + dy);
                return (
                  <polygon
                    key={`${idx}-b-${fIdx}`}
                    points={`${cx},${tipY} ${cx - 4.5},${tipY + 7} ${cx + 4.5},${tipY + 7}`}
                    fill="#10b981"
                    stroke="#ffffff"
                    strokeWidth="0.8"
                  />
                );
              }
              const tipY = Math.max(layout.padT + 2, py - 4 - dy);
              return (
                <polygon
                  key={`${idx}-s-${fIdx}`}
                  points={`${cx},${tipY} ${cx - 4.5},${tipY - 7} ${cx + 4.5},${tipY - 7}`}
                  fill="#f43f5e"
                  stroke="#ffffff"
                  strokeWidth="0.8"
                />
              );
            });
          })}

          {/* X-axis labels */}
          {[0, 0.5, 1].map((frac, idx) => {
            const cIdx = Math.min(visibleCandles.length - 1, Math.round(frac * (visibleCandles.length - 1)));
            return (
              <text
                key={idx}
                x={layout.xAt(cIdx)}
                y={layout.height - 6}
                textAnchor={idx === 0 ? 'start' : idx === 2 ? 'end' : 'middle'}
                className="fill-gray-400 dark:fill-slate-500 text-[10px] font-mono"
              >
                {formatMskShort(visibleCandles[cIdx].time)}
              </text>
            );
          })}
        </svg>
      </div>

      {/* Legend */}
      <div className="flex flex-wrap items-center gap-4 text-[11px] text-gray-500 dark:text-slate-400">
        <span className="inline-flex items-center gap-1.5">
          <span className="text-emerald-500 font-bold">▲</span> Покупка (BUY)
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="text-rose-500 font-bold">▼</span> Продажа (SELL)
        </span>
        {layout.fastMaPts && (
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-0.5 bg-indigo-500 inline-block" /> Быстрая MA
          </span>
        )}
        {layout.slowMaPts && (
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-0.5 bg-amber-500 inline-block" /> Медленная MA
          </span>
        )}
      </div>
    </div>
  );
};
