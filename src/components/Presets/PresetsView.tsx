import React, { useState, useEffect, useMemo } from 'react';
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
  TrendingUp,
  Users
} from 'lucide-react';
import { DEFAULT_PRESETS } from '../../services/botStorage';
import { PresetConfig, PublicMarketplacePreset } from '../../types/bot';
import { User } from '../../types/auth';
import { botApiService } from '../../services/botApiService';
import { MarketplacePresetCard } from './MarketplacePresetCard';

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
  marketplaceRefreshKey = 0
}) => {
  const [activeFilter, setActiveFilter] = useState<'marketplace' | 'custom' | 'system' | 'all'>('marketplace');
  const [botTypeFilter, setBotTypeFilter] = useState<'all' | 'multik' | 'antigeil'>('all');
  const [sortBy, setSortBy] = useState<'popular' | 'pnl'>('popular');
  const [marketplacePresets, setMarketplacePresets] = useState<PublicMarketplacePreset[]>([]);
  const [isLoadingMarketplace, setIsLoadingMarketplace] = useState<boolean>(true);
  const [buyingId, setBuyingId] = useState<string | null>(null);
  const [publishingPresetId, setPublishingPresetId] = useState<string | null>(null);
  const [publishPriceMap, setPublishPriceMap] = useState<Record<string, number>>({});
  const [statusBanner, setStatusBanner] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [confirmBuyItem, setConfirmBuyItem] = useState<PublicMarketplacePreset | null>(null);

  const loadMarketplace = async () => {
    setIsLoadingMarketplace(true);
    let items = await botApiService.getMarketplacePresets(currentUser?.id);

    // Reconcile any local customPresets that have isMarketplace: true (e.g. "Робот DCA (Русагро)")
    // but aren't yet on the server showcase
    if (currentUser?.id && customPresets.length > 0) {
      const missingOnServer = customPresets.filter(
        (cp) =>
          cp.isMarketplace &&
          !cp.purchasedFromId &&
          !items.some(
            (m) =>
              m.id === cp.marketplaceId ||
              (m.authorId === currentUser.id && m.name === cp.name && m.ticker === cp.ticker)
          )
      );

      if (missingOnServer.length > 0) {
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
          }
        }
      }
    }

    setMarketplacePresets(items);
    setIsLoadingMarketplace(false);
  };

  useEffect(() => {
    loadMarketplace();
  }, [currentUser?.id, customPresets.length, marketplaceRefreshKey]);

  const filteredMarketplace = useMemo(() => {
    const list = marketplacePresets.filter((item) => {
      if (botTypeFilter === 'all') return true;
      return item.botType === botTypeFilter;
    });

    return list.sort((a, b) => {
      if (sortBy === 'pnl') {
        return (b.pnlPct || 0) - (a.pnlPct || 0);
      }
      return (b.purchasesCount || 0) - (a.purchasesCount || 0);
    });
  }, [marketplacePresets, botTypeFilter, sortBy]);

  const getIcon = (iconName: string, isCustom?: boolean) => {
    switch (iconName) {
      case 'ShieldCheck':
        return <ShieldCheck className="w-6 h-6 text-indigo-600 dark:text-indigo-400" />;
      case 'Scale':
        return <Scale className="w-6 h-6 text-blue-600 dark:text-blue-400" />;
      case 'Zap':
        return <Zap className="w-6 h-6 text-amber-600 dark:text-amber-400" />;
      case 'Target':
        return <Target className="w-6 h-6 text-purple-600 dark:text-purple-400" />;
      default:
        return isCustom ? (
          <Bookmark className="w-6 h-6 text-emerald-600 dark:text-emerald-400" />
        ) : (
          <Sliders className="w-6 h-6 text-gray-600 dark:text-slate-400" />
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
        message: `Шаблон «${preset.name}» опубликован в Маркетплейсе за ${price > 0 ? `${price} б.` : 'бесплатно'}!`
      });
      setActiveFilter('marketplace');
    } else {
      setStatusBanner({
        type: 'error',
        message: res.error || 'Не удалось опубликовать шаблон'
      });
    }
  };

  const hasCustom = customPresets.length > 0;

  return (
    <div className="max-w-7xl mx-auto py-6 px-4 sm:px-6 lg:px-8 space-y-6">
      
      {/* HEADER WITH ACTION BUTTON & BONUS BALANCE */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2.5">
            <Store className="w-6 h-6 text-indigo-600 dark:text-indigo-400" />
            <span>Маркетплейс и шаблоны стратегий</span>
          </h1>
          <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
            Покупайте проверенные настройки топ-участников за бонусы или выставляйте свои сетапы на продажу
          </p>
        </div>

        <div className="flex items-center gap-2.5 flex-wrap">
          {currentUser && (
            <button
              type="button"
              onClick={onOpenBonusWallet}
              className="inline-flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800/60 text-amber-800 dark:text-amber-300 font-bold text-xs hover:bg-amber-100 dark:hover:bg-amber-900/50 transition-colors cursor-pointer"
              title="Открыть бонусный кошелек"
            >
              <Sparkles className="w-4 h-4 text-amber-500" />
              <span>Баланс: {currentUser.bonusBalance ?? 0} б.</span>
            </button>
          )}

          {onOpenCreatePreset && availableBotsCount > 0 && (
            <button
              type="button"
              onClick={onOpenCreatePreset}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-xs shadow-sm transition-all cursor-pointer whitespace-nowrap"
            >
              <BookmarkPlus className="w-4 h-4" />
              <span>Продать / Сохранить шаблон из робота</span>
            </button>
          )}
        </div>
      </div>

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

      {/* MAIN TABS BAR */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-gray-200 dark:border-slate-800 pb-3">
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => setActiveFilter('marketplace')}
            className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-bold transition-colors cursor-pointer ${
              activeFilter === 'marketplace'
                ? 'bg-indigo-600 text-white shadow-2xs'
                : 'bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300 hover:text-gray-900 dark:hover:text-white'
            }`}
          >
            <Store className="w-3.5 h-3.5" />
            <span>Маркетплейс ({marketplacePresets.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveFilter('custom')}
            className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-bold transition-colors cursor-pointer ${
              activeFilter === 'custom'
                ? 'bg-emerald-600 text-white shadow-2xs'
                : 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100'
            }`}
          >
            <Bookmark className="w-3.5 h-3.5" />
            <span>Мои и купленные ({customPresets.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveFilter('system')}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition-colors cursor-pointer ${
              activeFilter === 'system'
                ? 'bg-indigo-600 text-white shadow-2xs'
                : 'bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
            }`}
          >
            Базовые ({DEFAULT_PRESETS.length})
          </button>

          <button
            type="button"
            onClick={() => setActiveFilter('all')}
            className={`px-3.5 py-2 rounded-xl text-xs font-semibold transition-colors cursor-pointer ${
              activeFilter === 'all'
                ? 'bg-slate-700 text-white shadow-2xs'
                : 'bg-gray-100 dark:bg-slate-800/60 text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
            }`}
          >
            Все сразу
          </button>
        </div>

        {/* SUB-FILTERS FOR MARKETPLACE */}
        {(activeFilter === 'marketplace' || activeFilter === 'all') && (
          <div className="flex items-center gap-2 flex-wrap">
            <div className="inline-flex items-center bg-gray-100 dark:bg-slate-800/90 p-1 rounded-xl text-[11px] font-bold">
              <button
                type="button"
                onClick={() => setBotTypeFilter('all')}
                className={`px-2.5 py-1 rounded-lg transition-colors cursor-pointer ${
                  botTypeFilter === 'all'
                    ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white shadow-2xs'
                    : 'text-gray-500 dark:text-slate-400'
                }`}
              >
                Все
              </button>
              <button
                type="button"
                onClick={() => setBotTypeFilter('multik')}
                className={`px-2.5 py-1 rounded-lg transition-colors cursor-pointer ${
                  botTypeFilter === 'multik'
                    ? 'bg-purple-600 text-white shadow-2xs'
                    : 'text-purple-600 dark:text-purple-400'
                }`}
              >
                MULTIK
              </button>
              <button
                type="button"
                onClick={() => setBotTypeFilter('antigeil')}
                className={`px-2.5 py-1 rounded-lg transition-colors cursor-pointer ${
                  botTypeFilter === 'antigeil'
                    ? 'bg-blue-600 text-white shadow-2xs'
                    : 'text-blue-600 dark:text-blue-400'
                }`}
              >
                ANTIGEIL
              </button>
            </div>

            <div className="inline-flex items-center bg-gray-100 dark:bg-slate-800/90 p-1 rounded-xl text-[11px] font-bold">
              <button
                type="button"
                onClick={() => setSortBy('popular')}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg transition-colors cursor-pointer ${
                  sortBy === 'popular'
                    ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white shadow-2xs'
                    : 'text-gray-500 dark:text-slate-400'
                }`}
              >
                <Users className="w-3 h-3" />
                <span>Популярные</span>
              </button>
              <button
                type="button"
                onClick={() => setSortBy('pnl')}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg transition-colors cursor-pointer ${
                  sortBy === 'pnl'
                    ? 'bg-white dark:bg-slate-900 text-emerald-600 dark:text-emerald-400 shadow-2xs'
                    : 'text-gray-500 dark:text-slate-400'
                }`}
              >
                <TrendingUp className="w-3 h-3" />
                <span>По PNL%</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 0. SECTION: MARKETPLACE SHOWCASE */}
      {(activeFilter === 'marketplace' || activeFilter === 'all') && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <Store className="w-4 h-4 text-amber-500" />
              <span>Витрина стратегий участников</span>
              <span className="text-xs px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300 font-semibold">
                {filteredMarketplace.length}
              </span>
            </h2>
            <span className="text-xs text-gray-500 dark:text-slate-400 hidden sm:inline-flex items-center gap-1.5">
              <Lock className="w-3.5 h-3.5 text-amber-500" />
              <span>Настройки индикаторов и шагов сетки открываются после покупки</span>
            </span>
          </div>

          {isLoadingMarketplace ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
              {[1, 2, 3].map((n) => (
                <div
                  key={n}
                  className="h-[270px] rounded-[24px] bg-slate-900/60 border border-slate-800 animate-pulse p-5"
                />
              ))}
            </div>
          ) : filteredMarketplace.length === 0 ? (
            <div className="p-8 bg-white dark:bg-slate-900 border border-dashed border-gray-300 dark:border-slate-800 rounded-2xl text-center space-y-2">
              <p className="text-sm font-bold text-gray-900 dark:text-white">В этой категории пока нет шаблонов</p>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                Станьте первым, кто выставит свой сетап на продажу за бонусы!
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
              {filteredMarketplace.map((item) => (
                <MarketplacePresetCard
                  key={item.id}
                  item={item}
                  onCopyOrBuy={handleCardCopyOrBuy}
                  onUnpublish={handleUnpublishFromMarketplace}
                  isBuying={buyingId === item.id}
                />
              ))}
            </div>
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
                {customPresets.length}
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
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              {customPresets.map((preset) => {
                const isMultik = preset.botType === 'multik';
                const isPurchasedCopy = Boolean(preset.purchasedFromId && preset.authorId && preset.authorId !== currentUser?.id);
                return (
                  <div
                    key={preset.id}
                    className={`p-6 bg-white dark:bg-slate-900 border rounded-3xl space-y-4 shadow-xs hover:shadow-md transition-all flex flex-col justify-between relative group ${
                      isMultik
                        ? 'border-purple-200/90 dark:border-purple-900/40'
                        : 'border-emerald-200/90 dark:border-emerald-900/40'
                    }`}
                  >
                    <div className="space-y-3">
                      
                      {/* TOP ROW: ICON + TITLE + BADGES + DELETE */}
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className={`w-12 h-12 rounded-2xl flex items-center justify-center shrink-0 border ${
                            isMultik
                              ? 'bg-purple-50 dark:bg-purple-950/70 border-purple-100 dark:border-transparent text-purple-600 dark:text-purple-400'
                              : 'bg-emerald-50 dark:bg-emerald-950/70 border-emerald-100 dark:border-transparent'
                          }`}>
                            {getIcon(preset.icon, true)}
                          </div>
                          <div className="min-w-0">
                            <h3 className="font-bold text-lg text-gray-900 dark:text-white truncate">
                              {preset.name}
                            </h3>
                            <span className="text-xs text-gray-500 dark:text-slate-400 line-clamp-1">
                              {preset.description}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                          {isPurchasedCopy && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30">
                              Куплено в Маркетплейсе
                            </span>
                          )}
                          {preset.isMarketplace && !isPurchasedCopy && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30">
                              На продаже ({preset.priceBonus || 0} б.)
                            </span>
                          )}
                          {isMultik && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-purple-500/15 text-purple-700 dark:text-purple-300 border border-purple-500/30">
                              MULTIK PRO
                            </span>
                          )}
                          <span className={`px-2.5 py-1 rounded-full text-xs font-semibold border ${
                            isMultik
                              ? 'bg-purple-50 dark:bg-purple-950/80 text-purple-700 dark:text-purple-300 border-purple-200 dark:border-transparent'
                              : 'bg-emerald-50 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-transparent'
                          }`}>
                            {preset.badge || 'Мой сетап'}
                          </span>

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

                      {/* EXPLANATION */}
                      <p className={`text-xs p-3.5 rounded-2xl border leading-relaxed ${
                        isMultik
                          ? 'text-purple-950 dark:text-purple-200 bg-purple-50/40 dark:bg-slate-800/60 border-purple-100/60 dark:border-transparent'
                          : 'text-gray-600 dark:text-slate-300 bg-emerald-50/40 dark:bg-slate-800/60 border-emerald-100/60 dark:border-transparent'
                      }`}>
                        {preset.explanation}
                      </p>

                      {/* PARAMETER CHIPS: POLYMORPHIC (VISIBLE ONLY IN MY/PURCHASED PRESETS) */}
                      {isMultik ? (
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono">
                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Режим:</span>
                            <span className="text-purple-600 dark:text-purple-400 font-bold text-sm uppercase">{preset.tradeMode || 'BOTH'}</span>
                          </div>

                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Таймфрейм:</span>
                            <span className="text-indigo-600 dark:text-indigo-400 font-bold text-sm">{preset.timeframe || 'M5'}</span>
                          </div>

                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Защит. стоп:</span>
                            <span className="text-rose-600 dark:text-rose-400 font-bold text-sm">
                              {preset.adverseExitPercent ? `-${preset.adverseExitPercent}%` : 'Выкл'}
                            </span>
                          </div>

                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Лимит:</span>
                            <span className="text-emerald-600 dark:text-emerald-400 font-bold text-sm">{preset.maxPositionPercent || 50}%</span>
                          </div>
                        </div>
                      ) : (
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono">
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
                      {!isPurchasedCopy && !preset.isMarketplace && (
                        <div className="p-2.5 rounded-2xl bg-amber-50/60 dark:bg-amber-950/20 border border-amber-200/70 dark:border-amber-900/40 flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="flex items-center gap-1.5 text-amber-900 dark:text-amber-300 font-medium">
                            <Store className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                            <span>Выставить этот шаблон в Маркетплейс за:</span>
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
                            <span className="text-gray-500 dark:text-slate-400 font-semibold">б.</span>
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
                      )}

                      {/* TAGS */}
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {(preset.tags || []).map((t) => (
                          <span
                            key={t}
                            className={`px-2.5 py-0.5 rounded-md text-[11px] font-medium border ${
                              isMultik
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
                          isMultik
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
              {DEFAULT_PRESETS.length}
            </span>
          </h2>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            {DEFAULT_PRESETS.map((preset) => (
              <div
                key={preset.id}
                className="p-6 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-3xl space-y-4 shadow-xs hover:shadow-md hover:border-gray-300 dark:hover:border-transparent transition-all flex flex-col justify-between"
              >
                <div className="space-y-3">
                  
                  {/* TOP ROW: ICON + TITLE + BADGE */}
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <div className="w-12 h-12 rounded-2xl bg-indigo-50 dark:bg-indigo-950/70 border border-indigo-100 dark:border-transparent flex items-center justify-center">
                        {getIcon(preset.icon)}
                      </div>
                      <div>
                        <h3 className="font-bold text-lg text-gray-900 dark:text-white">{preset.name}</h3>
                        <span className="text-xs text-gray-500 dark:text-slate-400">{preset.description}</span>
                      </div>
                    </div>

                    <span className="px-3 py-1 rounded-full text-xs font-semibold bg-indigo-50 dark:bg-indigo-950/80 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-transparent shrink-0">
                      {preset.badge}
                    </span>
                  </div>

                  {/* EXPLANATION */}
                  <p className="text-xs text-gray-600 dark:text-slate-300 bg-gray-50 dark:bg-slate-800/60 p-3.5 rounded-2xl border border-gray-200/80 dark:border-transparent leading-relaxed">
                    {preset.explanation}
                  </p>

                  {/* PARAMETER CHIPS */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono">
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
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {preset.tags.map((t) => (
                      <span
                        key={t}
                        className="px-2.5 py-0.5 rounded-md bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-300 text-[11px] font-medium"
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
            ))}
          </div>
        </div>
      )}

      {/* PURCHASE CONFIRMATION MODAL */}
      {confirmBuyItem && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/75 backdrop-blur-xs animate-in fade-in duration-150"
          onClick={() => setConfirmBuyItem(null)}
        >
          <div
            className="bg-[#0B1120] border border-[#1E2D4A] rounded-3xl shadow-2xl max-w-md w-full p-6 space-y-5 text-white"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-3.5">
              <div className="w-12 h-12 rounded-2xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center shrink-0">
                <Sparkles className="w-6 h-6 text-amber-400" />
              </div>
              <div>
                <h3 className="text-lg font-bold text-white">Разблокировать настройки</h3>
                <p className="text-xs text-slate-400">
                  Покупка сетапа «{confirmBuyItem.name}» ({confirmBuyItem.ticker}) за бонусы
                </p>
              </div>
            </div>

            <div className="p-4 rounded-2xl bg-[#0F172A] border border-[#1E293B] space-y-2.5 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Тип стратегии:</span>
                <span className="font-bold uppercase text-purple-400">
                  {confirmBuyItem.botType === 'multik' ? 'MULTIK PRO' : 'ANTIGEIL'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Результативность (PNL%):</span>
                <span className="font-bold text-[#16C784]">+{confirmBuyItem.pnlPct.toFixed(2)}%</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Автор сетапа:</span>
                <span className="font-semibold text-slate-200">{confirmBuyItem.authorName}</span>
              </div>
              <div className="border-t border-slate-800 pt-2.5 flex items-center justify-between">
                <span className="text-slate-300 font-semibold">Стоимость копирования:</span>
                <span className="text-sm font-extrabold text-amber-400">
                  {confirmBuyItem.priceBonus} бонусов
                </span>
              </div>
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-400">Ваш текущий баланс:</span>
                <span className="font-bold text-slate-200">{currentUser?.bonusBalance ?? 0} б.</span>
              </div>
            </div>

            <p className="text-[11px] text-slate-400 leading-relaxed">
              После подтверждения все скрытые параметры ({confirmBuyItem.botType === 'multik' ? 'индикаторы MA/MACD/RSI, периоды, таймфрейм и защитный стоп' : 'шаг падения P, тейк-профит Z, коэффициент C и тип заявок'}) навсегда появятся в разделе «Мои и купленные» и сразу откроются в Мастере.
            </p>

            <div className="flex items-center justify-end gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => setConfirmBuyItem(null)}
                className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold transition-colors cursor-pointer"
              >
                Отмена
              </button>
              <button
                type="button"
                onClick={() => executeBuyMarketplacePreset(confirmBuyItem)}
                className="px-5 py-2.5 rounded-xl bg-[#16C784] hover:bg-[#13b174] text-slate-950 font-extrabold text-xs transition-all cursor-pointer shadow-md"
              >
                Купить за {confirmBuyItem.priceBonus} б. и скопировать
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};
