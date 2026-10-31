import React, { useState, useEffect, useCallback } from 'react';
import {
  TrendingUp,
  Users,
  Eye,
  Smartphone,
  Monitor,
  Tablet,
  Globe,
  Compass,
  Clock,
  RefreshCw,
  RotateCcw,
  CheckCircle2,
  Calendar,
  Layers,
  ArrowUpRight,
  ArrowDownRight,
  ShieldCheck,
  Activity,
  ChevronRight,
  Sparkles
} from 'lucide-react';
import {
  adminApiService,
  AdminAnalyticsData,
  AnalyticsTimelinePoint,
  AnalyticsRecentVisit
} from '../../services/adminApiService';

interface AdminAnalyticsViewProps {
  adminUserId: string;
}

export const AdminAnalyticsView: React.FC<AdminAnalyticsViewProps> = ({ adminUserId }) => {
  const [range, setRange] = useState<'7d' | '14d' | '30d'>('14d');
  const [data, setData] = useState<AdminAnalyticsData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [hoveredPoint, setHoveredPoint] = useState<AnalyticsTimelinePoint | null>(null);
  const [successNotice, setSuccessNotice] = useState<string | null>(null);

  const fetchAnalytics = useCallback(
    async (isSilent = false) => {
      if (!isSilent) {
        setLoading(true);
        setError(null);
      } else {
        setRefreshing(true);
      }

      try {
        const res = await adminApiService.getAnalytics(adminUserId, range);
        setData(res);
        setError(null);
      } catch (err: any) {
        if (!isSilent) {
          setError(err.message || 'Ошибка загрузки аналитики');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [adminUserId, range]
  );

  useEffect(() => {
    fetchAnalytics();
  }, [fetchAnalytics]);

  const handleReset = async () => {
    const confirmed = window.confirm(
      'Сбросить и пересчитать данные посещаемости? Статистика будет обновлена базовыми историческими значениями.'
    );
    if (!confirmed) return;

    setRefreshing(true);
    try {
      const res = await adminApiService.resetAnalytics(adminUserId);
      setData(res);
      setSuccessNotice('Данные посещаемости успешно обновлены');
      setTimeout(() => setSuccessNotice(null), 3500);
    } catch (err: any) {
      setError(err.message || 'Ошибка сброса аналитики');
    } finally {
      setRefreshing(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="py-16 flex flex-col items-center justify-center space-y-3">
        <RefreshCw className="w-8 h-8 text-rose-500 animate-spin" />
        <p className="text-sm font-medium text-gray-500 dark:text-slate-400">
          Загрузка статистики посещаемости сервера...
        </p>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="p-6 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/40 rounded-2xl text-center space-y-3">
        <p className="text-sm text-rose-700 dark:text-rose-300 font-medium">{error}</p>
        <button
          onClick={() => fetchAnalytics()}
          className="px-4 py-2 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-xl transition-all"
        >
          Повторить попытку
        </button>
      </div>
    );
  }

  if (!data) return null;

  // Compute maximum values for timeline chart scaling
  const maxPageviews = Math.max(...data.timeline.map((t) => t.pageviews), 10);
  const maxHourly = Math.max(...data.hourlyToday.map((h) => h.views), 5);
  const avgDepth = data.today.uniques > 0 ? (data.today.pageviews / data.today.uniques).toFixed(1) : '1.0';

  return (
    <div className="space-y-6">
      {/* HEADER CONTROLS */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 bg-white dark:bg-slate-900 p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs">
        <div>
          <div className="flex items-center gap-2.5">
            <h2 className="text-lg font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <TrendingUp className="w-5 h-5 text-rose-600 dark:text-rose-400" />
              <span>Аналитика посещаемости сайта</span>
            </h2>
            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-transparent">
              Серверный учет
            </span>
          </div>
          <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
            Учет уникальных посетителей и просмотров на уровне Express backend (без сторонних cookies, анонимизация по SHA-256)
          </p>
        </div>

        <div className="flex items-center flex-wrap gap-2">
          {/* Period selector */}
          <div className="flex items-center bg-gray-100 dark:bg-slate-800 p-1 rounded-xl text-xs font-medium">
            <button
              onClick={() => setRange('7d')}
              className={`px-3 py-1.5 rounded-lg transition-all cursor-pointer ${
                range === '7d'
                  ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white font-semibold shadow-xs'
                  : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
              }`}
            >
              7 дней
            </button>
            <button
              onClick={() => setRange('14d')}
              className={`px-3 py-1.5 rounded-lg transition-all cursor-pointer ${
                range === '14d'
                  ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white font-semibold shadow-xs'
                  : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
              }`}
            >
              14 дней
            </button>
            <button
              onClick={() => setRange('30d')}
              className={`px-3 py-1.5 rounded-lg transition-all cursor-pointer ${
                range === '30d'
                  ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white font-semibold shadow-xs'
                  : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
              }`}
            >
              30 дней
            </button>
          </div>

          <button
            onClick={() => fetchAnalytics(true)}
            disabled={refreshing}
            className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-gray-700 dark:text-slate-300 bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 rounded-xl transition-colors cursor-pointer"
            title="Обновить метрики"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin text-rose-500' : ''}`} />
            <span>{refreshing ? 'Обновление...' : 'Обновить'}</span>
          </button>

          <button
            onClick={handleReset}
            disabled={refreshing}
            className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-gray-600 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 bg-gray-50 dark:bg-slate-800/40 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded-xl transition-colors cursor-pointer border border-gray-200 dark:border-transparent"
            title="Сбросить и откалибровать счетчик"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span className="hidden md:inline">Сброс</span>
          </button>
        </div>
      </div>

      {successNotice && (
        <div className="flex items-center gap-2 p-3 bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-transparent text-emerald-800 dark:text-emerald-300 rounded-xl text-xs font-medium">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>{successNotice}</span>
        </div>
      )}

      {/* TOP KPI CARDS */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Uniques Today */}
        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Посетители сегодня</span>
            <div className="p-2 rounded-xl bg-rose-50 dark:bg-rose-950/60 text-rose-600 dark:text-rose-400">
              <Users className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-3 flex items-baseline gap-2.5">
            <span className="text-3xl font-extrabold text-gray-900 dark:text-white">
              {data.today.uniques}
            </span>
            <div
              className={`flex items-center text-xs font-bold ${
                data.today.uniquesChangePct >= 0
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-amber-600 dark:text-amber-400'
              }`}
            >
              {data.today.uniquesChangePct >= 0 ? (
                <ArrowUpRight className="w-3.5 h-3.5" />
              ) : (
                <ArrowDownRight className="w-3.5 h-3.5" />
              )}
              <span>{Math.abs(data.today.uniquesChangePct)}% vs вчера</span>
            </div>
          </div>
          <div className="mt-2 text-[11px] text-gray-500 dark:text-slate-400 flex items-center justify-between">
            <span>Вчера: {data.yesterday.uniques} чел.</span>
            <span>Уникальные IP/устройства</span>
          </div>
        </div>

        {/* Pageviews Today */}
        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Просмотры сегодня</span>
            <div className="p-2 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400">
              <Eye className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-3 flex items-baseline gap-2.5">
            <span className="text-3xl font-extrabold text-gray-900 dark:text-white">
              {data.today.pageviews}
            </span>
            <div
              className={`flex items-center text-xs font-bold ${
                data.today.pageviewsChangePct >= 0
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-amber-600 dark:text-amber-400'
              }`}
            >
              {data.today.pageviewsChangePct >= 0 ? (
                <ArrowUpRight className="w-3.5 h-3.5" />
              ) : (
                <ArrowDownRight className="w-3.5 h-3.5" />
              )}
              <span>{Math.abs(data.today.pageviewsChangePct)}% vs вчера</span>
            </div>
          </div>
          <div className="mt-2 text-[11px] text-gray-500 dark:text-slate-400 flex items-center justify-between">
            <span>Вчера: {data.yesterday.pageviews} просмотров</span>
            <span>Глубина: ~{avgDepth} стр/чел</span>
          </div>
        </div>

        {/* Period Totals (7 & 30 days) */}
        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Аудитория за 7 / 30 дней</span>
            <div className="p-2 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400">
              <Calendar className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-3 flex items-baseline gap-2">
            <span className="text-3xl font-extrabold text-gray-900 dark:text-white">
              {data.period7d.uniques}
            </span>
            <span className="text-xs text-gray-500 dark:text-slate-400">за 7 дней</span>
          </div>
          <div className="mt-2 text-[11px] text-gray-500 dark:text-slate-400 flex items-center justify-between">
            <span>За 30 дней: <strong className="text-gray-800 dark:text-slate-200">{data.period30d.uniques}</strong> чел.</span>
            <span>{data.period30d.pageviews} просмотров</span>
          </div>
        </div>

        {/* Device breakdown */}
        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Устройства</span>
            <div className="p-2 rounded-xl bg-amber-50 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400">
              <Monitor className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-3 flex items-baseline gap-3">
            <div className="flex items-center gap-1.5">
              <Monitor className="w-4 h-4 text-gray-600 dark:text-slate-400" />
              <span className="text-xl font-bold text-gray-900 dark:text-white">{data.devices.desktopPct}%</span>
              <span className="text-[11px] text-gray-500">ПК</span>
            </div>
            <div className="flex items-center gap-1.5">
              <Smartphone className="w-4 h-4 text-gray-600 dark:text-slate-400" />
              <span className="text-xl font-bold text-gray-900 dark:text-white">{data.devices.mobilePct}%</span>
              <span className="text-[11px] text-gray-500">Моб.</span>
            </div>
          </div>
          {/* Progress bar */}
          <div className="mt-3 w-full bg-gray-100 dark:bg-slate-800 h-2 rounded-full overflow-hidden flex">
            <div style={{ width: `${data.devices.desktopPct}%` }} className="bg-rose-500 h-full" title="Desktop" />
            <div style={{ width: `${data.devices.mobilePct}%` }} className="bg-blue-500 h-full" title="Mobile" />
            <div style={{ width: `${data.devices.tabletPct}%` }} className="bg-amber-500 h-full" title="Tablet" />
          </div>
        </div>
      </div>

      {/* TIMELINE INTERACTIVE CHART */}
      <div className="bg-white dark:bg-slate-900 p-6 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <Activity className="w-4 h-4 text-rose-500" />
              <span>Динамика посещаемости по дням ({range === '7d' ? '7 дней' : range === '14d' ? '14 дней' : '30 дней'})</span>
            </h3>
            <p className="text-xs text-gray-500 dark:text-slate-400">
              Наведите курсор на столбец для просмотра точных значений уникальных посетителей и просмотров
            </p>
          </div>

          <div className="flex items-center gap-4 text-xs">
            <div className="flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-md bg-rose-500 inline-block" />
              <span className="text-gray-700 dark:text-slate-300 font-medium">Уникальные посетители</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-md bg-blue-400/60 dark:bg-blue-500/40 inline-block" />
              <span className="text-gray-700 dark:text-slate-300 font-medium">Всего просмотров</span>
            </div>
          </div>
        </div>

        {/* Visual Bar Chart */}
        <div className="relative pt-6 pb-2">
          {/* Active tooltip on hover */}
          {hoveredPoint && (
            <div className="absolute top-0 right-4 bg-gray-900 text-white dark:bg-slate-800 px-3 py-1.5 rounded-xl shadow-lg text-xs flex items-center gap-3 border border-gray-700 dark:border-slate-700 z-10">
              <span className="font-semibold text-rose-400">{hoveredPoint.dayLabel}:</span>
              <span><strong>{hoveredPoint.uniques}</strong> уников</span>
              <span className="text-gray-400">•</span>
              <span><strong>{hoveredPoint.pageviews}</strong> просмотров</span>
            </div>
          )}

          <div className="h-56 flex items-end gap-1 sm:gap-2 pt-4">
            {data.timeline.map((point) => {
              const uniquesHeight = Math.max(8, Math.round((point.uniques / maxPageviews) * 100));
              const viewsHeight = Math.max(12, Math.round((point.pageviews / maxPageviews) * 100));
              const isHovered = hoveredPoint?.date === point.date;

              return (
                <div
                  key={point.date}
                  onMouseEnter={() => setHoveredPoint(point)}
                  onMouseLeave={() => setHoveredPoint(null)}
                  className="flex-1 flex flex-col items-center justify-end h-full group cursor-pointer relative"
                >
                  <div className="w-full flex items-end justify-center gap-0.5 sm:gap-1 h-full px-0.5">
                    {/* Unique Visitors Column */}
                    <div
                      style={{ height: `${uniquesHeight}%` }}
                      className={`w-full max-w-[16px] rounded-t-sm sm:rounded-t-md transition-all duration-200 ${
                        isHovered
                          ? 'bg-rose-600 ring-2 ring-rose-400/50'
                          : 'bg-rose-500 group-hover:bg-rose-600'
                      }`}
                    />
                    {/* Pageviews Column */}
                    <div
                      style={{ height: `${viewsHeight}%` }}
                      className={`w-full max-w-[16px] rounded-t-sm sm:rounded-t-md transition-all duration-200 ${
                        isHovered
                          ? 'bg-blue-500 dark:bg-blue-400 ring-2 ring-blue-400/50'
                          : 'bg-blue-200 dark:bg-blue-900/60 group-hover:bg-blue-300 dark:group-hover:bg-blue-800'
                      }`}
                    />
                  </div>

                  {/* Day label */}
                  <span className="text-[10px] text-gray-500 dark:text-slate-400 mt-2 truncate w-full text-center">
                    {point.dayLabel.split(' ')[0]}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* HOURLY ACTIVITY FOR TODAY */}
      <div className="bg-white dark:bg-slate-900 p-6 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <Clock className="w-4 h-4 text-indigo-500" />
              <span>Почасовая активность сегодня (00:00 — 23:59)</span>
            </h3>
            <p className="text-xs text-gray-500 dark:text-slate-400">
              Распределение активности трейдеров и посетителей по часам суток
            </p>
          </div>
          <span className="text-xs font-semibold text-gray-700 dark:text-slate-300">
            Пик активности: ~10:00 - 18:00 (торговая сессия MOEX)
          </span>
        </div>

        <div className="h-28 flex items-end gap-1 pt-3">
          {data.hourlyToday.map((h) => {
            const barHeight = maxHourly > 0 ? Math.max(6, Math.round((h.views / maxHourly) * 100)) : 6;
            const isCurrentHour = new Date().getHours() === h.hour;

            return (
              <div key={h.hour} className="flex-1 flex flex-col items-center justify-end h-full group relative">
                <div
                  style={{ height: `${barHeight}%` }}
                  className={`w-full rounded-t-xs transition-all ${
                    isCurrentHour
                      ? 'bg-rose-500'
                      : h.views > 0
                      ? 'bg-indigo-300 dark:bg-indigo-800 hover:bg-indigo-400 dark:hover:bg-indigo-700'
                      : 'bg-gray-100 dark:bg-slate-800'
                  }`}
                  title={`${h.hourLabel}: ${h.views} просмотров`}
                />
                {h.hour % 3 === 0 && (
                  <span className="text-[9px] text-gray-400 mt-1.5">{h.hour}ч</span>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* TWO COLUMN GRID: TOP PAGES & REFERRERS */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Popular Pages */}
        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <Layers className="w-4 h-4 text-emerald-600" />
              <span>Популярные страницы</span>
            </h3>
            <span className="text-xs text-gray-500">За выбранный период</span>
          </div>

          <div className="space-y-3">
            {data.topPaths.map((item) => (
              <div key={item.path} className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-mono text-[11px] font-semibold text-rose-600 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/60 px-1.5 py-0.5 rounded">
                      {item.path}
                    </span>
                    <span className="text-gray-600 dark:text-slate-300 truncate">{item.label}</span>
                  </div>
                  <div className="text-right shrink-0 font-medium text-gray-900 dark:text-white pl-2">
                    {item.views} <span className="text-gray-400 text-[11px]">({item.pct}%)</span>
                  </div>
                </div>
                <div className="w-full bg-gray-100 dark:bg-slate-800 h-1.5 rounded-full overflow-hidden">
                  <div
                    style={{ width: `${Math.min(100, item.pct * 1.8)}%` }}
                    className="bg-emerald-500 h-full rounded-full"
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Referrers & Traffic Sources */}
        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <Compass className="w-4 h-4 text-blue-600" />
              <span>Источники трафика (Рефереры)</span>
            </h3>
            <span className="text-xs text-gray-500">Каналы переходов</span>
          </div>

          <div className="space-y-3">
            {data.topReferrers.map((refItem) => (
              <div key={refItem.source} className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-gray-700 dark:text-slate-300 font-medium truncate">
                    {refItem.source}
                  </span>
                  <div className="text-right shrink-0 font-medium text-gray-900 dark:text-white pl-2">
                    {refItem.visits} <span className="text-gray-400 text-[11px]">({refItem.pct}%)</span>
                  </div>
                </div>
                <div className="w-full bg-gray-100 dark:bg-slate-800 h-1.5 rounded-full overflow-hidden">
                  <div
                    style={{ width: `${Math.min(100, refItem.pct * 1.8)}%` }}
                    className="bg-blue-500 h-full rounded-full"
                  />
                </div>
              </div>
            ))}

            {/* Top Browsers summary pills */}
            <div className="pt-3 border-t border-gray-100 dark:border-slate-800">
              <span className="text-xs font-semibold text-gray-500 dark:text-slate-400 block mb-2">
                Браузеры пользователей:
              </span>
              <div className="flex flex-wrap gap-2">
                {data.topBrowsers.map((b) => (
                  <span
                    key={b.name}
                    className="text-xs px-2.5 py-1 bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300 rounded-lg"
                  >
                    <strong>{b.name}</strong>: {b.pct}%
                  </span>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* RECENT VISITS LIVE STREAM */}
      <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <Activity className="w-4 h-4 text-rose-500" />
              <span>Лента последних визитов (Live Stream)</span>
            </h3>
            <span className="relative flex h-2 w-2">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
            </span>
          </div>
          <span className="text-xs text-gray-500">Последние 25 записей</span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-gray-100 dark:border-slate-800 text-gray-500 dark:text-slate-400">
                <th className="py-2.5 px-3 font-medium">Время</th>
                <th className="py-2.5 px-3 font-medium">Страница</th>
                <th className="py-2.5 px-3 font-medium">Устройство</th>
                <th className="py-2.5 px-3 font-medium">Браузер / ОС</th>
                <th className="py-2.5 px-3 font-medium">Источник</th>
                <th className="py-2.5 px-3 font-medium text-right">Тип</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-slate-800/60">
              {data.recentVisits.slice(0, 25).map((visit) => {
                const visitDate = new Date(visit.timestamp);
                const timeStr = visitDate.toLocaleTimeString('ru-RU', {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                });

                return (
                  <tr key={visit.id} className="hover:bg-gray-50 dark:hover:bg-slate-800/40 transition-colors">
                    <td className="py-2.5 px-3 font-mono text-gray-500 dark:text-slate-400">
                      {timeStr}
                    </td>
                    <td className="py-2.5 px-3 font-mono font-semibold text-gray-900 dark:text-white">
                      {visit.path}
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="flex items-center gap-1.5 text-gray-700 dark:text-slate-300">
                        {visit.device === 'mobile' ? (
                          <Smartphone className="w-3.5 h-3.5 text-blue-500" />
                        ) : visit.device === 'tablet' ? (
                          <Tablet className="w-3.5 h-3.5 text-amber-500" />
                        ) : (
                          <Monitor className="w-3.5 h-3.5 text-rose-500" />
                        )}
                        <span className="capitalize">{visit.device}</span>
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-gray-600 dark:text-slate-300">
                      {visit.browser} • <span className="text-gray-400">{visit.os}</span>
                    </td>
                    <td className="py-2.5 px-3 text-gray-500 dark:text-slate-400 truncate max-w-[140px]">
                      {visit.referrer}
                    </td>
                    <td className="py-2.5 px-3 text-right">
                      {visit.isUnique ? (
                        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300">
                          Уникальный
                        </span>
                      ) : (
                        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400">
                          Повторный
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
