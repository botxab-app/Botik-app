import { MarketplaceSourceBotStatus, PublicMarketplacePreset } from '../types/bot';

export interface SourceBotStatusMeta {
  status: MarketplaceSourceBotStatus;
  label: string;
  shortLabel: string;
  tooltip: string;
  badgeClassName: string;
  textClassName: string;
  isLive: boolean;
  isMuted: boolean;
}

const SOURCE_BOT_STATUS_META: Record<MarketplaceSourceBotStatus, SourceBotStatusMeta> = {
  running: {
    status: 'running',
    label: 'Активен',
    shortLabel: 'Активен',
    tooltip: 'Исходный робот автора сейчас запущен и торгует в реальном времени',
    badgeClassName:
      'bg-emerald-50 dark:bg-emerald-950/55 text-emerald-700 dark:text-emerald-300 border border-emerald-200/90 dark:border-emerald-800/70',
    textClassName: 'text-emerald-600 dark:text-emerald-400',
    isLive: true,
    isMuted: false,
  },
  stopped: {
    status: 'stopped',
    label: 'На паузе',
    shortLabel: 'Пауза',
    tooltip: 'Исходный робот автора сейчас остановлен — показатели не обновляются до повторного запуска',
    badgeClassName:
      'bg-amber-50/90 dark:bg-amber-950/45 text-amber-700 dark:text-amber-300 border border-amber-200/90 dark:border-amber-800/60',
    textClassName: 'text-amber-600 dark:text-amber-400',
    isLive: false,
    isMuted: false,
  },
  archived: {
    status: 'archived',
    label: 'Архив',
    shortLabel: 'Архив',
    tooltip: 'Исходный робот удалён автором — статистика зафиксирована на момент последней работы',
    badgeClassName:
      'bg-gray-100 dark:bg-slate-800/90 text-gray-600 dark:text-slate-400 border border-gray-200/90 dark:border-slate-700/80',
    textClassName: 'text-gray-500 dark:text-slate-400',
    isLive: false,
    isMuted: true,
  },
  unknown: {
    status: 'unknown',
    label: 'Нет данных',
    shortLabel: 'Нет данных',
    tooltip: 'Нет сведений о текущем состоянии исходного робота',
    badgeClassName:
      'bg-gray-100 dark:bg-slate-800/80 text-gray-500 dark:text-slate-400 border border-gray-200/80 dark:border-slate-700/70',
    textClassName: 'text-gray-500 dark:text-slate-400',
    isLive: false,
    isMuted: true,
  },
};

export function normalizeSourceBotStatus(raw: unknown): MarketplaceSourceBotStatus {
  if (raw === 'running' || raw === 'stopped' || raw === 'archived' || raw === 'unknown') {
    return raw;
  }
  return 'unknown';
}

export function getSourceBotStatusMeta(status?: MarketplaceSourceBotStatus): SourceBotStatusMeta {
  return SOURCE_BOT_STATUS_META[normalizeSourceBotStatus(status)];
}

export function isMarketplacePresetActive(
  item: Pick<PublicMarketplacePreset, 'sourceBotStatus'> | null | undefined
): boolean {
  return item?.sourceBotStatus === 'running';
}

export function getSourceBotStatusSortWeight(status?: MarketplaceSourceBotStatus): number {
  switch (normalizeSourceBotStatus(status)) {
    case 'running':
      return 3;
    case 'stopped':
      return 2;
    case 'unknown':
      return 1;
    case 'archived':
      return 0;
  }
}

/**
 * Counts real external copies/purchases excluding the preset author themselves.
 * Legacy records initialized purchasedBy=[authorId] and purchasesCount=1; those normalize to 0.
 */
export function countExternalPurchases(
  purchasedBy: unknown,
  authorId: string | undefined,
  fallbackStoredCount?: number
): number {
  const cleanAuthor = typeof authorId === 'string' ? authorId.trim() : '';

  if (Array.isArray(purchasedBy)) {
    const uniqueExternal = new Set<string>();
    for (const entry of purchasedBy) {
      if (typeof entry !== 'string') continue;
      const uid = entry.trim();
      if (!uid) continue;
      if (cleanAuthor && uid === cleanAuthor) continue;
      uniqueExternal.add(uid);
    }
    return uniqueExternal.size;
  }

  const numericFallback = Number(fallbackStoredCount);
  if (!Number.isFinite(numericFallback) || numericFallback <= 0) {
    return 0;
  }
  return Math.max(0, Math.floor(numericFallback) - (cleanAuthor ? 1 : 0));
}

const RU_SHORT_MONTHS = [
  'янв',
  'фев',
  'мар',
  'апр',
  'май',
  'июн',
  'июл',
  'авг',
  'сен',
  'окт',
  'ноя',
  'дек',
];

export interface FormattedLastActivity {
  label: string;
  fullDate: string;
  isStale: boolean;
}

const STALE_ACTIVITY_MS = 14 * 24 * 60 * 60 * 1000;

export function formatLastActivityRu(
  isoDate?: string | null,
  nowMs: number = Date.now()
): FormattedLastActivity | null {
  if (!isoDate || typeof isoDate !== 'string') return null;
  const parsed = new Date(isoDate);
  const ts = parsed.getTime();
  if (Number.isNaN(ts)) return null;

  const diffMs = Math.max(0, nowMs - ts);
  const mins = Math.floor(diffMs / 60_000);
  const hours = Math.floor(diffMs / 3_600_000);
  const days = Math.floor(diffMs / 86_400_000);

  let label: string;
  if (mins < 2) {
    label = 'только что';
  } else if (mins < 60) {
    label = `${mins} мин назад`;
  } else if (hours < 24) {
    label = `${hours} ч назад`;
  } else if (days < 30) {
    label = `${days} дн. назад`;
  } else {
    const day = parsed.getUTCDate();
    const month = RU_SHORT_MONTHS[parsed.getUTCMonth()] || '';
    const nowYear = new Date(nowMs).getUTCFullYear();
    const year = parsed.getUTCFullYear();
    label = year === nowYear ? `${day} ${month}` : `${day} ${month} ${year}`;
  }

  const fullDate = (() => {
    try {
      return new Intl.DateTimeFormat('ru-RU', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(parsed);
    } catch {
      return parsed.toISOString().slice(0, 16).replace('T', ' ');
    }
  })();

  return {
    label,
    fullDate,
    isStale: diffMs > STALE_ACTIVITY_MS,
  };
}

export interface MarketplaceSparklineResult {
  points: number[];
  isEstimated: boolean;
}

/**
 * Downsamples a real cumulative PnL% series while preserving start, end, and local extrema
 * so real drawdowns and surges remain visible on the card sparkline.
 */
function downsamplePreservingExtrema(series: number[], maxPoints = 14): number[] {
  if (series.length <= maxPoints) {
    return series.map((v) => Number(Number(v).toFixed(2)));
  }

  const result: number[] = [Number(series[0].toFixed(2))];
  const innerTarget = maxPoints - 2;
  const step = (series.length - 2) / innerTarget;

  for (let i = 0; i < innerTarget; i++) {
    const startIdx = 1 + Math.floor(i * step);
    const endIdx = Math.min(series.length - 2, Math.max(startIdx, 1 + Math.floor((i + 1) * step) - 1));
    let pickVal = series[startIdx];
    let maxDev = -1;
    const baseline = result[result.length - 1];
    for (let j = startIdx; j <= endIdx; j++) {
      const dev = Math.abs(series[j] - baseline);
      if (dev > maxDev) {
        maxDev = dev;
        pickVal = series[j];
      }
    }
    result.push(Number(pickVal.toFixed(2)));
  }

  result.push(Number(series[series.length - 1].toFixed(2)));
  return result;
}

/**
 * Builds an honest sparkline for marketplace presets:
 * - Uses real trade/cycle cumulative PnL series when available (isEstimated: false).
 * - Never fabricates fake sine-wave fluctuations when trade history is unavailable;
 *   returns a clean linear trajectory [0, targetPnl] flagged with isEstimated: true.
 */
export function buildMarketplaceSparkline(
  targetPnl: number,
  realSeries?: number[]
): MarketplaceSparklineResult {
  const numericTarget = Number.isFinite(Number(targetPnl)) ? Number(Number(targetPnl).toFixed(2)) : 0;

  if (Array.isArray(realSeries)) {
    const finiteSeries = realSeries
      .map((v) => Number(v))
      .filter((v) => Number.isFinite(v));

    if (finiteSeries.length >= 2) {
      const withOrigin = finiteSeries[0] === 0 ? [...finiteSeries] : [0, ...finiteSeries];
      withOrigin[withOrigin.length - 1] = numericTarget;
      const hasAnyMovement = withOrigin.some((v) => Math.abs(v) > 0.0001);
      if (hasAnyMovement || Math.abs(numericTarget) < 0.001) {
        return {
          points: downsamplePreservingExtrema(withOrigin, 14),
          isEstimated: false,
        };
      }
    }
  }

  if (Math.abs(numericTarget) < 0.001) {
    return {
      points: [0, 0],
      isEstimated: true,
    };
  }

  return {
    points: [0, numericTarget],
    isEstimated: true,
  };
}

/**
 * Detects whether a persisted sparkline was generated by the old synthetic sine-wave formula
 * (11 monotonically shaped points starting > 0 without an origin 0) so UI/server can flag it as estimated.
 */
export function isLegacySyntheticSparkline(points: unknown, targetPnl: number): boolean {
  if (!Array.isArray(points) || points.length !== 11) return false;
  const numericTarget = Number(targetPnl) || 0;
  if (Math.abs(numericTarget) < 0.001) {
    return points.every((p) => Number(p) === 0);
  }
  const sign = numericTarget < 0 ? -1 : 1;
  const absTarget = Math.max(0.05, Math.abs(numericTarget));
  for (let i = 1; i <= 11; i++) {
    const ratio = i / 11;
    const wave = Math.sin(i * 1.3) * (absTarget * 0.04);
    const mag = Math.max(0.01, absTarget * Math.pow(ratio, 1.15) + (i < 11 ? wave : 0));
    const expected = i === 11 ? Number(numericTarget.toFixed(2)) : Number((sign * mag).toFixed(2));
    if (Math.abs(Number(points[i - 1]) - expected) > 0.02) {
      return false;
    }
  }
  return true;
}
