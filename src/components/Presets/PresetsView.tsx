import React, { useState, useEffect, useMemo, useRef } from 'react';
import { 
  ShieldCheck, 
  Scale, 
  Zap, 
  Target, 
  Sparkles, 
  ArrowRight, 
  Sliders,
  BookmarkPlus,
  Bookmark,
  Trash2,
  Store,
  CheckCircle2,
  AlertCircle,
  Lock,
  X,
  FileText,
  Pencil,
  Check,
  FlaskConical,
  UserRound,
  ArrowLeft,
  LayoutGrid,
  List,
  Heart,
  PauseCircle,
  Archive,
  Clock,
  ChevronDown
} from 'lucide-react';
import { DEFAULT_PRESETS } from '../../services/botStorage';
import {
  MarketplaceAuthorProfile,
  PresetConfig,
  PresetFavoriteScope,
  PresetFavoritesState,
  PublicMarketplacePreset,
  VerifiedBacktestSummary
} from '../../types/bot';
import { SavedBacktestMeta } from '../../types/backtest';
import { User } from '../../types/auth';
import { botApiService } from '../../services/botApiService';
import { MarketplacePresetCard } from './MarketplacePresetCard';
import { MarketplaceToolbar } from './MarketplaceToolbar';
import {
  CustomPresetListRow,
  MarketplacePresetListRow,
  SystemPresetListRow
} from './PresetListRows';
import { AuthorShowcaseHeader } from './AuthorShowcaseHeader';
import { PromoBannerCarousel } from '../Banners/PromoBannerCarousel';
import { BannerInternalTarget } from '../../types/banner';
import { SharedBacktestModal } from '../Modals/SharedBacktestModal';
import {
  buildAuthorPresetCounts,
  buildFallbackAuthorProfile,
  formatRuPlural,
  normalizeAuthorId
} from '../../utils/marketplaceAuthor';
import {
  getTradeDirectionBadgeMeta,
  TradeDirectionFilter
} from '../../utils/presetTradeMode';
import {
  loadPresetViewMode,
  PresetViewMode,
  savePresetViewMode
} from '../../utils/presetViewMode';
import {
  applyOptimisticFavoriteToggle,
  buildFavoriteKey,
  countFavoritesForTab,
  createEmptyFavoritesState,
  getPresetFavoritesCount,
  isPresetFavorited,
  mergeServerFavoritesWithPending
} from '../../utils/presetFavorites';
import {
  formatLastActivityRu,
  getSourceBotStatusMeta,
  isMarketplacePresetActive
} from '../../utils/marketplaceActivity';
import {
  buildMarketplaceUrl,
  buildSearchSuggestions,
  countActiveFilters,
  DEFAULT_MARKETPLACE_FILTER_STATE,
  extractPopularTickers,
  filterAndSortCustomPresets,
  filterAndSortMarketplacePresets,
  filterSystemPresets,
  MARKETPLACE_PAGE_SIZE,
  MarketplaceBotTypeFilter,
  MarketplaceMainTab,
  MarketplacePriceFilter,
  MarketplaceSortBy,
  MarketplaceStatusFilter,
  normalizeTickerFilter,
  paginateItems,
  parseMarketplaceUrlState
} from '../../utils/marketplaceFilters';

interface PresetsViewProps {
  onApplyPreset: (preset: PresetConfig) => void;
  customPresets?: PresetConfig[];
  onDeleteCustomPreset?: (presetId: string) => void;
  onOpenCreatePreset?: () => void;
  availableBotsCount?: number;
  currentUser?: User | null;
  onUserUpdate?: (user: User) => void;
  onCustomPresetsUpdate?: (presets: PresetConfig[]) => void;
  onOpenBonusWallet?: () => void;
  marketplaceRefreshKey?: number;
  onBannerNavigate?: (target: BannerInternalTarget) => void;
  selectedAuthorId?: string | null;
  onSelectAuthor?: (authorId: string | null) => void;
}

export const PresetsView: React.FC<PresetsViewProps> = ({ 
  onApplyPreset,
  customPresets = [],
  onDeleteCustomPreset,
  onOpenCreatePreset,
  availableBotsCount = 0,
  currentUser,
  onUserUpdate,
  onCustomPresetsUpdate,
  onOpenBonusWallet,
  marketplaceRefreshKey = 0,
  onBannerNavigate,
  selectedAuthorId,
  onSelectAuthor
}) => {
  const [internalAuthorId, setInternalAuthorId] = useState<string | null>(null);
  const activeAuthorId = normalizeAuthorId(
    selectedAuthorId !== undefined ? selectedAuthorId : internalAuthorId
  );

  const initialUrlFilters = useMemo(
    () =>
      typeof window !== 'undefined'
        ? parseMarketplaceUrlState(window.location.search)
        : DEFAULT_MARKETPLACE_FILTER_STATE,
    []
  );

  const [activeFilter, setActiveFilter] = useState<MarketplaceMainTab>(initialUrlFilters.tab);
  const [searchQuery, setSearchQuery] = useState<string>(initialUrlFilters.query);
  const [selectedTicker, setSelectedTicker] = useState<string | null>(initialUrlFilters.ticker);
  const [botTypeFilter, setBotTypeFilter] = useState<MarketplaceBotTypeFilter>(initialUrlFilters.botType);
  const [tradeModeFilter, setTradeModeFilter] = useState<TradeDirectionFilter>(initialUrlFilters.tradeMode);
  const [statusFilter, setStatusFilter] = useState<MarketplaceStatusFilter>(initialUrlFilters.status);
  const [priceFilter, setPriceFilter] = useState<MarketplacePriceFilter>(initialUrlFilters.price);
  const [onlyActive, setOnlyActive] = useState<boolean>(initialUrlFilters.onlyActive);
  const [onlyWithBacktest, setOnlyWithBacktest] = useState<boolean>(initialUrlFilters.onlyWithBacktest);
  const [sortBy, setSortBy] = useState<MarketplaceSortBy>(initialUrlFilters.sortBy);
  const [visibleMarketplaceLimit, setVisibleMarketplaceLimit] = useState<number>(MARKETPLACE_PAGE_SIZE);
  const [visibleCustomLimit, setVisibleCustomLimit] = useState<number>(MARKETPLACE_PAGE_SIZE);
  const [viewMode, setViewMode] = useState<PresetViewMode>(() => loadPresetViewMode());
  const [favoritesState, setFavoritesState] = useState<PresetFavoritesState>(() =>
    createEmptyFavoritesState()
  );
  const pendingFavoriteKeysRef = useRef<Set<string>>(new Set());

  const handleChangeViewMode = (mode: PresetViewMode) => {
    setViewMode(savePresetViewMode(mode));
  };
  const [marketplacePresets, setMarketplacePresets] = useState<PublicMarketplacePreset[]>([]);
  const [isLoadingMarketplace, setIsLoadingMarketplace] = useState<boolean>(true);
  const [authorProfile, setAuthorProfile] = useState<MarketplaceAuthorProfile | null>(null);
  const [isLoadingAuthorProfile, setIsLoadingAuthorProfile] = useState<boolean>(false);
  const [authorProfileError, setAuthorProfileError] = useState<string | null>(null);
  const [buyingId, setBuyingId] = useState<string | null>(null);
  const [publishingPresetId, setPublishingPresetId] = useState<string | null>(null);
  const [publishPriceMap, setPublishPriceMap] = useState<Record<string, number>>({});
  const [statusBanner, setStatusBanner] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [confirmBuyItem, setConfirmBuyItem] = useState<PublicMarketplacePreset | null>(null);
  const [selectedDetailsItem, setSelectedDetailsItem] = useState<PublicMarketplacePreset | null>(null);
  const [editingPreset, setEditingPreset] = useState<PresetConfig | null>(null);
  const [editName, setEditName] = useState<string>('');
  const [editBadge, setEditBadge] = useState<string>('');
  const [editDescription, setEditDescription] = useState<string>('');
  const [editPriceBonus, setEditPriceBonus] = useState<number>(25);
  const [editVerifiedBacktestId, setEditVerifiedBacktestId] = useState<string>('');
  const [editSavedBacktests, setEditSavedBacktests] = useState<SavedBacktestMeta[]>([]);
  const [isSavingEdit, setIsSavingEdit] = useState<boolean>(false);
  const [inspectBacktestTarget, setInspectBacktestTarget] = useState<{
    marketplaceId?: string;
    savedBacktestId?: string;
  } | null>(null);

  const loadMarketplace = async (silent = false) => {
    if (!silent) {
      setIsLoadingMarketplace(true);
    }
    const [initialItems, serverFavs] = await Promise.all([
      botApiService.getMarketplacePresets(currentUser?.id),
      botApiService.getPresetFavorites(currentUser?.id),
    ]);
    let items = initialItems;

    // Reconcile any local customPresets that have isMarketplace: true
    // if they have at least 1 completed trade/cycle (positive or negative PnL)
    if (currentUser?.id && customPresets.length > 0) {
      const missingOnServer = customPresets.filter((cp) => {
        const hasValidPnl = typeof cp.pnlPct === 'number' && !Number.isNaN(cp.pnlPct);
        const hasActivity =
          (cp.botType === 'multik' || cp.botType === 'futures')
            ? (cp.tradesCount || 0) >= 1
            : (cp.cyclesCompleted || 0) >= 1 || (cp.tradesCount || 0) >= 1;

        return (
          cp.isMarketplace &&
          hasValidPnl &&
          hasActivity &&
          !cp.purchasedFromId &&
          !cp.id?.startsWith('purchased-') &&
          (!cp.authorId || cp.authorId === currentUser.id) &&
          !items.some(
            (m) =>
              m.id === cp.marketplaceId ||
              (m.authorId === currentUser.id && m.name === cp.name && m.ticker === cp.ticker)
          )
        );
      });

      if (missingOnServer.length > 0) {
        let updatedLocalPresets: PresetConfig[] | null = null;
        for (const missing of missingOnServer) {
          const pubRes = await botApiService.publishPresetToMarketplace(
            missing,
            missing.priceBonus ?? 25,
            {
              pnlPct: missing.pnlPct,
              tradesCount: missing.tradesCount,
              cyclesCompleted: missing.cyclesCompleted,
            },
            currentUser.id
          );
          if (pubRes.success && Array.isArray(pubRes.marketplacePresets)) {
            items = pubRes.marketplacePresets;
          } else if (!pubRes.success) {
            updatedLocalPresets = (updatedLocalPresets || customPresets).map((p) =>
              p.id === missing.id ? { ...p, isMarketplace: false, marketplaceId: undefined } : p
            );
          }
        }
        if (updatedLocalPresets && onCustomPresetsUpdate) {
          onCustomPresetsUpdate(updatedLocalPresets);
        }
      }
    }

    setFavoritesState((prev) =>
      mergeServerFavoritesWithPending(serverFavs, prev, pendingFavoriteKeysRef.current)
    );
    setMarketplacePresets(items);
    if (!silent) {
      setIsLoadingMarketplace(false);
    }
  };

  useEffect(() => {
    loadMarketplace(false);

    const interval = setInterval(() => {
      loadMarketplace(true);
    }, 10000);

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        loadMarketplace(true);
      }
    };

    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);

    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    };
  }, [currentUser?.id, customPresets.length, marketplaceRefreshKey]);

  const setAuthorFilter = (authorId: string | null) => {
    const clean = normalizeAuthorId(authorId);
    if (onSelectAuthor) {
      onSelectAuthor(clean);
    } else {
      setInternalAuthorId(clean);
    }
  };

  const handleOpenAuthorShowcase = (authorId: string) => {
    const clean = normalizeAuthorId(authorId);
    if (!clean) return;
    setSelectedDetailsItem(null);
    setActiveFilter('marketplace');
    setSearchQuery('');
    setSelectedTicker(null);
    setBotTypeFilter('all');
    setTradeModeFilter('all');
    setStatusFilter('all');
    setPriceFilter('all');
    setOnlyActive(false);
    setOnlyWithBacktest(false);
    setAuthorFilter(clean);
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const handleClearAuthorShowcase = () => {
    setAuthorProfileError(null);
    setAuthorFilter(null);
  };

  const handleSwitchMainTab = (tab: MarketplaceMainTab) => {
    if (activeAuthorId) {
      setAuthorFilter(null);
      setAuthorProfileError(null);
    }
    if (tab === 'system') {
      if (statusFilter === 'purchased' || statusFilter === 'on_sale') {
        setStatusFilter('all');
      }
      setPriceFilter('all');
      setOnlyActive(false);
      setOnlyWithBacktest(false);
      setSelectedTicker(null);
    } else if (tab === 'custom') {
      setOnlyActive(false);
    }
    setActiveFilter(tab);
  };

  const handleResetAllFilters = () => {
    setSearchQuery('');
    setSelectedTicker(null);
    setBotTypeFilter('all');
    setTradeModeFilter('all');
    setStatusFilter('all');
    setPriceFilter('all');
    setOnlyActive(false);
    setOnlyWithBacktest(false);
  };

  const handleSelectTickerFilter = (ticker: string | null, toggleIfSame = false) => {
    const normalized = normalizeTickerFilter(ticker);
    setSelectedDetailsItem(null);
    if (toggleIfSame && normalized && selectedTicker === normalized) {
      setSelectedTicker(null);
      return;
    }
    setSelectedTicker(normalized);
    if (normalized && activeFilter === 'system') {
      setActiveFilter('marketplace');
    }
  };

  const handleToggleFavorite = async (
    scope: PresetFavoriteScope,
    presetId: string,
    fallbackCount = 0
  ) => {
    if (!currentUser?.id) {
      setStatusBanner({
        type: 'error',
        message: 'Войдите в аккаунт, чтобы сохранять понравившиеся настройки в «Избранное»',
      });
      return;
    }

    const pendingKey = buildFavoriteKey(scope, presetId);
    if (pendingFavoriteKeysRef.current.has(pendingKey)) {
      return;
    }

    pendingFavoriteKeysRef.current.add(pendingKey);
    const prevSnapshot = favoritesState;
    const optimistic = applyOptimisticFavoriteToggle(prevSnapshot, scope, presetId, fallbackCount);
    setFavoritesState(optimistic.nextState);

    if (scope === 'marketplace') {
      setMarketplacePresets((prev) =>
        prev.map((m) =>
          m.id === presetId
            ? { ...m, isFavorite: optimistic.isFavorite, favoritesCount: optimistic.favoritesCount }
            : m
        )
      );
      setSelectedDetailsItem((prev) =>
        prev && prev.id === presetId
          ? { ...prev, isFavorite: optimistic.isFavorite, favoritesCount: optimistic.favoritesCount }
          : prev
      );
    }

    const res = await botApiService.togglePresetFavorite(scope, presetId, currentUser.id);
    pendingFavoriteKeysRef.current.delete(pendingKey);

    if (!res.success || !res.data) {
      setFavoritesState((curr) =>
        mergeServerFavoritesWithPending(prevSnapshot, curr, pendingFavoriteKeysRef.current)
      );
      if (scope === 'marketplace') {
        const revertedFav = isPresetFavorited(prevSnapshot, 'marketplace', presetId);
        const revertedCount = getPresetFavoritesCount(
          prevSnapshot,
          'marketplace',
          presetId,
          fallbackCount
        );
        setMarketplacePresets((prev) =>
          prev.map((m) =>
            m.id === presetId
              ? { ...m, isFavorite: revertedFav, favoritesCount: revertedCount }
              : m
          )
        );
        setSelectedDetailsItem((prev) =>
          prev && prev.id === presetId
            ? { ...prev, isFavorite: revertedFav, favoritesCount: revertedCount }
            : prev
        );
      }
      setStatusBanner({
        type: 'error',
        message: res.error || 'Не удалось обновить «Избранное»',
      });
      return;
    }

    const serverSnapshot = res.data;
    setFavoritesState((curr) =>
      mergeServerFavoritesWithPending(serverSnapshot, curr, pendingFavoriteKeysRef.current)
    );

    if (scope === 'marketplace') {
      const confirmedFav = Boolean(res.isFavorite);
      const confirmedCount =
        typeof res.favoritesCount === 'number'
          ? res.favoritesCount
          : getPresetFavoritesCount(serverSnapshot, 'marketplace', presetId, 0);
      setMarketplacePresets((prev) =>
        prev.map((m) =>
          m.id === presetId
            ? { ...m, isFavorite: confirmedFav, favoritesCount: confirmedCount }
            : m
        )
      );
      setSelectedDetailsItem((prev) =>
        prev && prev.id === presetId
          ? { ...prev, isFavorite: confirmedFav, favoritesCount: confirmedCount }
          : prev
      );
    }
  };

  // Keep activeFilter on 'marketplace' when deep-linked directly to /presets?author=<id>
  useEffect(() => {
    if (activeAuthorId && activeFilter !== 'marketplace') {
      setActiveFilter('marketplace');
    }
  }, [activeAuthorId]);

  // Synchronize marketplace tab, search, filters, and sort with URL query string (survives reloads & back/forward)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (window.location.pathname !== '/presets') return;

    const nextUrl = buildMarketplaceUrl(window.location.pathname, window.location.search, {
      tab: activeFilter,
      query: searchQuery,
      ticker: selectedTicker,
      botType: botTypeFilter,
      tradeMode: tradeModeFilter,
      status: statusFilter,
      price: priceFilter,
      onlyActive,
      onlyWithBacktest,
      sortBy,
    });
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (nextUrl !== currentUrl) {
      window.history.replaceState(null, '', nextUrl);
    }
  }, [
    activeFilter,
    searchQuery,
    selectedTicker,
    botTypeFilter,
    tradeModeFilter,
    statusFilter,
    priceFilter,
    onlyActive,
    onlyWithBacktest,
    sortBy,
  ]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      if (window.location.pathname !== '/presets') return;
      const parsed = parseMarketplaceUrlState(window.location.search);
      setActiveFilter(parsed.tab);
      setSearchQuery(parsed.query);
      setSelectedTicker(parsed.ticker);
      setBotTypeFilter(parsed.botType);
      setTradeModeFilter(parsed.tradeMode);
      setStatusFilter(parsed.status);
      setPriceFilter(parsed.price);
      setOnlyActive(parsed.onlyActive);
      setOnlyWithBacktest(parsed.onlyWithBacktest);
      setSortBy(parsed.sortBy);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Reset pagination whenever filters, search, tab, sort, or author changes
  useEffect(() => {
    setVisibleMarketplaceLimit(MARKETPLACE_PAGE_SIZE);
    setVisibleCustomLimit(MARKETPLACE_PAGE_SIZE);
  }, [
    activeFilter,
    activeAuthorId,
    searchQuery,
    selectedTicker,
    botTypeFilter,
    tradeModeFilter,
    statusFilter,
    priceFilter,
    onlyActive,
    onlyWithBacktest,
    sortBy,
  ]);

  // Fetch Level-2 public author profile (with memberSince and server-computed stats) whenever activeAuthorId changes
  useEffect(() => {
    if (!activeAuthorId) {
      setAuthorProfile(null);
      setAuthorProfileError(null);
      setIsLoadingAuthorProfile(false);
      return;
    }

    let cancelled = false;
    setIsLoadingAuthorProfile(true);
    setAuthorProfileError(null);

    botApiService
      .getMarketplaceAuthorProfile(activeAuthorId, currentUser?.id)
      .then((res) => {
        if (cancelled) return;
        if (res.success && res.data) {
          setAuthorProfile(res.data);
          setAuthorProfileError(null);
        } else {
          setAuthorProfile(null);
          setAuthorProfileError(res.error || 'Автор не найден на витрине Маркетплейса');
        }
        setIsLoadingAuthorProfile(false);
      })
      .catch(() => {
        if (cancelled) return;
        setIsLoadingAuthorProfile(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeAuthorId, currentUser?.id, marketplaceRefreshKey, marketplacePresets.length]);

  const authorPresetCounts = useMemo(
    () => buildAuthorPresetCounts(marketplacePresets),
    [marketplacePresets]
  );

  const fallbackAuthorProfile = useMemo(
    () =>
      activeAuthorId
        ? buildFallbackAuthorProfile(activeAuthorId, marketplacePresets, currentUser?.id)
        : null,
    [activeAuthorId, marketplacePresets, currentUser?.id]
  );

  const resolvedAuthorProfile: MarketplaceAuthorProfile | null = useMemo(() => {
    if (!activeAuthorId) return null;
    if (authorProfile && authorProfile.authorId === activeAuthorId) {
      return authorProfile;
    }
    if (authorProfileError) {
      return null;
    }
    return fallbackAuthorProfile;
  }, [activeAuthorId, authorProfile, authorProfileError, fallbackAuthorProfile]);

  const marketplaceSourceList = useMemo(() => {
    return activeAuthorId
      ? resolvedAuthorProfile?.presets ||
          marketplacePresets.filter((item) => item.authorId === activeAuthorId)
      : marketplacePresets;
  }, [marketplacePresets, resolvedAuthorProfile, activeAuthorId]);

  const activeMarketplaceCount = useMemo(
    () => marketplaceSourceList.filter((item) => isMarketplacePresetActive(item)).length,
    [marketplaceSourceList]
  );

  const backtestCount = useMemo(() => {
    if (activeFilter === 'custom') {
      return customPresets.filter((p) => Boolean(p.verifiedBacktestSummary)).length;
    }
    if (activeFilter === 'all') {
      return (
        marketplaceSourceList.filter((m) => Boolean(m.verifiedBacktest)).length +
        customPresets.filter((p) => Boolean(p.verifiedBacktestSummary)).length
      );
    }
    return marketplaceSourceList.filter((m) => Boolean(m.verifiedBacktest)).length;
  }, [activeFilter, marketplaceSourceList, customPresets]);

  const popularTickers = useMemo(() => {
    if (activeFilter === 'custom') {
      return extractPopularTickers(customPresets, 8);
    }
    if (activeFilter === 'all') {
      return extractPopularTickers([...marketplaceSourceList, ...customPresets], 8);
    }
    return extractPopularTickers(marketplaceSourceList, 8);
  }, [activeFilter, marketplaceSourceList, customPresets]);

  const searchSuggestions = useMemo(
    () => buildSearchSuggestions(searchQuery, marketplacePresets),
    [searchQuery, marketplacePresets]
  );

  const filteredMarketplace = useMemo(() => {
    return filterAndSortMarketplacePresets({
      presets: marketplaceSourceList,
      filters: {
        query: searchQuery,
        ticker: selectedTicker,
        botType: botTypeFilter,
        tradeMode: tradeModeFilter,
        status: statusFilter,
        price: priceFilter,
        onlyActive,
        onlyWithBacktest,
        sortBy,
      },
      isFavorite: (id) => isPresetFavorited(favoritesState, 'marketplace', id),
      getFavoritesCount: (item) =>
        getPresetFavoritesCount(favoritesState, 'marketplace', item.id, item.favoritesCount ?? 0),
      isUserPublished: (item) =>
        Boolean(item.isAuthor) ||
        customPresets.some(
          (cp) =>
            cp.isMarketplace &&
            (cp.marketplaceId === item.id || (cp.name === item.name && cp.ticker === item.ticker))
        ),
    });
  }, [
    marketplaceSourceList,
    customPresets,
    favoritesState,
    searchQuery,
    selectedTicker,
    botTypeFilter,
    tradeModeFilter,
    statusFilter,
    priceFilter,
    onlyActive,
    onlyWithBacktest,
    sortBy,
  ]);

  const paginatedMarketplace = useMemo(
    () => paginateItems(filteredMarketplace, visibleMarketplaceLimit, MARKETPLACE_PAGE_SIZE),
    [filteredMarketplace, visibleMarketplaceLimit]
  );

  const filteredCustomPresets = useMemo(() => {
    return filterAndSortCustomPresets({
      presets: customPresets,
      filters: {
        query: searchQuery,
        ticker: selectedTicker,
        botType: botTypeFilter,
        tradeMode: tradeModeFilter,
        status: statusFilter,
        price: priceFilter,
        onlyWithBacktest,
        sortBy,
      },
      currentUserId: currentUser?.id,
      isFavorite: (id) => isPresetFavorited(favoritesState, 'custom', id),
    });
  }, [
    customPresets,
    favoritesState,
    searchQuery,
    selectedTicker,
    botTypeFilter,
    tradeModeFilter,
    statusFilter,
    priceFilter,
    onlyWithBacktest,
    sortBy,
    currentUser?.id,
  ]);

  const paginatedCustomPresets = useMemo(
    () => paginateItems(filteredCustomPresets, visibleCustomLimit, MARKETPLACE_PAGE_SIZE),
    [filteredCustomPresets, visibleCustomLimit]
  );

  const filteredSystemPresets = useMemo(() => {
    return filterSystemPresets({
      presets: DEFAULT_PRESETS,
      filters: {
        query: searchQuery,
        ticker: selectedTicker,
        botType: botTypeFilter,
        tradeMode: tradeModeFilter,
        status: statusFilter,
      },
      isFavorite: (id) => isPresetFavorited(favoritesState, 'system', id),
    });
  }, [favoritesState, searchQuery, selectedTicker, botTypeFilter, tradeModeFilter, statusFilter]);

  const tabFavoritesCount = useMemo(() => {
    return countFavoritesForTab({
      state: favoritesState,
      activeTab: activeFilter,
      marketplaceIds: new Set(marketplaceSourceList.map((m) => m.id)),
      customIds: new Set(customPresets.map((p) => p.id)),
      systemIds: new Set(DEFAULT_PRESETS.map((p) => p.id)),
    });
  }, [favoritesState, activeFilter, marketplaceSourceList, customPresets]);

  const activeFiltersCount = useMemo(
    () =>
      countActiveFilters({
        query: searchQuery,
        ticker: selectedTicker,
        botType: botTypeFilter,
        tradeMode: tradeModeFilter,
        status: statusFilter,
        price: priceFilter,
        onlyActive,
        onlyWithBacktest,
      }),
    [
      searchQuery,
      selectedTicker,
      botTypeFilter,
      tradeModeFilter,
      statusFilter,
      priceFilter,
      onlyActive,
      onlyWithBacktest,
    ]
  );

  const totalMatchedCount = useMemo(() => {
    if (activeFilter === 'marketplace') return filteredMarketplace.length;
    if (activeFilter === 'custom') return filteredCustomPresets.length;
    if (activeFilter === 'system') return filteredSystemPresets.length;
    return filteredMarketplace.length + filteredCustomPresets.length + filteredSystemPresets.length;
  }, [
    activeFilter,
    filteredMarketplace.length,
    filteredCustomPresets.length,
    filteredSystemPresets.length,
  ]);

  const getIcon = (
    iconName: string,
    isCustom?: boolean,
    meta?: { authorAvatar?: string; authorName?: string; authorId?: string }
  ) => {
    const isAvatarIcon =
      iconName === 'UserAvatar' ||
      iconName?.startsWith('data:image') ||
      iconName?.startsWith('http') ||
      iconName?.startsWith('/');

    if (isAvatarIcon) {
      const isCurrentUserAuthor = !meta?.authorId || meta.authorId === currentUser?.id;
      const avatarSrc =
        meta?.authorAvatar ||
        (isCurrentUserAuthor ? currentUser?.avatar : undefined) ||
        (iconName?.startsWith('data:image') || iconName?.startsWith('http') || iconName?.startsWith('/')
          ? iconName
          : undefined);
      const displayName = meta?.authorName || (isCurrentUserAuthor ? currentUser?.name : undefined) || 'Т';

      if (avatarSrc) {
        return (
          <img
            src={avatarSrc}
            alt={displayName}
            className="w-full h-full object-cover"
          />
        );
      }
      return (
        <div className="w-full h-full bg-gradient-to-tr from-cyan-500 to-blue-600 text-white font-bold text-sm flex items-center justify-center">
          {displayName.charAt(0).toUpperCase()}
        </div>
      );
    }

    switch (iconName) {
      case 'ShieldCheck':
        return <ShieldCheck className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />;
      case 'Scale':
        return <Scale className="w-5 h-5 text-blue-600 dark:text-blue-400" />;
      case 'Zap':
        return <Zap className="w-5 h-5 text-amber-600 dark:text-amber-400" />;
      case 'Target':
        return <Target className="w-5 h-5 text-purple-600 dark:text-purple-400" />;
      default:
        return isCustom ? (
          <Bookmark className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
        ) : (
          <Sliders className="w-5 h-5 text-gray-600 dark:text-slate-400" />
        );
    }
  };

  const handleCardCopyOrBuy = async (item: PublicMarketplacePreset) => {
    setStatusBanner(null);

    // If user already owns/purchased this preset and fullPreset is available, apply immediately
    if ((item.isPurchased || item.isAuthor) && item.fullPreset) {
      onApplyPreset(item.fullPreset);
      return;
    }

    // If paid preset and not yet purchased, open confirmation modal
    if (item.priceBonus > 0 && !item.isPurchased && !item.isAuthor) {
      setConfirmBuyItem(item);
      return;
    }

    await executeBuyMarketplacePreset(item);
  };

  const executeBuyMarketplacePreset = async (item: PublicMarketplacePreset) => {
    setConfirmBuyItem(null);
    setBuyingId(item.id);
    setStatusBanner(null);

    const res = await botApiService.buyMarketplacePreset(item.id, currentUser?.id);
    setBuyingId(null);

    if (!res.success) {
      setStatusBanner({
        type: 'error',
        message: res.error || 'Не удалось скопировать шаблон'
      });
      return;
    }

    if (res.user && onUserUpdate) {
      onUserUpdate(res.user);
    }
    if (Array.isArray(res.customPresets) && onCustomPresetsUpdate) {
      onCustomPresetsUpdate(res.customPresets);
    }
    if (Array.isArray(res.marketplacePresets)) {
      setMarketplacePresets(res.marketplacePresets);
    } else {
      loadMarketplace();
    }
    if (activeAuthorId) {
      botApiService.getMarketplaceAuthorProfile(activeAuthorId, currentUser?.id).then((profRes) => {
        if (profRes.success && profRes.data) {
          setAuthorProfile(profRes.data);
          setAuthorProfileError(null);
        }
      });
    }

    setStatusBanner({
      type: 'success',
      message: res.message || `Шаблон «${item.name}» успешно разблокирован и добавлен в «Мои шаблоны»!`
    });

    if (res.preset) {
      onApplyPreset(res.preset);
    }
  };

  const handleUnpublishFromMarketplace = async (marketplaceId: string) => {
    setStatusBanner(null);
    const res = await botApiService.unpublishMarketplacePreset(marketplaceId, currentUser?.id);
    if (res.success) {
      if (Array.isArray(res.customPresets) && onCustomPresetsUpdate) {
        onCustomPresetsUpdate(res.customPresets);
      }
      if (Array.isArray(res.marketplacePresets)) {
        setMarketplacePresets(res.marketplacePresets);
      } else {
        loadMarketplace();
      }
      if (activeAuthorId) {
        botApiService.getMarketplaceAuthorProfile(activeAuthorId, currentUser?.id).then((profRes) => {
          if (profRes.success && profRes.data) {
            setAuthorProfile(profRes.data);
            setAuthorProfileError(null);
          } else {
            setAuthorProfile(null);
            setAuthorProfileError(profRes.error || 'У автора больше нет опубликованных настроек на витрине');
          }
        });
      }
      setStatusBanner({
        type: 'success',
        message: 'Шаблон снят с публикации в Маркетплейсе'
      });
    } else {
      setStatusBanner({
        type: 'error',
        message: res.error || 'Ошибка снятия с публикации'
      });
    }
  };

  const handlePublishExistingCustomPreset = async (preset: PresetConfig) => {
    setStatusBanner(null);
    const price = publishPriceMap[preset.id] ?? 25;
    setPublishingPresetId(preset.id);

    const res = await botApiService.publishPresetToMarketplace(preset, price, undefined, currentUser?.id);
    setPublishingPresetId(null);

    if (res.success) {
      if (Array.isArray(res.customPresets) && onCustomPresetsUpdate) {
        onCustomPresetsUpdate(res.customPresets);
      }
      if (Array.isArray(res.marketplacePresets)) {
        setMarketplacePresets(res.marketplacePresets);
      } else {
        loadMarketplace();
      }
      setStatusBanner({
        type: 'success',
        message: `Шаблон «${preset.name}» опубликован в Маркетплейсе за ${price > 0 ? price : 'бесплатно'}!`
      });
      setActiveFilter('marketplace');
    } else {
      setStatusBanner({
        type: 'error',
        message: res.error || 'Не удалось опубликовать шаблон'
      });
    }
  };

  const handleOpenEditCustomPreset = (preset: PresetConfig) => {
    setEditingPreset(preset);
    setEditName(preset.name || '');
    setEditBadge(preset.badge || (preset.botType === 'multik' ? 'Скальпинг' : 'Мой сетап'));
    setEditDescription(preset.description || '');
    setEditPriceBonus(preset.priceBonus ?? 25);
    setEditVerifiedBacktestId(preset.verifiedBacktestId || '');

    const isPurchasedCopy = Boolean(
      preset.purchasedFromId &&
      preset.authorId &&
      preset.authorId !== currentUser?.id
    );
    if (!isPurchasedCopy && currentUser?.id) {
      botApiService.getSavedBacktests().then((res) => {
        if (res.success && Array.isArray(res.data)) {
          setEditSavedBacktests(res.data);
        }
      });
    }
  };

  const handleSaveEditedCustomPreset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingPreset) return;

    setIsSavingEdit(true);
    setStatusBanner(null);

    const isPurchasedCopy = Boolean(
      editingPreset.purchasedFromId &&
      editingPreset.authorId &&
      editingPreset.authorId !== currentUser?.id
    );

    let nextBacktestId = editingPreset.verifiedBacktestId;
    let nextBacktestSummary = editingPreset.verifiedBacktestSummary;

    if (!isPurchasedCopy) {
      if (!editVerifiedBacktestId) {
        nextBacktestId = undefined;
        nextBacktestSummary = undefined;
      } else if (editVerifiedBacktestId !== editingPreset.verifiedBacktestId) {
        const chosen = editSavedBacktests.find((b) => b.id === editVerifiedBacktestId);
        if (chosen) {
          nextBacktestId = chosen.id;
          nextBacktestSummary = {
            backtestId: chosen.id,
            title: chosen.title,
            ticker: chosen.ticker,
            strategy: chosen.strategy,
            timeframe: chosen.timeframe,
            mode: chosen.mode,
            startDate: chosen.startDate,
            endDate: chosen.endDate,
            netProfitPct: Number(chosen.summary?.net_profit_pct ?? 0),
            maxDrawdownPct: Number(chosen.summary?.max_drawdown_pct ?? 0),
            winRatePct: Number(chosen.summary?.win_rate_pct ?? 0),
            totalTrades: Number(chosen.summary?.total_trades ?? 0),
            cyclesCompleted:
              typeof chosen.summary?.cycles_completed === 'number'
                ? chosen.summary.cycles_completed
                : undefined,
          } satisfies VerifiedBacktestSummary;
        }
      }
    }

    const updatedPreset: PresetConfig = {
      ...editingPreset,
      name: editName.trim() || editingPreset.name,
      badge: editBadge.trim() || editingPreset.badge || 'Мой сетап',
      description: editDescription.trim(),
      verifiedBacktestId: nextBacktestId,
      verifiedBacktestSummary: nextBacktestSummary,
      ...(editingPreset.isMarketplace && !isPurchasedCopy
        ? { priceBonus: Math.max(0, Math.min(5000, Math.round(Number(editPriceBonus) || 0))) }
        : {})
    };

    const nextList = customPresets.map((p) => (p.id === updatedPreset.id ? updatedPreset : p));
    if (onCustomPresetsUpdate) {
      onCustomPresetsUpdate(nextList);
    }

    // If this preset is also published on the Marketplace by the current user, sync changes to Marketplace showcase
    if (updatedPreset.isMarketplace && !isPurchasedCopy && currentUser?.id) {
      const pubRes = await botApiService.publishPresetToMarketplace(
        updatedPreset,
        updatedPreset.priceBonus ?? 0,
        {
          pnlPct: updatedPreset.pnlPct,
          tradesCount: updatedPreset.tradesCount,
          cyclesCompleted: updatedPreset.cyclesCompleted
        },
        currentUser.id
      );

      if (pubRes.success) {
        if (Array.isArray(pubRes.customPresets) && onCustomPresetsUpdate) {
          onCustomPresetsUpdate(pubRes.customPresets);
        }
        if (Array.isArray(pubRes.marketplacePresets)) {
          setMarketplacePresets(pubRes.marketplacePresets);
        } else {
          loadMarketplace(true);
        }
      }
    }

    setIsSavingEdit(false);
    setEditingPreset(null);
    setStatusBanner({
      type: 'success',
      message: updatedPreset.isMarketplace && !isPurchasedCopy
        ? `Шаблон «${updatedPreset.name}» и его карточка в Маркетплейсе успешно обновлены!`
        : `Шаблон «${updatedPreset.name}» успешно обновлен!`
    });
  };

  const hasCustom = customPresets.length > 0;

  return (
    <div className="max-w-7xl mx-auto py-6 px-4 sm:px-6 lg:px-8 space-y-6">
      
      {/* HEADER WITH ACTION BUTTON */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3.5">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2.5">
            <Store className="w-6 h-6 text-indigo-600 dark:text-indigo-400 shrink-0" />
            <span>Маркетплейс и шаблоны стратегий</span>
          </h1>
          <p className="text-xs sm:text-sm text-gray-500 dark:text-slate-400 mt-1">
            Покупайте проверенные настройки топ-участников за бонусы или выставляйте свои сетапы на продажу
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-between sm:justify-end gap-2 shrink-0">
          {/* View Mode Toggle (Grid / List) */}
          <div
            className="inline-flex items-center p-1 rounded-xl bg-gray-100 dark:bg-slate-800/90 border border-gray-200/80 dark:border-slate-700/70 shrink-0"
            role="group"
            aria-label="Режим отображения шаблонов"
          >
            <button
              type="button"
              onClick={() => handleChangeViewMode('grid')}
              aria-pressed={viewMode === 'grid'}
              title="Отображение плиткой (карточки)"
              aria-label="Отображение плиткой"
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer whitespace-nowrap ${
                viewMode === 'grid'
                  ? 'bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-2xs'
                  : 'text-gray-500 hover:text-gray-800 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              <LayoutGrid className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Плитка</span>
            </button>
            <button
              type="button"
              onClick={() => handleChangeViewMode('list')}
              aria-pressed={viewMode === 'list'}
              title="Отображение списком"
              aria-label="Отображение списком"
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer whitespace-nowrap ${
                viewMode === 'list'
                  ? 'bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-2xs'
                  : 'text-gray-500 hover:text-gray-800 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              <List className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Список</span>
            </button>
          </div>

          {onOpenCreatePreset && availableBotsCount > 0 && (
            <button
              type="button"
              onClick={onOpenCreatePreset}
              title="Продать или сохранить шаблон из настроек вашего робота"
              className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 sm:gap-2 px-3 sm:px-4 py-2.5 rounded-xl bg-indigo-50/90 dark:bg-indigo-950/50 hover:bg-indigo-600 dark:hover:bg-indigo-600 text-indigo-700 dark:text-indigo-300 hover:text-white dark:hover:text-white border border-indigo-200 dark:border-indigo-800/80 hover:border-indigo-600 font-bold text-xs shadow-2xs transition-all cursor-pointer whitespace-nowrap"
            >
              <BookmarkPlus className="w-4 h-4 shrink-0" />
              <span>+ Продать / Сохранить</span>
            </button>
          )}
        </div>
      </div>

      {/* PROMO BANNER CAROUSEL (hidden in dedicated Author Showcase mode so author header is above the fold) */}
      {!activeAuthorId && (
        <PromoBannerCarousel
          placement="presets"
          onInternalNavigate={onBannerNavigate}
        />
      )}

      {/* STATUS FEEDBACK BANNER */}
      {statusBanner && (
        <div
          className={`p-4 rounded-2xl border flex items-center justify-between gap-3 text-xs font-medium ${
            statusBanner.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-200'
              : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800/60 text-rose-800 dark:text-rose-200'
          }`}
        >
          <div className="flex items-center gap-2.5">
            {statusBanner.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 text-rose-500 shrink-0" />
            )}
            <span>{statusBanner.message}</span>
          </div>
          {statusBanner.type === 'error' && onOpenBonusWallet && (
            <button
              type="button"
              onClick={onOpenBonusWallet}
              className="px-3 py-1 rounded-lg bg-amber-500 hover:bg-amber-600 text-white font-bold shrink-0 cursor-pointer"
            >
              Получить бонусы
            </button>
          )}
        </div>
      )}

      {/* MAIN TABS BAR, SMART SEARCH & GROUPED FILTERS */}
      <MarketplaceToolbar
        activeTab={activeFilter}
        onSwitchTab={handleSwitchMainTab}
        marketplaceCount={marketplacePresets.length}
        customCount={customPresets.length}
        systemCount={DEFAULT_PRESETS.length}
        searchQuery={searchQuery}
        onSearchQueryChange={setSearchQuery}
        selectedTicker={selectedTicker}
        onSelectTicker={(ticker) => handleSelectTickerFilter(ticker, false)}
        onSelectAuthor={handleOpenAuthorShowcase}
        suggestions={searchSuggestions}
        popularTickers={popularTickers}
        botTypeFilter={botTypeFilter}
        onBotTypeChange={setBotTypeFilter}
        tradeModeFilter={tradeModeFilter}
        onTradeModeChange={setTradeModeFilter}
        statusFilter={statusFilter}
        onStatusFilterChange={setStatusFilter}
        priceFilter={priceFilter}
        onPriceFilterChange={setPriceFilter}
        onlyActive={onlyActive}
        onToggleOnlyActive={() => setOnlyActive((prev) => !prev)}
        onlyWithBacktest={onlyWithBacktest}
        onToggleOnlyWithBacktest={() => setOnlyWithBacktest((prev) => !prev)}
        sortBy={sortBy}
        onSortByChange={setSortBy}
        activeMarketplaceCount={activeMarketplaceCount}
        backtestCount={backtestCount}
        tabFavoritesCount={tabFavoritesCount}
        activeFiltersCount={activeFiltersCount}
        totalMatchedCount={totalMatchedCount}
        onResetAllFilters={handleResetAllFilters}
      />

      {/* 0. SECTION: MARKETPLACE SHOWCASE (OR DEDICATED AUTHOR SHOWCASE) */}
      {(activeFilter === 'marketplace' || activeFilter === 'all') && (
        <div className="space-y-4">
          {activeAuthorId && (
            resolvedAuthorProfile ? (
              <AuthorShowcaseHeader
                profile={resolvedAuthorProfile}
                isLoading={isLoadingAuthorProfile}
                onBackToAll={handleClearAuthorShowcase}
              />
            ) : isLoadingAuthorProfile ? (
              <div className="h-[156px] rounded-[24px] bg-gray-100 dark:bg-slate-900/60 border border-gray-200 dark:border-slate-800 animate-pulse p-5" />
            ) : (
              <div className="p-8 bg-white dark:bg-[#080D1A] border border-dashed border-gray-300 dark:border-slate-800 rounded-[24px] text-center space-y-3">
                <div className="w-12 h-12 mx-auto rounded-2xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 flex items-center justify-center">
                  <UserRound className="w-6 h-6" />
                </div>
                <div className="space-y-1 max-w-md mx-auto">
                  <h2 className="text-base font-bold text-gray-900 dark:text-white">
                    {authorProfileError || 'Автор не найден на витрине Маркетплейса'}
                  </h2>
                  <p className="text-xs text-gray-500 dark:text-slate-400">
                    Возможно, автор снял свои настройки с публикации или ссылка устарела.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleClearAuthorShowcase}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold transition-colors cursor-pointer"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span>Вернуться на общую витрину</span>
                </button>
              </div>
            )
          )}

          {(!activeAuthorId || resolvedAuthorProfile) && (
            <>
              <div className="flex items-center justify-between">
                <h2 className="text-base font-bold text-gray-900 dark:text-white flex items-center gap-2">
                  <Store className="w-4 h-4 text-amber-500" />
                  <span>
                    {resolvedAuthorProfile
                      ? `Настройки автора ${resolvedAuthorProfile.authorName}`
                      : 'Витрина стратегий участников'}
                  </span>
                  <span className="text-xs px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300 font-semibold">
                    {filteredMarketplace.length}
                  </span>
                </h2>
                <span className="text-xs text-gray-500 dark:text-slate-400 hidden sm:inline-flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5 text-amber-500" />
                  <span>Настройки индикаторов и шагов сетки открываются после покупки</span>
                </span>
              </div>

              {isLoadingMarketplace && !resolvedAuthorProfile ? (
                viewMode === 'list' ? (
                  <div className="bg-white dark:bg-[#080D1A] border border-gray-200/90 dark:border-[#162038] rounded-2xl overflow-hidden divide-y divide-gray-100 dark:divide-[#152036]">
                    {[1, 2, 3].map((n) => (
                      <div
                        key={n}
                        className="h-[72px] bg-gray-50/70 dark:bg-slate-900/50 animate-pulse px-4 py-3.5"
                      />
                    ))}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
                    {[1, 2, 3].map((n) => (
                      <div
                        key={n}
                        className="h-[270px] rounded-[24px] bg-gray-100 dark:bg-slate-900/60 border border-gray-200 dark:border-slate-800 animate-pulse p-5"
                      />
                    ))}
                  </div>
                )
              ) : filteredMarketplace.length === 0 ? (
                <div className="p-8 bg-white dark:bg-slate-900 border border-dashed border-gray-300 dark:border-slate-800 rounded-2xl text-center space-y-2.5">
                  <p className="text-sm font-bold text-gray-900 dark:text-white">
                    {searchQuery.trim()
                      ? `По запросу «${searchQuery.trim()}» на витрине ничего не найдено`
                      : selectedTicker
                        ? `На витрине нет настроек для тикера ${selectedTicker} по выбранным фильтрам`
                        : onlyWithBacktest
                          ? 'По выбранным условиям нет настроек с прикреплённым бэктестом'
                          : onlyActive
                            ? 'Сейчас нет активных (торгующих) стратегий по выбранному фильтру'
                            : statusFilter === 'favorites'
                              ? 'В избранном на витрине пока нет настроек'
                              : resolvedAuthorProfile
                                ? `У автора ${resolvedAuthorProfile.authorName} нет настроек по выбранному фильтру`
                                : 'В этой категории пока нет шаблонов'}
                  </p>
                  <p className="text-xs text-gray-500 dark:text-slate-400">
                    {searchQuery.trim() || selectedTicker
                      ? 'Попробуйте изменить поисковый запрос, выбрать другой тикер или сбросить часть фильтров.'
                      : onlyWithBacktest
                        ? 'Отключите фильтр «С бэктестом», чтобы увидеть все опубликованные стратегии.'
                        : onlyActive
                          ? 'Отключите фильтр «Активные», чтобы также увидеть стратегии на паузе и в архиве.'
                          : statusFilter === 'favorites'
                            ? 'Нажмите на иконку сердца на понравившейся карточке витрины, чтобы быстро возвращаться к ней позже.'
                            : resolvedAuthorProfile
                              ? 'Сбросьте фильтры, чтобы увидеть все опубликованные сетапы автора.'
                              : 'Попробуйте изменить фильтры, либо станьте первым, кто выставит свой сетап на продажу за бонусы!'}
                  </p>
                  {activeFiltersCount > 0 && (
                    <button
                      type="button"
                      onClick={handleResetAllFilters}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 text-xs font-bold hover:bg-indigo-100 dark:hover:bg-indigo-950 transition-colors cursor-pointer"
                    >
                      Сбросить фильтры
                    </button>
                  )}
                </div>
              ) : (
                <>
                  {viewMode === 'list' ? (
                    <div
                      data-testid="marketplace-list-container"
                      className="bg-white dark:bg-[#080D1A] border border-gray-200/90 dark:border-[#162038] rounded-2xl overflow-hidden shadow-xs divide-y divide-gray-100 dark:divide-[#152036]"
                    >
                      <div className="hidden lg:grid lg:grid-cols-[minmax(220px,2fr)_minmax(145px,1.1fr)_minmax(155px,1.1fr)_minmax(220px,1.5fr)_minmax(185px,auto)] gap-4 px-4 py-2.5 bg-gray-50/80 dark:bg-[#0B1324] text-[11px] font-semibold text-gray-500 dark:text-slate-400">
                        <div>Стратегия и автор</div>
                        <div>Тип · Тикер · Режим</div>
                        <div>Доходность</div>
                        <div>Метрики</div>
                        <div className="text-right">Действие</div>
                      </div>
                      {paginatedMarketplace.visibleItems.map((item) => {
                        const isItemFav = isPresetFavorited(favoritesState, 'marketplace', item.id);
                        const itemFavCount = getPresetFavoritesCount(
                          favoritesState,
                          'marketplace',
                          item.id,
                          item.favoritesCount ?? 0
                        );
                        return (
                          <MarketplacePresetListRow
                            key={item.id}
                            item={item}
                            onCopyOrBuy={handleCardCopyOrBuy}
                            onSelectCard={(clickedItem) => setSelectedDetailsItem(clickedItem)}
                            onSelectAuthor={handleOpenAuthorShowcase}
                            onSelectTicker={(ticker) => handleSelectTickerFilter(ticker, true)}
                            activeTicker={selectedTicker}
                            authorPresetsCount={authorPresetCounts[item.authorId] || 1}
                            isAuthorFiltered={Boolean(activeAuthorId)}
                            onViewBacktest={(clickedItem) =>
                              setInspectBacktestTarget({ marketplaceId: clickedItem.id })
                            }
                            onUnpublish={handleUnpublishFromMarketplace}
                            isFavorite={isItemFav}
                            favoritesCount={itemFavCount}
                            onToggleFavorite={(target) =>
                              handleToggleFavorite('marketplace', target.id, itemFavCount)
                            }
                            isBuying={buyingId === item.id}
                          />
                        );
                      })}
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
                      {paginatedMarketplace.visibleItems.map((item) => {
                        const isItemFav = isPresetFavorited(favoritesState, 'marketplace', item.id);
                        const itemFavCount = getPresetFavoritesCount(
                          favoritesState,
                          'marketplace',
                          item.id,
                          item.favoritesCount ?? 0
                        );
                        return (
                          <MarketplacePresetCard
                            key={item.id}
                            item={item}
                            onCopyOrBuy={handleCardCopyOrBuy}
                            onSelectCard={(clickedItem) => setSelectedDetailsItem(clickedItem)}
                            onSelectAuthor={handleOpenAuthorShowcase}
                            onSelectTicker={(ticker) => handleSelectTickerFilter(ticker, true)}
                            activeTicker={selectedTicker}
                            authorPresetsCount={authorPresetCounts[item.authorId] || 1}
                            isAuthorFiltered={Boolean(activeAuthorId)}
                            onViewBacktest={(clickedItem) =>
                              setInspectBacktestTarget({ marketplaceId: clickedItem.id })
                            }
                            onUnpublish={handleUnpublishFromMarketplace}
                            isFavorite={isItemFav}
                            favoritesCount={itemFavCount}
                            onToggleFavorite={(target) =>
                              handleToggleFavorite('marketplace', target.id, itemFavCount)
                            }
                            isBuying={buyingId === item.id}
                          />
                        );
                      })}
                    </div>
                  )}

                  {paginatedMarketplace.hasMore && (
                    <div
                      data-testid="marketplace-pagination"
                      className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-2 border-t border-gray-100 dark:border-slate-800/80"
                    >
                      <span className="text-xs text-gray-500 dark:text-slate-400 tabular-nums">
                        Показано <strong className="text-gray-800 dark:text-slate-200">{paginatedMarketplace.shownCount}</strong> из{' '}
                        <strong className="text-gray-800 dark:text-slate-200">{paginatedMarketplace.totalCount}</strong>{' '}
                        {formatRuPlural(paginatedMarketplace.totalCount, 'настройки', 'настроек', 'настроек').replace(/^\d+\s+/, '')}
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          data-testid="marketplace-load-more-btn"
                          onClick={() =>
                            setVisibleMarketplaceLimit((prev) => prev + MARKETPLACE_PAGE_SIZE)
                          }
                          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-indigo-50 dark:hover:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-gray-200 dark:border-slate-700 hover:border-indigo-300 dark:hover:border-indigo-700 text-xs font-bold transition-colors cursor-pointer whitespace-nowrap tabular-nums"
                        >
                          <span>Показать ещё {paginatedMarketplace.nextBatchCount}</span>
                          <ChevronDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        </button>
                        {paginatedMarketplace.remainingCount > MARKETPLACE_PAGE_SIZE && (
                          <button
                            type="button"
                            onClick={() =>
                              setVisibleMarketplaceLimit(paginatedMarketplace.totalCount)
                            }
                            className="px-3 py-2 rounded-xl text-xs font-semibold text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white transition-colors cursor-pointer whitespace-nowrap"
                          >
                            Показать все ({paginatedMarketplace.totalCount})
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </div>
      )}

      {/* 1. SECTION: USER CUSTOM & PURCHASED PRESETS (UNLOCKED PARAMETERS) */}
      {(activeFilter === 'all' || activeFilter === 'custom') && (
        <div className="space-y-4 pt-2">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <Bookmark className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
              <span>Мои и купленные шаблоны (Параметры открыты)</span>
              <span className="text-xs px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 font-semibold">
                {filteredCustomPresets.length}
              </span>
            </h2>
          </div>

          {!hasCustom ? (
            <div className="p-6 bg-white dark:bg-slate-900 border border-dashed border-gray-300 dark:border-slate-800 rounded-2xl text-center space-y-3">
              <div className="w-12 h-12 mx-auto rounded-2xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
                <BookmarkPlus className="w-6 h-6" />
              </div>
              <div className="max-w-md mx-auto">
                <h3 className="text-sm font-bold text-gray-900 dark:text-white">
                  Нет сохраненных или купленных шаблонов
                </h3>
                <p className="text-xs text-gray-500 dark:text-slate-400 mt-1 leading-relaxed">
                  Скопируйте готовую стратегию в Маркетплейсе или сохраните параметры своего робота, чтобы использовать их повторно или выставить на продажу.
                </p>
              </div>
              {onOpenCreatePreset && availableBotsCount > 0 && (
                <button
                  type="button"
                  onClick={onOpenCreatePreset}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-2xs transition-colors cursor-pointer"
                >
                  <BookmarkPlus className="w-3.5 h-3.5" />
                  <span>Создать шаблон прямо сейчас</span>
                </button>
              )}
            </div>
          ) : filteredCustomPresets.length === 0 ? (
            <div className="p-8 bg-white dark:bg-slate-900 border border-dashed border-gray-300 dark:border-slate-800 rounded-2xl text-center space-y-2.5">
              <p className="text-sm font-bold text-gray-900 dark:text-white">
                {searchQuery.trim()
                  ? `Среди ваших шаблонов по запросу «${searchQuery.trim()}» ничего не найдено`
                  : selectedTicker
                    ? `Среди ваших шаблонов нет настроек по тикеру ${selectedTicker}`
                    : statusFilter === 'favorites'
                      ? 'В избранном среди ваших шаблонов пока ничего нет'
                      : 'По выбранному фильтру шаблонов не найдено'}
              </p>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                {statusFilter === 'favorites'
                  ? 'Отметьте сердечком нужные шаблоны в разделе «Мои», чтобы закрепить их в избранном.'
                  : 'Попробуйте изменить поисковый запрос или сбросить активные фильтры.'}
              </p>
              {activeFiltersCount > 0 && (
                <button
                  type="button"
                  onClick={handleResetAllFilters}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 text-xs font-bold hover:bg-indigo-100 dark:hover:bg-indigo-950 transition-colors cursor-pointer"
                >
                  Сбросить фильтры
                </button>
              )}
            </div>
          ) : viewMode === 'list' ? (
            <>
              <div
                data-testid="custom-presets-list-container"
                className="bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-slate-800 rounded-2xl overflow-hidden shadow-xs divide-y divide-gray-100 dark:divide-slate-800/70"
              >
                <div className="hidden lg:grid lg:grid-cols-[minmax(230px,2.1fr)_minmax(150px,1.15fr)_minmax(240px,1.9fr)_minmax(195px,auto)] gap-4 px-4 py-2.5 bg-gray-50/80 dark:bg-slate-800/50 text-[11px] font-semibold text-gray-500 dark:text-slate-400">
                  <div>Шаблон</div>
                  <div>Тип · Тикер · Режим</div>
                  <div>Параметры и публикация</div>
                  <div className="text-right">Действия</div>
                </div>
                {paginatedCustomPresets.visibleItems.map((preset) => {
                  const isPurchasedCopy = Boolean(
                    (preset.purchasedFromId && preset.authorId && preset.authorId !== currentUser?.id) ||
                      preset.id?.startsWith('purchased-')
                  );
                  const isCustomFav = isPresetFavorited(favoritesState, 'custom', preset.id);
                  return (
                    <CustomPresetListRow
                      key={preset.id}
                      preset={preset}
                      iconNode={getIcon(preset.icon, true, preset)}
                      isPurchasedCopy={isPurchasedCopy}
                      authorPresetsCount={preset.authorId ? authorPresetCounts[preset.authorId] || 0 : 0}
                      publishPrice={publishPriceMap[preset.id] ?? 25}
                      isPublishing={publishingPresetId === preset.id}
                      onPublishPriceChange={(price) =>
                        setPublishPriceMap((prev) => ({
                          ...prev,
                          [preset.id]: price
                        }))
                      }
                      onPublish={handlePublishExistingCustomPreset}
                      onOpenAuthor={handleOpenAuthorShowcase}
                      onSelectTicker={(ticker) => handleSelectTickerFilter(ticker, true)}
                      activeTicker={selectedTicker}
                      onInspectBacktest={(targetPreset, purchased) => {
                        if (purchased && targetPreset.purchasedFromId) {
                          setInspectBacktestTarget({ marketplaceId: targetPreset.purchasedFromId });
                        } else if (targetPreset.isMarketplace && targetPreset.marketplaceId) {
                          setInspectBacktestTarget({ marketplaceId: targetPreset.marketplaceId });
                        } else if (targetPreset.verifiedBacktestId) {
                          setInspectBacktestTarget({ savedBacktestId: targetPreset.verifiedBacktestId });
                        }
                      }}
                      onEdit={handleOpenEditCustomPreset}
                      onDelete={onDeleteCustomPreset}
                      isFavorite={isCustomFav}
                      onToggleFavorite={(target) => handleToggleFavorite('custom', target.id)}
                      onApply={onApplyPreset}
                    />
                  );
                })}
              </div>
              {paginatedCustomPresets.hasMore && (
                <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-2 border-t border-gray-100 dark:border-slate-800/80">
                  <span className="text-xs text-gray-500 dark:text-slate-400 tabular-nums">
                    Показано <strong className="text-gray-800 dark:text-slate-200">{paginatedCustomPresets.shownCount}</strong> из{' '}
                    <strong className="text-gray-800 dark:text-slate-200">{paginatedCustomPresets.totalCount}</strong> шаблонов
                  </span>
                  <button
                    type="button"
                    onClick={() => setVisibleCustomLimit((prev) => prev + MARKETPLACE_PAGE_SIZE)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-indigo-50 dark:hover:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-gray-200 dark:border-slate-700 text-xs font-bold transition-colors cursor-pointer whitespace-nowrap tabular-nums"
                  >
                    <span>Показать ещё {paginatedCustomPresets.nextBatchCount}</span>
                    <ChevronDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  </button>
                </div>
              )}
            </>
          ) : (
            <>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
              {paginatedCustomPresets.visibleItems.map((preset) => {
                const isMultik = preset.botType === 'multik';
                const isFutures = preset.botType === 'futures';
                const isTrendBot = isMultik || isFutures;
                const directionMeta = getTradeDirectionBadgeMeta(preset.botType, preset.tradeMode);
                const isPurchasedCopy = Boolean(
                  (preset.purchasedFromId && preset.authorId && preset.authorId !== currentUser?.id) ||
                    preset.id?.startsWith('purchased-')
                );
                return (
                  <div
                    key={preset.id}
                    className={`p-5 bg-white dark:bg-slate-900 border rounded-3xl space-y-3.5 shadow-xs hover:shadow-md transition-all flex flex-col justify-between relative group ${
                      isFutures
                        ? 'border-cyan-200/90 dark:border-cyan-900/40'
                        : isMultik
                          ? 'border-purple-200/90 dark:border-purple-900/40'
                          : 'border-emerald-200/90 dark:border-emerald-900/40'
                    }`}
                  >
                    <div className="space-y-3">
                      
                      {/* TOP ROW: ICON + TITLE + EDIT/DELETE */}
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className={`w-10 h-10 rounded-2xl flex items-center justify-center shrink-0 border overflow-hidden ${
                            isFutures
                              ? 'bg-cyan-50 dark:bg-cyan-950/70 border-cyan-100 dark:border-transparent text-cyan-600 dark:text-cyan-400'
                              : isMultik
                                ? 'bg-purple-50 dark:bg-purple-950/70 border-purple-100 dark:border-transparent text-purple-600 dark:text-purple-400'
                                : 'bg-emerald-50 dark:bg-emerald-950/70 border-emerald-100 dark:border-transparent'
                          }`}>
                            {getIcon(preset.icon, true, preset)}
                          </div>
                          <div className="min-w-0">
                            <h3 className="font-bold text-base text-gray-900 dark:text-white truncate" title={preset.name}>
                              {preset.name}
                            </h3>
                            <span className="text-xs text-gray-500 dark:text-slate-400 line-clamp-1">
                              {preset.description || (isFutures ? `Шаблон Futures FORTS для ${preset.ticker}` : isMultik ? `Шаблон Multik для ${preset.ticker}` : `Шаблон на базе параметров ${preset.ticker}`)}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          {(() => {
                            const isCustomFav = isPresetFavorited(favoritesState, 'custom', preset.id);
                            return (
                              <button
                                type="button"
                                data-testid={`favorite-custom-${preset.id}`}
                                onClick={() => handleToggleFavorite('custom', preset.id)}
                                aria-pressed={isCustomFav}
                                aria-label={
                                  isCustomFav
                                    ? `Убрать «${preset.name}» из избранного`
                                    : `Добавить «${preset.name}» в избранное`
                                }
                                title={isCustomFav ? 'Убрать из избранного' : 'Добавить в избранное'}
                                className={`p-1.5 rounded-lg transition-colors cursor-pointer ${
                                  isCustomFav
                                    ? 'text-rose-500 bg-rose-50 dark:bg-rose-950/40 hover:bg-rose-100 dark:hover:bg-rose-950/70'
                                    : 'text-gray-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40'
                                }`}
                              >
                                <Heart
                                  className={`w-4 h-4 ${isCustomFav ? 'fill-rose-500 text-rose-500' : ''}`}
                                  aria-hidden="true"
                                />
                              </button>
                            );
                          })()}

                          <button
                            type="button"
                            onClick={() => handleOpenEditCustomPreset(preset)}
                            title="Изменить название и заметки / описание сетапа"
                            className="p-1.5 rounded-lg text-gray-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 transition-colors cursor-pointer"
                          >
                            <Pencil className="w-4 h-4" />
                          </button>

                          {onDeleteCustomPreset && (
                            <button
                              type="button"
                              onClick={() => onDeleteCustomPreset(preset.id)}
                              title="Удалить этот шаблон"
                              className="p-1.5 rounded-lg text-gray-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </div>

                      {/* BADGES ROW */}
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {isPurchasedCopy && (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30">
                            Куплено в Маркетплейсе
                          </span>
                        )}
                        {isPurchasedCopy && preset.authorId && (authorPresetCounts[preset.authorId] || 0) > 0 && (
                          <button
                            type="button"
                            onClick={() => handleOpenAuthorShowcase(preset.authorId!)}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-50 dark:bg-indigo-950/70 hover:bg-indigo-100 dark:hover:bg-indigo-900/70 text-indigo-700 dark:text-indigo-300 border border-indigo-200/80 dark:border-indigo-800/70 transition-colors cursor-pointer"
                            title={`Посмотреть все опубликованные настройки автора ${preset.authorName || 'Трейдер'}`}
                          >
                            <UserRound className="w-2.5 h-2.5 shrink-0" />
                            <span>
                              Все настройки {preset.authorName || 'автора'} ({authorPresetCounts[preset.authorId]})
                            </span>
                          </button>
                        )}
                        {preset.isMarketplace && !isPurchasedCopy && (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30 inline-flex items-center gap-0.5">
                            <span>На продаже (</span>
                            <Sparkles className="w-2.5 h-2.5 text-amber-500" />
                            <span>{preset.priceBonus || 0})</span>
                          </span>
                        )}
                        {isFutures ? (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border border-cyan-500/30">
                            FUTURES FORTS
                          </span>
                        ) : isMultik ? (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-purple-500/15 text-purple-700 dark:text-purple-300 border border-purple-500/30">
                            MULTIK PRO
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-blue-500/15 text-blue-700 dark:text-blue-300 border border-blue-500/30">
                            ANTIGEIL
                          </span>
                        )}
                        {preset.ticker && (
                          <button
                            type="button"
                            onClick={() => handleSelectTickerFilter(preset.ticker!, true)}
                            title={`Показать все настройки по тикеру ${preset.ticker}`}
                            aria-label={`Фильтр по тикеру ${preset.ticker}`}
                            className={`px-2 py-0.5 rounded-full text-[10px] font-bold font-mono uppercase tracking-wider border transition-colors cursor-pointer ${
                              selectedTicker === preset.ticker.toUpperCase()
                                ? 'bg-indigo-600 text-white border-indigo-600'
                                : 'bg-gray-100 hover:bg-indigo-50 dark:bg-slate-800 dark:hover:bg-indigo-950/70 text-gray-800 hover:text-indigo-700 dark:text-slate-200 dark:hover:text-indigo-300 border-gray-200 dark:border-slate-700'
                            }`}
                          >
                            {preset.ticker}
                          </button>
                        )}
                        <span
                          title={directionMeta.tooltip}
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider ${directionMeta.pillClassName}`}
                        >
                          {directionMeta.label}
                        </span>
                        <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold border ${
                          isFutures
                            ? 'bg-cyan-50 dark:bg-cyan-950/80 text-cyan-700 dark:text-cyan-300 border-cyan-200 dark:border-transparent'
                            : isMultik
                              ? 'bg-purple-50 dark:bg-purple-950/80 text-purple-700 dark:text-purple-300 border-purple-200 dark:border-transparent'
                              : 'bg-emerald-50 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-transparent'
                        }`}>
                          {preset.badge || 'Мой сетап'}
                        </span>
                      </div>

                      {/* EXPLANATION */}
                      <p className={`text-xs p-3 rounded-2xl border leading-relaxed ${
                        isFutures
                          ? 'text-cyan-950 dark:text-cyan-200 bg-cyan-50/40 dark:bg-slate-800/60 border-cyan-100/60 dark:border-transparent'
                          : isMultik
                            ? 'text-purple-950 dark:text-purple-200 bg-purple-50/40 dark:bg-slate-800/60 border-purple-100/60 dark:border-transparent'
                            : 'text-gray-600 dark:text-slate-300 bg-emerald-50/40 dark:bg-slate-800/60 border-emerald-100/60 dark:border-transparent'
                      }`}>
                        {preset.explanation}
                      </p>

                      {/* PARAMETER CHIPS: 2x2 COMPACT GRID FOR 3-COLUMN CARDS */}
                      {isTrendBot ? (
                        <div className="grid grid-cols-2 gap-2 text-xs font-mono">
                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Режим:</span>
                            <span className={`${isFutures ? 'text-cyan-600 dark:text-cyan-400' : 'text-purple-600 dark:text-purple-400'} font-bold text-sm uppercase`}>{preset.tradeMode || 'BOTH'}</span>
                          </div>

                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Таймфрейм:</span>
                            <span className="text-indigo-600 dark:text-indigo-400 font-bold text-sm">{preset.timeframe || 'M5'}</span>
                          </div>

                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Защит. стоп:</span>
                            <span className="text-rose-600 dark:text-rose-400 font-bold text-sm">
                              {preset.adverseExitPercent ? `-${preset.adverseExitPercent}%${isFutures ? ' ГО' : ''}` : 'Выкл'}
                            </span>
                          </div>

                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">{isFutures ? 'Лимит ГО:' : 'Лимит:'}</span>
                            <span className="text-emerald-600 dark:text-emerald-400 font-bold text-sm">{preset.maxPositionPercent || 50}%</span>
                          </div>
                        </div>
                      ) : (
                        <div className="grid grid-cols-2 gap-2 text-xs font-mono">
                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Шаг падения (P):</span>
                            <span className="text-rose-600 dark:text-rose-400 font-bold text-sm">-{preset.P}%</span>
                          </div>

                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Тейк-профит (Z):</span>
                            <span className="text-emerald-600 dark:text-emerald-400 font-bold text-sm">+{preset.Z}%</span>
                          </div>

                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Множитель (C):</span>
                            <span className="text-amber-600 dark:text-amber-400 font-bold text-sm">{preset.C}x</span>
                          </div>

                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Тип заявок:</span>
                            <span className="text-gray-900 dark:text-white font-bold text-sm uppercase">{preset.orderType}</span>
                          </div>
                        </div>
                      )}

                      {/* QUICK PUBLISH TO MARKETPLACE BAR FOR UNPUBLISHED USER PRESETS */}
                      {!isPurchasedCopy && !preset.isMarketplace && (() => {
                        const presetActivity = isTrendBot
                          ? (preset.tradesCount || 0)
                          : Math.max(preset.cyclesCompleted || 0, preset.tradesCount || 0);
                        const isPresetEligible = presetActivity >= 1;

                        return isPresetEligible ? (
                          <div className="p-2.5 rounded-2xl bg-amber-50/60 dark:bg-amber-950/20 border border-amber-200/70 dark:border-amber-900/40 flex flex-wrap items-center justify-between gap-2 text-xs">
                            <div className="flex items-center gap-1.5 text-amber-900 dark:text-amber-300 font-medium">
                              <Store className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                              <span>В Маркетплейс за:</span>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <input
                                type="number"
                                min={0}
                                max={2000}
                                value={publishPriceMap[preset.id] ?? 25}
                                onChange={(e) =>
                                  setPublishPriceMap((prev) => ({
                                    ...prev,
                                    [preset.id]: Math.max(0, parseInt(e.target.value, 10) || 0)
                                  }))
                                }
                                className="w-16 px-2 py-1 rounded-lg bg-white dark:bg-slate-900 border border-amber-300 dark:border-slate-700 text-center font-bold text-gray-900 dark:text-white"
                              />
                              <button
                                type="button"
                                disabled={publishingPresetId === preset.id}
                                onClick={() => handlePublishExistingCustomPreset(preset)}
                                className="px-3 py-1 rounded-lg bg-amber-500 hover:bg-amber-600 text-white font-bold transition-colors cursor-pointer"
                              >
                                {publishingPresetId === preset.id ? '...' : 'Продать'}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="p-2.5 rounded-2xl bg-gray-50 dark:bg-slate-800/50 border border-gray-200/80 dark:border-slate-700/60 flex items-center justify-between gap-2 text-[11px] text-gray-500 dark:text-slate-400">
                            <div className="flex items-center gap-1.5">
                              <AlertCircle className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                              <span>
                                Для продажи нужна минимум 1 {isTrendBot ? 'сделка' : 'сделка/цикл'} (сейчас: {isTrendBot ? `${preset.tradesCount || 0}` : `${preset.cyclesCompleted || 0}`}).
                              </span>
                            </div>
                          </div>
                        );
                      })()}

                      {/* ATTACHED VERIFIED BACKTEST BUTTON FOR CUSTOM / PURCHASED PRESET */}
                      {preset.verifiedBacktestSummary && (
                        <button
                          type="button"
                          onClick={() => {
                            if (isPurchasedCopy && preset.purchasedFromId) {
                              setInspectBacktestTarget({ marketplaceId: preset.purchasedFromId });
                            } else if (preset.isMarketplace && preset.marketplaceId) {
                              setInspectBacktestTarget({ marketplaceId: preset.marketplaceId });
                            } else if (preset.verifiedBacktestId) {
                              setInspectBacktestTarget({ savedBacktestId: preset.verifiedBacktestId });
                            }
                          }}
                          className="w-full px-3 py-2 rounded-xl border border-indigo-200/80 dark:border-indigo-900/50 bg-indigo-50/60 dark:bg-indigo-950/30 hover:bg-indigo-100/70 dark:hover:bg-indigo-950/50 flex items-center justify-between gap-2 text-xs transition-colors cursor-pointer"
                        >
                          <span className="inline-flex items-center gap-1.5 font-semibold text-indigo-700 dark:text-indigo-300 truncate">
                            <FlaskConical className="w-3.5 h-3.5 shrink-0" />
                            <span className="truncate">
                              Бэктест: {preset.verifiedBacktestSummary.ticker} ({preset.verifiedBacktestSummary.timeframe})
                            </span>
                          </span>
                          <span
                            className={`font-mono font-bold shrink-0 ${
                              preset.verifiedBacktestSummary.netProfitPct >= 0
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-rose-600 dark:text-rose-400'
                            }`}
                          >
                            {preset.verifiedBacktestSummary.netProfitPct >= 0 ? '+' : ''}
                            {preset.verifiedBacktestSummary.netProfitPct.toFixed(1)}% →
                          </span>
                        </button>
                      )}

                      {/* TAGS */}
                      <div className="flex flex-wrap gap-1.5 pt-0.5">
                        {(preset.tags || []).map((t) => (
                          <span
                            key={t}
                            className={`px-2 py-0.5 rounded-md text-[11px] font-medium border ${
                              isFutures
                                ? 'bg-cyan-50 dark:bg-slate-800 text-cyan-800 dark:text-cyan-300 border-cyan-100 dark:border-transparent'
                                : isMultik
                                  ? 'bg-purple-50 dark:bg-slate-800 text-purple-800 dark:text-purple-300 border-purple-100 dark:border-transparent'
                                  : 'bg-emerald-50 dark:bg-slate-800 text-emerald-800 dark:text-emerald-300 border-emerald-100 dark:border-transparent'
                            }`}
                          >
                            #{t}
                          </span>
                        ))}
                      </div>
                    </div>

                    {/* ACTION BUTTON */}
                    <div className="pt-2">
                      <button
                        type="button"
                        onClick={() => onApplyPreset(preset)}
                        className={`w-full py-2.5 px-4 rounded-xl text-white font-semibold text-xs flex items-center justify-center gap-2 shadow-2xs transition-all cursor-pointer ${
                          isFutures
                            ? 'bg-cyan-600 hover:bg-cyan-700 dark:bg-cyan-600 dark:hover:bg-cyan-500'
                            : isMultik
                              ? 'bg-purple-600 hover:bg-purple-700 dark:bg-purple-600 dark:hover:bg-purple-500'
                              : 'bg-emerald-600 hover:bg-emerald-700 dark:bg-emerald-600 dark:hover:bg-emerald-500'
                        }`}
                      >
                        <span>Применить этот шаблон в мастере</span>
                        <ArrowRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
            {paginatedCustomPresets.hasMore && (
              <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-2 border-t border-gray-100 dark:border-slate-800/80">
                <span className="text-xs text-gray-500 dark:text-slate-400 tabular-nums">
                  Показано <strong className="text-gray-800 dark:text-slate-200">{paginatedCustomPresets.shownCount}</strong> из{' '}
                  <strong className="text-gray-800 dark:text-slate-200">{paginatedCustomPresets.totalCount}</strong> шаблонов
                </span>
                <button
                  type="button"
                  onClick={() => setVisibleCustomLimit((prev) => prev + MARKETPLACE_PAGE_SIZE)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-indigo-50 dark:hover:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-gray-200 dark:border-slate-700 text-xs font-bold transition-colors cursor-pointer whitespace-nowrap tabular-nums"
                >
                  <span>Показать ещё {paginatedCustomPresets.nextBatchCount}</span>
                  <ChevronDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                </button>
              </div>
            )}
            </>
          )}
        </div>
      )}

      {/* 2. SECTION: SYSTEM DEFAULT PRESETS */}
      {(activeFilter === 'all' || activeFilter === 'system') && (
        <div className="space-y-4 pt-2">
          <h2 className="text-base font-bold text-gray-900 dark:text-white flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
            <span>Базовые проверенные шаблоны</span>
            <span className="text-xs px-2 py-0.5 rounded-full bg-indigo-100 dark:bg-indigo-950 text-indigo-800 dark:text-indigo-300 font-semibold">
              {filteredSystemPresets.length}
            </span>
          </h2>

          {filteredSystemPresets.length === 0 ? (
            <div className="p-8 bg-white dark:bg-slate-900 border border-dashed border-gray-300 dark:border-slate-800 rounded-2xl text-center space-y-2.5">
              <p className="text-sm font-bold text-gray-900 dark:text-white">
                {searchQuery.trim()
                  ? `Среди базовых шаблонов по запросу «${searchQuery.trim()}» ничего не найдено`
                  : selectedTicker
                    ? 'Базовые шаблоны универсальны и не привязаны к конкретному тикеру'
                    : statusFilter === 'favorites'
                      ? 'В избранном среди базовых шаблонов пока ничего нет'
                      : 'В базовых шаблонах нет стратегий по выбранному фильтру'}
              </p>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                {statusFilter === 'favorites'
                  ? 'Нажмите на сердце в карточке базового шаблона, чтобы сохранить его в «Избранное».'
                  : 'Базовые шаблоны работают в режиме ANTIGEIL (LONG). Сбросьте фильтры или загляните на «Витрину».'}
              </p>
              {activeFiltersCount > 0 && (
                <button
                  type="button"
                  onClick={handleResetAllFilters}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 text-xs font-bold hover:bg-indigo-100 dark:hover:bg-indigo-950 transition-colors cursor-pointer"
                >
                  Сбросить фильтры
                </button>
              )}
            </div>
          ) : viewMode === 'list' ? (
            <div
              data-testid="system-presets-list-container"
              className="bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-slate-800 rounded-2xl overflow-hidden shadow-xs divide-y divide-gray-100 dark:divide-slate-800/70"
            >
              <div className="hidden lg:grid lg:grid-cols-[minmax(230px,2.2fr)_minmax(150px,1.15fr)_minmax(240px,1.9fr)_minmax(140px,auto)] gap-4 px-4 py-2.5 bg-gray-50/80 dark:bg-slate-800/50 text-[11px] font-semibold text-gray-500 dark:text-slate-400">
                <div>Базовый шаблон</div>
                <div>Тип · Режим · Профиль</div>
                <div>Параметры</div>
                <div className="text-right">Действие</div>
              </div>
              {filteredSystemPresets.map((preset) => {
                const isSysFav = isPresetFavorited(favoritesState, 'system', preset.id);
                const sysFavCount = getPresetFavoritesCount(favoritesState, 'system', preset.id, 0);
                return (
                  <SystemPresetListRow
                    key={preset.id}
                    preset={preset}
                    iconNode={getIcon(preset.icon)}
                    isFavorite={isSysFav}
                    favoritesCount={sysFavCount}
                    onToggleFavorite={(target) =>
                      handleToggleFavorite('system', target.id, sysFavCount)
                    }
                    onApply={onApplyPreset}
                  />
                );
              })}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
              {filteredSystemPresets.map((preset) => {
                const directionMeta = getTradeDirectionBadgeMeta(preset.botType, preset.tradeMode);
                const isSysFav = isPresetFavorited(favoritesState, 'system', preset.id);
                const sysFavCount = getPresetFavoritesCount(favoritesState, 'system', preset.id, 0);
                return (
                <div
                  key={preset.id}
                  className="p-5 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-3xl space-y-3.5 shadow-xs hover:shadow-md hover:border-gray-300 dark:hover:border-transparent transition-all flex flex-col justify-between"
                >
                  <div className="space-y-3">
                    
                    {/* TOP ROW: ICON + TITLE + FAVORITE */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-10 h-10 rounded-2xl bg-indigo-50 dark:bg-indigo-950/70 border border-indigo-100 dark:border-transparent flex items-center justify-center shrink-0">
                          {getIcon(preset.icon)}
                        </div>
                        <div className="min-w-0">
                          <h3 className="font-bold text-base text-gray-900 dark:text-white truncate">{preset.name}</h3>
                          <span className="text-xs text-gray-500 dark:text-slate-400 line-clamp-2">{preset.description}</span>
                        </div>
                      </div>

                      <button
                        type="button"
                        data-testid={`favorite-system-${preset.id}`}
                        onClick={() => handleToggleFavorite('system', preset.id, sysFavCount)}
                        aria-pressed={isSysFav}
                        aria-label={
                          isSysFav
                            ? `Убрать «${preset.name}» из избранного`
                            : `Добавить «${preset.name}» в избранное`
                        }
                        title={
                          isSysFav
                            ? `Убрать из избранного (в избранном у ${sysFavCount})`
                            : `Добавить в избранное (в избранном у ${sysFavCount})`
                        }
                        className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-semibold tabular-nums transition-colors cursor-pointer shrink-0 ${
                          isSysFav
                            ? 'bg-rose-50 dark:bg-rose-950/50 text-rose-600 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-950/80'
                            : 'text-gray-400 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50/70 dark:hover:bg-rose-950/35'
                        }`}
                      >
                        <Heart
                          className={`w-4 h-4 ${isSysFav ? 'fill-rose-500 text-rose-500' : ''}`}
                          aria-hidden="true"
                        />
                        <span>{sysFavCount}</span>
                      </button>
                    </div>

                    {/* BADGES ROW */}
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-blue-500/15 text-blue-700 dark:text-blue-300 border border-blue-500/30">
                        ANTIGEIL
                      </span>
                      <span
                        title={directionMeta.tooltip}
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider ${directionMeta.pillClassName}`}
                      >
                        {directionMeta.label}
                      </span>
                      <span className="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-indigo-50 dark:bg-indigo-950/80 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-transparent">
                        {preset.badge}
                      </span>
                    </div>

                    {/* EXPLANATION */}
                    <p className="text-xs text-gray-600 dark:text-slate-300 bg-gray-50 dark:bg-slate-800/60 p-3 rounded-2xl border border-gray-200/80 dark:border-transparent leading-relaxed">
                      {preset.explanation}
                    </p>

                    {/* PARAMETER CHIPS: 2x2 GRID */}
                    <div className="grid grid-cols-2 gap-2 text-xs font-mono">
                      <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                        <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Шаг падения (P):</span>
                        <span className="text-rose-600 dark:text-rose-400 font-bold text-sm">-{preset.P}%</span>
                      </div>

                      <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                        <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Тейк-профит (Z):</span>
                        <span className="text-emerald-600 dark:text-emerald-400 font-bold text-sm">+{preset.Z}%</span>
                      </div>

                      <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                        <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Множитель (C):</span>
                        <span className="text-amber-600 dark:text-amber-400 font-bold text-sm">{preset.C}x</span>
                      </div>

                      <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                        <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Тип заявок:</span>
                        <span className="text-gray-900 dark:text-white font-bold text-sm uppercase">{preset.orderType}</span>
                      </div>
                    </div>

                    {/* TAGS */}
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {preset.tags.map((t) => (
                        <span
                          key={t}
                          className="px-2 py-0.5 rounded-md bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-300 text-[11px] font-medium"
                        >
                          #{t}
                        </span>
                      ))}
                    </div>
                  </div>

                  {/* ACTION BUTTON */}
                  <div className="pt-2">
                    <button
                      type="button"
                      onClick={() => onApplyPreset(preset)}
                      className="w-full py-2.5 px-4 rounded-xl bg-white dark:bg-slate-800 hover:bg-indigo-50 dark:hover:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300 font-semibold text-xs flex items-center justify-center gap-2 border border-gray-200 dark:border-transparent shadow-2xs hover:border-indigo-300 dark:hover:border-transparent transition-all cursor-pointer"
                    >
                      <span>Применить этот шаблон в мастере</span>
                      <ArrowRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* MARKETPLACE CARD DESCRIPTION / NOTES MODAL */}
      {selectedDetailsItem && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 dark:bg-slate-950/75 backdrop-blur-xs animate-in fade-in duration-150"
          onClick={() => setSelectedDetailsItem(null)}
        >
          <div
            className="bg-white dark:bg-[#0B1120] border border-gray-200 dark:border-[#1E2D4A] rounded-3xl shadow-2xl max-w-lg w-full p-6 space-y-5 text-gray-900 dark:text-white"
            onClick={(e) => e.stopPropagation()}
          >
            {/* MODAL HEADER */}
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3.5 min-w-0">
                <div className="w-11 h-11 rounded-2xl bg-amber-50 dark:bg-[#131836] border border-amber-200/80 dark:border-[#232B59] flex items-center justify-center shrink-0 overflow-hidden">
                  {getIcon(selectedDetailsItem.icon, false, selectedDetailsItem)}
                </div>
                <div className="min-w-0">
                  <h3 className="text-lg font-bold text-gray-900 dark:text-white truncate">
                    {selectedDetailsItem.name}
                  </h3>
                  <div className="flex items-center gap-2 text-xs text-gray-500 dark:text-slate-400 mt-0.5 flex-wrap">
                    <button
                      type="button"
                      onClick={() => handleOpenAuthorShowcase(selectedDetailsItem.authorId)}
                      title={`Показать все настройки автора ${selectedDetailsItem.authorName}`}
                      className="inline-flex items-center gap-1 text-left hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors cursor-pointer"
                    >
                      <span>Автор:</span>
                      <strong className="text-gray-700 dark:text-slate-200 hover:text-indigo-600 dark:hover:text-indigo-400 underline decoration-dotted underline-offset-2">
                        {selectedDetailsItem.authorName}
                      </strong>
                    </button>
                    <span>•</span>
                    <button
                      type="button"
                      onClick={() => handleSelectTickerFilter(selectedDetailsItem.ticker, false)}
                      title={`Показать все настройки по тикеру ${selectedDetailsItem.ticker}`}
                      className="font-mono font-bold text-indigo-600 dark:text-indigo-400 hover:underline decoration-dotted underline-offset-2 cursor-pointer"
                    >
                      {selectedDetailsItem.ticker}
                    </button>
                    {(() => {
                      const detailsDir = getTradeDirectionBadgeMeta(
                        selectedDetailsItem.botType,
                        selectedDetailsItem.tradeMode
                      );
                      return (
                        <span
                          title={detailsDir.tooltip}
                          className={`px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider ${detailsDir.cardClassName}`}
                        >
                          {detailsDir.label}
                        </span>
                      );
                    })()}
                    {selectedDetailsItem.badge && (
                      <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300">
                        {selectedDetailsItem.badge}
                      </span>
                    )}
                    {(() => {
                      const detailsStatus = getSourceBotStatusMeta(selectedDetailsItem.sourceBotStatus);
                      if (detailsStatus.status === 'unknown') return null;
                      return (
                        <span
                          title={detailsStatus.tooltip}
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold whitespace-nowrap ${detailsStatus.badgeClassName}`}
                        >
                          {detailsStatus.status === 'running' ? (
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" aria-hidden="true" />
                          ) : detailsStatus.status === 'stopped' ? (
                            <PauseCircle className="w-3 h-3 shrink-0" aria-hidden="true" />
                          ) : (
                            <Archive className="w-3 h-3 shrink-0" aria-hidden="true" />
                          )}
                          <span>{detailsStatus.label}</span>
                        </span>
                      );
                    })()}
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setSelectedDetailsItem(null)}
                aria-label="Закрыть окно описания"
                className="p-1.5 rounded-xl text-gray-400 hover:text-gray-600 dark:hover:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* AUTHOR NOTES / SETUP DESCRIPTION */}
            <div className="space-y-2">
              <div className="text-xs font-bold uppercase tracking-wider text-gray-400 dark:text-slate-400 flex items-center gap-1.5">
                <FileText className="w-3.5 h-3.5 text-indigo-500" />
                <span>Заметки / Описание сетапа</span>
              </div>
              <div className="p-4 rounded-2xl bg-gray-50 dark:bg-[#0F172A] border border-gray-200/80 dark:border-[#1E293B] text-sm text-gray-800 dark:text-slate-200 leading-relaxed whitespace-pre-wrap max-h-60 overflow-y-auto">
                {selectedDetailsItem.description && selectedDetailsItem.description.trim().length > 0 ? (
                  selectedDetailsItem.description
                ) : (
                  <span className="text-gray-400 dark:text-slate-500 italic text-xs">
                    Автор не оставил дополнительных заметок к этому сетапу.
                  </span>
                )}
              </div>
            </div>

            {/* BRIEF METRICS */}
            <div className="grid grid-cols-3 gap-2.5 text-center text-xs">
              <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-[#0F172A] border border-gray-200/70 dark:border-[#1E293B]">
                <span className="text-[10px] text-gray-400 dark:text-slate-400 uppercase block">PNL%</span>
                <span
                  className={`font-extrabold text-sm tabular-nums ${
                    Number(selectedDetailsItem.pnlPct || 0) < 0
                      ? 'text-rose-600 dark:text-[#F43F5E]'
                      : 'text-emerald-600 dark:text-[#16C784]'
                  }`}
                >
                  {selectedDetailsItem.pnlPct >= 0 ? '+' : ''}{Number(selectedDetailsItem.pnlPct || 0).toFixed(2)}%
                </span>
              </div>
              <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-[#0F172A] border border-gray-200/70 dark:border-[#1E293B]">
                <span className="text-[10px] text-gray-400 dark:text-slate-400 uppercase block">
                  {(selectedDetailsItem.botType === 'multik' || selectedDetailsItem.botType === 'futures') ? 'Сделок' : 'Циклов'}
                </span>
                <span className="font-bold text-sm text-gray-900 dark:text-white tabular-nums">
                  {(selectedDetailsItem.botType === 'multik' || selectedDetailsItem.botType === 'futures') ? selectedDetailsItem.tradesCount : selectedDetailsItem.cyclesCompleted}
                </span>
              </div>
              <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-[#0F172A] border border-gray-200/70 dark:border-[#1E293B]">
                <span className="text-[10px] text-gray-400 dark:text-slate-400 uppercase block">Копирований</span>
                <span className="font-bold text-sm text-gray-900 dark:text-white tabular-nums">
                  {selectedDetailsItem.purchasesCount}
                </span>
              </div>
            </div>

            {(() => {
              const detailsActivity = formatLastActivityRu(
                selectedDetailsItem.lastTradeAt || selectedDetailsItem.lastActivityAt
              );
              const detailsStatus = getSourceBotStatusMeta(selectedDetailsItem.sourceBotStatus);
              if (!detailsActivity && detailsStatus.status === 'unknown') return null;
              return (
                <div className="px-3.5 py-2.5 rounded-xl bg-gray-50 dark:bg-[#0F172A] border border-gray-200/70 dark:border-[#1E293B] flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 text-gray-500 dark:text-slate-400">
                    <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      {selectedDetailsItem.lastTradeAt ? 'Последняя сделка:' : 'Последняя активность:'}
                    </span>
                  </span>
                  <span
                    className="font-semibold text-gray-800 dark:text-slate-200 tabular-nums"
                    title={detailsStatus.tooltip}
                  >
                    {detailsActivity ? `${detailsActivity.label} (${detailsActivity.fullDate})` : detailsStatus.label}
                  </span>
                </div>
              );
            })()}

            {/* ATTACHED VERIFIED BACKTEST SECTION IN DETAILS MODAL */}
            {selectedDetailsItem.verifiedBacktest && (
              <div className="p-3.5 rounded-2xl border border-indigo-200/80 dark:border-indigo-900/60 bg-indigo-50/50 dark:bg-indigo-950/30 space-y-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-bold text-indigo-800 dark:text-indigo-200">
                    <FlaskConical className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                    <span>Прикреплённый бэктест</span>
                  </div>
                  <span className="font-mono text-[11px] text-gray-500 dark:text-slate-400">
                    {selectedDetailsItem.verifiedBacktest.startDate} — {selectedDetailsItem.verifiedBacktest.endDate}
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-2 font-mono text-center">
                  <div className="p-2 rounded-xl bg-white dark:bg-slate-900 border border-indigo-100 dark:border-slate-800">
                    <span className="block text-[10px] font-sans text-gray-400">Доходность</span>
                    <span
                      className={`font-bold ${
                        selectedDetailsItem.verifiedBacktest.netProfitPct >= 0
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-rose-600 dark:text-rose-400'
                      }`}
                    >
                      {selectedDetailsItem.verifiedBacktest.netProfitPct >= 0 ? '+' : ''}
                      {selectedDetailsItem.verifiedBacktest.netProfitPct.toFixed(2)}%
                    </span>
                  </div>
                  <div className="p-2 rounded-xl bg-white dark:bg-slate-900 border border-indigo-100 dark:border-slate-800">
                    <span className="block text-[10px] font-sans text-gray-400">Просадка</span>
                    <span className="font-bold text-rose-600 dark:text-rose-400">
                      -{selectedDetailsItem.verifiedBacktest.maxDrawdownPct.toFixed(2)}%
                    </span>
                  </div>
                  <div className="p-2 rounded-xl bg-white dark:bg-slate-900 border border-indigo-100 dark:border-slate-800">
                    <span className="block text-[10px] font-sans text-gray-400">WinRate</span>
                    <span className="font-bold text-gray-900 dark:text-white">
                      {selectedDetailsItem.verifiedBacktest.winRatePct.toFixed(1)}%
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const mktId = selectedDetailsItem.id;
                    setSelectedDetailsItem(null);
                    setInspectBacktestTarget({ marketplaceId: mktId });
                  }}
                  className="w-full py-2 px-3 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-xs flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                >
                  <FlaskConical className="w-3.5 h-3.5" />
                  <span>Открыть графики и журнал сделок бэктеста</span>
                </button>
              </div>
            )}

            {/* ALL SETUPS BY THIS AUTHOR CTA */}
            {(!activeAuthorId || activeAuthorId !== selectedDetailsItem.authorId) && (
              <button
                type="button"
                onClick={() => handleOpenAuthorShowcase(selectedDetailsItem.authorId)}
                className="w-full py-2.5 px-3.5 rounded-2xl bg-gray-50 hover:bg-indigo-50/80 dark:bg-[#0F172A] dark:hover:bg-indigo-950/40 border border-gray-200/80 dark:border-[#1E293B] hover:border-indigo-200 dark:hover:border-indigo-800/70 flex items-center justify-between gap-2 text-xs font-semibold text-gray-700 dark:text-slate-200 hover:text-indigo-700 dark:hover:text-indigo-300 transition-colors cursor-pointer"
              >
                <span className="inline-flex items-center gap-2 truncate">
                  <UserRound className="w-4 h-4 text-indigo-500 shrink-0" />
                  <span className="truncate">
                    Все настройки автора {selectedDetailsItem.authorName}
                  </span>
                </span>
                <span className="inline-flex items-center gap-1 shrink-0 font-bold text-indigo-600 dark:text-indigo-400">
                  <span>{authorPresetCounts[selectedDetailsItem.authorId] || 1}</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </span>
              </button>
            )}

            {/* FOOTER ACTIONS */}
            <div className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 pt-1">
              {(() => {
                const detailsIsFav = isPresetFavorited(
                  favoritesState,
                  'marketplace',
                  selectedDetailsItem.id
                );
                const detailsFavCount = getPresetFavoritesCount(
                  favoritesState,
                  'marketplace',
                  selectedDetailsItem.id,
                  selectedDetailsItem.favoritesCount ?? 0
                );
                return (
                  <button
                    type="button"
                    data-testid="details-modal-favorite-btn"
                    onClick={() =>
                      handleToggleFavorite('marketplace', selectedDetailsItem.id, detailsFavCount)
                    }
                    aria-pressed={detailsIsFav}
                    aria-label={
                      detailsIsFav
                        ? `Убрать «${selectedDetailsItem.name}» из избранного`
                        : `Добавить «${selectedDetailsItem.name}» в избранное`
                    }
                    className={`inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl text-xs font-semibold tabular-nums whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                      detailsIsFav
                        ? 'bg-rose-50 dark:bg-rose-950/50 text-rose-600 dark:text-rose-400 border border-rose-200/80 dark:border-rose-900/60 hover:bg-rose-100 dark:hover:bg-rose-950/80'
                        : 'bg-gray-100 hover:bg-rose-50 dark:bg-slate-800 dark:hover:bg-rose-950/40 text-gray-700 dark:text-slate-300 hover:text-rose-600 dark:hover:text-rose-400 border border-transparent'
                    }`}
                  >
                    <Heart
                      className={`w-3.5 h-3.5 shrink-0 ${
                        detailsIsFav ? 'fill-rose-500 text-rose-500' : ''
                      }`}
                      aria-hidden="true"
                    />
                    <span>{detailsIsFav ? 'В избранном' : 'В избранное'}</span>
                    <span className="font-mono opacity-80">({detailsFavCount})</span>
                  </button>
                );
              })()}

              <div className="flex items-center gap-2 ml-auto">
                <button
                  type="button"
                  onClick={() => setSelectedDetailsItem(null)}
                  className="px-4 py-2.5 rounded-xl bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-300 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer"
                >
                  Закрыть
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const target = selectedDetailsItem;
                    setSelectedDetailsItem(null);
                    handleCardCopyOrBuy(target);
                  }}
                  className="px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs whitespace-nowrap shrink-0 transition-all cursor-pointer shadow-sm inline-flex items-center justify-center gap-1.5"
                >
                  {selectedDetailsItem.isPurchased || selectedDetailsItem.isAuthor ? (
                    <span>Скопировать сетап</span>
                  ) : selectedDetailsItem.priceBonus > 0 ? (
                    <>
                      <span>Скопировать за</span>
                      <span className="inline-flex items-center gap-0.5 font-extrabold text-amber-300">
                        <Sparkles className="w-3.5 h-3.5" />
                        {selectedDetailsItem.priceBonus}
                      </span>
                    </>
                  ) : (
                    <span>Скопировать (Бесплатно)</span>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* EDIT CUSTOM PRESET MODAL */}
      {editingPreset && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 dark:bg-slate-950/75 backdrop-blur-xs animate-in fade-in duration-150"
          onClick={() => !isSavingEdit && setEditingPreset(null)}
        >
          <div
            className="bg-white dark:bg-[#0B1120] border border-gray-200 dark:border-[#1E2D4A] rounded-3xl shadow-2xl max-w-md w-full p-6 space-y-4 text-gray-900 dark:text-white"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-950/70 border border-indigo-100 dark:border-indigo-900/50 flex items-center justify-center text-indigo-600 dark:text-indigo-400 shrink-0">
                  <Pencil className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-gray-900 dark:text-white">
                    Редактировать шаблон
                  </h3>
                  <p className="text-xs text-gray-500 dark:text-slate-400">
                    {editingPreset.ticker} • {editingPreset.botType === 'futures' ? 'FUTURES FORTS' : editingPreset.botType === 'multik' ? 'MULTIK PRO' : 'ANTIGEIL'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setEditingPreset(null)}
                className="p-1.5 rounded-xl text-gray-400 hover:text-gray-600 dark:hover:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveEditedCustomPreset} className="space-y-4 text-xs">
              <div className="space-y-1.5">
                <label className="font-semibold text-gray-700 dark:text-slate-300 block">
                  Название шаблона (на карточке) *
                </label>
                <input
                  type="text"
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  required
                  placeholder="Например: Быстрый Скальпер"
                  className="w-full px-3.5 py-2.5 bg-gray-50 dark:bg-slate-800/90 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white font-medium focus:ring-2 focus:ring-indigo-500 outline-hidden"
                />
              </div>

              <div className="space-y-1.5">
                <label className="font-semibold text-gray-700 dark:text-slate-300 block">
                  Бейдж / Метка категории
                </label>
                <div className="flex flex-wrap gap-1.5">
                  {['Мой сетап', 'Проверенный', 'Консервативный', 'Для волатильности', 'Скальпинг', 'Сбалансированный'].map((bp) => (
                    <button
                      key={bp}
                      type="button"
                      onClick={() => setEditBadge(bp)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer ${
                        editBadge === bp
                          ? 'bg-indigo-600 text-white shadow-2xs'
                          : 'bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 hover:bg-gray-200 dark:hover:bg-slate-700'
                      }`}
                    >
                      {bp}
                    </button>
                  ))}
                </div>
              </div>

              {editingPreset.isMarketplace && (!editingPreset.authorId || editingPreset.authorId === currentUser?.id) && (
                <div className="p-3 rounded-2xl bg-amber-50/70 dark:bg-amber-950/25 border border-amber-200/80 dark:border-amber-900/50 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-amber-900 dark:text-amber-200 flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-amber-500" />
                      <span>Цена в Маркетплейсе (бонусы):</span>
                    </span>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        min={0}
                        max={2000}
                        value={editPriceBonus}
                        onChange={(e) => setEditPriceBonus(Math.max(0, parseInt(e.target.value, 10) || 0))}
                        className="w-20 px-2.5 py-1 bg-white dark:bg-slate-900 border border-amber-300 dark:border-slate-700 rounded-xl text-center font-bold text-gray-900 dark:text-white outline-hidden"
                      />
                    </div>
                  </div>
                  <p className="text-[11px] text-amber-800/90 dark:text-amber-300/80">
                    Этот шаблон опубликован на витрине — новое название и описание сразу обновятся в Маркетплейсе с сохранением всех покупок.
                  </p>
                </div>
              )}

              <div className="space-y-1.5">
                <label className="font-semibold text-gray-700 dark:text-slate-300 block">
                  Заметки / Описание сетапа
                </label>
                <textarea
                  rows={4}
                  value={editDescription}
                  onChange={(e) => setEditDescription(e.target.value)}
                  placeholder="Кратко опишите, в каких рыночных условиях или на каких бумагах лучше всего работает данный шаблон..."
                  className="w-full px-3.5 py-2.5 bg-gray-50 dark:bg-slate-800/90 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white placeholder-gray-400 focus:ring-2 focus:ring-indigo-500 outline-hidden resize-none leading-relaxed"
                />
              </div>

              {(!editingPreset.authorId || editingPreset.authorId === currentUser?.id) &&
                !editingPreset.purchasedFromId &&
                editSavedBacktests.length > 0 && (
                  <div className="space-y-1.5">
                    <label className="font-semibold text-gray-700 dark:text-slate-300 flex items-center gap-1.5">
                      <FlaskConical className="w-3.5 h-3.5 text-indigo-500" />
                      <span>Прикреплённый бэктест</span>
                    </label>
                    <select
                      value={editVerifiedBacktestId}
                      onChange={(e) => setEditVerifiedBacktestId(e.target.value)}
                      className="w-full px-3 py-2 bg-gray-50 dark:bg-slate-800/90 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white text-xs font-medium focus:ring-2 focus:ring-indigo-500 outline-hidden"
                    >
                      <option value="">Не прикреплять бэктест</option>
                      {editSavedBacktests.map((bt) => {
                        const pnl = Number(bt.summary?.net_profit_pct ?? 0);
                        return (
                          <option key={bt.id} value={bt.id}>
                            [{bt.ticker} · {bt.timeframe}] {bt.title} ({pnl >= 0 ? '+' : ''}{pnl.toFixed(2)}%)
                          </option>
                        );
                      })}
                    </select>
                  </div>
                )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-gray-100 dark:border-slate-800">
                <button
                  type="button"
                  disabled={isSavingEdit}
                  onClick={() => setEditingPreset(null)}
                  className="px-4 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-300 font-semibold transition-colors cursor-pointer"
                >
                  Отмена
                </button>
                <button
                  type="submit"
                  disabled={isSavingEdit}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold shadow-sm transition-all cursor-pointer disabled:opacity-50"
                >
                  <Check className="w-4 h-4" />
                  <span>{isSavingEdit ? 'Сохранение...' : 'Сохранить изменения'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* PURCHASE CONFIRMATION MODAL */}
      {confirmBuyItem && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 dark:bg-slate-950/75 backdrop-blur-xs animate-in fade-in duration-150"
          onClick={() => setConfirmBuyItem(null)}
        >
          <div
            className="bg-white dark:bg-[#0B1120] border border-gray-200 dark:border-[#1E2D4A] rounded-3xl shadow-2xl max-w-md w-full p-6 space-y-5 text-gray-900 dark:text-white"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-3.5">
              <div className="w-12 h-12 rounded-2xl bg-amber-50 dark:bg-amber-500/15 border border-amber-200 dark:border-amber-500/30 flex items-center justify-center shrink-0">
                <Sparkles className="w-6 h-6 text-amber-500 dark:text-amber-400" />
              </div>
              <div>
                <h3 className="text-lg font-bold text-gray-900 dark:text-white">Разблокировать настройки</h3>
                <p className="text-xs text-gray-500 dark:text-slate-400">
                  Покупка сетапа «{confirmBuyItem.name}» ({confirmBuyItem.ticker}) за бонусы
                </p>
              </div>
            </div>

            <div className="p-4 rounded-2xl bg-gray-50 dark:bg-[#0F172A] border border-gray-200/80 dark:border-[#1E293B] space-y-2.5 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-gray-500 dark:text-slate-400">Тип стратегии:</span>
                <span className={`font-bold uppercase ${
                  confirmBuyItem.botType === 'futures'
                    ? 'text-cyan-600 dark:text-cyan-400'
                    : confirmBuyItem.botType === 'multik'
                      ? 'text-purple-600 dark:text-purple-400'
                      : 'text-blue-600 dark:text-blue-400'
                }`}>
                  {confirmBuyItem.botType === 'futures' ? 'FUTURES (FORTS)' : confirmBuyItem.botType === 'multik' ? 'MULTIK PRO' : 'ANTIGEIL'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-gray-500 dark:text-slate-400">Результативность (PNL%):</span>
                <span
                  className={`font-bold ${
                    Number(confirmBuyItem.pnlPct || 0) < 0
                      ? 'text-rose-600 dark:text-[#F43F5E]'
                      : 'text-emerald-600 dark:text-[#16C784]'
                  }`}
                >
                  {confirmBuyItem.pnlPct >= 0 ? '+' : ''}{confirmBuyItem.pnlPct.toFixed(2)}%
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-gray-500 dark:text-slate-400">Автор сетапа:</span>
                <span className="font-semibold text-gray-900 dark:text-slate-200">{confirmBuyItem.authorName}</span>
              </div>
              <div className="border-t border-gray-200 dark:border-slate-800 pt-2.5 flex items-center justify-between">
                <span className="text-gray-700 dark:text-slate-300 font-semibold">Стоимость копирования:</span>
                <span className="text-sm font-extrabold text-amber-600 dark:text-amber-400">
                  {confirmBuyItem.priceBonus} бонусов
                </span>
              </div>
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-gray-500 dark:text-slate-400">Ваш текущий баланс:</span>
                <span className="font-bold text-gray-900 dark:text-slate-200 inline-flex items-center gap-1">
                  <Sparkles className="w-3 h-3 text-amber-500" />
                  {currentUser?.bonusBalance ?? 0}
                </span>
              </div>
            </div>

            <p className="text-[11px] text-gray-500 dark:text-slate-400 leading-relaxed">
              После подтверждения все скрытые параметры ({(confirmBuyItem.botType === 'multik' || confirmBuyItem.botType === 'futures') ? 'индикаторы MA/MACD/RSI, периоды, таймфрейм, параметры риска и защитный стоп' : 'шаг падения P, тейк-профит Z, коэффициент C и тип заявок'}) навсегда появятся в разделе «Мои и купленные» и сразу откроются в Мастере.
            </p>

            {(currentUser?.bonusBalance ?? 0) < confirmBuyItem.priceBonus && (
              <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 text-xs text-amber-800 dark:text-amber-300">
                Не хватает{' '}
                <strong>{Math.ceil(confirmBuyItem.priceBonus - (currentUser?.bonusBalance ?? 0))} баллов</strong>.
                Пополните бонусный кошелек через Робокассу (1 балл = 1 ₽), чтобы разблокировать этот сетап.
              </div>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => setConfirmBuyItem(null)}
                className="px-4 py-2.5 rounded-xl bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-300 text-xs font-semibold transition-colors cursor-pointer"
              >
                Отмена
              </button>
              {(currentUser?.bonusBalance ?? 0) < confirmBuyItem.priceBonus && onOpenBonusWallet ? (
                <button
                  type="button"
                  onClick={() => {
                    setConfirmBuyItem(null);
                    onOpenBonusWallet();
                  }}
                  className="px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-600 text-slate-950 font-extrabold text-xs transition-all cursor-pointer shadow-md"
                >
                  Пополнить баланс через Робокассу
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => executeBuyMarketplacePreset(confirmBuyItem)}
                  className="px-5 py-2.5 rounded-xl bg-[#16C784] hover:bg-[#13b174] text-slate-950 font-extrabold text-xs transition-all cursor-pointer shadow-md"
                >
                  Купить за {confirmBuyItem.priceBonus} и скопировать
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* INSPECT ATTACHED BACKTEST MODAL */}
      <SharedBacktestModal
        marketplaceId={inspectBacktestTarget?.marketplaceId || null}
        savedBacktestId={inspectBacktestTarget?.savedBacktestId || null}
        onClose={() => setInspectBacktestTarget(null)}
        isAuthenticated={Boolean(currentUser)}
      />

    </div>
  );
};
