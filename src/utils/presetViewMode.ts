import { PresetConfig } from '../types/bot';

export type PresetViewMode = 'grid' | 'list';

export const PRESET_VIEW_MODE_STORAGE_KEY = 'botik_presets_view_mode';

export interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

export function normalizePresetViewMode(raw: unknown): PresetViewMode {
  return raw === 'list' ? 'list' : 'grid';
}

export function loadPresetViewMode(storage?: StorageLike | null): PresetViewMode {
  const target = storage !== undefined
    ? storage
    : typeof window !== 'undefined'
      ? window.localStorage
      : null;

  if (!target) return 'grid';

  try {
    return normalizePresetViewMode(target.getItem(PRESET_VIEW_MODE_STORAGE_KEY));
  } catch {
    return 'grid';
  }
}

export function savePresetViewMode(
  mode: PresetViewMode,
  storage?: StorageLike | null
): PresetViewMode {
  const normalized = normalizePresetViewMode(mode);
  const target = storage !== undefined
    ? storage
    : typeof window !== 'undefined'
      ? window.localStorage
      : null;

  if (target) {
    try {
      target.setItem(PRESET_VIEW_MODE_STORAGE_KEY, normalized);
    } catch {
      // Ignore storage quota or private browsing errors
    }
  }

  return normalized;
}

export function formatDealsCount(n: number): string {
  const safe = Number.isFinite(n) ? Math.trunc(n) : 0;
  const abs = Math.abs(safe) % 100;
  const n1 = abs % 10;
  if (abs > 10 && abs < 20) return `${safe} сделок`;
  if (n1 > 1 && n1 < 5) return `${safe} сделки`;
  if (n1 === 1) return `${safe} сделка`;
  return `${safe} сделок`;
}

export function formatCyclesCount(n: number): string {
  const safe = Number.isFinite(n) ? Math.trunc(n) : 0;
  const abs = Math.abs(safe) % 100;
  const n1 = abs % 10;
  if (abs > 10 && abs < 20) return `${safe} циклов`;
  if (n1 > 1 && n1 < 5) return `${safe} цикла`;
  if (n1 === 1) return `${safe} цикл`;
  return `${safe} циклов`;
}

export interface SparklineGeometry {
  linePath: string;
  areaPath: string;
  zeroY: number;
  hasCrossingZero: boolean;
}

export function buildSparklinePaths(
  sparkline: number[] | undefined,
  numericPnl: number,
  width: number,
  height: number,
  padTop = 4,
  padBottom = 3
): SparklineGeometry {
  const safeTarget = Number.isFinite(numericPnl) ? numericPnl : 0;
  const fallbackPts = [0, safeTarget];

  const rawPts =
    Array.isArray(sparkline) && sparkline.length >= 2
      ? sparkline.map((v) => Number(v)).filter((v) => Number.isFinite(v))
      : fallbackPts;

  const pts = rawPts.length >= 2 ? rawPts : fallbackPts;

  const minVal = Math.min(0, ...pts);
  const maxVal = Math.max(0, ...pts);
  const isFlat = Math.abs(maxVal - minVal) < 0.0001;
  const range = isFlat ? 1 : maxVal - minVal;
  const usableHeight = Math.max(1, height - padTop - padBottom);

  const mapY = (val: number): number => {
    if (isFlat) {
      return Number((padTop + usableHeight * 0.55).toFixed(1));
    }
    return Number((height - padBottom - ((val - minVal) / range) * usableHeight).toFixed(1));
  };

  const coords = pts.map((val, idx) => {
    const x = (idx / (pts.length - 1)) * width;
    return { x: Number(x.toFixed(1)), y: mapY(val) };
  });

  const zeroY = mapY(0);
  const hasCrossingZero = minVal < 0 && maxVal > 0;

  if (coords.length === 0) {
    return { linePath: '', areaPath: '', zeroY, hasCrossingZero: false };
  }

  let d = `M ${coords[0].x},${coords[0].y}`;
  if (coords.length === 2) {
    d += ` L ${coords[1].x},${coords[1].y}`;
  } else {
    for (let i = 1; i < coords.length; i++) {
      const prev = coords[i - 1];
      const curr = coords[i];
      const midX = Number(((prev.x + curr.x) / 2).toFixed(1));
      d += ` Q ${prev.x},${prev.y} ${midX},${Number(((prev.y + curr.y) / 2).toFixed(1))}`;
    }
    const last = coords[coords.length - 1];
    d += ` T ${last.x},${last.y}`;
  }

  const area = `${d} L ${width},${height} L 0,${height} Z`;
  return { linePath: d, areaPath: area, zeroY, hasCrossingZero };
}

export interface CompactParamItem {
  label: string;
  value: string;
  tone: 'neutral' | 'positive' | 'negative' | 'accent' | 'warning';
}

export function buildPresetParamSummary(preset: PresetConfig): CompactParamItem[] {
  const isMultik = preset.botType === 'multik';
  const isFutures = preset.botType === 'futures';
  const isTrendBot = isMultik || isFutures;

  if (isTrendBot) {
    return [
      {
        label: 'ТФ',
        value: preset.timeframe || 'M5',
        tone: 'accent',
      },
      {
        label: 'Стоп',
        value: preset.adverseExitPercent
          ? `-${preset.adverseExitPercent}%${isFutures ? ' ГО' : ''}`
          : 'Выкл',
        tone: preset.adverseExitPercent ? 'negative' : 'neutral',
      },
      {
        label: isFutures ? 'Лимит ГО' : 'Лимит',
        value: `${preset.maxPositionPercent || 50}%`,
        tone: 'positive',
      },
    ];
  }

  return [
    {
      label: 'Шаг (P)',
      value: `-${preset.P}%`,
      tone: 'negative',
    },
    {
      label: 'TP (Z)',
      value: `+${preset.Z}%`,
      tone: 'positive',
    },
    {
      label: 'Множ. (C)',
      value: `${preset.C}x`,
      tone: 'warning',
    },
    {
      label: 'Заявки',
      value: String(preset.orderType || 'limit').toUpperCase(),
      tone: 'neutral',
    },
  ];
}
