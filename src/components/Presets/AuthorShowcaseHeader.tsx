import React, { useState } from 'react';
import {
  ArrowLeft,
  Calendar,
  Check,
  Layers,
  Share2,
  TrendingUp,
  Users
} from 'lucide-react';
import { MarketplaceAuthorProfile } from '../../types/bot';
import { formatMemberSinceRu, formatRuPlural } from '../../utils/marketplaceAuthor';

interface AuthorShowcaseHeaderProps {
  profile: MarketplaceAuthorProfile;
  isLoading?: boolean;
  onBackToAll: () => void;
}

export const AuthorShowcaseHeader: React.FC<AuthorShowcaseHeaderProps> = ({
  profile,
  isLoading = false,
  onBackToAll,
}) => {
  const [copiedLink, setCopiedLink] = useState(false);

  const memberSinceLabel = formatMemberSinceRu(profile.memberSince);
  const bestPnl = Number(profile.stats.bestPnlPct || 0);
  const avgPnl = Number(profile.stats.avgPnlPct || 0);

  const handleShareAuthor = async () => {
    try {
      const shareUrl = window.location.href;
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(shareUrl);
      } else {
        const input = document.createElement('input');
        input.value = shareUrl;
        document.body.appendChild(input);
        input.select();
        document.execCommand('copy');
        document.body.removeChild(input);
      }
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 2200);
    } catch {
      setCopiedLink(false);
    }
  };

  return (
    <section
      aria-label={`Витрина автора ${profile.authorName}`}
      className="bg-white dark:bg-[#080D1A] border border-gray-200/90 dark:border-[#162038] rounded-[24px] p-5 sm:p-6 shadow-xs space-y-5"
    >
      {/* TOP BAR: BACK TO ALL + SHARE */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <button
          type="button"
          onClick={onBackToAll}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-gray-100 hover:bg-gray-200/80 dark:bg-slate-800/90 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-200 text-xs font-semibold transition-colors cursor-pointer"
        >
          <ArrowLeft className="w-3.5 h-3.5 shrink-0" />
          <span>Все авторы</span>
        </button>

        <button
          type="button"
          onClick={handleShareAuthor}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-indigo-50/90 hover:bg-indigo-100 dark:bg-indigo-950/50 dark:hover:bg-indigo-950/80 text-indigo-700 dark:text-indigo-300 border border-indigo-200/80 dark:border-indigo-900/60 text-xs font-semibold transition-colors cursor-pointer"
        >
          {copiedLink ? (
            <>
              <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <span>Ссылка скопирована</span>
            </>
          ) : (
            <>
              <Share2 className="w-3.5 h-3.5 shrink-0" />
              <span>Поделиться витриной</span>
            </>
          )}
        </button>
      </div>

      {/* MAIN AUTHOR IDENTITY & AGGREGATE STATS */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-5">
        <div className="flex items-center gap-4 min-w-0">
          <div className="w-14 h-14 sm:w-16 sm:h-16 rounded-full bg-amber-50 dark:bg-[#131836] border-2 border-indigo-200/80 dark:border-indigo-900/70 flex items-center justify-center shrink-0 overflow-hidden shadow-xs">
            {profile.authorAvatar ? (
              <img
                src={profile.authorAvatar}
                alt={profile.authorName}
                className="w-full h-full object-cover"
              />
            ) : (
              <div className="w-full h-full bg-gradient-to-tr from-cyan-500 to-blue-600 text-white font-bold text-xl flex items-center justify-center">
                {(profile.authorName || 'Т').charAt(0).toUpperCase()}
              </div>
            )}
          </div>

          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg sm:text-xl font-extrabold text-gray-900 dark:text-white tracking-tight truncate">
                {profile.authorName}
              </h2>
              {profile.isCurrentUser && (
                <span className="px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 border border-indigo-200/80 dark:border-indigo-800/70">
                  Ваша витрина
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-500 dark:text-slate-400">
              <span className="font-medium text-gray-700 dark:text-slate-300">
                {formatRuPlural(profile.stats.totalPresets, 'опубликованная настройка', 'опубликованные настройки', 'опубликованных настроек')}
              </span>
              {typeof profile.stats.activePresets === 'number' && profile.stats.activePresets > 0 && (
                <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-600 dark:text-emerald-400 tabular-nums">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" aria-hidden="true" />
                  <span>
                    {formatRuPlural(profile.stats.activePresets, 'активна', 'активны', 'активных')}
                  </span>
                </span>
              )}
              {memberSinceLabel && (
                <span className="inline-flex items-center gap-1">
                  <Calendar className="w-3.5 h-3.5 text-gray-400 dark:text-slate-500 shrink-0" />
                  <span>На платформе {memberSinceLabel}</span>
                </span>
              )}
              {isLoading && !memberSinceLabel && (
                <span className="inline-block w-28 h-3.5 rounded bg-gray-100 dark:bg-slate-800 animate-pulse" />
              )}
            </div>

            {profile.stats.botTypes.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                {profile.stats.botTypes.map((bt) =>
                  bt === 'futures' ? (
                    <span
                      key={bt}
                      className="px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider bg-cyan-50 dark:bg-[#0B2330] text-cyan-700 dark:text-[#22D3EE] border border-cyan-200 dark:border-[#155E75]"
                    >
                      FUTURES
                    </span>
                  ) : bt === 'multik' ? (
                    <span
                      key={bt}
                      className="px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider bg-purple-50 dark:bg-[#201335] text-purple-700 dark:text-[#C084FC] border border-purple-200 dark:border-[#4C2882]"
                    >
                      MULTIK
                    </span>
                  ) : (
                    <span
                      key={bt}
                      className="px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider bg-blue-50 dark:bg-[#0F1B3D] text-blue-700 dark:text-[#60A5FA] border border-blue-200 dark:border-[#1E3A8A]"
                    >
                      ANTIGEIL
                    </span>
                  )
                )}
              </div>
            )}
          </div>
        </div>

        {/* METRIC TILES */}
        <div className="grid grid-cols-3 gap-2 sm:gap-3 lg:shrink-0">
          <div className="min-w-0 px-2.5 py-2 sm:px-3.5 sm:py-2.5 rounded-2xl bg-gray-50 dark:bg-[#0F172A] border border-gray-200/80 dark:border-[#1E293B] lg:min-w-[112px]">
            <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-normal sm:tracking-wider text-gray-400 dark:text-slate-400 min-w-0">
              <Layers className="w-3 h-3 text-indigo-500 shrink-0" />
              <span className="truncate">Настроек</span>
            </div>
            <div className="text-base sm:text-lg font-extrabold text-gray-900 dark:text-white mt-0.5 truncate">
              {profile.stats.totalPresets}
            </div>
          </div>

          <div className="min-w-0 px-2.5 py-2 sm:px-3.5 sm:py-2.5 rounded-2xl bg-gray-50 dark:bg-[#0F172A] border border-gray-200/80 dark:border-[#1E293B] lg:min-w-[120px]">
            <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-normal sm:tracking-wider text-gray-400 dark:text-slate-400 min-w-0">
              <Users className="w-3 h-3 text-amber-500 shrink-0" />
              <span className="truncate">Копий</span>
            </div>
            <div className="text-base sm:text-lg font-extrabold text-gray-900 dark:text-white mt-0.5 truncate">
              {profile.stats.totalPurchases}
            </div>
          </div>

          <div
            className="min-w-0 px-2.5 py-2 sm:px-3.5 sm:py-2.5 rounded-2xl bg-gray-50 dark:bg-[#0F172A] border border-gray-200/80 dark:border-[#1E293B] lg:min-w-[128px]"
            title={`Средний PNL%: ${avgPnl >= 0 ? '+' : ''}${avgPnl.toFixed(2)}%`}
          >
            <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-normal sm:tracking-wider text-gray-400 dark:text-slate-400 min-w-0">
              <TrendingUp className="w-3 h-3 text-emerald-500 shrink-0" />
              <span className="truncate">Лучший PNL</span>
            </div>
            <div
              className={`text-base sm:text-lg font-extrabold mt-0.5 truncate ${
                bestPnl < 0
                  ? 'text-rose-600 dark:text-[#F43F5E]'
                  : 'text-emerald-600 dark:text-[#16C784]'
              }`}
            >
              {bestPnl >= 0 ? '+' : ''}
              {bestPnl.toFixed(2)}%
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
