import React, { useMemo, useState } from 'react';
import { ElliottClusterZone, ElliottStateSnapshot, ElliottWavePivotInfo } from '../../types/bot';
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
  isFutures?: boolean;
}

export const EquityDrawdownChart: React.FC<EquityDrawdownChartProps> = ({
  points,
  initialCash,
  priceScale = 2,
  isFutures = false,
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
            Цена:{' '}
            <strong className="text-gray-800 dark:text-slate-200">
              {formatMoexPrice(activePoint.price, priceScale)} {isFutures ? 'пт.' : '₽'}
            </strong>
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
  rsiOverbought?: number;
  rsiOversold?: number;
  elliott?: ElliottStateSnapshot | null;
}

function formatOscValue(val: number): string {
  const abs = Math.abs(val);
  if (abs >= 100) return val.toFixed(1);
  if (abs >= 10) return val.toFixed(2);
  if (abs >= 1) return val.toFixed(2);
  return val.toFixed(3);
}

export const PriceCandlesTradesChart: React.FC<PriceCandlesTradesChartProps> = ({
  candles,
  fills,
  priceScale = 2,
  rsiOverbought = 70,
  rsiOversold = 30,
  elliott = null,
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
        tema: last.tema,
        macd: last.macd,
        macd_signal: last.macd_signal,
        macd_hist: last.macd_hist,
        rsi: last.rsi,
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
    const padL = 68;
    const padR = 16;
    const padT = 16;
    const padB = 26;
    const plotH = 268;
    const gap = 18;
    const macdH = 84;
    const rsiH = 74;
    const plotW = width - padL - padR;

    const prices: number[] = [];
    let hasMacd = false;
    let hasRsi = false;
    const macdValues: number[] = [];

    for (const c of visibleCandles) {
      prices.push(c.low, c.high);
      if (typeof c.fast_ma === 'number') prices.push(c.fast_ma);
      if (typeof c.slow_ma === 'number') prices.push(c.slow_ma);
      if (typeof c.tema === 'number') prices.push(c.tema);
      if (typeof c.macd === 'number') {
        hasMacd = true;
        macdValues.push(c.macd);
      }
      if (typeof c.macd_signal === 'number') {
        hasMacd = true;
        macdValues.push(c.macd_signal);
      }
      if (typeof c.macd_hist === 'number') {
        hasMacd = true;
        macdValues.push(c.macd_hist);
      }
      if (typeof c.rsi === 'number') {
        hasRsi = true;
      }
    }

    const minP = Math.min(...prices);
    const maxP = Math.max(...prices);
    const span = Math.max(maxP - minP, minP * 0.004 || 0.1);
    const yMin = minP - span * 0.08;
    const yMax = maxP + span * 0.08;

    const stepX = plotW / Math.max(1, visibleCandles.length);
    const bodyW = Math.max(2, Math.min(11, stepX * 0.64));
    const histW = Math.max(1.5, Math.min(8, stepX * 0.56));
    const xAt = (i: number) => padL + (i + 0.5) * stepX;
    const yAt = (p: number) => padT + plotH - ((p - yMin) / Math.max(1e-9, yMax - yMin)) * plotH;

    const buildLinePath = (
      extractor: (c: BacktestCandlePoint) => number | undefined,
      yMapper: (v: number) => number
    ): string => {
      const segments: string[] = [];
      let penDown = false;
      visibleCandles.forEach((c, idx) => {
        const val = extractor(c);
        if (typeof val === 'number' && Number.isFinite(val)) {
          const cmd = penDown ? 'L' : 'M';
          segments.push(`${cmd} ${xAt(idx).toFixed(1)},${yMapper(val).toFixed(1)}`);
          penDown = true;
        } else {
          penDown = false;
        }
      });
      return segments.join(' ');
    };

    const macdTop = padT + plotH + gap;
    const macdMinRaw = macdValues.length ? Math.min(0, ...macdValues) : -1;
    const macdMaxRaw = macdValues.length ? Math.max(0, ...macdValues) : 1;
    const macdSpan = Math.max(macdMaxRaw - macdMinRaw, 1e-4);
    const macdMin = macdMinRaw - macdSpan * 0.12;
    const macdMax = macdMaxRaw + macdSpan * 0.12;
    const yMacdAt = (v: number) =>
      macdTop + macdH - ((v - macdMin) / Math.max(1e-9, macdMax - macdMin)) * macdH;
    const macdZeroY = yMacdAt(0);

    const rsiTop = (hasMacd ? macdTop + macdH : padT + plotH) + gap;
    const yRsiAt = (v: number) =>
      rsiTop + rsiH - (Math.min(100, Math.max(0, v)) / 100) * rsiH;

    const plotBottom = hasRsi
      ? rsiTop + rsiH
      : hasMacd
        ? macdTop + macdH
        : padT + plotH;
    const totalHeight = plotBottom + padB;

    // Elliott Wave overlay mapping onto visibleCandles
    const mappedPivots: Array<{
      candleIdx: number;
      price: number;
      kind: string;
      label: string;
      isOrthodox?: boolean;
      isTruncated?: boolean;
      isBOvershoot?: boolean;
    }> = [];

    const rawPivots: ElliottWavePivotInfo[] = Array.isArray(elliott?.pivots) ? elliott!.pivots! : [];
    if (rawPivots.length > 0 && visibleCandles.length > 0) {
      const candleTimes = visibleCandles.map((c) => Date.parse(c.time));
      const firstMs = candleTimes[0];
      const lastMs = candleTimes[candleTimes.length - 1];
      const avgStepMs =
        candleTimes.length > 1
          ? Math.max(60_000, (lastMs - firstMs) / (candleTimes.length - 1))
          : 300_000;

      for (const pv of rawPivots) {
        const pPrice = pv.orthodox_price ?? pv.extremum_price ?? pv.price;
        if (typeof pPrice !== 'number' || !Number.isFinite(pPrice)) continue;

        let matchedIdx = -1;
        const rawTimeStr = pv.bar_key || pv.time || '';
        const exactIdx = rawTimeStr ? visibleCandles.findIndex((c) => c.time === rawTimeStr) : -1;
        if (exactIdx !== -1) {
          matchedIdx = exactIdx;
        } else {
          const pMs = pv.ts_ms || (rawTimeStr ? Date.parse(rawTimeStr) : NaN);
          if (!Number.isNaN(pMs) && pMs >= firstMs - avgStepMs && pMs <= lastMs + avgStepMs * 2) {
            let bestDiff = Infinity;
            for (let i = 0; i < candleTimes.length; i++) {
              const diff = Math.abs(candleTimes[i] - pMs);
              if (diff < bestDiff) {
                bestDiff = diff;
                matchedIdx = i;
              }
            }
          }
        }

        if (matchedIdx >= 0 && matchedIdx < visibleCandles.length) {
          mappedPivots.push({
            candleIdx: matchedIdx,
            price: pPrice,
            kind: pv.kind || 'high',
            label: pv.wave_label ? String(pv.wave_label) : '',
            isOrthodox: Boolean(pv.is_orthodox || (pv.orthodox_price != null && pv.extremum_price != null && pv.orthodox_price !== pv.extremum_price)),
            isTruncated: pv.is_truncated,
            isBOvershoot: pv.is_b_overshoot,
          });
        }
      }
    }

    const elliottZigzagPoints = mappedPivots
      .map((p) => `${xAt(p.candleIdx).toFixed(1)},${yAt(p.price).toFixed(1)}`)
      .join(' ');

    const visibleClusters: ElliottClusterZone[] = Array.isArray(elliott?.clusters)
      ? elliott.clusters.filter(
          (cl) =>
            typeof cl.low_price === 'number' &&
            typeof cl.high_price === 'number' &&
            cl.high_price >= yMin - span * 0.25 &&
            cl.low_price <= yMax + span * 0.25
        )
      : [];

    const visibleInvalidationPrice =
      typeof elliott?.invalidation_price === 'number' &&
      Number.isFinite(elliott.invalidation_price) &&
      elliott.invalidation_price >= yMin - span * 0.12 &&
      elliott.invalidation_price <= yMax + span * 0.12
        ? elliott.invalidation_price
        : null;

    return {
      width,
      totalHeight,
      padL,
      padT,
      plotW,
      plotH,
      plotBottom,
      yMin,
      yMax,
      stepX,
      bodyW,
      histW,
      xAt,
      yAt,
      fastMaPath: buildLinePath((c) => c.fast_ma, yAt),
      slowMaPath: buildLinePath((c) => c.slow_ma, yAt),
      temaPath: buildLinePath((c) => c.tema, yAt),
      hasMacd,
      macdTop,
      macdH,
      macdMin,
      macdMax,
      macdZeroY,
      yMacdAt,
      macdPath: hasMacd ? buildLinePath((c) => c.macd, yMacdAt) : '',
      macdSignalPath: hasMacd ? buildLinePath((c) => c.macd_signal, yMacdAt) : '',
      hasRsi,
      rsiTop,
      rsiH,
      yRsiAt,
      rsiPath: hasRsi ? buildLinePath((c) => c.rsi, yRsiAt) : '',
      mappedPivots,
      elliottZigzagPoints,
      visibleClusters,
      visibleInvalidationPrice,
    };
  }, [visibleCandles, elliott]);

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
          {typeof activeCandle.tema === 'number' && (
            <span className="text-fuchsia-600 dark:text-fuchsia-400 font-semibold">
              TEMA {formatMoexPrice(activeCandle.tema, priceScale)}
            </span>
          )}
          {typeof activeCandle.macd === 'number' && (
            <span className="text-sky-600 dark:text-sky-400">
              MACD {formatOscValue(activeCandle.macd)}
            </span>
          )}
          {typeof activeCandle.macd_signal === 'number' && (
            <span className="text-orange-600 dark:text-orange-400">
              Sig {formatOscValue(activeCandle.macd_signal)}
            </span>
          )}
          {typeof activeCandle.macd_hist === 'number' && (
            <span
              className={
                activeCandle.macd_hist >= 0
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-rose-600 dark:text-rose-400'
              }
            >
              Hist {activeCandle.macd_hist >= 0 ? '+' : ''}
              {formatOscValue(activeCandle.macd_hist)}
            </span>
          )}
          {typeof activeCandle.rsi === 'number' && (
            <span
              className={
                activeCandle.rsi >= rsiOverbought
                  ? 'text-rose-600 dark:text-rose-400 font-semibold'
                  : activeCandle.rsi <= rsiOversold
                    ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                    : 'text-purple-600 dark:text-purple-400'
              }
            >
              RSI {activeCandle.rsi.toFixed(1)}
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

      {/* Candlestick + MA + Fills + MACD + RSI SVG */}
      <div className="w-full overflow-hidden">
        <svg
          viewBox={`0 0 ${layout.width} ${layout.totalHeight}`}
          className="w-full h-auto select-none cursor-crosshair"
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoverIdx(null)}
        >
          {/* Horizontal gridlines (Price) */}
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

          {/* Elliott Fibonacci Clusters (background bands inside price plot) */}
          {layout.visibleClusters.map((cl, idx) => {
            const topRaw = layout.yAt(Math.max(cl.low_price, cl.high_price));
            const botRaw = layout.yAt(Math.min(cl.low_price, cl.high_price));
            const yTop = Math.max(layout.padT, Math.min(layout.padT + layout.plotH, topRaw));
            const yBot = Math.max(layout.padT, Math.min(layout.padT + layout.plotH, botRaw));
            const bandH = Math.max(2, yBot - yTop);
            const isExit = cl.role === 'exit';
            const bandColor = isExit ? '#f59e0b' : '#10b981';
            const ratiosStr = cl.ratios?.length
              ? cl.ratios.slice(0, 3).map((r) => `${Number(r).toFixed(1)}%`).join('/')
              : '';
            const label = `Фибо${cl.target_wave ? ` W${cl.target_wave}` : ''}${ratiosStr ? ` (${ratiosStr})` : ''}`;

            return (
              <g key={`ew-cl-${idx}`}>
                <rect
                  x={layout.padL}
                  y={yTop}
                  width={layout.plotW}
                  height={bandH}
                  fill={bandColor}
                  fillOpacity="0.12"
                />
                <line
                  x1={layout.padL}
                  x2={layout.padL + layout.plotW}
                  y1={yTop}
                  y2={yTop}
                  stroke={bandColor}
                  strokeOpacity="0.45"
                  strokeDasharray="3 3"
                  strokeWidth="0.9"
                />
                <line
                  x1={layout.padL}
                  x2={layout.padL + layout.plotW}
                  y1={yBot}
                  y2={yBot}
                  stroke={bandColor}
                  strokeOpacity="0.45"
                  strokeDasharray="3 3"
                  strokeWidth="0.9"
                />
                <text
                  x={layout.padL + layout.plotW - 6}
                  y={Math.max(layout.padT + 10, yTop + 10)}
                  textAnchor="end"
                  fill={bandColor}
                  className="text-[9px] font-mono font-semibold"
                >
                  {label}
                </text>
              </g>
            );
          })}

          {/* Elliott Invalidation Line */}
          {layout.visibleInvalidationPrice !== null && (
            <g>
              <line
                x1={layout.padL}
                x2={layout.padL + layout.plotW}
                y1={Math.max(layout.padT, Math.min(layout.padT + layout.plotH, layout.yAt(layout.visibleInvalidationPrice)))}
                y2={Math.max(layout.padT, Math.min(layout.padT + layout.plotH, layout.yAt(layout.visibleInvalidationPrice)))}
                stroke="#f43f5e"
                strokeDasharray="5 3"
                strokeWidth="1.2"
                opacity="0.8"
              />
              <text
                x={layout.padL + 6}
                y={Math.max(layout.padT + 10, Math.min(layout.padT + layout.plotH - 3, layout.yAt(layout.visibleInvalidationPrice) - 3))}
                className="fill-rose-500 dark:fill-rose-400 text-[9px] font-mono font-semibold"
              >
                Отмена волны {formatMoexPrice(layout.visibleInvalidationPrice, priceScale)}
              </text>
            </g>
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
          {layout.slowMaPath && (
            <path
              d={layout.slowMaPath}
              fill="none"
              stroke="#f59e0b"
              strokeWidth="1.6"
              opacity="0.9"
            />
          )}
          {layout.fastMaPath && (
            <path
              d={layout.fastMaPath}
              fill="none"
              stroke="#6366f1"
              strokeWidth="1.6"
              opacity="0.95"
            />
          )}
          {layout.temaPath && (
            <path
              d={layout.temaPath}
              fill="none"
              stroke="#d946ef"
              strokeWidth="1.9"
              opacity="0.95"
            />
          )}

          {/* Elliott Wave ZigZag & Pivot Wave Labels */}
          {layout.mappedPivots.length >= 2 && (
            <polyline
              fill="none"
              stroke="#f59e0b"
              strokeWidth="1.75"
              strokeLinejoin="round"
              strokeLinecap="round"
              opacity="0.9"
              points={layout.elliottZigzagPoints}
            />
          )}
          {layout.mappedPivots.map((pv, idx) => {
            const px = layout.xAt(pv.candleIdx);
            const py = Math.max(layout.padT + 4, Math.min(layout.padT + layout.plotH - 4, layout.yAt(pv.price)));
            const isHigh = pv.kind === 'high';
            const labelY = isHigh
              ? Math.max(layout.padT + 10, py - 8)
              : Math.min(layout.padT + layout.plotH - 4, py + 13);
            const tag = pv.label
              ? `${pv.label}${pv.isTruncated ? '*' : ''}`
              : '';
            return (
              <g key={`ew-pv-${idx}`}>
                <circle
                  cx={px}
                  cy={py}
                  r="3.2"
                  fill="#f59e0b"
                  stroke="#ffffff"
                  strokeWidth="1"
                />
                {tag && (
                  <text
                    x={px}
                    y={labelY}
                    textAnchor="middle"
                    className="fill-amber-600 dark:fill-amber-300 text-[10px] font-mono font-bold"
                  >
                    {tag}
                  </text>
                )}
              </g>
            );
          })}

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

          {/* MACD Sub-chart Panel */}
          {layout.hasMacd && (
            <g>
              <line
                x1={layout.padL}
                x2={layout.padL + layout.plotW}
                y1={layout.macdTop}
                y2={layout.macdTop}
                stroke="currentColor"
                className="text-gray-200 dark:text-slate-700"
                strokeWidth="1"
              />
              <line
                x1={layout.padL}
                x2={layout.padL + layout.plotW}
                y1={layout.macdZeroY}
                y2={layout.macdZeroY}
                stroke="#64748b"
                strokeDasharray="3 3"
                strokeWidth="0.9"
                opacity="0.45"
              />
              <text
                x={layout.padL + 4}
                y={layout.macdTop + 11}
                className="fill-gray-400 dark:fill-slate-500 text-[9px] font-mono font-semibold"
              >
                MACD
              </text>
              <text
                x={layout.padL - 8}
                y={layout.macdTop + 9}
                textAnchor="end"
                className="fill-gray-400 dark:fill-slate-500 text-[9px] font-mono"
              >
                {formatOscValue(layout.macdMax)}
              </text>
              <text
                x={layout.padL - 8}
                y={layout.macdZeroY + 3}
                textAnchor="end"
                className="fill-gray-400 dark:fill-slate-500 text-[9px] font-mono"
              >
                0
              </text>
              <text
                x={layout.padL - 8}
                y={layout.macdTop + layout.macdH}
                textAnchor="end"
                className="fill-gray-400 dark:fill-slate-500 text-[9px] font-mono"
              >
                {formatOscValue(layout.macdMin)}
              </text>

              {/* MACD Histogram bars */}
              {visibleCandles.map((c, idx) => {
                if (typeof c.macd_hist !== 'number') return null;
                const cx = layout.xAt(idx);
                const valY = layout.yMacdAt(c.macd_hist);
                const isPos = c.macd_hist >= 0;
                const barY = isPos ? valY : layout.macdZeroY;
                const barH = Math.max(1, Math.abs(valY - layout.macdZeroY));
                return (
                  <rect
                    key={`mh-${idx}`}
                    x={cx - layout.histW / 2}
                    y={barY}
                    width={layout.histW}
                    height={barH}
                    fill={isPos ? '#10b981' : '#f43f5e'}
                    fillOpacity="0.62"
                    rx="0.5"
                  />
                );
              })}

              {/* MACD & Signal lines */}
              {layout.macdPath && (
                <path
                  d={layout.macdPath}
                  fill="none"
                  stroke="#0ea5e9"
                  strokeWidth="1.5"
                  opacity="0.95"
                />
              )}
              {layout.macdSignalPath && (
                <path
                  d={layout.macdSignalPath}
                  fill="none"
                  stroke="#f97316"
                  strokeWidth="1.35"
                  opacity="0.92"
                />
              )}
            </g>
          )}

          {/* RSI Sub-chart Panel */}
          {layout.hasRsi && (
            <g>
              <line
                x1={layout.padL}
                x2={layout.padL + layout.plotW}
                y1={layout.rsiTop}
                y2={layout.rsiTop}
                stroke="currentColor"
                className="text-gray-200 dark:text-slate-700"
                strokeWidth="1"
              />
              {/* Overbought / Mid / Oversold lines */}
              <line
                x1={layout.padL}
                x2={layout.padL + layout.plotW}
                y1={layout.yRsiAt(rsiOverbought)}
                y2={layout.yRsiAt(rsiOverbought)}
                stroke="#f43f5e"
                strokeDasharray="3 3"
                strokeWidth="0.9"
                opacity="0.55"
              />
              <line
                x1={layout.padL}
                x2={layout.padL + layout.plotW}
                y1={layout.yRsiAt(50)}
                y2={layout.yRsiAt(50)}
                stroke="#64748b"
                strokeDasharray="2 4"
                strokeWidth="0.8"
                opacity="0.35"
              />
              <line
                x1={layout.padL}
                x2={layout.padL + layout.plotW}
                y1={layout.yRsiAt(rsiOversold)}
                y2={layout.yRsiAt(rsiOversold)}
                stroke="#10b981"
                strokeDasharray="3 3"
                strokeWidth="0.9"
                opacity="0.55"
              />
              <text
                x={layout.padL + 4}
                y={layout.rsiTop + 11}
                className="fill-gray-400 dark:fill-slate-500 text-[9px] font-mono font-semibold"
              >
                RSI
              </text>
              <text
                x={layout.padL - 8}
                y={layout.yRsiAt(rsiOverbought) + 3}
                textAnchor="end"
                className="fill-rose-500 dark:fill-rose-400 text-[9px] font-mono"
              >
                {rsiOverbought}
              </text>
              <text
                x={layout.padL - 8}
                y={layout.yRsiAt(50) + 3}
                textAnchor="end"
                className="fill-gray-400 dark:fill-slate-500 text-[9px] font-mono"
              >
                50
              </text>
              <text
                x={layout.padL - 8}
                y={layout.yRsiAt(rsiOversold) + 3}
                textAnchor="end"
                className="fill-emerald-500 dark:fill-emerald-400 text-[9px] font-mono"
              >
                {rsiOversold}
              </text>

              {layout.rsiPath && (
                <path
                  d={layout.rsiPath}
                  fill="none"
                  stroke="#a855f7"
                  strokeWidth="1.6"
                  opacity="0.95"
                />
              )}
            </g>
          )}

          {/* Shared hover vertical guide across all panels */}
          {hoverIdx !== null && (
            <line
              x1={layout.xAt(activeIdx)}
              x2={layout.xAt(activeIdx)}
              y1={layout.padT}
              y2={layout.plotBottom}
              stroke="#64748b"
              strokeDasharray="3 3"
              strokeWidth="1"
            />
          )}

          {/* X-axis labels */}
          {[0, 0.5, 1].map((frac, idx) => {
            const cIdx = Math.min(visibleCandles.length - 1, Math.round(frac * (visibleCandles.length - 1)));
            return (
              <text
                key={idx}
                x={layout.xAt(cIdx)}
                y={layout.totalHeight - 6}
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
        {layout.fastMaPath && (
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-0.5 bg-indigo-500 inline-block" /> Быстрая MA
          </span>
        )}
        {layout.slowMaPath && (
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-0.5 bg-amber-500 inline-block" /> Медленная MA
          </span>
        )}
        {layout.temaPath && (
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-0.5 bg-fuchsia-500 inline-block" /> TEMA
          </span>
        )}
        {layout.hasMacd && (
          <>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 h-0.5 bg-sky-500 inline-block" /> MACD
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 h-0.5 bg-orange-500 inline-block" /> Signal
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-flex items-end gap-0.5">
                <span className="w-1 h-2 bg-emerald-500/75 inline-block rounded-xs" />
                <span className="w-1 h-1.5 bg-rose-500/75 inline-block rounded-xs" />
              </span>
              Гистограмма MACD
            </span>
          </>
        )}
        {layout.hasRsi && (
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-0.5 bg-purple-500 inline-block" /> RSI ({rsiOversold}/{rsiOverbought})
          </span>
        )}
        {layout.mappedPivots.length > 0 && (
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-0.5 bg-amber-500 inline-block" /> Волны Эллиотта (ZZ)
          </span>
        )}
        {layout.visibleClusters.length > 0 && (
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-2 bg-emerald-500/25 border border-emerald-500/60 inline-block rounded-xs" /> Фибо-кластеры
          </span>
        )}
        {layout.visibleInvalidationPrice !== null && (
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-0.5 border-t border-dashed border-rose-500 inline-block" /> Уровень отмены
          </span>
        )}
      </div>
    </div>
  );
};
