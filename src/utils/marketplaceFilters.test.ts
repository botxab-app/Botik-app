import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMarketplaceUrl,
  buildSearchSuggestions,
  countActiveFilters,
  DEFAULT_MARKETPLACE_FILTER_STATE,
  extractPopularTickers,
  filterAndSortCustomPresets,
  filterAndSortMarketplacePresets,
  filterSystemPresets,
  matchesMarketplaceSearch,
  paginateItems,
  parseMarketplaceUrlState,
} from './marketplaceFilters';
import { PresetConfig, PublicMarketplacePreset } from '../types/bot';

function makeMarketplacePreset(overrides: Partial<PublicMarketplacePreset> = {}): PublicMarketplacePreset {
  return {
    id: overrides.id ?? 'mkt-1',
    name: overrides.name ?? 'Трендовый пробой',
    icon: overrides.icon ?? 'UserAvatar',
    botType: overrides.botType ?? 'multik',
    tradeMode: overrides.tradeMode ?? 'both',
    ticker: overrides.ticker ?? 'SBER',
    badge: overrides.badge ?? 'Скальпинг',
    description: overrides.description ?? 'Торговля по тренду на ликвидных акциях',
    authorId: overrides.authorId ?? 'u-1',
    authorName: overrides.authorName ?? 'Алексей',
    authorAvatar: overrides.authorAvatar,
    priceBonus: overrides.priceBonus ?? 25,
    pnlPct: overrides.pnlPct ?? 12.4,
    tradesCount: overrides.tradesCount ?? 18,
    cyclesCompleted: overrides.cyclesCompleted ?? 0,
    recommendedWallet: overrides.recommendedWallet ?? 50000,
    maxPositionPercent: overrides.maxPositionPercent ?? 50,
    purchasesCount: overrides.purchasesCount ?? 5,
    favoritesCount: overrides.favoritesCount ?? 3,
    sparkline: overrides.sparkline ?? [0, 4, 12.4],
    sourceBotStatus: overrides.sourceBotStatus ?? 'running',
    lastTradeAt: overrides.lastTradeAt ?? '2026-12-30T10:00:00.000Z',
    lastActivityAt: overrides.lastActivityAt ?? '2026-12-30T10:00:00.000Z',
    createdAt: overrides.createdAt ?? '2026-12-15T10:00:00.000Z',
    isPurchased: overrides.isPurchased ?? false,
    isAuthor: overrides.isAuthor ?? false,
    verifiedBacktest: overrides.verifiedBacktest,
  };
}

function makeCustomPreset(overrides: Partial<PresetConfig> = {}): PresetConfig {
  return {
    id: overrides.id ?? 'custom-1',
    name: overrides.name ?? 'Мой сетап Газпром',
    badge: overrides.badge ?? 'Консервативный',
    description: overrides.description ?? 'Сетка на боковике',
    icon: overrides.icon ?? 'Bookmark',
    explanation: overrides.explanation ?? 'Покупка частями на просадках',
    recommendedWallet: overrides.recommendedWallet ?? 50000,
    C: 0.8,
    P: 1.5,
    Z: 0.8,
    orderType: 'market',
    riskLevel: 'low',
    tags: overrides.tags ?? ['сетка', 'дивиденды'],
    ticker: overrides.ticker ?? 'GAZP',
    botType: overrides.botType ?? 'antigeil',
    tradeMode: overrides.tradeMode ?? 'long',
    priceBonus: overrides.priceBonus,
    isMarketplace: overrides.isMarketplace,
    authorId: overrides.authorId,
    authorName: overrides.authorName,
    purchasedFromId: overrides.purchasedFromId,
    pnlPct: overrides.pnlPct,
    createdAt: overrides.createdAt ?? '2026-12-20T09:00:00.000Z',
    verifiedBacktestSummary: overrides.verifiedBacktestSummary,
  };
}

test('matchesMarketplaceSearch supports multi-token search across ticker, author, name, badge, description', () => {
  const item = makeMarketplacePreset({
    ticker: 'GLDRUBF',
    authorName: 'Иван Петров',
    name: 'Золото импульс',
    badge: 'FORTS Pro',
    description: 'Вечерняя сессия без переноса',
  });

  assert.equal(matchesMarketplaceSearch(item, 'gld'), true);
  assert.equal(matchesMarketplaceSearch(item, 'иван золото'), true);
  assert.equal(matchesMarketplaceSearch(item, '#forts вечерняя'), true);
  assert.equal(matchesMarketplaceSearch(item, 'gldrubf петров'), true);
  assert.equal(matchesMarketplaceSearch(item, 'sber'), false);
  assert.equal(matchesMarketplaceSearch(item, 'иван sber'), false);
});

test('filterAndSortMarketplacePresets applies price, backtest, ticker, search, and all 5 sort orders', () => {
  const items: PublicMarketplacePreset[] = [
    makeMarketplacePreset({
      id: 'p-free-bt',
      ticker: 'SBER',
      authorId: 'u-1',
      authorName: 'Иван',
      priceBonus: 0,
      pnlPct: 8.5,
      purchasesCount: 10,
      favoritesCount: 2,
      createdAt: '2026-12-01T10:00:00.000Z',
      lastTradeAt: '2026-12-31T12:00:00.000Z',
      sourceBotStatus: 'running',
      verifiedBacktest: {
        backtestId: 'bt-1',
        title: 'SBER M5',
        ticker: 'SBER',
        strategy: 'multik',
        timeframe: 'M5',
        mode: 'both',
        startDate: '2026-01-01',
        endDate: '2026-12-01',
        netProfitPct: 22.1,
        maxDrawdownPct: 4.5,
        winRatePct: 61,
        totalTrades: 84,
      },
    }),
    makeMarketplacePreset({
      id: 'p-paid-new',
      ticker: 'GLDRUBF',
      botType: 'futures',
      authorId: 'u-2',
      authorName: 'Мария',
      priceBonus: 50,
      pnlPct: 25.0,
      purchasesCount: 3,
      favoritesCount: 14,
      createdAt: '2026-12-31T08:00:00.000Z',
      lastTradeAt: '2026-12-28T10:00:00.000Z',
      sourceBotStatus: 'stopped',
    }),
    makeMarketplacePreset({
      id: 'p-paid-old',
      ticker: 'SBER',
      authorId: 'u-3',
      authorName: 'Олег',
      priceBonus: 30,
      pnlPct: 15.0,
      purchasesCount: 1,
      favoritesCount: 9,
      createdAt: '2026-12-10T10:00:00.000Z',
      lastTradeAt: '2026-12-20T10:00:00.000Z',
      sourceBotStatus: 'running',
    }),
  ];

  const baseArgs = {
    presets: items,
    isFavorite: () => false,
    getFavoritesCount: (item: PublicMarketplacePreset) => item.favoritesCount ?? 0,
    isUserPublished: () => false,
  };

  // Free only
  const freeOnly = filterAndSortMarketplacePresets({
    ...baseArgs,
    filters: { ...DEFAULT_MARKETPLACE_FILTER_STATE, price: 'free' },
  });
  assert.deepEqual(
    freeOnly.map((i) => i.id),
    ['p-free-bt']
  );

  // Paid only + ticker SBER
  const paidSber = filterAndSortMarketplacePresets({
    ...baseArgs,
    filters: { ...DEFAULT_MARKETPLACE_FILTER_STATE, price: 'paid', ticker: 'sber' },
  });
  assert.deepEqual(
    paidSber.map((i) => i.id),
    ['p-paid-old']
  );

  // Backtest only
  const withBt = filterAndSortMarketplacePresets({
    ...baseArgs,
    filters: { ...DEFAULT_MARKETPLACE_FILTER_STATE, onlyWithBacktest: true },
  });
  assert.deepEqual(
    withBt.map((i) => i.id),
    ['p-free-bt']
  );

  // Sort: newest
  const byNewest = filterAndSortMarketplacePresets({
    ...baseArgs,
    filters: { ...DEFAULT_MARKETPLACE_FILTER_STATE, sortBy: 'newest' },
  });
  assert.deepEqual(
    byNewest.map((i) => i.id),
    ['p-paid-new', 'p-paid-old', 'p-free-bt']
  );

  // Sort: recent trades
  const byRecent = filterAndSortMarketplacePresets({
    ...baseArgs,
    filters: { ...DEFAULT_MARKETPLACE_FILTER_STATE, sortBy: 'recent' },
  });
  assert.deepEqual(
    byRecent.map((i) => i.id),
    ['p-free-bt', 'p-paid-new', 'p-paid-old']
  );

  // Sort: favorites
  const byFavorites = filterAndSortMarketplacePresets({
    ...baseArgs,
    filters: { ...DEFAULT_MARKETPLACE_FILTER_STATE, sortBy: 'favorites' },
  });
  assert.deepEqual(
    byFavorites.map((i) => i.id),
    ['p-paid-new', 'p-paid-old', 'p-free-bt']
  );

  // Sort: pnl
  const byPnl = filterAndSortMarketplacePresets({
    ...baseArgs,
    filters: { ...DEFAULT_MARKETPLACE_FILTER_STATE, sortBy: 'pnl' },
  });
  assert.deepEqual(
    byPnl.map((i) => i.id),
    ['p-paid-new', 'p-paid-old', 'p-free-bt']
  );
});

test('filterAndSortCustomPresets and filterSystemPresets filter by search query and ticker', () => {
  const custom = [
    makeCustomPreset({ id: 'c1', ticker: 'GAZP', name: 'Газпром сетка', tags: ['дивиденды'] }),
    makeCustomPreset({ id: 'c2', ticker: 'SBER', name: 'Сбер скальп', tags: ['тренд'], botType: 'multik' }),
  ];

  const byTag = filterAndSortCustomPresets({
    presets: custom,
    filters: { ...DEFAULT_MARKETPLACE_FILTER_STATE, query: '#дивиденды' },
    isFavorite: () => false,
  });
  assert.deepEqual(
    byTag.map((p) => p.id),
    ['c1']
  );

  const byTicker = filterAndSortCustomPresets({
    presets: custom,
    filters: { ...DEFAULT_MARKETPLACE_FILTER_STATE, ticker: 'SBER' },
    isFavorite: () => false,
  });
  assert.deepEqual(
    byTicker.map((p) => p.id),
    ['c2']
  );

  const sysMatch = filterSystemPresets({
    presets: [
      makeCustomPreset({ id: 's1', name: 'Консервативный', description: 'Для голубых фишек', tags: ['спокойный'] }),
      makeCustomPreset({ id: 's2', name: 'Агрессивный', description: 'Быстрый отскок', tags: ['риск'] }),
    ],
    filters: { ...DEFAULT_MARKETPLACE_FILTER_STATE, query: 'отскок' },
    isFavorite: () => false,
  });
  assert.deepEqual(
    sysMatch.map((p) => p.id),
    ['s2']
  );
});

test('buildSearchSuggestions and extractPopularTickers return deduplicated ranked results', () => {
  const presets = [
    makeMarketplacePreset({ id: '1', ticker: 'SBER', authorId: 'u1', authorName: 'Иван Смирнов', pnlPct: 14 }),
    makeMarketplacePreset({ id: '2', ticker: 'SBER', authorId: 'u1', authorName: 'Иван Смирнов', pnlPct: 6 }),
    makeMarketplacePreset({ id: '3', ticker: 'SBERP', authorId: 'u2', authorName: 'Кирилл Иванов', pnlPct: 19 }),
    makeMarketplacePreset({ id: '4', ticker: 'GLDRUBF', authorId: 'u3', authorName: 'Анна', pnlPct: 11 }),
  ];

  const pop = extractPopularTickers(presets, 3);
  assert.deepEqual(
    pop.map((t) => `${t.ticker}:${t.count}`),
    ['SBER:2', 'SBERP:1', 'GLDRUBF:1']
  );

  const authorSug = buildSearchSuggestions('иван', presets);
  // Prefix match "Иван Смирнов" ranks above substring match "Кирилл Иванов"
  assert.deepEqual(
    authorSug.authors.map((a) => a.authorId),
    ['u1', 'u2']
  );
  assert.equal(authorSug.authors[0].presetsCount, 2);

  const tickerSug = buildSearchSuggestions('sber', presets);
  // Exact match SBER ranks above prefix match SBERP
  assert.deepEqual(
    tickerSug.tickers.map((t) => t.ticker),
    ['SBER', 'SBERP']
  );
});

test('URL state serialization round-trips filters while preserving author and backtest params', () => {
  const state = {
    tab: 'marketplace' as const,
    query: 'иван',
    ticker: 'GLDRUBF',
    botType: 'futures' as const,
    tradeMode: 'long' as const,
    status: 'favorites' as const,
    price: 'free' as const,
    onlyActive: true,
    onlyWithBacktest: true,
    sortBy: 'newest' as const,
  };

  const url = buildMarketplaceUrl('/presets', '?author=u-42&backtest=tok99', state);
  assert.ok(url.includes('author=u-42'));
  assert.ok(url.includes('backtest=tok99'));
  assert.ok(url.includes('ticker=GLDRUBF'));
  assert.ok(url.includes('price=free'));
  assert.ok(url.includes('active=1'));
  assert.ok(url.includes('bt=1'));
  assert.ok(url.includes('sort=newest'));

  const parsed = parseMarketplaceUrlState(url.slice(url.indexOf('?')));
  assert.deepEqual(parsed, state);
  assert.equal(countActiveFilters(parsed), 8);

  // Resetting to defaults strips filter params but keeps author & backtest
  const resetUrl = buildMarketplaceUrl('/presets', url.slice(url.indexOf('?')), DEFAULT_MARKETPLACE_FILTER_STATE);
  assert.equal(resetUrl, '/presets?author=u-42&backtest=tok99');
});

test('paginateItems slices cleanly and calculates remaining and next batch counts', () => {
  const list = Array.from({ length: 28 }, (_, i) => i + 1);

  const page1 = paginateItems(list, 12, 12);
  assert.equal(page1.visibleItems.length, 12);
  assert.equal(page1.remainingCount, 16);
  assert.equal(page1.nextBatchCount, 12);
  assert.equal(page1.hasMore, true);

  const page2 = paginateItems(list, 24, 12);
  assert.equal(page2.visibleItems.length, 24);
  assert.equal(page2.remainingCount, 4);
  assert.equal(page2.nextBatchCount, 4);
  assert.equal(page2.hasMore, true);

  const page3 = paginateItems(list, 36, 12);
  assert.equal(page3.visibleItems.length, 28);
  assert.equal(page3.remainingCount, 0);
  assert.equal(page3.nextBatchCount, 0);
  assert.equal(page3.hasMore, false);
});
