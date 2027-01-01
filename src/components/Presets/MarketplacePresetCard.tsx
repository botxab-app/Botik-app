import React, { useMemo } from 'react';
import {
  Zap,
  ShieldCheck,
  Scale,
  Target,
  Sliders,
  Users,
  Sparkles,
  Check,
  Trash2,
  Lock,
  Info,
  FlaskConical,
  Heart,
  PauseCircle,
  Archive
} from 'lucide-react';
import { PublicMarketplacePreset } from '../../types/bot';
import { getTradeDirectionBadgeMeta } from '../../utils/presetTradeMode';
import {
  buildSparklinePaths,
  formatCyclesCount,
  formatDealsCount,
} from '../../utils/presetViewMode';
import {
  formatLastActivityRu,
  getSourceBotStatusMeta,
} from '../../utils/marketplaceActivity';

interface MarketplacePresetCardProps {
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

export const MarketplacePresetCard: React.FC<MarketplacePresetCardProps> = ({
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
  isBuying = false
}) => {
  const isMultik = item.botType === 'multik';
  const isFutures = item.botType === 'futures';
  const isTrendBot = isMultik || isFutures;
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
    () => buildSparklinePaths(item.sparkline, numericPnl, 156, 56, 6, 4),
    [item.sparkline, numericPnl]
  );

  const isAvatarIcon =
    item.icon === 'UserAvatar' ||
    item.icon?.startsWith('data:image') ||
    item.icon?.startsWith('http') ||
    item.icon?.startsWith('/');

  const avatarSrc =
    item.authorAvatar ||
    (item.icon?.startsWith('data:image') || item.icon?.startsWith('http') || item.icon?.startsWith('/')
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
        <div className="w-full h-full rounded-full bg-gradient-to-tr from-cyan-500 to-blue-600 text-white font-bold text-sm flex items-center justify-center">
          {(item.authorName || 'Т').charAt(0).toUpperCase()}
        </div>
      );
    }

    switch (item.icon) {
      case 'ShieldCheck':
        return <ShieldCheck className="w-5 h-5 text-amber-500 dark:text-amber-400" />;
      case 'Scale':
        return <Scale className="w-5 h-5 text-amber-500 dark:text-amber-400" />;
      case 'Target':
        return <Target className="w-5 h-5 text-amber-500 dark:text-amber-400" />;
      case 'Sliders':
        return <Sliders className="w-5 h-5 text-amber-500 dark:text-amber-400" />;
      default:
        return <Zap className="w-5 h-5 text-amber-500 dark:text-amber-400" />;
    }
  };

  const renderStatusIndicator = () => {
    if (statusMeta.status === 'running') {
      return (
        <span
          data-testid={`preset-status-${item.id}`}
          title={statusMeta.tooltip}
          className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-lg text-[11px] font-semibold whitespace-nowrap shrink-0 ${statusMeta.badgeClassName}`}
        >
          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" aria-hidden="true" />
          <span>{statusMeta.label}</span>
        </span>
      );
    }
    if (statusMeta.status === 'stopped') {
      return (
        <span
          data-testid={`preset-status-${item.id}`}
          title={statusMeta.tooltip}
          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] font-semibold whitespace-nowrap shrink-0 ${statusMeta.badgeClassName}`}
        >
          <PauseCircle className="w-3 h-3 shrink-0" aria-hidden="true" />
          <span>{statusMeta.label}</span>
        </span>
      );
    }
    if (statusMeta.status === 'archived') {
      return (
        <span
          data-testid={`preset-status-${item.id}`}
          title={statusMeta.tooltip}
          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] font-semibold whitespace-nowrap shrink-0 ${statusMeta.badgeClassName}`}
        >
          <Archive className="w-3 h-3 shrink-0" aria-hidden="true" />
          <span>{statusMeta.label}</span>
        </span>
      );
    }
    return null;
  };

  const gradientId = `pnl-grad-${item.id.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  return (
    <div
      data-testid={`marketplace-card-${item.id}`}
      data-bot-status={statusMeta.status}
      onClick={() => onSelectCard?.(item)}
      className={`border rounded-[24px] overflow-hidden shadow-xs hover:shadow-md dark:shadow-lg transition-all duration-200 flex flex-col justify-between select-none group cursor-pointer ${
        statusMeta.isMuted
          ? 'bg-gray-50/50 dark:bg-[#080D1A]/85 border-gray-200/80 dark:border-[#162038]/80 hover:border-gray-300 dark:hover:border-[#24355A] opacity-90 hover:opacity-100'
          : 'bg-white dark:bg-[#080D1A] border-gray-200/90 dark:border-[#162038] hover:border-indigo-300 dark:hover:border-[#24355A]'
      }`}
    >
      {/* TOP & MIDDLE BODY */}
      <div className="p-5 pb-4 space-y-4">
        {/* ROW 1: ICON + NAME + LIVE STATUS + UNPUBLISH */}
        <div className="flex items-start justify-between gap-2">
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
                className="w-10 h-10 rounded-full bg-amber-50 dark:bg-[#131836] border border-amber-200/80 dark:border-[#232B59] hover:border-indigo-400 dark:hover:border-indigo-500 hover:ring-2 hover:ring-indigo-500/20 flex items-center justify-center shrink-0 shadow-inner overflow-hidden transition-all cursor-pointer"
              >
                {renderIcon()}
              </button>
            ) : (
              <div className="w-10 h-10 rounded-full bg-amber-50 dark:bg-[#131836] border border-amber-200/80 dark:border-[#232B59] flex items-center justify-center shrink-0 shadow-inner overflow-hidden">
                {renderIcon()}
              </div>
            )}
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h3 className="text-[17px] font-bold text-gray-900 dark:text-white tracking-tight truncate group-hover:text-indigo-600 dark:group-hover:text-indigo-400 transition-colors">
                  {item.name}
                </h3>
                <Info
                  className="w-3.5 h-3.5 text-gray-400 dark:text-slate-500 group-hover:text-indigo-500 dark:group-hover:text-indigo-400 shrink-0 transition-colors"
                  title="Нажмите на карточку, чтобы прочитать описание сетапа"
                />
              </div>
              <div className="flex items-center gap-1.5 text-[11px] text-gray-500 dark:text-slate-400 min-w-0">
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
                    <span className="truncate underline decoration-dotted decoration-gray-300 dark:decoration-slate-600 hover:decoration-indigo-500 underline-offset-2">
                      Автор: {item.authorName}
                    </span>
                    {authorPresetsCount > 1 && (
                      <span className="px-1.5 py-0 rounded-md text-[10px] font-bold bg-indigo-50 dark:bg-indigo-950/70 text-indigo-600 dark:text-indigo-300 border border-indigo-200/70 dark:border-indigo-800/70 shrink-0">
                        {authorPresetsCount}
                      </span>
                    )}
                  </button>
                ) : (
                  <span className="truncate">Автор: {item.authorName}</span>
                )}
                {!isUnlocked && (
                  <span className="inline-flex items-center gap-0.5 text-amber-600 dark:text-amber-400/90 font-medium shrink-0">
                    • <Lock className="w-2.5 h-2.5 inline" /> Скрыто
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0 pt-0.5">
            {renderStatusIndicator()}
            {item.isAuthor && onUnpublish && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onUnpublish(item.id);
                }}
                title="Снять шаблон с продажи в Маркетплейсе"
                aria-label={`Снять «${item.name}» с продажи`}
                className="p-1.5 rounded-lg text-gray-400 dark:text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer shrink-0"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* ROW 2: BADGES (FUTURES / MULTIK / ANTIGEIL + TICKER + DIRECTION) AND PURCHASES COUNTER */}
        <div className="flex items-center justify-between gap-2 pt-0.5">
          <div className="flex items-center flex-wrap gap-1.5 min-w-0">
            {isFutures ? (
              <span className="px-2.5 py-0.5 rounded-lg text-[11px] font-bold uppercase tracking-wider bg-cyan-50 dark:bg-[#0B2330] text-cyan-700 dark:text-[#22D3EE] border border-cyan-200 dark:border-[#155E75]">
                FUTURES
              </span>
            ) : isMultik ? (
              <span className="px-2.5 py-0.5 rounded-lg text-[11px] font-bold uppercase tracking-wider bg-purple-50 dark:bg-[#201335] text-purple-700 dark:text-[#C084FC] border border-purple-200 dark:border-[#4C2882]">
                MULTIK
              </span>
            ) : (
              <span className="px-2.5 py-0.5 rounded-lg text-[11px] font-bold uppercase tracking-wider bg-blue-50 dark:bg-[#0F1B3D] text-blue-700 dark:text-[#60A5FA] border border-blue-200 dark:border-[#1E3A8A]">
                ANTIGEIL
              </span>
            )}
            {onSelectTicker ? (
              <button
                type="button"
                data-testid={`card-ticker-${item.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectTicker(item.ticker);
                }}
                title={`Показать все настройки по тикеру ${item.ticker}`}
                aria-label={`Фильтр по тикеру ${item.ticker}`}
                className={`px-2.5 py-0.5 rounded-lg text-[11px] font-bold font-mono uppercase tracking-wider border transition-colors cursor-pointer ${
                  activeTicker === item.ticker.toUpperCase()
                    ? 'bg-indigo-600 text-white border-indigo-600'
                    : 'bg-gray-100 hover:bg-indigo-50 dark:bg-[#0F1D2E] dark:hover:bg-indigo-950/70 text-gray-800 hover:text-indigo-700 dark:text-slate-200 dark:hover:text-indigo-300 border-gray-200 hover:border-indigo-300 dark:border-[#1E344E] dark:hover:border-indigo-700'
                }`}
              >
                {item.ticker}
              </button>
            ) : (
              <span className="px-2.5 py-0.5 rounded-lg text-[11px] font-bold font-mono uppercase tracking-wider bg-gray-100 dark:bg-[#0F1D2E] text-gray-800 dark:text-slate-200 border border-gray-200 dark:border-[#1E344E]">
                {item.ticker}
              </span>
            )}
            <span
              title={directionMeta.tooltip}
              className={`px-2.5 py-0.5 rounded-lg text-[11px] font-bold uppercase tracking-wider ${directionMeta.cardClassName}`}
            >
              {directionMeta.label}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {onToggleFavorite && (
              <button
                type="button"
                data-testid={`favorite-marketplace-${item.id}`}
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
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-lg text-sm font-semibold tabular-nums transition-colors cursor-pointer ${
                  resolvedIsFavorite
                    ? 'bg-rose-50 dark:bg-rose-950/50 text-rose-600 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-950/80'
                    : 'text-gray-500 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50/70 dark:hover:bg-rose-950/35'
                }`}
              >
                <Heart
                  className={`w-4 h-4 stroke-[1.9] transition-transform ${
                    resolvedIsFavorite ? 'fill-rose-500 text-rose-500' : ''
                  }`}
                  aria-hidden="true"
                />
                <span>{resolvedFavoritesCount}</span>
              </button>
            )}
            <div
              data-testid={`copies-count-${item.id}`}
              className="flex items-center gap-1.5 text-gray-600 dark:text-slate-300 font-semibold text-sm tabular-nums"
              title="Количество копирований другими участниками"
            >
              <Users className="w-4 h-4 text-gray-400 dark:text-slate-400 stroke-[1.8]" aria-hidden="true" />
              <span>{item.purchasesCount}</span>
            </div>
          </div>
        </div>

        {/* ROW 3: BIG PNL% + SPARKLINE AREA CHART */}
        <div className="flex items-end justify-between gap-3 pt-1 pb-2">
          <div>
            <div
              className={`text-[30px] leading-none font-extrabold tracking-tight tabular-nums ${
                isNegative
                  ? 'text-rose-600 dark:text-[#F43F5E]'
                  : 'text-emerald-600 dark:text-[#16C784]'
              }`}
            >
              {formattedPnl}
            </div>
            <div className="text-xs font-semibold text-gray-400 dark:text-slate-400 uppercase tracking-wide mt-1.5">
              PNL% (TOTAL)
            </div>
          </div>

          {/* RIGHT SPARKLINE */}
          <div
            data-testid={`sparkline-${item.id}`}
            data-estimated={isSparklineEstimated ? 'true' : 'false'}
            title={
              isSparklineEstimated
                ? 'Ориентировочный тренд: подробная история сделок недоступна'
                : 'Динамика PNL% по реальным сделкам'
            }
            className="w-[156px] h-[56px] shrink-0 overflow-hidden"
          >
            <svg
              viewBox="0 0 156 56"
              className="w-full h-full overflow-visible"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <defs>
                <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                  <stop
                    offset="0%"
                    stopColor={strokeColor}
                    stopOpacity={isSparklineEstimated ? '0.18' : '0.42'}
                  />
                  <stop offset="100%" stopColor={strokeColor} stopOpacity="0.0" />
                </linearGradient>
              </defs>
              {hasCrossingZero && (
                <line
                  x1="0"
                  x2="156"
                  y1={zeroY}
                  y2={zeroY}
                  stroke="currentColor"
                  strokeOpacity="0.16"
                  strokeWidth="1"
                  strokeDasharray="2 3"
                />
              )}
              <path d={areaPath} fill={`url(#${gradientId})`} />
              <path
                d={linePath}
                fill="none"
                stroke={strokeColor}
                strokeWidth={isSparklineEstimated ? '2' : '2.4'}
                strokeDasharray={isSparklineEstimated ? '4 3' : undefined}
                strokeOpacity={isSparklineEstimated ? '0.78' : '1'}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </div>
        </div>

        {/* DIVIDER */}
        <div className="border-t border-gray-100 dark:border-[#152036]" />

        {/* ROW 4: POLYMORPHIC METRICS (MULTIK / FUTURES VS ANTIGEIL) + LAST ACTIVITY */}
        {isTrendBot ? (
          <div className="space-y-1.5 text-[13px]">
            <div className="flex items-center justify-between gap-2">
              <span className="text-gray-500 dark:text-slate-400">Исполнено сделок:</span>
              <span className="text-gray-900 dark:text-slate-100 font-semibold tabular-nums">
                {formatDealsCount(item.tradesCount)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-gray-500 dark:text-slate-400">Лимит:</span>
              <span className="text-gray-900 dark:text-slate-100 font-semibold tabular-nums">
                {item.maxPositionPercent || 50}% {isFutures ? 'ГО депо' : 'депозита'}
              </span>
            </div>
            {lastActivity && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-gray-500 dark:text-slate-400">
                  {item.lastTradeAt ? 'Последняя сделка:' : 'Активность:'}
                </span>
                <span
                  data-testid={`last-activity-${item.id}`}
                  title={lastActivity.fullDate}
                  className={`font-semibold tabular-nums ${
                    statusMeta.isMuted || lastActivity.isStale
                      ? 'text-gray-500 dark:text-slate-400'
                      : 'text-gray-900 dark:text-slate-100'
                  }`}
                >
                  {lastActivity.label}
                </span>
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-1.5 text-[13px]">
            <div className="flex items-center justify-between gap-2">
              <span className="text-gray-500 dark:text-slate-400">Закрыто циклов:</span>
              <span className="text-gray-900 dark:text-slate-100 font-semibold tabular-nums">
                {formatCyclesCount(item.cyclesCompleted)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-gray-500 dark:text-slate-400">Бюджет (E):</span>
              <span className="text-gray-900 dark:text-slate-100 font-semibold tabular-nums">
                {(item.recommendedWallet || 50000).toLocaleString('ru-RU')}
              </span>
            </div>
            {lastActivity && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-gray-500 dark:text-slate-400">
                  {item.lastTradeAt ? 'Последний цикл:' : 'Активность:'}
                </span>
                <span
                  data-testid={`last-activity-${item.id}`}
                  title={lastActivity.fullDate}
                  className={`font-semibold tabular-nums ${
                    statusMeta.isMuted || lastActivity.isStale
                      ? 'text-gray-500 dark:text-slate-400'
                      : 'text-gray-900 dark:text-slate-100'
                  }`}
                >
                  {lastActivity.label}
                </span>
              </div>
            )}
          </div>
        )}

        {/* VERIFIED HISTORICAL BACKTEST BADGE */}
        {item.verifiedBacktest && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onViewBacktest?.(item);
            }}
            className="w-full px-3 py-2 rounded-xl border border-indigo-200/80 dark:border-indigo-900/60 bg-indigo-50/70 dark:bg-indigo-950/35 hover:bg-indigo-100/80 dark:hover:bg-indigo-950/60 flex items-center justify-between gap-2 text-xs transition-colors cursor-pointer"
          >
            <span className="inline-flex items-center gap-1.5 font-semibold text-indigo-700 dark:text-indigo-300 truncate">
              <FlaskConical className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">
                Бэктест: {item.verifiedBacktest.ticker} ({item.verifiedBacktest.timeframe})
              </span>
            </span>
            <span
              className={`font-mono font-bold tabular-nums shrink-0 ${
                item.verifiedBacktest.netProfitPct >= 0
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-rose-600 dark:text-rose-400'
              }`}
            >
              {item.verifiedBacktest.netProfitPct >= 0 ? '+' : ''}
              {item.verifiedBacktest.netProfitPct.toFixed(1)}% →
            </span>
          </button>
        )}
      </div>

      {/* BOTTOM ACTION BAR: СКОПИРОВАТЬ */}
      <button
        type="button"
        disabled={isBuying}
        onClick={(e) => {
          e.stopPropagation();
          onCopyOrBuy(item);
        }}
        className="w-full py-3.5 px-4 bg-gray-50 hover:bg-indigo-50/70 active:bg-indigo-100/70 dark:bg-[#0B1324] dark:hover:bg-[#111D36] dark:active:bg-[#162647] border-t border-gray-200/80 dark:border-[#152036] text-gray-800 hover:text-indigo-700 dark:text-slate-200 dark:hover:text-white font-semibold text-sm tracking-wide uppercase transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
      >
        {isBuying ? (
          <span>ОБРАБОТКА...</span>
        ) : isUnlocked ? (
          <>
            <Check className="w-4 h-4 text-emerald-600 dark:text-[#16C784]" />
            <span>СКОПИРОВАТЬ {item.isAuthor ? '(МОЙ СЕТАП)' : '(КУПЛЕНО)'}</span>
          </>
        ) : item.priceBonus > 0 ? (
          <>
            <span>СКОПИРОВАТЬ</span>
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 dark:bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-500/30 normal-case tabular-nums">
              <Sparkles className="w-3 h-3 text-amber-500 dark:text-amber-400" />
              {item.priceBonus}
            </span>
          </>
        ) : (
          <span>СКОПИРОВАТЬ (БЕСПЛАТНО)</span>
        )}
      </button>
    </div>
  );
};

