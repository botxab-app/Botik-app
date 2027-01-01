import { PresetConfig, PublicMarketplacePreset } from '../types/bot';
import { getSourceBotStatusSortWeight, isMarketplacePresetActive } from './marketplaceActivity';
import { matchesTradeModeFilter, TradeDirectionFilter } from './presetTradeMode';

export type MarketplaceMainTab = 'marketplace' | 'custom' | 'system' | 'all';
export type MarketplaceBotTypeFilter = 'all' | 'multik' | 'futures' | 'antigeil';
export type MarketplaceStatusFilter = 'all' | 'favorites' | 'purchased' | 'on_sale';
export type MarketplacePriceFilter = 'all' | 'free' | 'paid';
export type MarketplaceSortBy = 'popular' | 'pnl' | 'newest' | 'recent' | 'favorites';

export interface MarketplaceFilterState {
  tab: MarketplaceMainTab;
  query: string;
  ticker: string | null;
  botType: MarketplaceBotTypeFilter;
  tradeMode: TradeDirectionFilter;
  status: MarketplaceStatusFilter;
  price: MarketplacePriceFilter;
  onlyActive: boolean;
  onlyWithBacktest: boolean;
  sortBy: MarketplaceSortBy;
}

export const DEFAULT_MARKETPLACE_FILTER_STATE: MarketplaceFilterState = {
  tab: 'marketplace',
  query: '',
  ticker: null,
  botType: 'all',
  tradeMode: 'all',
  status: 'all',
  price: 'all',
  onlyActive: false,
  onlyWithBacktest: false,
  sortBy: 'popular',
};

export const MARKETPLACE_PAGE_SIZE = 12;

const MAX_SEARCH_QUERY_LEN = 120;
const MAX_TICKER_LEN = 24;

const VALID_TABS = new Set<MarketplaceMainTab>(['marketplace', 'custom', 'system', 'all']);
const VALID_BOT_TYPES = new Set<MarketplaceBotTypeFilter>(['all', 'multik', 'futures', 'antigeil']);
const VALID_TRADE_MODES = new Set<TradeDirectionFilter>(['all', 'long', 'short', 'both']);
const VALID_STATUSES = new Set<MarketplaceStatusFilter>(['all', 'favorites', 'purchased', 'on_sale']);
const VALID_PRICES = new Set<MarketplacePriceFilter>(['all', 'free', 'paid']);
const VALID_SORTS = new Set<MarketplaceSortBy>(['popular', 'pnl', 'newest', 'recent', 'favorites']);

export interface MarketplaceSortOption {
  value: MarketplaceSortBy;
  label: string;
}

export const MARKETPLACE_SORT_OPTIONS: MarketplaceSortOption[] = [
  { value: 'popular', label: 'Популярные' },
  { value: 'pnl', label: 'По PNL%' },
  { value: 'newest', label: 'Сначала новые' },
  { value: 'recent', label: 'Свежие сделки' },
  { value: 'favorites', label: 'По избранному' },
];

export function normalizeSearchQuery(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, MAX_SEARCH_QUERY_LEN);
}

export function normalizeTickerFilter(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9._-]/g, '');
  if (!cleaned || cleaned.length > MAX_TICKER_LEN) return null;
  return cleaned;
}

export function tokenizeSearchQuery(query: string): string[] {
  const normalized = normalizeSearchQuery(query).toLowerCase();
  if (!normalized) return [];
  return normalized
    .split(' ')
    .map((token) => token.replace(/^#+/, '').trim())
    .filter(Boolean);
}

function matchesAllTokens(tokens: string[], haystackParts: Array<string | undefined | null>): boolean {
  if (tokens.length === 0) return true;
  const combined = haystackParts
    .filter((p): p is string => typeof p === 'string' && p.length > 0)
    .join(' ')
    .toLowerCase();
  if (!combined) return false;
  return tokens.every((token) => combined.includes(token));
}

export function matchesMarketplaceSearch(
  item: Pick<
    PublicMarketplacePreset,
    'ticker' | 'authorName' | 'name' | 'badge' | 'description' | 'botType' | 'tradeMode' | 'verifiedBacktest'
  >,
  query: string
): boolean {
  const tokens = tokenizeSearchQuery(query);
  if (tokens.length === 0) return true;
  return matchesAllTokens(tokens, [
    item.ticker,
    item.authorName,
    item.name,
    item.badge,
    item.description,
    item.botType,
    item.tradeMode,
    item.verifiedBacktest?.ticker,
    item.verifiedBacktest?.timeframe,
    item.verifiedBacktest?.title,
  ]);
}

export function matchesCustomPresetSearch(
  preset: Pick<
    PresetConfig,
    | 'ticker'
    | 'authorName'
    | 'name'
    | 'badge'
    | 'description'
    | 'explanation'
    | 'tags'
    | 'botType'
    | 'tradeMode'
    | 'timeframe'
  >,
  query: string
): boolean {
  const tokens = tokenizeSearchQuery(query);
  if (tokens.length === 0) return true;
  return matchesAllTokens(tokens, [
    preset.ticker,
    preset.authorName,
    preset.name,
    preset.badge,
    preset.description,
    preset.explanation,
    Array.isArray(preset.tags) ? preset.tags.join(' ') : '',
    preset.botType,
    preset.tradeMode,
    preset.timeframe,
  ]);
}

export function matchesSystemPresetSearch(
  preset: Pick<PresetConfig, 'name' | 'badge' | 'description' | 'explanation' | 'tags' | 'botType' | 'tradeMode'>,
  query: string
): boolean {
  const tokens = tokenizeSearchQuery(query);
  if (tokens.length === 0) return true;
  return matchesAllTokens(tokens, [
    preset.name,
    preset.badge,
    preset.description,
    preset.explanation,
    Array.isArray(preset.tags) ? preset.tags.join(' ') : '',
    preset.botType || 'antigeil',
    preset.tradeMode || 'long',
  ]);
}

export function matchesPriceFilter(priceBonus: number | undefined, priceFilter: MarketplacePriceFilter): boolean {
  if (priceFilter === 'all') return true;
  const numericPrice = Number(priceBonus) || 0;
  if (priceFilter === 'free') return numericPrice <= 0;
  return numericPrice > 0;
}

export function parseTimestampMs(iso?: string): number {
  if (!iso || typeof iso !== 'string') return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

export interface FilterMarketplaceOptions {
  presets: PublicMarketplacePreset[];
  filters: Pick<
    MarketplaceFilterState,
    'query' | 'ticker' | 'botType' | 'tradeMode' | 'status' | 'price' | 'onlyActive' | 'onlyWithBacktest' | 'sortBy'
  >;
  isFavorite: (id: string) => boolean;
  getFavoritesCount: (item: PublicMarketplacePreset) => number;
  isUserPublished: (item: PublicMarketplacePreset) => boolean;
}

export function filterAndSortMarketplacePresets({
  presets,
  filters,
  isFavorite,
  getFavoritesCount,
  isUserPublished,
}: FilterMarketplaceOptions): PublicMarketplacePreset[] {
  const normalizedTicker = normalizeTickerFilter(filters.ticker);

  const filtered = presets.filter((item) => {
    if (filters.onlyActive && !isMarketplacePresetActive(item)) {
      return false;
    }
    if (filters.onlyWithBacktest && !item.verifiedBacktest) {
      return false;
    }
    if (!matchesPriceFilter(item.priceBonus, filters.price)) {
      return false;
    }
    if (normalizedTicker && (item.ticker || '').trim().toUpperCase() !== normalizedTicker) {
      return false;
    }
    if (filters.botType !== 'all' && item.botType !== filters.botType) {
      return false;
    }
    if (!matchesTradeModeFilter(item.botType, item.tradeMode, filters.tradeMode)) {
      return false;
    }
    if (filters.status === 'favorites' && !isFavorite(item.id)) {
      return false;
    }
    if (filters.status === 'purchased' && !item.isPurchased) {
      return false;
    }
    if (filters.status === 'on_sale' && !isUserPublished(item)) {
      return false;
    }
    if (!matchesMarketplaceSearch(item, filters.query)) {
      return false;
    }
    return true;
  });

  return [...filtered].sort((a, b) => {
    switch (filters.sortBy) {
      case 'pnl': {
        return (
          (b.pnlPct || 0) - (a.pnlPct || 0) ||
          getSourceBotStatusSortWeight(b.sourceBotStatus) - getSourceBotStatusSortWeight(a.sourceBotStatus) ||
          (b.tradesCount || b.cyclesCompleted || 0) - (a.tradesCount || a.cyclesCompleted || 0)
        );
      }
      case 'newest': {
        return (
          parseTimestampMs(b.createdAt) - parseTimestampMs(a.createdAt) ||
          (b.pnlPct || 0) - (a.pnlPct || 0)
        );
      }
      case 'recent': {
        const aRecent = parseTimestampMs(a.lastTradeAt || a.lastActivityAt || a.createdAt);
        const bRecent = parseTimestampMs(b.lastTradeAt || b.lastActivityAt || b.createdAt);
        return (
          bRecent - aRecent ||
          getSourceBotStatusSortWeight(b.sourceBotStatus) - getSourceBotStatusSortWeight(a.sourceBotStatus) ||
          (b.pnlPct || 0) - (a.pnlPct || 0)
        );
      }
      case 'favorites': {
        return (
          getFavoritesCount(b) - getFavoritesCount(a) ||
          (b.purchasesCount || 0) - (a.purchasesCount || 0) ||
          (b.pnlPct || 0) - (a.pnlPct || 0)
        );
      }
      case 'popular':
      default: {
        return (
          getSourceBotStatusSortWeight(b.sourceBotStatus) - getSourceBotStatusSortWeight(a.sourceBotStatus) ||
          (b.purchasesCount || 0) - (a.purchasesCount || 0) ||
          (b.pnlPct || 0) - (a.pnlPct || 0) ||
          parseTimestampMs(b.createdAt) - parseTimestampMs(a.createdAt)
        );
      }
    }
  });
}

export interface FilterCustomPresetsOptions {
  presets: PresetConfig[];
  filters: Pick<
    MarketplaceFilterState,
    'query' | 'ticker' | 'botType' | 'tradeMode' | 'status' | 'price' | 'onlyWithBacktest' | 'sortBy'
  >;
  currentUserId?: string;
  isFavorite: (id: string) => boolean;
}

export function filterAndSortCustomPresets({
  presets,
  filters,
  currentUserId,
  isFavorite,
}: FilterCustomPresetsOptions): PresetConfig[] {
  const normalizedTicker = normalizeTickerFilter(filters.ticker);

  const filtered = presets.filter((preset) => {
    const pType = preset.botType === 'futures' ? 'futures' : preset.botType === 'multik' ? 'multik' : 'antigeil';
    if (filters.botType !== 'all' && pType !== filters.botType) {
      return false;
    }
    if (!matchesTradeModeFilter(pType, preset.tradeMode, filters.tradeMode)) {
      return false;
    }
    if (normalizedTicker && (preset.ticker || '').trim().toUpperCase() !== normalizedTicker) {
      return false;
    }
    if (filters.onlyWithBacktest && !preset.verifiedBacktestSummary) {
      return false;
    }
    if (filters.price !== 'all' && !matchesPriceFilter(preset.priceBonus, filters.price)) {
      return false;
    }
    if (filters.status === 'favorites' && !isFavorite(preset.id)) {
      return false;
    }

    const isPurchasedCopy = Boolean(
      (preset.purchasedFromId && preset.authorId && preset.authorId !== currentUserId) ||
        preset.id?.startsWith('purchased-')
    );
    const isOnSale = Boolean(preset.isMarketplace && !isPurchasedCopy);

    if (filters.status === 'purchased' && !isPurchasedCopy) {
      return false;
    }
    if (filters.status === 'on_sale' && !isOnSale) {
      return false;
    }
    if (!matchesCustomPresetSearch(preset, filters.query)) {
      return false;
    }
    return true;
  });

  if (filters.sortBy === 'pnl') {
    return [...filtered].sort((a, b) => (b.pnlPct ?? -Infinity) - (a.pnlPct ?? -Infinity));
  }
  if (filters.sortBy === 'newest' || filters.sortBy === 'recent') {
    return [...filtered].sort((a, b) => parseTimestampMs(b.createdAt) - parseTimestampMs(a.createdAt));
  }
  return filtered;
}

export interface FilterSystemPresetsOptions {
  presets: PresetConfig[];
  filters: Pick<MarketplaceFilterState, 'query' | 'ticker' | 'botType' | 'tradeMode' | 'status'>;
  isFavorite: (id: string) => boolean;
}

export function filterSystemPresets({
  presets,
  filters,
  isFavorite,
}: FilterSystemPresetsOptions): PresetConfig[] {
  const normalizedTicker = normalizeTickerFilter(filters.ticker);
  if (normalizedTicker) {
    // System templates are ticker-agnostic; filtering by a specific ticker returns empty so user sees exact matches only
    return [];
  }

  return presets.filter((preset) => {
    const pType = preset.botType === 'futures' ? 'futures' : preset.botType === 'multik' ? 'multik' : 'antigeil';
    if (filters.botType !== 'all' && pType !== filters.botType) {
      return false;
    }
    if (!matchesTradeModeFilter(pType, preset.tradeMode, filters.tradeMode)) {
      return false;
    }
    if (filters.status === 'favorites' && !isFavorite(preset.id)) {
      return false;
    }
    if (!matchesSystemPresetSearch(preset, filters.query)) {
      return false;
    }
    return true;
  });
}

export interface TickerChipSummary {
  ticker: string;
  count: number;
  bestPnlPct: number;
}

export interface AuthorSuggestion {
  authorId: string;
  authorName: string;
  authorAvatar?: string;
  presetsCount: number;
  activeCount: number;
  bestPnlPct: number;
}

export interface SearchSuggestionsResult {
  authors: AuthorSuggestion[];
  tickers: TickerChipSummary[];
}

export function extractPopularTickers(
  presets: Array<{ ticker?: string; pnlPct?: number }>,
  limit = 8
): TickerChipSummary[] {
  const map = new Map<string, { count: number; bestPnlPct: number }>();
  for (const item of presets) {
    const t = normalizeTickerFilter(item.ticker);
    if (!t) continue;
    const pnl = Number(item.pnlPct ?? 0);
    const existing = map.get(t);
    if (!existing) {
      map.set(t, { count: 1, bestPnlPct: pnl });
    } else {
      existing.count += 1;
      if (pnl > existing.bestPnlPct) {
        existing.bestPnlPct = pnl;
      }
    }
  }

  return Array.from(map.entries())
    .map(([ticker, info]) => ({
      ticker,
      count: info.count,
      bestPnlPct: Number(info.bestPnlPct.toFixed(2)),
    }))
    .sort((a, b) => b.count - a.count || b.bestPnlPct - a.bestPnlPct || a.ticker.localeCompare(b.ticker))
    .slice(0, Math.max(0, limit));
}

export function buildSearchSuggestions(
  query: string,
  marketplacePresets: PublicMarketplacePreset[],
  options?: { maxAuthors?: number; maxTickers?: number }
): SearchSuggestionsResult {
  const cleanQuery = normalizeSearchQuery(query).toLowerCase();
  if (!cleanQuery) {
    return { authors: [], tickers: [] };
  }

  const maxAuthors = options?.maxAuthors ?? 4;
  const maxTickers = options?.maxTickers ?? 5;

  const authorMap = new Map<string, AuthorSuggestion>();
  const tickerMap = new Map<string, TickerChipSummary>();

  for (const item of marketplacePresets) {
    if (item.authorId && item.authorName) {
      const existing = authorMap.get(item.authorId);
      const isActive = isMarketplacePresetActive(item);
      const pnl = Number(item.pnlPct || 0);
      if (!existing) {
        authorMap.set(item.authorId, {
          authorId: item.authorId,
          authorName: item.authorName,
          authorAvatar: item.authorAvatar,
          presetsCount: 1,
          activeCount: isActive ? 1 : 0,
          bestPnlPct: Number(pnl.toFixed(2)),
        });
      } else {
        existing.presetsCount += 1;
        if (isActive) existing.activeCount += 1;
        if (pnl > existing.bestPnlPct) existing.bestPnlPct = Number(pnl.toFixed(2));
        if (!existing.authorAvatar && item.authorAvatar) existing.authorAvatar = item.authorAvatar;
      }
    }

    const ticker = normalizeTickerFilter(item.ticker);
    if (ticker) {
      const pnl = Number(item.pnlPct || 0);
      const existing = tickerMap.get(ticker);
      if (!existing) {
        tickerMap.set(ticker, { ticker, count: 1, bestPnlPct: Number(pnl.toFixed(2)) });
      } else {
        existing.count += 1;
        if (pnl > existing.bestPnlPct) existing.bestPnlPct = Number(pnl.toFixed(2));
      }
    }
  }

  const authors = Array.from(authorMap.values())
    .filter((a) => a.authorName.toLowerCase().includes(cleanQuery))
    .sort((a, b) => {
      const aStarts = a.authorName.toLowerCase().startsWith(cleanQuery) ? 1 : 0;
      const bStarts = b.authorName.toLowerCase().startsWith(cleanQuery) ? 1 : 0;
      return bStarts - aStarts || b.presetsCount - a.presetsCount || b.bestPnlPct - a.bestPnlPct;
    })
    .slice(0, maxAuthors);

  const upperQuery = cleanQuery.toUpperCase();
  const tickers = Array.from(tickerMap.values())
    .filter((t) => t.ticker.includes(upperQuery))
    .sort((a, b) => {
      const aExact = a.ticker === upperQuery ? 2 : a.ticker.startsWith(upperQuery) ? 1 : 0;
      const bExact = b.ticker === upperQuery ? 2 : b.ticker.startsWith(upperQuery) ? 1 : 0;
      return bExact - aExact || b.count - a.count || a.ticker.localeCompare(b.ticker);
    })
    .slice(0, maxTickers);

  return { authors, tickers };
}

export function countActiveFilters(
  state: Pick<
    MarketplaceFilterState,
    'query' | 'ticker' | 'botType' | 'tradeMode' | 'status' | 'price' | 'onlyActive' | 'onlyWithBacktest'
  >
): number {
  let count = 0;
  if (normalizeSearchQuery(state.query)) count += 1;
  if (normalizeTickerFilter(state.ticker)) count += 1;
  if (state.botType !== 'all') count += 1;
  if (state.tradeMode !== 'all') count += 1;
  if (state.status !== 'all') count += 1;
  if (state.price !== 'all') count += 1;
  if (state.onlyActive) count += 1;
  if (state.onlyWithBacktest) count += 1;
  return count;
}

export function parseMarketplaceUrlState(search: string): MarketplaceFilterState {
  try {
    const sp = new URLSearchParams(search || '');
    const rawTab = sp.get('tab') as MarketplaceMainTab | null;
    const rawType = sp.get('type') as MarketplaceBotTypeFilter | null;
    const rawDir = sp.get('dir') as TradeDirectionFilter | null;
    const rawStatus = sp.get('status') as MarketplaceStatusFilter | null;
    const rawPrice = sp.get('price') as MarketplacePriceFilter | null;
    const rawSort = sp.get('sort') as MarketplaceSortBy | null;

    const tab: MarketplaceMainTab = rawTab && VALID_TABS.has(rawTab) ? rawTab : 'marketplace';
    const botType: MarketplaceBotTypeFilter = rawType && VALID_BOT_TYPES.has(rawType) ? rawType : 'all';
    const tradeMode: TradeDirectionFilter = rawDir && VALID_TRADE_MODES.has(rawDir) ? rawDir : 'all';
    let status: MarketplaceStatusFilter = rawStatus && VALID_STATUSES.has(rawStatus) ? rawStatus : 'all';
    const price: MarketplacePriceFilter = rawPrice && VALID_PRICES.has(rawPrice) ? rawPrice : 'all';
    const sortBy: MarketplaceSortBy = rawSort && VALID_SORTS.has(rawSort) ? rawSort : 'popular';
    const query = normalizeSearchQuery(sp.get('q') || '');
    const ticker = normalizeTickerFilter(sp.get('ticker'));
    let onlyActive = sp.get('active') === '1';
    const onlyWithBacktest = sp.get('bt') === '1';

    if (tab === 'system' && (status === 'purchased' || status === 'on_sale')) {
      status = 'all';
    }
    if (tab === 'system' || tab === 'custom') {
      onlyActive = false;
    }

    return {
      tab,
      query,
      ticker,
      botType,
      tradeMode,
      status,
      price,
      onlyActive,
      onlyWithBacktest,
      sortBy,
    };
  } catch {
    return { ...DEFAULT_MARKETPLACE_FILTER_STATE };
  }
}

export function buildMarketplaceUrl(
  pathname: string,
  currentSearch: string,
  state: MarketplaceFilterState
): string {
  const sp = new URLSearchParams(currentSearch || '');

  const setOrDelete = (key: string, value: string | null) => {
    if (value) {
      sp.set(key, value);
    } else {
      sp.delete(key);
    }
  };

  setOrDelete('tab', state.tab !== 'marketplace' ? state.tab : null);
  const cleanQuery = normalizeSearchQuery(state.query);
  setOrDelete('q', cleanQuery || null);
  const cleanTicker = normalizeTickerFilter(state.ticker);
  setOrDelete('ticker', cleanTicker);
  setOrDelete('type', state.botType !== 'all' ? state.botType : null);
  setOrDelete('dir', state.tradeMode !== 'all' ? state.tradeMode : null);
  setOrDelete('status', state.status !== 'all' ? state.status : null);
  setOrDelete('price', state.price !== 'all' ? state.price : null);
  setOrDelete('active', state.onlyActive ? '1' : null);
  setOrDelete('bt', state.onlyWithBacktest ? '1' : null);
  setOrDelete('sort', state.sortBy !== 'popular' ? state.sortBy : null);

  const qs = sp.toString();
  const basePath = pathname || '/presets';
  return `${basePath}${qs ? `?${qs}` : ''}`;
}

export interface PaginationSlice<T> {
  visibleItems: T[];
  totalCount: number;
  shownCount: number;
  remainingCount: number;
  nextBatchCount: number;
  hasMore: boolean;
}

export function paginateItems<T>(
  items: T[],
  visibleLimit: number,
  pageSize: number = MARKETPLACE_PAGE_SIZE
): PaginationSlice<T> {
  const totalCount = items.length;
  const safeLimit = Math.max(pageSize, Math.floor(visibleLimit) || pageSize);
  const shownCount = Math.min(totalCount, safeLimit);
  const remainingCount = Math.max(0, totalCount - shownCount);
  const nextBatchCount = Math.min(pageSize, remainingCount);

  return {
    visibleItems: items.slice(0, shownCount),
    totalCount,
    shownCount,
    remainingCount,
    nextBatchCount,
    hasMore: remainingCount > 0,
  };
}
