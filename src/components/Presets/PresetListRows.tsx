import React, { useMemo } from 'react';
import {
  Archive,
  ArrowRight,
  Check,
  FlaskConical,
  Heart,
  Info,
  Lock,
  PauseCircle,
  Pencil,
  Scale,
  ShieldCheck,
  Sliders,
  Sparkles,
  Store,
  Target,
  Trash2,
  UserRound,
  Users,
  Zap,
} from 'lucide-react';
import { PresetConfig, PublicMarketplacePreset } from '../../types/bot';
import { getTradeDirectionBadgeMeta } from '../../utils/presetTradeMode';
import {
  buildPresetParamSummary,
  buildSparklinePaths,
  CompactParamItem,
  formatCyclesCount,
  formatDealsCount,
} from '../../utils/presetViewMode';
import {
  formatLastActivityRu,
  getSourceBotStatusMeta,
} from '../../utils/marketplaceActivity';

const PARAM_TONE_CLASSES: Record<CompactParamItem['tone'], string> = {
  neutral: 'text-gray-900 dark:text-slate-100',
  positive: 'text-emerald-600 dark:text-emerald-400',
  negative: 'text-rose-600 dark:text-rose-400',
  accent: 'text-indigo-600 dark:text-indigo-400',
  warning: 'text-amber-600 dark:text-amber-400',
};

function renderStrategyTypeText(botType?: string): { label: string; className: string } {
  if (botType === 'futures') {
    return {
      label: 'FUTURES',
      className: 'text-cyan-700 dark:text-cyan-400 font-bold',
    };
  }
  if (botType === 'multik') {
    return {
      label: 'MULTIK',
      className: 'text-purple-700 dark:text-purple-400 font-bold',
    };
  }
  return {
    label: 'ANTIGEIL',
    className: 'text-blue-700 dark:text-blue-400 font-bold',
  };
}

function renderDirectionTextColor(label: string): string {
  if (label === 'SHORT') return 'text-rose-600 dark:text-rose-400 font-bold';
  if (label === 'BOTH') return 'text-indigo-600 dark:text-indigo-400 font-bold';
  return 'text-emerald-600 dark:text-emerald-400 font-bold';
}

/* ============================================================================
 * 1. MARKETPLACE SHOWCASE LIST ROW
 * ========================================================================== */

export interface MarketplacePresetListRowProps {
  item: PublicMarketplacePreset;
  onCopyOrBuy: (item: PublicMarketplacePreset) => void;
  onSelectCard?: (item: PublicMarketplacePreset) => void;
  onSelectAuthor?: (authorId: string) => void;
  onSelectTicker?: (ticker: string) => void;
  activeTicker?: string | null;
  authorPresetsCount?: number;
  isAuthorFiltered?: boolean;
  onViewBacktest?: (item: PublicMarketplacePreset) => void;
  onUnpublish?: (marketplaceId: string) => void;
  isFavorite?: boolean;
  favoritesCount?: number;
  onToggleFavorite?: (item: PublicMarketplacePreset) => void;
  isBuying?: boolean;
}

export const MarketplacePresetListRow: React.FC<MarketplacePresetListRowProps> = ({
  item,
  onCopyOrBuy,
  onSelectCard,
  onSelectAuthor,
  onSelectTicker,
  activeTicker,
  authorPresetsCount = 1,
  isAuthorFiltered = false,
  onViewBacktest,
  onUnpublish,
  isFavorite,
  favoritesCount,
  onToggleFavorite,
  isBuying = false,
}) => {
  const isMultik = item.botType === 'multik';
  const isFutures = item.botType === 'futures';
  const isTrendBot = isMultik || isFutures;
  const strategyType = renderStrategyTypeText(item.botType);
  const directionMeta = getTradeDirectionBadgeMeta(item.botType, item.tradeMode);
  const statusMeta = getSourceBotStatusMeta(item.sourceBotStatus);
  const lastActivity = formatLastActivityRu(item.lastTradeAt || item.lastActivityAt);
  const isUnlocked = Boolean(item.isPurchased || item.isAuthor);
  const resolvedIsFavorite = isFavorite !== undefined ? isFavorite : Boolean(item.isFavorite);
  const resolvedFavoritesCount = Math.max(
    0,
    Math.floor(favoritesCount !== undefined ? favoritesCount : Number(item.favoritesCount ?? 0))
  );
  const numericPnl = Number(item.pnlPct || 0);
  const isNegative = numericPnl < 0;
  const formattedPnl = `${numericPnl >= 0 ? '+' : ''}${numericPnl.toFixed(2)}%`;
  const strokeColor = isNegative ? '#F43F5E' : '#16C784';
  const isSparklineEstimated = Boolean(item.sparklineIsEstimated);

  const { linePath, areaPath, zeroY, hasCrossingZero } = useMemo(
    () => buildSparklinePaths(item.sparkline, numericPnl, 76, 28, 3, 2),
    [item.sparkline, numericPnl]
  );

  const isAvatarIcon =
    item.icon === 'UserAvatar' ||
    item.icon?.startsWith('data:image') ||
    item.icon?.startsWith('http') ||
    item.icon?.startsWith('/');

  const avatarSrc =
    item.authorAvatar ||
    (item.icon?.startsWith('data:image') ||
    item.icon?.startsWith('http') ||
    item.icon?.startsWith('/')
      ? item.icon
      : undefined);

  const renderIcon = () => {
    if (isAvatarIcon) {
      if (avatarSrc) {
        return (
          <img
            src={avatarSrc}
            alt={item.authorName || 'Автор'}
            referrerPolicy="no-referrer"
            className="w-full h-full rounded-full object-cover"
          />
        );
      }
      return (
        <div className="w-full h-full rounded-full bg-gradient-to-tr from-cyan-500 to-blue-600 text-white font-bold text-xs flex items-center justify-center">
          {(item.authorName || 'Т').charAt(0).toUpperCase()}
        </div>
      );
    }

    switch (item.icon) {
      case 'ShieldCheck':
        return <ShieldCheck className="w-4 h-4 text-amber-500 dark:text-amber-400" />;
      case 'Scale':
        return <Scale className="w-4 h-4 text-amber-500 dark:text-amber-400" />;
      case 'Target':
        return <Target className="w-4 h-4 text-amber-500 dark:text-amber-400" />;
      case 'Sliders':
        return <Sliders className="w-4 h-4 text-amber-500 dark:text-amber-400" />;
      default:
        return <Zap className="w-4 h-4 text-amber-500 dark:text-amber-400" />;
    }
  };

  const gradientId = `pnl-row-grad-${item.id.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  return (
    <div
      data-testid="marketplace-list-row"
      data-bot-status={statusMeta.status}
      onClick={() => onSelectCard?.(item)}
      className={`px-4 py-3.5 hover:bg-gray-50/80 dark:hover:bg-[#0D162B]/80 transition-colors cursor-pointer group grid grid-cols-1 lg:grid-cols-[minmax(220px,2fr)_minmax(145px,1.1fr)_minmax(155px,1.1fr)_minmax(220px,1.5fr)_minmax(185px,auto)] items-start lg:items-center gap-3 lg:gap-4 ${
        statusMeta.isMuted ? 'opacity-85 hover:opacity-100' : ''
      }`}
    >
      {/* COL 1: AVATAR + NAME + AUTHOR */}
      <div className="flex items-center gap-3 min-w-0">
        {onSelectAuthor && !isAuthorFiltered ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSelectAuthor(item.authorId);
            }}
            title={`Все настройки автора ${item.authorName}`}
            aria-label={`Профиль автора ${item.authorName}`}
            className="w-9 h-9 rounded-full bg-amber-50 dark:bg-[#131836] border border-amber-200/80 dark:border-[#232B59] hover:border-indigo-400 dark:hover:border-indigo-500 flex items-center justify-center shrink-0 overflow-hidden transition-colors cursor-pointer"
          >
            {renderIcon()}
          </button>
        ) : (
          <div className="w-9 h-9 rounded-full bg-amber-50 dark:bg-[#131836] border border-amber-200/80 dark:border-[#232B59] flex items-center justify-center shrink-0 overflow-hidden">
            {renderIcon()}
          </div>
        )}

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 min-w-0">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onSelectCard?.(item);
              }}
              className="text-sm font-bold text-gray-900 dark:text-white group-hover:text-indigo-600 dark:group-hover:text-indigo-400 truncate text-left transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-indigo-500 rounded"
              title={`Открыть описание «${item.name}»`}
            >
              {item.name}
            </button>
            <Info
              className="w-3.5 h-3.5 text-gray-400 dark:text-slate-500 group-hover:text-indigo-500 shrink-0 transition-colors"
              aria-hidden="true"
            />
          </div>

          <div className="flex items-center gap-1.5 text-[11px] text-gray-500 dark:text-slate-400 mt-0.5 min-w-0 flex-wrap">
            {onSelectAuthor && !isAuthorFiltered ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectAuthor(item.authorId);
                }}
                title={`Показать все настройки автора ${item.authorName}`}
                className="inline-flex items-center gap-1 text-left text-gray-500 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors cursor-pointer truncate max-w-full"
              >
                <span className="truncate underline decoration-dotted decoration-gray-300 dark:decoration-slate-600 underline-offset-2">
                  Автор: {item.authorName}
                </span>
                {authorPresetsCount > 1 && (
                  <span className="font-mono tabular-nums text-[10px] font-bold text-indigo-600 dark:text-indigo-400 shrink-0">
                    ({authorPresetsCount})
                  </span>
                )}
              </button>
            ) : (
              <span className="truncate">Автор: {item.authorName}</span>
            )}
            {statusMeta.status !== 'unknown' && (
              <>
                <span aria-hidden="true" className="text-gray-300 dark:text-slate-600">
                  ·
                </span>
                <span
                  title={statusMeta.tooltip}
                  className={`inline-flex items-center gap-1 font-semibold whitespace-nowrap shrink-0 ${statusMeta.textClassName}`}
                >
                  {statusMeta.status === 'running' ? (
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" aria-hidden="true" />
                  ) : statusMeta.status === 'stopped' ? (
                    <PauseCircle className="w-3 h-3 shrink-0" aria-hidden="true" />
                  ) : (
                    <Archive className="w-3 h-3 shrink-0" aria-hidden="true" />
                  )}
                  <span>{statusMeta.label}</span>
                </span>
              </>
            )}
            {!isUnlocked && (
              <>
                <span aria-hidden="true" className="text-gray-300 dark:text-slate-600">
                  ·
                </span>
                <span className="inline-flex items-center gap-0.5 text-amber-600 dark:text-amber-400/90 font-medium shrink-0">
                  <Lock className="w-2.5 h-2.5" aria-hidden="true" />
                  <span>Скрыто</span>
                </span>
              </>
            )}
          </div>
        </div>
      </div>

      {/* COL 2: TYPE · TICKER · DIRECTION */}
      <div className="flex items-center gap-1.5 text-xs flex-wrap lg:flex-nowrap min-w-0">
        <span className={`${strategyType.className} whitespace-nowrap`}>
          {strategyType.label}
        </span>
        <span aria-hidden="true" className="text-gray-300 dark:text-slate-600">
          ·
        </span>
        {onSelectTicker ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSelectTicker(item.ticker);
            }}
            title={`Показать все настройки по тикеру ${item.ticker}`}
            aria-label={`Фильтр по тикеру ${item.ticker}`}
            className={`font-mono font-bold whitespace-nowrap transition-colors cursor-pointer underline decoration-dotted underline-offset-2 ${
              activeTicker === item.ticker.toUpperCase()
                ? 'text-indigo-600 dark:text-indigo-400 decoration-indigo-500'
                : 'text-gray-800 dark:text-slate-200 hover:text-indigo-600 dark:hover:text-indigo-400 decoration-gray-300 dark:decoration-slate-600'
            }`}
          >
            {item.ticker}
          </button>
        ) : (
          <span className="font-mono font-bold text-gray-800 dark:text-slate-200 whitespace-nowrap">
            {item.ticker}
          </span>
        )}
        <span aria-hidden="true" className="text-gray-300 dark:text-slate-600">
          ·
        </span>
        <span
          title={directionMeta.tooltip}
          className={`${renderDirectionTextColor(directionMeta.label)} whitespace-nowrap`}
        >
          {directionMeta.label}
        </span>
      </div>

      {/* COL 3: PNL% + MINI SPARKLINE */}
      <div className="flex items-center justify-between lg:justify-start gap-3">
        <div className="min-w-[74px]">
          <div
            className={`text-base font-extrabold font-mono tabular-nums leading-tight ${
              isNegative
                ? 'text-rose-600 dark:text-[#F43F5E]'
                : 'text-emerald-600 dark:text-[#16C784]'
            }`}
          >
            {formattedPnl}
          </div>
          <div className="text-[10px] font-medium text-gray-400 dark:text-slate-500">
            PNL% (total)
          </div>
        </div>

        <div
          className="w-[76px] h-[28px] shrink-0 overflow-hidden"
          title={
            isSparklineEstimated
              ? 'Ориентировочный тренд: подробная история сделок недоступна'
              : 'Динамика PNL% по реальным сделкам'
          }
        >
          <svg
            viewBox="0 0 76 28"
            className="w-full h-full overflow-visible"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop
                  offset="0%"
                  stopColor={strokeColor}
                  stopOpacity={isSparklineEstimated ? '0.16' : '0.38'}
                />
                <stop offset="100%" stopColor={strokeColor} stopOpacity="0.0" />
              </linearGradient>
            </defs>
            {hasCrossingZero && (
              <line
                x1="0"
                x2="76"
                y1={zeroY}
                y2={zeroY}
                stroke="currentColor"
                strokeOpacity="0.16"
                strokeWidth="1"
                strokeDasharray="2 2"
              />
            )}
            <path d={areaPath} fill={`url(#${gradientId})`} />
            <path
              d={linePath}
              fill="none"
              stroke={strokeColor}
              strokeWidth={isSparklineEstimated ? '1.75' : '2'}
              strokeDasharray={isSparklineEstimated ? '3 2.5' : undefined}
              strokeOpacity={isSparklineEstimated ? '0.78' : '1'}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      </div>

      {/* COL 4: METRICS + LAST ACTIVITY + BACKTEST + PURCHASES */}
      <div className="flex flex-col gap-1 text-xs min-w-0">
        <div className="flex items-center gap-2 text-gray-700 dark:text-slate-300 flex-wrap">
          <span className="font-mono tabular-nums font-semibold text-gray-900 dark:text-slate-100 whitespace-nowrap">
            {isTrendBot
              ? formatDealsCount(item.tradesCount)
              : formatCyclesCount(item.cyclesCompleted)}
          </span>
          <span aria-hidden="true" className="text-gray-300 dark:text-slate-600">
            ·
          </span>
          <span className="font-mono tabular-nums text-gray-500 dark:text-slate-400 whitespace-nowrap">
            {isTrendBot
              ? `${item.maxPositionPercent || 50}% ${isFutures ? 'ГО' : 'депо'}`
              : `${(item.recommendedWallet || 50000).toLocaleString('ru-RU')} ₽`}
          </span>
          {lastActivity && (
            <>
              <span aria-hidden="true" className="text-gray-300 dark:text-slate-600">
                ·
              </span>
              <span
                title={`${item.lastTradeAt ? 'Последняя сделка' : 'Последняя активность'}: ${lastActivity.fullDate}`}
                className="tabular-nums text-gray-500 dark:text-slate-400 whitespace-nowrap"
              >
                {lastActivity.label}
              </span>
            </>
          )}
        </div>
        <div className="flex items-center gap-2.5 text-[11px]">
          <span className="inline-flex items-center gap-2 whitespace-nowrap">
            <span
              className="inline-flex items-center gap-1 font-mono tabular-nums text-gray-500 dark:text-slate-400 whitespace-nowrap"
              title="Количество копирований другими участниками"
            >
              <Users className="w-3.5 h-3.5 text-gray-400 dark:text-slate-500" aria-hidden="true" />
              {item.purchasesCount}
            </span>
            {onToggleFavorite && (
              <button
                type="button"
                data-testid={`favorite-marketplace-row-${item.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleFavorite(item);
                }}
                aria-pressed={resolvedIsFavorite}
                aria-label={
                  resolvedIsFavorite
                    ? `Убрать «${item.name}» из избранного`
                    : `Добавить «${item.name}» в избранное`
                }
                title={
                  resolvedIsFavorite
                    ? `Убрать из избранного (в избранном у ${resolvedFavoritesCount})`
                    : `Добавить в избранное (в избранном у ${resolvedFavoritesCount})`
                }
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md font-mono tabular-nums transition-colors cursor-pointer whitespace-nowrap ${
                  resolvedIsFavorite
                    ? 'bg-rose-50 dark:bg-rose-950/50 text-rose-600 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-950/80'
                    : 'text-gray-500 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50/70 dark:hover:bg-rose-950/35'
                }`}
              >
                <Heart
                  className={`w-3.5 h-3.5 ${
                    resolvedIsFavorite ? 'fill-rose-500 text-rose-500' : ''
                  }`}
                  aria-hidden="true"
                />
                <span>{resolvedFavoritesCount}</span>
              </button>
            )}
          </span>
        </div>

        {item.verifiedBacktest && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onViewBacktest?.(item);
            }}
            className="self-start inline-flex items-center gap-1.5 text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300 transition-colors cursor-pointer whitespace-nowrap"
          >
            <FlaskConical className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span>
              Бэктест {item.verifiedBacktest.timeframe}:
            </span>
            <span
              className={`font-mono tabular-nums font-bold ${
                item.verifiedBacktest.netProfitPct >= 0
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-rose-600 dark:text-rose-400'
              }`}
            >
              {item.verifiedBacktest.netProfitPct >= 0 ? '+' : ''}
              {item.verifiedBacktest.netProfitPct.toFixed(1)}%
            </span>
          </button>
        )}
      </div>

      {/* COL 5: ACTIONS */}
      <div className="flex items-center justify-end gap-1.5 w-full lg:w-auto pt-1 lg:pt-0 border-t lg:border-t-0 border-gray-100 dark:border-[#152036]">
        {item.isAuthor && onUnpublish && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onUnpublish(item.id);
            }}
            title="Снять шаблон с продажи в Маркетплейсе"
            aria-label={`Снять «${item.name}» с продажи`}
            className="p-2 rounded-xl text-gray-400 dark:text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer shrink-0"
          >
            <Trash2 className="w-4 h-4" aria-hidden="true" />
          </button>
        )}

        <button
          type="button"
          disabled={isBuying}
          onClick={(e) => {
            e.stopPropagation();
            onCopyOrBuy(item);
          }}
          className={`flex-1 lg:flex-initial lg:min-w-[144px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 ${
            isUnlocked
              ? 'bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/50 dark:hover:bg-emerald-950/80 text-emerald-700 dark:text-emerald-300 border border-emerald-200/80 dark:border-emerald-800/60'
              : 'bg-indigo-600 hover:bg-indigo-700 text-white shadow-2xs'
          }`}
        >
          {isBuying ? (
            <span>Обработка...</span>
          ) : isUnlocked ? (
            <>
              <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{item.isAuthor ? 'Мой сетап' : 'Применить'}</span>
            </>
          ) : item.priceBonus > 0 ? (
            <>
              <span>Скопировать</span>
              <span className="inline-flex items-center gap-0.5 font-mono tabular-nums text-amber-200">
                <Sparkles className="w-3 h-3 text-amber-300" aria-hidden="true" />
                {item.priceBonus}
              </span>
            </>
          ) : (
            <span>Скопировать</span>
          )}
        </button>
      </div>
    </div>
  );
};

/* ============================================================================
 * 2. CUSTOM & PURCHASED PRESET LIST ROW
 * ========================================================================== */

export interface CustomPresetListRowProps {
  preset: PresetConfig;
  iconNode: React.ReactNode;
  isPurchasedCopy: boolean;
  authorPresetsCount: number;
  publishPrice: number;
  isPublishing: boolean;
  onPublishPriceChange: (price: number) => void;
  onPublish: (preset: PresetConfig) => void;
  onOpenAuthor: (authorId: string) => void;
  onSelectTicker?: (ticker: string) => void;
  activeTicker?: string | null;
  onInspectBacktest: (preset: PresetConfig, isPurchasedCopy: boolean) => void;
  onEdit: (preset: PresetConfig) => void;
  onDelete?: (presetId: string) => void;
  isFavorite?: boolean;
  onToggleFavorite?: (preset: PresetConfig) => void;
  onApply: (preset: PresetConfig) => void;
}

export const CustomPresetListRow: React.FC<CustomPresetListRowProps> = ({
  preset,
  iconNode,
  isPurchasedCopy,
  authorPresetsCount,
  publishPrice,
  isPublishing,
  onPublishPriceChange,
  onPublish,
  onOpenAuthor,
  onSelectTicker,
  activeTicker,
  onInspectBacktest,
  onEdit,
  onDelete,
  isFavorite = false,
  onToggleFavorite,
  onApply,
}) => {
  const isMultik = preset.botType === 'multik';
  const isFutures = preset.botType === 'futures';
  const isTrendBot = isMultik || isFutures;
  const strategyType = renderStrategyTypeText(preset.botType);
  const directionMeta = getTradeDirectionBadgeMeta(preset.botType, preset.tradeMode);
  const params = buildPresetParamSummary(preset);

  const presetActivity = isTrendBot
    ? preset.tradesCount || 0
    : Math.max(preset.cyclesCompleted || 0, preset.tradesCount || 0);
  const isPresetEligible = presetActivity >= 1;

  return (
    <div
      data-testid="custom-preset-list-row"
      className="px-4 py-3.5 hover:bg-gray-50/80 dark:hover:bg-slate-800/40 transition-colors grid grid-cols-1 lg:grid-cols-[minmax(230px,2.1fr)_minmax(150px,1.15fr)_minmax(240px,1.9fr)_minmax(195px,auto)] items-start lg:items-center gap-3 lg:gap-4"
    >
      {/* COL 1: ICON + NAME + DESCRIPTION + STATUS */}
      <div className="flex items-start gap-3 min-w-0">
        <div
          className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 border overflow-hidden mt-0.5 ${
            isFutures
              ? 'bg-cyan-50 dark:bg-cyan-950/70 border-cyan-100 dark:border-transparent text-cyan-600 dark:text-cyan-400'
              : isMultik
                ? 'bg-purple-50 dark:bg-purple-950/70 border-purple-100 dark:border-transparent text-purple-600 dark:text-purple-400'
                : 'bg-emerald-50 dark:bg-emerald-950/70 border-emerald-100 dark:border-transparent'
          }`}
        >
          {iconNode}
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <h3
              className="font-bold text-sm text-gray-900 dark:text-white truncate max-w-full"
              title={preset.name}
            >
              {preset.name}
            </h3>
            {isPurchasedCopy && (
              <span className="text-[11px] font-semibold text-amber-600 dark:text-amber-400 whitespace-nowrap">
                Куплено
              </span>
            )}
            {preset.isMarketplace && !isPurchasedCopy && (
              <span className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-amber-600 dark:text-amber-400 whitespace-nowrap">
                <span>На продаже</span>
                <span aria-hidden="true">·</span>
                <Sparkles className="w-3 h-3 text-amber-500" aria-hidden="true" />
                <span className="font-mono tabular-nums">{preset.priceBonus || 0}</span>
              </span>
            )}
          </div>

          <p className="text-xs text-gray-500 dark:text-slate-400 line-clamp-1 mt-0.5">
            {preset.description ||
              preset.explanation ||
              (isFutures
                ? `Шаблон Futures FORTS для ${preset.ticker}`
                : isMultik
                  ? `Шаблон Multik для ${preset.ticker}`
                  : `Шаблон на базе параметров ${preset.ticker}`)}
          </p>

          {isPurchasedCopy && preset.authorId && authorPresetsCount > 0 && (
            <button
              type="button"
              onClick={() => onOpenAuthor(preset.authorId!)}
              className="mt-1 inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
            >
              <UserRound className="w-3 h-3 shrink-0" aria-hidden="true" />
              <span>
                Все настройки {preset.authorName || 'автора'} ({authorPresetsCount})
              </span>
            </button>
          )}
        </div>
      </div>

      {/* COL 2: STRATEGY · TICKER · DIRECTION */}
      <div className="flex flex-col gap-0.5 text-xs min-w-0">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className={`${strategyType.className} whitespace-nowrap`}>
            {strategyType.label}
          </span>
          {preset.ticker && (
            <>
              <span aria-hidden="true" className="text-gray-300 dark:text-slate-600">
                ·
              </span>
              {onSelectTicker ? (
                <button
                  type="button"
                  onClick={() => onSelectTicker(preset.ticker!)}
                  title={`Показать все настройки по тикеру ${preset.ticker}`}
                  aria-label={`Фильтр по тикеру ${preset.ticker}`}
                  className={`font-mono font-bold whitespace-nowrap transition-colors cursor-pointer underline decoration-dotted underline-offset-2 ${
                    activeTicker === preset.ticker.toUpperCase()
                      ? 'text-indigo-600 dark:text-indigo-400 decoration-indigo-500'
                      : 'text-gray-800 dark:text-slate-200 hover:text-indigo-600 dark:hover:text-indigo-400 decoration-gray-300 dark:decoration-slate-600'
                  }`}
                >
                  {preset.ticker}
                </button>
              ) : (
                <span className="font-mono font-bold text-gray-800 dark:text-slate-200 whitespace-nowrap">
                  {preset.ticker}
                </span>
              )}
            </>
          )}
          <span aria-hidden="true" className="text-gray-300 dark:text-slate-600">
            ·
          </span>
          <span
            title={directionMeta.tooltip}
            className={`${renderDirectionTextColor(directionMeta.label)} whitespace-nowrap`}
          >
            {directionMeta.label}
          </span>
        </div>
        <span className="text-[11px] text-gray-400 dark:text-slate-500 truncate">
          {preset.badge || 'Мой сетап'}
        </span>
      </div>

      {/* COL 3: KEY PARAMETERS + BACKTEST + QUICK PUBLISH */}
      <div className="flex flex-col gap-1.5 min-w-0">
        <div className="flex items-center gap-x-3 gap-y-1 flex-wrap text-xs">
          {params.map((p) => (
            <span key={p.label} className="inline-flex items-baseline gap-1 whitespace-nowrap">
              <span className="text-[11px] text-gray-400 dark:text-slate-500">{p.label}:</span>
              <span className={`font-mono tabular-nums font-bold ${PARAM_TONE_CLASSES[p.tone]}`}>
                {p.value}
              </span>
            </span>
          ))}
        </div>

        <div className="flex items-center gap-3 flex-wrap">
          {preset.verifiedBacktestSummary && (
            <button
              type="button"
              onClick={() => onInspectBacktest(preset, isPurchasedCopy)}
              className="inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300 transition-colors cursor-pointer whitespace-nowrap"
            >
              <FlaskConical className="w-3 h-3 shrink-0" aria-hidden="true" />
              <span>Бэктест ({preset.verifiedBacktestSummary.timeframe}):</span>
              <span
                className={`font-mono tabular-nums font-bold ${
                  preset.verifiedBacktestSummary.netProfitPct >= 0
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-rose-600 dark:text-rose-400'
                }`}
              >
                {preset.verifiedBacktestSummary.netProfitPct >= 0 ? '+' : ''}
                {preset.verifiedBacktestSummary.netProfitPct.toFixed(1)}%
              </span>
            </button>
          )}

          {!isPurchasedCopy && !preset.isMarketplace && isPresetEligible && (
            <div className="inline-flex items-center gap-1.5 text-[11px]">
              <Store className="w-3 h-3 text-amber-500 shrink-0" aria-hidden="true" />
              <label className="sr-only" htmlFor={`publish-price-${preset.id}`}>
                Цена продажи шаблона {preset.name} в бонусах
              </label>
              <input
                id={`publish-price-${preset.id}`}
                type="number"
                min={0}
                max={2000}
                value={publishPrice}
                onChange={(e) =>
                  onPublishPriceChange(Math.max(0, parseInt(e.target.value, 10) || 0))
                }
                className="w-14 px-1.5 py-0.5 rounded-md bg-white dark:bg-slate-800 border border-amber-300 dark:border-slate-700 text-center font-mono tabular-nums font-bold text-gray-900 dark:text-white text-[11px]"
              />
              <button
                type="button"
                disabled={isPublishing}
                onClick={() => onPublish(preset)}
                className="px-2 py-0.5 rounded-md bg-amber-500 hover:bg-amber-600 text-white font-bold transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50"
              >
                {isPublishing ? '...' : 'Продать'}
              </button>
            </div>
          )}

          {!isPurchasedCopy && !preset.isMarketplace && !isPresetEligible && (
            <span className="text-[11px] text-gray-400 dark:text-slate-500">
              Для продажи нужна 1+ {isTrendBot ? 'сделка' : 'сделка/цикл'}
            </span>
          )}
        </div>
      </div>

      {/* COL 4: ACTIONS */}
      <div className="flex items-center justify-end gap-1.5 w-full lg:w-auto pt-1 lg:pt-0 border-t lg:border-t-0 border-gray-100 dark:border-slate-800/70">
        {onToggleFavorite && (
          <button
            type="button"
            data-testid={`favorite-custom-row-${preset.id}`}
            onClick={() => onToggleFavorite(preset)}
            aria-pressed={isFavorite}
            aria-label={
              isFavorite
                ? `Убрать «${preset.name}» из избранного`
                : `Добавить «${preset.name}» в избранное`
            }
            title={isFavorite ? 'Убрать из избранного' : 'Добавить в избранное'}
            className={`p-2 rounded-xl transition-colors cursor-pointer shrink-0 ${
              isFavorite
                ? 'text-rose-500 bg-rose-50 dark:bg-rose-950/40 hover:bg-rose-100 dark:hover:bg-rose-950/70'
                : 'text-gray-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40'
            }`}
          >
            <Heart
              className={`w-4 h-4 ${isFavorite ? 'fill-rose-500 text-rose-500' : ''}`}
              aria-hidden="true"
            />
          </button>
        )}
        <button
          type="button"
          onClick={() => onEdit(preset)}
          title="Изменить название и заметки / описание сетапа"
          aria-label={`Изменить шаблон «${preset.name}»`}
          className="p-2 rounded-xl text-gray-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 transition-colors cursor-pointer shrink-0"
        >
          <Pencil className="w-4 h-4" aria-hidden="true" />
        </button>

        {onDelete && (
          <button
            type="button"
            onClick={() => onDelete(preset.id)}
            title="Удалить этот шаблон"
            aria-label={`Удалить шаблон «${preset.name}»`}
            className="p-2 rounded-xl text-gray-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer shrink-0"
          >
            <Trash2 className="w-4 h-4" aria-hidden="true" />
          </button>
        )}

        <button
          type="button"
          onClick={() => onApply(preset)}
          className={`flex-1 lg:flex-initial inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl text-white font-semibold text-xs shadow-2xs transition-colors cursor-pointer whitespace-nowrap ${
            isFutures
              ? 'bg-cyan-600 hover:bg-cyan-700 dark:bg-cyan-600 dark:hover:bg-cyan-500'
              : isMultik
                ? 'bg-purple-600 hover:bg-purple-700 dark:bg-purple-600 dark:hover:bg-purple-500'
                : 'bg-emerald-600 hover:bg-emerald-700 dark:bg-emerald-600 dark:hover:bg-emerald-500'
          }`}
        >
          <span>Применить</span>
          <ArrowRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};

/* ============================================================================
 * 3. SYSTEM DEFAULT PRESET LIST ROW
 * ========================================================================== */

export interface SystemPresetListRowProps {
  preset: PresetConfig;
  iconNode: React.ReactNode;
  isFavorite?: boolean;
  favoritesCount?: number;
  onToggleFavorite?: (preset: PresetConfig) => void;
  onApply: (preset: PresetConfig) => void;
}

export const SystemPresetListRow: React.FC<SystemPresetListRowProps> = ({
  preset,
  iconNode,
  isFavorite = false,
  favoritesCount = 0,
  onToggleFavorite,
  onApply,
}) => {
  const directionMeta = getTradeDirectionBadgeMeta(preset.botType, preset.tradeMode);
  const params = buildPresetParamSummary(preset);

  return (
    <div
      data-testid="system-preset-list-row"
      className="px-4 py-3.5 hover:bg-gray-50/80 dark:hover:bg-slate-800/40 transition-colors grid grid-cols-1 lg:grid-cols-[minmax(230px,2.2fr)_minmax(150px,1.15fr)_minmax(240px,1.9fr)_minmax(140px,auto)] items-start lg:items-center gap-3 lg:gap-4"
    >
      {/* COL 1: ICON + TITLE + DESCRIPTION */}
      <div className="flex items-start gap-3 min-w-0">
        <div className="w-9 h-9 rounded-xl bg-indigo-50 dark:bg-indigo-950/70 border border-indigo-100 dark:border-transparent flex items-center justify-center shrink-0 mt-0.5">
          {iconNode}
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="font-bold text-sm text-gray-900 dark:text-white truncate">
            {preset.name}
          </h3>
          <p
            className="text-xs text-gray-500 dark:text-slate-400 line-clamp-1 mt-0.5"
            title={preset.explanation || preset.description}
          >
            {preset.description}
          </p>
        </div>
      </div>

      {/* COL 2: STRATEGY · DIRECTION · PROFILE */}
      <div className="flex flex-col gap-0.5 text-xs min-w-0">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-blue-700 dark:text-blue-400 font-bold whitespace-nowrap">
            ANTIGEIL
          </span>
          <span aria-hidden="true" className="text-gray-300 dark:text-slate-600">
            ·
          </span>
          <span
            title={directionMeta.tooltip}
            className={`${renderDirectionTextColor(directionMeta.label)} whitespace-nowrap`}
          >
            {directionMeta.label}
          </span>
        </div>
        <span className="text-[11px] text-indigo-600 dark:text-indigo-400 font-medium truncate">
          {preset.badge}
        </span>
      </div>

      {/* COL 3: PARAMETERS + TAGS */}
      <div className="flex flex-col gap-1 min-w-0">
        <div className="flex items-center gap-x-3 gap-y-1 flex-wrap text-xs">
          {params.map((p) => (
            <span key={p.label} className="inline-flex items-baseline gap-1 whitespace-nowrap">
              <span className="text-[11px] text-gray-400 dark:text-slate-500">{p.label}:</span>
              <span className={`font-mono tabular-nums font-bold ${PARAM_TONE_CLASSES[p.tone]}`}>
                {p.value}
              </span>
            </span>
          ))}
        </div>
        {preset.tags && preset.tags.length > 0 && (
          <div className="flex items-center gap-1.5 text-[11px] text-gray-400 dark:text-slate-500 flex-wrap">
            {preset.tags.map((tag, idx) => (
              <React.Fragment key={tag}>
                {idx > 0 && <span aria-hidden="true">·</span>}
                <span>#{tag}</span>
              </React.Fragment>
            ))}
          </div>
        )}
      </div>

      {/* COL 4: ACTION */}
      <div className="flex items-center justify-end gap-1.5 w-full lg:w-auto pt-1 lg:pt-0 border-t lg:border-t-0 border-gray-100 dark:border-slate-800/70">
        {onToggleFavorite && (
          <button
            type="button"
            data-testid={`favorite-system-row-${preset.id}`}
            onClick={() => onToggleFavorite(preset)}
            aria-pressed={isFavorite}
            aria-label={
              isFavorite
                ? `Убрать «${preset.name}» из избранного`
                : `Добавить «${preset.name}» в избранное`
            }
            title={
              isFavorite
                ? `Убрать из избранного (в избранном у ${favoritesCount})`
                : `Добавить в избранное (в избранном у ${favoritesCount})`
            }
            className={`inline-flex items-center gap-1 px-2.5 py-2 rounded-xl text-xs font-semibold font-mono tabular-nums transition-colors cursor-pointer shrink-0 ${
              isFavorite
                ? 'bg-rose-50 dark:bg-rose-950/50 text-rose-600 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-950/80'
                : 'text-gray-500 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50/70 dark:hover:bg-rose-950/35'
            }`}
          >
            <Heart
              className={`w-3.5 h-3.5 ${isFavorite ? 'fill-rose-500 text-rose-500' : ''}`}
              aria-hidden="true"
            />
            <span>{favoritesCount}</span>
          </button>
        )}
        <button
          type="button"
          onClick={() => onApply(preset)}
          className="flex-1 lg:flex-initial inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-white dark:bg-slate-800 hover:bg-indigo-50 dark:hover:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300 font-semibold text-xs border border-gray-200 dark:border-slate-700 hover:border-indigo-300 transition-colors cursor-pointer whitespace-nowrap"
        >
          <span>Применить</span>
          <ArrowRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};
