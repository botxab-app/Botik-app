import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpDown,
  CheckCircle2,
  FlaskConical,
  Heart,
  RotateCcw,
  Search,
  Sparkles,
  Tag,
  UserRound,
  X,
} from 'lucide-react';
import {
  AuthorSuggestion,
  MARKETPLACE_SORT_OPTIONS,
  MarketplaceBotTypeFilter,
  MarketplaceMainTab,
  MarketplacePriceFilter,
  MarketplaceSortBy,
  MarketplaceStatusFilter,
  SearchSuggestionsResult,
  TickerChipSummary,
} from '../../utils/marketplaceFilters';
import {
  TRADE_DIRECTION_BADGE_META,
  TRADE_DIRECTION_OPTIONS,
  TradeDirectionFilter,
} from '../../utils/presetTradeMode';
import { formatRuPlural } from '../../utils/marketplaceAuthor';

export interface MarketplaceToolbarProps {
  activeTab: MarketplaceMainTab;
  onSwitchTab: (tab: MarketplaceMainTab) => void;
  marketplaceCount: number;
  customCount: number;
  systemCount: number;

  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  selectedTicker: string | null;
  onSelectTicker: (ticker: string | null) => void;
  onSelectAuthor: (authorId: string) => void;
  suggestions: SearchSuggestionsResult;
  popularTickers: TickerChipSummary[];

  botTypeFilter: MarketplaceBotTypeFilter;
  onBotTypeChange: (botType: MarketplaceBotTypeFilter) => void;
  tradeModeFilter: TradeDirectionFilter;
  onTradeModeChange: (dir: TradeDirectionFilter) => void;
  statusFilter: MarketplaceStatusFilter;
  onStatusFilterChange: (status: MarketplaceStatusFilter) => void;
  priceFilter: MarketplacePriceFilter;
  onPriceFilterChange: (price: MarketplacePriceFilter) => void;
  onlyActive: boolean;
  onToggleOnlyActive: () => void;
  onlyWithBacktest: boolean;
  onToggleOnlyWithBacktest: () => void;
  sortBy: MarketplaceSortBy;
  onSortByChange: (sort: MarketplaceSortBy) => void;

  activeMarketplaceCount: number;
  backtestCount: number;
  tabFavoritesCount: number;
  activeFiltersCount: number;
  totalMatchedCount: number;
  onResetAllFilters: () => void;
}

type FlatSuggestionItem =
  | { kind: 'author'; author: AuthorSuggestion }
  | { kind: 'ticker'; ticker: TickerChipSummary };

export const MarketplaceToolbar: React.FC<MarketplaceToolbarProps> = ({
  activeTab,
  onSwitchTab,
  marketplaceCount,
  customCount,
  systemCount,
  searchQuery,
  onSearchQueryChange,
  selectedTicker,
  onSelectTicker,
  onSelectAuthor,
  suggestions,
  popularTickers,
  botTypeFilter,
  onBotTypeChange,
  tradeModeFilter,
  onTradeModeChange,
  statusFilter,
  onStatusFilterChange,
  priceFilter,
  onPriceFilterChange,
  onlyActive,
  onToggleOnlyActive,
  onlyWithBacktest,
  onToggleOnlyWithBacktest,
  sortBy,
  onSortByChange,
  activeMarketplaceCount,
  backtestCount,
  tabFavoritesCount,
  activeFiltersCount,
  totalMatchedCount,
  onResetAllFilters,
}) => {
  const [isSearchFocused, setIsSearchFocused] = useState(false);
  const [highlightedIdx, setHighlightedIdx] = useState<number>(-1);
  const searchContainerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const flatSuggestions = useMemo<FlatSuggestionItem[]>(() => {
    const list: FlatSuggestionItem[] = [];
    for (const author of suggestions.authors) {
      list.push({ kind: 'author', author });
    }
    for (const ticker of suggestions.tickers) {
      list.push({ kind: 'ticker', ticker });
    }
    return list;
  }, [suggestions.authors, suggestions.tickers]);

  const showSuggestionsDropdown =
    isSearchFocused && searchQuery.trim().length > 0 && flatSuggestions.length > 0;

  useEffect(() => {
    setHighlightedIdx(-1);
  }, [searchQuery, flatSuggestions.length]);

  useEffect(() => {
    const handlePointerDownOutside = (event: MouseEvent) => {
      if (
        searchContainerRef.current &&
        !searchContainerRef.current.contains(event.target as Node)
      ) {
        setIsSearchFocused(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDownOutside);
    return () => document.removeEventListener('mousedown', handlePointerDownOutside);
  }, []);

  const applySuggestion = (entry: FlatSuggestionItem) => {
    if (entry.kind === 'author') {
      onSearchQueryChange('');
      setIsSearchFocused(false);
      onSelectAuthor(entry.author.authorId);
    } else {
      onSearchQueryChange('');
      setIsSearchFocused(false);
      onSelectTicker(entry.ticker.ticker);
    }
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      if (showSuggestionsDropdown) {
        setIsSearchFocused(false);
      } else if (searchQuery) {
        onSearchQueryChange('');
      }
      return;
    }

    if (!showSuggestionsDropdown) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlightedIdx((prev) => (prev + 1) % flatSuggestions.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlightedIdx((prev) => (prev <= 0 ? flatSuggestions.length - 1 : prev - 1));
    } else if (e.key === 'Enter' && highlightedIdx >= 0 && highlightedIdx < flatSuggestions.length) {
      e.preventDefault();
      applySuggestion(flatSuggestions[highlightedIdx]);
    }
  };

  const isStrategyAllClean =
    botTypeFilter === 'all' &&
    tradeModeFilter === 'all' &&
    statusFilter === 'all' &&
    priceFilter === 'all' &&
    !onlyActive &&
    !onlyWithBacktest;

  const showQuickTickers =
    activeTab !== 'system' && (popularTickers.length > 0 || Boolean(selectedTicker));

  const showContextualStrip = showQuickTickers || activeFiltersCount > 0;

  return (
    <div className="space-y-3 border-b border-gray-200 dark:border-slate-800 pb-3.5">
      {/* LEVEL 1: PRIMARY TABS + SMART SEARCH + SORT */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
        <div
          className="grid grid-cols-4 sm:flex sm:items-center gap-1 sm:gap-1.5 w-full lg:w-auto shrink-0"
          role="tablist"
          aria-label="Разделы настроек"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'marketplace'}
            onClick={() => onSwitchTab('marketplace')}
            className={`inline-flex items-center justify-center gap-1 px-2 sm:px-3 py-2 rounded-xl text-[11px] sm:text-xs font-bold border dark:border-0 transition-all cursor-pointer whitespace-nowrap tabular-nums ${
              activeTab === 'marketplace'
                ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                : 'bg-gray-100 dark:bg-slate-800/80 text-gray-700 dark:text-slate-300 border-gray-200/80 hover:text-gray-900 dark:hover:text-white'
            }`}
          >
            <span>Витрина ({marketplaceCount})</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'custom'}
            onClick={() => onSwitchTab('custom')}
            className={`inline-flex items-center justify-center gap-1 px-2 sm:px-3 py-2 rounded-xl text-[11px] sm:text-xs font-bold border dark:border-0 transition-all cursor-pointer whitespace-nowrap tabular-nums ${
              activeTab === 'custom'
                ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                : 'bg-gray-100 dark:bg-slate-800/80 text-gray-700 dark:text-slate-300 border-gray-200/80 hover:text-gray-900 dark:hover:text-white'
            }`}
          >
            <span>Мои ({customCount})</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'system'}
            onClick={() => onSwitchTab('system')}
            className={`inline-flex items-center justify-center gap-1 px-2 sm:px-3 py-2 rounded-xl text-[11px] sm:text-xs font-bold border dark:border-0 transition-all cursor-pointer whitespace-nowrap tabular-nums ${
              activeTab === 'system'
                ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                : 'bg-gray-100 dark:bg-slate-800/80 text-gray-700 dark:text-slate-300 border-gray-200/80 hover:text-gray-900 dark:hover:text-white'
            }`}
          >
            <span>Базовые ({systemCount})</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'all'}
            onClick={() => onSwitchTab('all')}
            className={`inline-flex items-center justify-center gap-1 px-2 sm:px-3 py-2 rounded-xl text-[11px] sm:text-xs font-bold border dark:border-0 transition-all cursor-pointer whitespace-nowrap ${
              activeTab === 'all'
                ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                : 'bg-gray-100 dark:bg-slate-800/80 text-gray-700 dark:text-slate-300 border-gray-200/80 hover:text-gray-900 dark:hover:text-white'
            }`}
          >
            <span>Все</span>
          </button>
        </div>

        {/* SMART SEARCH + SORT GROUP */}
        <div className="flex items-center gap-2 w-full lg:flex-1 lg:justify-end">
          <div
            ref={searchContainerRef}
            role="search"
            className="relative flex-1 min-w-0 lg:max-w-md"
          >
            <label htmlFor="marketplace-search-input" className="sr-only">
              Поиск настроек по тикеру, автору или названию
            </label>
            <Search
              className={`w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none transition-colors ${
                isSearchFocused || searchQuery
                  ? 'text-indigo-500 dark:text-indigo-400'
                  : 'text-gray-400 dark:text-slate-500'
              }`}
              aria-hidden="true"
            />
            <input
              ref={searchInputRef}
              id="marketplace-search-input"
              data-testid="marketplace-search-input"
              type="text"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={showSuggestionsDropdown}
              aria-controls="marketplace-search-suggestions"
              value={searchQuery}
              onFocus={() => setIsSearchFocused(true)}
              onChange={(e) => {
                onSearchQueryChange(e.target.value);
                setIsSearchFocused(true);
              }}
              onKeyDown={handleSearchKeyDown}
              placeholder="Тикер, автор, название, тег..."
              className="w-full pl-9 pr-8 py-2 rounded-xl bg-white dark:bg-slate-900/90 border border-gray-200 dark:border-slate-700/80 focus:border-indigo-500 dark:focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 text-xs sm:text-[13px] text-gray-900 dark:text-white placeholder:text-gray-400 dark:placeholder:text-slate-500 transition-colors"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  onSearchQueryChange('');
                  searchInputRef.current?.focus();
                }}
                aria-label="Очистить поиск"
                title="Очистить поиск"
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-lg text-gray-400 hover:text-gray-700 dark:hover:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}

            {/* SMART AUTOCOMPLETE DROPDOWN */}
            {showSuggestionsDropdown && (
              <div
                id="marketplace-search-suggestions"
                data-testid="marketplace-search-suggestions"
                role="listbox"
                aria-label="Быстрый переход к авторам и тикерам"
                className="absolute left-0 right-0 top-[calc(100%+6px)] z-40 bg-white dark:bg-[#0B1222] border border-gray-200 dark:border-slate-700/90 rounded-2xl shadow-xl overflow-hidden divide-y divide-gray-100 dark:divide-slate-800/80"
              >
                {suggestions.authors.length > 0 && (
                  <div className="p-1.5">
                    <div className="px-2.5 py-1 text-[11px] font-semibold text-gray-400 dark:text-slate-500 flex items-center gap-1.5">
                      <UserRound className="w-3 h-3" aria-hidden="true" />
                      <span>Авторы витрины</span>
                    </div>
                    {suggestions.authors.map((author, idx) => {
                      const isHighlighted = highlightedIdx === idx;
                      const bestPnl = Number(author.bestPnlPct || 0);
                      return (
                        <button
                          key={author.authorId}
                          type="button"
                          role="option"
                          aria-selected={isHighlighted}
                          onMouseDown={(e) => e.preventDefault()}
                          onMouseEnter={() => setHighlightedIdx(idx)}
                          onClick={() => applySuggestion({ kind: 'author', author })}
                          className={`w-full px-2.5 py-2 rounded-xl flex items-center justify-between gap-2 text-left text-xs transition-colors cursor-pointer ${
                            isHighlighted
                              ? 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-900 dark:text-white'
                              : 'text-gray-800 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-800/70'
                          }`}
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            <span className="w-6 h-6 rounded-full bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 font-bold text-[11px] flex items-center justify-center shrink-0 overflow-hidden">
                              {author.authorAvatar ? (
                                <img
                                  src={author.authorAvatar}
                                  alt={author.authorName}
                                  referrerPolicy="no-referrer"
                                  className="w-full h-full object-cover"
                                />
                              ) : (
                                author.authorName.charAt(0).toUpperCase()
                              )}
                            </span>
                            <span className="font-semibold truncate">{author.authorName}</span>
                          </span>
                          <span className="flex items-center gap-2 text-[11px] text-gray-500 dark:text-slate-400 shrink-0 tabular-nums">
                            <span>
                              {formatRuPlural(author.presetsCount, 'сетап', 'сетапа', 'сетапов')}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span
                              className={`font-mono font-bold ${
                                bestPnl < 0
                                  ? 'text-rose-600 dark:text-rose-400'
                                  : 'text-emerald-600 dark:text-emerald-400'
                              }`}
                            >
                              {bestPnl >= 0 ? '+' : ''}
                              {bestPnl.toFixed(1)}%
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {suggestions.tickers.length > 0 && (
                  <div className="p-1.5">
                    <div className="px-2.5 py-1 text-[11px] font-semibold text-gray-400 dark:text-slate-500 flex items-center gap-1.5">
                      <Tag className="w-3 h-3" aria-hidden="true" />
                      <span>Тикеры</span>
                    </div>
                    {suggestions.tickers.map((t, tIdx) => {
                      const flatIdx = suggestions.authors.length + tIdx;
                      const isHighlighted = highlightedIdx === flatIdx;
                      return (
                        <button
                          key={t.ticker}
                          type="button"
                          role="option"
                          aria-selected={isHighlighted}
                          onMouseDown={(e) => e.preventDefault()}
                          onMouseEnter={() => setHighlightedIdx(flatIdx)}
                          onClick={() => applySuggestion({ kind: 'ticker', ticker: t })}
                          className={`w-full px-2.5 py-2 rounded-xl flex items-center justify-between gap-2 text-left text-xs transition-colors cursor-pointer ${
                            isHighlighted
                              ? 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-900 dark:text-white'
                              : 'text-gray-800 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-800/70'
                          }`}
                        >
                          <span className="font-mono font-bold tracking-wide">{t.ticker}</span>
                          <span className="text-[11px] text-gray-500 dark:text-slate-400 tabular-nums">
                            {formatRuPlural(t.count, 'настройка', 'настройки', 'настроек')}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* SORT SELECTOR */}
          {activeTab !== 'system' && (
            <div className="relative inline-flex items-center shrink-0">
              <ArrowUpDown
                className="w-3.5 h-3.5 text-gray-400 dark:text-slate-400 pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2"
                aria-hidden="true"
              />
              <label htmlFor="marketplace-sort-select" className="sr-only">
                Сортировка настроек
              </label>
              <select
                id="marketplace-sort-select"
                data-testid="marketplace-sort-select"
                value={sortBy}
                onChange={(e) => onSortByChange(e.target.value as MarketplaceSortBy)}
                className="pl-7 pr-2.5 py-2 rounded-xl bg-gray-100 dark:bg-slate-800/90 border border-gray-200/80 dark:border-slate-700/80 text-[11px] sm:text-xs font-semibold text-gray-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/25 cursor-pointer"
              >
                {MARKETPLACE_SORT_OPTIONS.map((opt) => (
                  <option
                    key={opt.value}
                    value={opt.value}
                    className="bg-white dark:bg-slate-900 text-gray-900 dark:text-slate-100"
                  >
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      </div>

      {/* LEVEL 2: GROUPED FILTERS */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        {/* Strategy type group */}
        <div
          className="inline-flex items-center gap-0.5 text-[11px] font-bold shrink-0"
          role="group"
          aria-label="Фильтр по типу стратегии"
        >
          <button
            type="button"
            onClick={onResetAllFilters}
            aria-pressed={isStrategyAllClean && activeFiltersCount === 0}
            className={`px-2 py-1 rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              isStrategyAllClean && activeFiltersCount === 0
                ? 'bg-gray-200/80 dark:bg-slate-800 text-gray-900 dark:text-white'
                : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
            }`}
          >
            Все
          </button>
          <button
            type="button"
            onClick={() => onBotTypeChange(botTypeFilter === 'multik' ? 'all' : 'multik')}
            aria-pressed={botTypeFilter === 'multik'}
            className={`px-2 py-1 rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              botTypeFilter === 'multik'
                ? 'bg-purple-600 text-white'
                : 'text-purple-600 dark:text-purple-400 hover:text-purple-700'
            }`}
          >
            MULTIK
          </button>
          <button
            type="button"
            onClick={() => onBotTypeChange(botTypeFilter === 'futures' ? 'all' : 'futures')}
            aria-pressed={botTypeFilter === 'futures'}
            className={`px-2 py-1 rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              botTypeFilter === 'futures'
                ? 'bg-cyan-600 text-white'
                : 'text-cyan-700 dark:text-cyan-400 hover:text-cyan-800'
            }`}
          >
            FUTURES
          </button>
          <button
            type="button"
            onClick={() => onBotTypeChange(botTypeFilter === 'antigeil' ? 'all' : 'antigeil')}
            aria-pressed={botTypeFilter === 'antigeil'}
            className={`px-2 py-1 rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              botTypeFilter === 'antigeil'
                ? 'bg-blue-600 text-white'
                : 'text-blue-600 dark:text-blue-400 hover:text-blue-700'
            }`}
          >
            ANTIGEIL
          </button>
        </div>

        <span
          className="hidden sm:inline-block w-px h-4 bg-gray-200 dark:bg-slate-700/80 shrink-0"
          aria-hidden="true"
        />

        {/* Trade direction group */}
        <div
          className="inline-flex items-center gap-0.5 text-[11px] font-bold shrink-0"
          role="group"
          aria-label="Фильтр по направлению торговли"
        >
          {TRADE_DIRECTION_OPTIONS.map((dir) => {
            const meta = TRADE_DIRECTION_BADGE_META[dir];
            const isActive = tradeModeFilter === dir;
            return (
              <button
                key={dir}
                type="button"
                title={meta.tooltip}
                aria-pressed={isActive}
                onClick={() => onTradeModeChange(isActive ? 'all' : dir)}
                className={`px-1.5 py-1 rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                  isActive ? meta.filterActiveClassName : meta.filterIdleClassName
                }`}
              >
                {meta.label}
              </button>
            );
          })}
        </div>

        {activeTab !== 'system' && (
          <>
            <span
              className="hidden sm:inline-block w-px h-4 bg-gray-200 dark:bg-slate-700/80 shrink-0"
              aria-hidden="true"
            />

            {/* Price filter group */}
            <div
              className="inline-flex items-center gap-0.5 text-[11px] font-bold shrink-0"
              role="group"
              aria-label="Фильтр по цене"
            >
              <button
                type="button"
                data-testid="filter-price-free-btn"
                aria-pressed={priceFilter === 'free'}
                onClick={() => onPriceFilterChange(priceFilter === 'free' ? 'all' : 'free')}
                className={`px-2 py-1 rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                  priceFilter === 'free'
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/35'
                    : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
                }`}
              >
                Бесплатные
              </button>
              <button
                type="button"
                data-testid="filter-price-paid-btn"
                aria-pressed={priceFilter === 'paid'}
                onClick={() => onPriceFilterChange(priceFilter === 'paid' ? 'all' : 'paid')}
                className={`px-2 py-1 rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                  priceFilter === 'paid'
                    ? 'bg-amber-500/20 text-amber-700 dark:text-amber-300 border border-amber-500/35'
                    : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
                }`}
              >
                Платные
              </button>
            </div>
          </>
        )}

        <span
          className="hidden sm:inline-block w-px h-4 bg-gray-200 dark:bg-slate-700/80 shrink-0"
          aria-hidden="true"
        />

        {/* Status & verification filters */}
        <div
          className="flex items-center gap-0.5 text-[11px] font-bold flex-wrap"
          role="group"
          aria-label="Фильтр по статусу и проверкам"
        >
          {(activeTab === 'marketplace' || activeTab === 'all') && (
            <button
              type="button"
              data-testid="filter-active-btn"
              aria-pressed={onlyActive}
              title="Показать только настройки, у которых исходный робот автора сейчас запущен"
              onClick={onToggleOnlyActive}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg transition-colors cursor-pointer whitespace-nowrap tabular-nums ${
                onlyActive
                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/35'
                  : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
              }`}
            >
              <Activity
                className={`w-3 h-3 shrink-0 ${
                  onlyActive ? 'text-emerald-600 dark:text-emerald-400' : 'text-emerald-500'
                }`}
                aria-hidden="true"
              />
              <span>
                Активные{activeMarketplaceCount > 0 ? ` (${activeMarketplaceCount})` : ''}
              </span>
            </button>
          )}

          {activeTab !== 'system' && (
            <button
              type="button"
              data-testid="filter-backtest-btn"
              aria-pressed={onlyWithBacktest}
              title="Показать только настройки с прикреплённым верифицированным бэктестом"
              onClick={onToggleOnlyWithBacktest}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg transition-colors cursor-pointer whitespace-nowrap tabular-nums ${
                onlyWithBacktest
                  ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-500/35'
                  : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
              }`}
            >
              <FlaskConical
                className={`w-3 h-3 shrink-0 ${
                  onlyWithBacktest ? 'text-indigo-600 dark:text-indigo-400' : 'text-indigo-500'
                }`}
                aria-hidden="true"
              />
              <span>
                С бэктестом{backtestCount > 0 ? ` (${backtestCount})` : ''}
              </span>
            </button>
          )}

          <button
            type="button"
            data-testid="filter-favorites-btn"
            aria-pressed={statusFilter === 'favorites'}
            onClick={() => onStatusFilterChange(statusFilter === 'favorites' ? 'all' : 'favorites')}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg transition-colors cursor-pointer whitespace-nowrap tabular-nums ${
              statusFilter === 'favorites'
                ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400 border border-rose-500/30'
                : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
            }`}
          >
            <Heart
              className={`w-3 h-3 shrink-0 ${
                statusFilter === 'favorites' ? 'fill-rose-500 text-rose-500' : 'text-rose-500'
              }`}
              aria-hidden="true"
            />
            <span>
              Избранное{tabFavoritesCount > 0 ? ` (${tabFavoritesCount})` : ''}
            </span>
          </button>

          {activeTab !== 'system' && (
            <>
              <button
                type="button"
                aria-pressed={statusFilter === 'purchased'}
                onClick={() =>
                  onStatusFilterChange(statusFilter === 'purchased' ? 'all' : 'purchased')
                }
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                  statusFilter === 'purchased'
                    ? 'bg-amber-500/20 text-amber-700 dark:text-amber-300 border border-amber-500/30'
                    : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
                }`}
              >
                <CheckCircle2 className="w-3 h-3 shrink-0 text-amber-500" aria-hidden="true" />
                <span>Куплено</span>
              </button>
              <button
                type="button"
                aria-pressed={statusFilter === 'on_sale'}
                onClick={() =>
                  onStatusFilterChange(statusFilter === 'on_sale' ? 'all' : 'on_sale')
                }
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                  statusFilter === 'on_sale'
                    ? 'bg-amber-500/20 text-amber-700 dark:text-amber-300 border border-amber-500/30'
                    : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
                }`}
              >
                <Sparkles className="w-3 h-3 shrink-0 text-amber-500" aria-hidden="true" />
                <span>На продаже</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* LEVEL 3: QUICK TICKERS & ACTIVE FILTER SUMMARY */}
      {showContextualStrip && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-xs">
          <div className="flex items-center gap-1.5 min-w-0 max-w-full overflow-x-auto sm:overflow-visible sm:flex-wrap pb-0.5 sm:pb-0">
            {selectedTicker ? (
              <button
                type="button"
                data-testid="active-ticker-chip"
                onClick={() => onSelectTicker(null)}
                title={`Сбросить фильтр по тикеру ${selectedTicker}`}
                aria-label={`Сбросить фильтр по тикеру ${selectedTicker}`}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-indigo-600 text-white text-[11px] font-bold font-mono tracking-wide transition-colors hover:bg-indigo-700 cursor-pointer whitespace-nowrap shrink-0"
              >
                <span>Тикер: {selectedTicker}</span>
                <X className="w-3 h-3 shrink-0" aria-hidden="true" />
              </button>
            ) : (
              showQuickTickers &&
              popularTickers.length > 0 && (
                <>
                  <span className="text-[11px] font-medium text-gray-400 dark:text-slate-500 mr-0.5 shrink-0">
                    Тикеры:
                  </span>
                  {popularTickers.map((t) => (
                    <button
                      key={t.ticker}
                      type="button"
                      data-testid={`quick-ticker-${t.ticker}`}
                      onClick={() => onSelectTicker(t.ticker)}
                      title={`Показать все настройки по тикеру ${t.ticker}`}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-gray-100/90 hover:bg-indigo-50 dark:bg-slate-800/80 dark:hover:bg-indigo-950/60 text-gray-700 hover:text-indigo-700 dark:text-slate-300 dark:hover:text-indigo-300 border border-gray-200/70 dark:border-slate-700/70 hover:border-indigo-300 dark:hover:border-indigo-700 text-[11px] font-mono font-semibold transition-colors cursor-pointer whitespace-nowrap tabular-nums shrink-0"
                    >
                      <span>{t.ticker}</span>
                      <span className="text-gray-400 dark:text-slate-500 font-sans font-normal">
                        {t.count}
                      </span>
                    </button>
                  ))}
                </>
              )
            )}
          </div>

          {activeFiltersCount > 0 && (
            <div className="flex items-center gap-2.5 ml-auto shrink-0">
              <span className="text-[11px] text-gray-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
                Найдено: <strong className="text-gray-800 dark:text-slate-200">{totalMatchedCount}</strong>
              </span>
              <button
                type="button"
                data-testid="reset-all-filters-btn"
                onClick={onResetAllFilters}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-gray-100 hover:bg-gray-200/80 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-200 text-[11px] font-semibold transition-colors cursor-pointer whitespace-nowrap"
              >
                <RotateCcw className="w-3 h-3 shrink-0" aria-hidden="true" />
                <span>Сбросить всё</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
