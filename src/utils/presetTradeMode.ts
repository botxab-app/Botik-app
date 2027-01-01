export type TradeDirection = 'long' | 'short' | 'both';
export type TradeDirectionFilter = 'all' | TradeDirection;

export interface TradeDirectionBadgeMeta {
  direction: TradeDirection;
  label: 'LONG' | 'SHORT' | 'BOTH';
  tooltip: string;
  cardClassName: string;
  pillClassName: string;
  filterActiveClassName: string;
  filterIdleClassName: string;
}

/**
 * Resolves the effective trading direction for any preset or bot configuration.
 * - ANTIGEIL strategies are strictly Long-only and always resolve to 'long'.
 * - MULTIK and FUTURES strategies honor explicit 'long' | 'short' | 'both' values,
 *   defaulting to 'both' when unset or invalid.
 */
export function resolvePresetTradeMode(
  botType?: string | null,
  rawTradeMode?: unknown
): TradeDirection {
  const normalizedType = typeof botType === 'string' ? botType.trim().toLowerCase() : '';
  const isTrendBot = normalizedType === 'multik' || normalizedType === 'futures';
  if (!isTrendBot) {
    return 'long';
  }

  if (typeof rawTradeMode === 'string') {
    const clean = rawTradeMode.trim().toLowerCase();
    if (clean === 'long' || clean === 'short' || clean === 'both') {
      return clean;
    }
  }

  return 'both';
}

export function matchesTradeModeFilter(
  botType: string | null | undefined,
  rawTradeMode: unknown,
  filter: TradeDirectionFilter
): boolean {
  if (filter === 'all') {
    return true;
  }
  return resolvePresetTradeMode(botType, rawTradeMode) === filter;
}

export const TRADE_DIRECTION_OPTIONS: readonly TradeDirection[] = ['long', 'short', 'both'] as const;

export const TRADE_DIRECTION_BADGE_META: Record<TradeDirection, TradeDirectionBadgeMeta> = {
  long: {
    direction: 'long',
    label: 'LONG',
    tooltip: 'Направление торговли: только Long (покупка)',
    cardClassName:
      'bg-emerald-50 dark:bg-[#09241B] text-emerald-700 dark:text-[#34D399] border border-emerald-200 dark:border-[#14533E]',
    pillClassName:
      'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30',
    filterActiveClassName: 'bg-emerald-600 text-white',
    filterIdleClassName:
      'text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-300',
  },
  short: {
    direction: 'short',
    label: 'SHORT',
    tooltip: 'Направление торговли: только Short (продажа)',
    cardClassName:
      'bg-rose-50 dark:bg-[#2A1019] text-rose-700 dark:text-[#FB7185] border border-rose-200 dark:border-[#6B1D33]',
    pillClassName:
      'bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-500/30',
    filterActiveClassName: 'bg-rose-600 text-white',
    filterIdleClassName:
      'text-rose-600 dark:text-rose-400 hover:text-rose-700 dark:hover:text-rose-300',
  },
  both: {
    direction: 'both',
    label: 'BOTH',
    tooltip: 'Направление торговли: Long и Short (в обе стороны)',
    cardClassName:
      'bg-indigo-50 dark:bg-[#141A36] text-indigo-700 dark:text-[#A5B4FC] border border-indigo-200 dark:border-[#2E3A7A]',
    pillClassName:
      'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-500/30',
    filterActiveClassName: 'bg-indigo-600 text-white',
    filterIdleClassName:
      'text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300',
  },
};

export function getTradeDirectionBadgeMeta(
  botType?: string | null,
  rawTradeMode?: unknown
): TradeDirectionBadgeMeta {
  return TRADE_DIRECTION_BADGE_META[resolvePresetTradeMode(botType, rawTradeMode)];
}
