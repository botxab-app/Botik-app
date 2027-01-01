import { PresetFavoriteScope, PresetFavoritesState } from '../types/bot';

export const PRESET_FAVORITE_SCOPES: readonly PresetFavoriteScope[] = [
  'marketplace',
  'custom',
  'system',
];

export const SYSTEM_PRESET_IDS: ReadonlySet<string> = new Set([
  'conservative',
  'balanced',
  'scalper',
  'dip_hunter',
]);

export function isValidFavoriteScope(value: unknown): value is PresetFavoriteScope {
  return value === 'marketplace' || value === 'custom' || value === 'system';
}

export function normalizeFavoritePresetId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 160) return null;
  return trimmed;
}

export function buildFavoriteKey(scope: PresetFavoriteScope, presetId: string): string {
  return `${scope}:${presetId}`;
}

export function createEmptyFavoritesState(): PresetFavoritesState {
  return {
    marketplace: [],
    custom: [],
    system: [],
    counts: {
      marketplace: {},
      system: {},
    },
  };
}

export function isPresetFavorited(
  state: PresetFavoritesState,
  scope: PresetFavoriteScope,
  presetId: string
): boolean {
  if (!presetId) return false;
  return state[scope].includes(presetId);
}

export function getPresetFavoritesCount(
  state: PresetFavoritesState,
  scope: 'marketplace' | 'system',
  presetId: string,
  fallbackCount?: number
): number {
  const fromMap = state.counts[scope]?.[presetId];
  if (typeof fromMap === 'number' && Number.isFinite(fromMap)) {
    return Math.max(0, Math.floor(fromMap));
  }
  if (typeof fallbackCount === 'number' && Number.isFinite(fallbackCount)) {
    return Math.max(0, Math.floor(fallbackCount));
  }
  return 0;
}

export function applyOptimisticFavoriteToggle(
  state: PresetFavoritesState,
  scope: PresetFavoriteScope,
  presetId: string,
  fallbackCount = 0
): {
  nextState: PresetFavoritesState;
  isFavorite: boolean;
  favoritesCount: number;
} {
  const currentlyFav = state[scope].includes(presetId);
  const nextIsFavorite = !currentlyFav;

  const nextScopeIds = nextIsFavorite
    ? [presetId, ...state[scope].filter((id) => id !== presetId)]
    : state[scope].filter((id) => id !== presetId);

  const nextMarketplaceCounts = { ...state.counts.marketplace };
  const nextSystemCounts = { ...state.counts.system };
  let nextCount = 0;

  if (scope === 'marketplace') {
    const prevCount = getPresetFavoritesCount(state, 'marketplace', presetId, fallbackCount);
    nextCount = Math.max(0, prevCount + (nextIsFavorite ? 1 : -1));
    nextMarketplaceCounts[presetId] = nextCount;
  } else if (scope === 'system') {
    const prevCount = getPresetFavoritesCount(state, 'system', presetId, fallbackCount);
    nextCount = Math.max(0, prevCount + (nextIsFavorite ? 1 : -1));
    nextSystemCounts[presetId] = nextCount;
  }

  return {
    nextState: {
      marketplace: scope === 'marketplace' ? nextScopeIds : [...state.marketplace],
      custom: scope === 'custom' ? nextScopeIds : [...state.custom],
      system: scope === 'system' ? nextScopeIds : [...state.system],
      counts: {
        marketplace: nextMarketplaceCounts,
        system: nextSystemCounts,
      },
    },
    isFavorite: nextIsFavorite,
    favoritesCount: nextCount,
  };
}

/**
 * Reconciles fresh server favorites snapshot with any in-flight optimistic toggles
 * so background polling never overwrites a pending click before its response returns.
 */
export function mergeServerFavoritesWithPending(
  serverState: PresetFavoritesState,
  currentState: PresetFavoritesState,
  pendingKeys: ReadonlySet<string>
): PresetFavoritesState {
  if (pendingKeys.size === 0) {
    return serverState;
  }

  const next: PresetFavoritesState = {
    marketplace: [...serverState.marketplace],
    custom: [...serverState.custom],
    system: [...serverState.system],
    counts: {
      marketplace: { ...serverState.counts.marketplace },
      system: { ...serverState.counts.system },
    },
  };

  for (const key of pendingKeys) {
    const sepIdx = key.indexOf(':');
    if (sepIdx <= 0) continue;
    const rawScope = key.slice(0, sepIdx);
    const presetId = key.slice(sepIdx + 1);
    if (!isValidFavoriteScope(rawScope) || !presetId) continue;

    const currentHas = currentState[rawScope].includes(presetId);
    const serverHas = next[rawScope].includes(presetId);

    if (currentHas && !serverHas) {
      next[rawScope] = [presetId, ...next[rawScope]];
    } else if (!currentHas && serverHas) {
      next[rawScope] = next[rawScope].filter((id) => id !== presetId);
    }

    if (rawScope === 'marketplace' || rawScope === 'system') {
      const currentCount = currentState.counts[rawScope]?.[presetId];
      if (typeof currentCount === 'number' && Number.isFinite(currentCount)) {
        next.counts[rawScope][presetId] = Math.max(0, Math.floor(currentCount));
      }
    }
  }

  return next;
}

export function countFavoritesForTab(params: {
  state: PresetFavoritesState;
  activeTab: 'marketplace' | 'custom' | 'system' | 'all';
  marketplaceIds: ReadonlySet<string>;
  customIds: ReadonlySet<string>;
  systemIds: ReadonlySet<string>;
}): number {
  const { state, activeTab, marketplaceIds, customIds, systemIds } = params;
  const mktCount = state.marketplace.filter((id) => marketplaceIds.has(id)).length;
  const customCount = state.custom.filter((id) => customIds.has(id)).length;
  const sysCount = state.system.filter((id) => systemIds.has(id)).length;

  if (activeTab === 'marketplace') return mktCount;
  if (activeTab === 'custom') return customCount;
  if (activeTab === 'system') return sysCount;
  return mktCount + customCount + sysCount;
}
