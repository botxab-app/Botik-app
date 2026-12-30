import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Check,
  Download,
  Eye,
  FlaskConical,
  Image as ImageIcon,
  Info,
  Loader2,
  Lock,
  Share2,
  Sparkles,
  User as UserIcon,
  X,
} from 'lucide-react';
import { BotConfig, BrokerType } from '../../types/bot';
import { BacktestRunRequest, SavedBacktestRecord } from '../../types/backtest';
import { botApiService } from '../../services/botApiService';
import { EquityDrawdownChart, PriceCandlesTradesChart } from './BacktestCharts';
import { BacktestPngCardModal } from './BacktestPngCardModal';
import { formatMoexPrice } from '../../utils/formatPrice';
import { formatExitReason, formatTradeReason } from '../../utils/backtestReason';
import { formatElliottPatternName, formatStrategyList } from '../../utils/elliottDisplay';

interface SharedBacktestModalProps {
  shareToken?: string | null;
  marketplaceId?: string | null;
  savedBacktestId?: string | null;
  onClose: () => void;
  isAuthenticated: boolean;
  onApplyStrategy?: (botConfig: Partial<BotConfig>) => void;
}

const MODE_LABELS: Record<string, string> = {
  tf_closed: 'По закрытым свечам ТФ',
  m1_fast: 'По минутным свечам',
  m1_liquidity: 'Гибридный M1 + ликвидность',
  ticks_real: 'Тиковый (AllTrades)',
};

function formatMskFull(isoOrMs: string | number | undefined): string {
  if (!isoOrMs) return '—';
  try {
    const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
    if (Number.isNaN(d.getTime())) return String(isoOrMs);
    return d.toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Europe/Moscow',
    });
  } catch {
    return String(isoOrMs);
  }
}

export function buildBotConfigFromBacktestParams(
  record: SavedBacktestRecord
): Partial<BotConfig> {
  const p = (record.params || {}) as Partial<BacktestRunRequest>;
  const resolvedStrategy = record.strategy || p.strategy;
  const isFutures = resolvedStrategy === 'futures';
  const isMultik = resolvedStrategy === 'multik';
  const validBrokers = new Set(['bcs', 'tinkoff', 'finam', 'alor', 'paper']);
  const brokerRaw = p.broker === 'tbank' ? 'tinkoff' : p.broker || 'bcs';
  const broker = (validBrokers.has(brokerRaw) ? brokerRaw : 'bcs') as BrokerType;
  const validTfs = new Set(['M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D']);
  const tf = (validTfs.has(record.timeframe) ? record.timeframe : 'M5') as BotConfig['timeframe'];

  return {
    id: `bot-${Date.now()}`,
    name: `${record.ticker} (${record.title.slice(0, 32)})`,
    ticker: record.ticker || 'SBER',
    broker,
    botType: isFutures ? 'futures' : isMultik ? 'multik' : 'antigeil',
    ...(isFutures || p.classCode
      ? { classCode: p.classCode || record.dataset?.class_code || 'SPBFUT' }
      : {}),
    E: Number(p.E ?? p.initialCash ?? 50000),
    ...(!isFutures && !isMultik ? { riskMode: p.riskMode === 'high' ? 'high' : 'low' } : {}),
    C: !isFutures && !isMultik && p.riskMode === 'high' ? 1.0 : Number(p.C ?? 0.8),
    P: Number(p.P ?? 1.5),
    Z: Number(p.Z ?? 0.8),
    orderType: p.orderType === 'limit' ? 'limit' : 'market',
    startAmountM: p.startAmountM,
    startLots: p.startLots,
    color: isFutures ? '#0891b2' : isMultik ? '#9333ea' : '#10b981',
    tradeMode: p.tradeMode || 'both',
    timeframe: tf,
    maxPositionPercent: p.maxPositionPercent ?? 50,
    adverseExitPercent: p.adverseExitPercent ?? 0.7,
    useTrailingStop: p.useTrailingStop ?? false,
    useBreakeven: p.useBreakeven ?? false,
    breakevenPercent: p.breakevenPercent ?? 1.5,
    strategies: p.strategies || ['ma_cross'],
    signalCombineMode: p.signalCombineMode || 'any',
    strategyWeights: p.strategyWeights,
    useMa: p.useMa ?? true,
    fastPeriod: p.fastPeriod ?? 9,
    slowPeriod: p.slowPeriod ?? 21,
    maStrategy: p.maStrategy || 'cross',
    divergencePercent: p.divergencePercent ?? 0.5,
    divergenceEntryDistance: p.divergenceEntryDistance ?? 0.01,
    maHysteresis: p.maHysteresis ?? 0,
    useMacd: p.useMacd ?? false,
    macdFast: p.macdFast ?? 12,
    macdSlow: p.macdSlow ?? 26,
    macdSignal: p.macdSignal ?? 9,
    macdHysteresis: p.macdHysteresis ?? 0,
    useMacdHist: p.useMacdHist ?? false,
    histBarsThreshold: p.histBarsThreshold ?? 3,
    useBias: p.useBias ?? false,
    useRsi: p.useRsi ?? false,
    rsiPeriod: p.rsiPeriod ?? 14,
    rsiOverbought: p.rsiOverbought ?? 70,
    rsiOversold: p.rsiOversold ?? 30,
    useElliott: Boolean(
      p.useElliott || p.strategies?.some((s) => String(s).toLowerCase().includes('elliott'))
    ),
    elliottZigzagPct: p.elliottZigzagPct ?? 1.5,
    elliottPivotBars: p.elliottPivotBars ?? 3,
    elliottClusterTolerancePct: p.elliottClusterTolerancePct ?? 0.6,
    elliottRequireConfirmation: p.elliottRequireConfirmation ?? true,
    useTema: Boolean(
      p.useTema || p.strategies?.some((s) => String(s).toLowerCase() === 'tema')
    ),
    temaPeriod: p.temaPeriod ?? 9,
    temaLongBars: p.temaLongBars ?? 3,
    temaShortBars: p.temaShortBars ?? 1,
    temaFlatExitBars: p.temaFlatExitBars ?? 0,
    ...(isFutures
      ? {
          maxContracts: p.maxContracts,
          closeBeforeExpirationDays: p.closeBeforeExpirationDays ?? 1,
          autoCloseOnExpiration: p.autoCloseOnExpiration ?? true,
          avoidClearingMinutes: p.avoidClearingMinutes ?? 2,
          allowMinOneContract: p.allowMinOneContract ?? false,
          fallbackStepPrice: p.fallbackStepPrice,
          fallbackInitialMargin: p.fallbackInitialMargin,
        }
      : {}),
  };
}

export const SharedBacktestModal: React.FC<SharedBacktestModalProps> = ({
  shareToken,
  marketplaceId,
  savedBacktestId,
  onClose,
  isAuthenticated,
  onApplyStrategy,
}) => {
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [record, setRecord] = useState<SavedBacktestRecord | null>(null);
  const [activeTab, setActiveTab] = useState<'equity' | 'candles' | 'trades'>('equity');
  const [tradesViewMode, setTradesViewMode] = useState<'trades' | 'fills'>('trades');
  const [copiedLink, setCopiedLink] = useState(false);
  const [showPngModal, setShowPngModal] = useState(false);

  const activeSourceKey = shareToken || marketplaceId || savedBacktestId || null;

  useEffect(() => {
    if (!activeSourceKey) {
      setRecord(null);
      setErrorMsg(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setErrorMsg(null);
    setRecord(null);
    setActiveTab('equity');

    const loader = shareToken
      ? botApiService.getSharedBacktest(shareToken)
      : marketplaceId
        ? botApiService.getMarketplaceBacktest(marketplaceId)
        : botApiService.getSavedBacktestById(savedBacktestId as string);

    loader.then((res) => {
      if (cancelled) return;
      setLoading(false);
      if (!res.success || !res.data) {
        setErrorMsg(res.error || 'Бэктест не найден или доступ к нему закрыт автором.');
        return;
      }
      setRecord(res.data);
    });

    return () => {
      cancelled = true;
    };
  }, [activeSourceKey, shareToken, marketplaceId, savedBacktestId]);

  if (!activeSourceKey) return null;

  const report = record?.report;
  const summary = report?.summary;
  const priceScale = report?.dataset?.price_scale ?? 2;
  const isFuturesReport = record?.strategy === 'futures' || Boolean(report?.dataset?.is_futures);
  const canViewConfig = Boolean(record && (record.includeConfig || record.isOwner));
  const canCopyShareLink = Boolean(record && record.shareToken && (record.isPublic || record.isOwner));

  const handleCopyShareUrl = async () => {
    if (!record) return;
    const url = `${window.location.origin}/?backtest=${encodeURIComponent(record.shareToken)}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2200);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleDownloadCsv = () => {
    if (!report || !record) return;
    const rows =
      tradesViewMode === 'trades'
        ? [
            ['#', 'Сторона', 'Вход (UTC)', 'Выход (UTC)', 'Цена входа', 'Цена выхода', 'Кол-во', 'Причина', 'Комиссия (RUB)', 'P&L (RUB)', isFuturesReport ? 'P&L (% ГО)' : 'P&L (%)'],
            ...report.trades.map((t) => [
              t.id,
              t.side,
              t.entry_time,
              t.exit_time,
              t.entry_price,
              t.exit_price,
              t.quantity,
              formatTradeReason(t),
              t.commission,
              t.pnl_rub,
              t.pnl_pct,
            ]),
          ]
        : [
            ['Время (UTC)', 'Сторона', 'Цена', 'Кол-во', 'Комиссия (RUB)', 'Realized P&L (RUB)', 'Тип'],
            ...report.fills.map((f) => [
              f.time || f.createdAt || '',
              f.side,
              f.price,
              f.quantity,
              f.commission,
              f.realized_pnl ?? 0,
              f.tradeType || f.order_type || '',
            ]),
          ];

    const csv = rows.map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(';')).join('\n');
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `shared_backtest_${record.ticker}_${record.strategy}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <>
      <div
        className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4 overflow-y-auto animate-fadeIn"
        role="dialog"
        aria-modal="true"
        aria-label="Публичный отчёт бэктеста"
      >
        <div className="w-full max-w-6xl max-h-[94vh] bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-2xl shadow-2xl flex flex-col overflow-hidden animate-scaleUp">
          {/* HEADER */}
          <div className="px-5 py-4 border-b border-gray-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 shrink-0">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <FlaskConical className="w-5 h-5 text-indigo-600 dark:text-indigo-400 shrink-0" />
                <h2 className="text-lg font-bold text-gray-900 dark:text-white truncate">
                  {record ? record.title : 'Общий отчёт бэктеста'}
                </h2>
              </div>

              {record && (
                <div className="text-xs text-gray-500 dark:text-slate-400 mt-1 flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1 font-medium text-gray-700 dark:text-slate-200">
                    <UserIcon className="w-3.5 h-3.5" />
                    {record.authorName}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-semibold text-gray-800 dark:text-slate-200">
                    {record.ticker} ({record.timeframe})
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {record.strategy === 'futures'
                      ? 'Futures (FORTS)'
                      : record.strategy === 'multik'
                        ? 'Multik'
                        : 'Antigeil'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{MODE_LABELS[record.mode] || record.mode}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    {record.startDate} — {record.endDate}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="inline-flex items-center gap-1 font-mono">
                    <Eye className="w-3.5 h-3.5" />
                    {record.viewsCount}
                  </span>
                </div>
              )}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {record && report && (
                <>
                  {canCopyShareLink && (
                    <button
                      type="button"
                      onClick={handleCopyShareUrl}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700 cursor-pointer whitespace-nowrap"
                    >
                      {copiedLink ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-500" />
                          <span>Скопировано</span>
                        </>
                      ) : (
                        <>
                          <Share2 className="w-3.5 h-3.5" />
                          <span>Ссылка</span>
                        </>
                      )}
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => setShowPngModal(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700 cursor-pointer whitespace-nowrap"
                  >
                    <ImageIcon className="w-3.5 h-3.5" />
                    <span>Карточка PNG</span>
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={onClose}
                aria-label="Закрыть общий отчёт"
                className="p-2 rounded-xl text-gray-500 hover:text-gray-900 dark:text-slate-400 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>

          {/* BODY */}
          <div className="flex-1 overflow-y-auto p-5 space-y-5">
            {loading && (
              <div className="py-16 flex flex-col items-center justify-center gap-3 text-sm text-gray-500 dark:text-slate-400">
                <Loader2 className="w-8 h-8 animate-spin text-indigo-600 dark:text-indigo-400" />
                <span>Загружаем отчёт бэктеста...</span>
              </div>
            )}

            {!loading && errorMsg && (
              <div className="p-6 rounded-xl border border-rose-200 dark:border-rose-900/70 bg-rose-50 dark:bg-rose-950/40 text-center space-y-2 max-w-lg mx-auto my-8">
                <AlertTriangle className="w-8 h-8 text-rose-600 dark:text-rose-400 mx-auto" />
                <div className="text-sm font-bold text-rose-900 dark:text-rose-100">
                  Не удалось открыть отчёт
                </div>
                <p className="text-xs text-rose-700 dark:text-rose-300">{errorMsg}</p>
              </div>
            )}

            {!loading && record && report && summary && (
              <div className="space-y-4">
                {/* Strategy Params or Hidden Notice */}
                {canViewConfig ? (
                  <div className="p-3.5 rounded-xl border border-indigo-200/80 dark:border-indigo-900/60 bg-indigo-50/50 dark:bg-indigo-950/30 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-700 dark:text-slate-300">
                      <span className="font-semibold text-indigo-700 dark:text-indigo-300">
                        Параметры стратегии:
                      </span>
                      {record.strategy === 'antigeil' ? (
                        <span className="font-mono tabular-nums">
                          Бюджет E: {(record.params.E ?? summary.initial_cash).toLocaleString('ru-RU')} ₽ · Шаг −{record.params.P ?? 1.5}% · Множитель {record.params.C ?? 0.8}x · Тейк +{record.params.Z ?? 0.8}%
                        </span>
                      ) : (
                        <span className="font-mono tabular-nums">
                          {(record.params.tradeMode || 'both').toUpperCase()} · {formatStrategyList(record.params.strategies)} · MA {record.params.fastPeriod ?? 9}/{record.params.slowPeriod ?? 21} · Стоп {record.params.adverseExitPercent ?? 0.7}%{record.strategy === 'futures' ? ' ГО' : ''}
                          {(record.params.useElliott || record.params.strategies?.some((s) => String(s).toLowerCase().includes('elliott'))) && (
                            <>
                              {` · Эллиотт ZZ ${record.params.elliottZigzagPct ?? 1.5}% (Pivot ${record.params.elliottPivotBars ?? 3}, ±${record.params.elliottClusterTolerancePct ?? 0.6}%)`}
                            </>
                          )}
                          {(record.params.useTema || record.params.strategies?.some((s) => String(s).toLowerCase() === 'tema')) && (
                            <>
                              {` · TEMA(${record.params.temaPeriod ?? 9}) L:${record.params.temaLongBars ?? 3} / S:${record.params.temaShortBars ?? 1}${Number(record.params.temaFlatExitBars) > 0 ? ` / Флэт:${record.params.temaFlatExitBars}` : ''}`}
                            </>
                          )}
                          {(Number(record.params.maHysteresis) > 0 || Number(record.params.macdHysteresis) > 0) && (
                            <>
                              {Number(record.params.maHysteresis) > 0 ? ` · Гист. MA ±${record.params.maHysteresis}` : ''}
                              {Number(record.params.macdHysteresis) > 0 ? ` · Гист. MACD ±${record.params.macdHysteresis}` : ''}
                              {record.strategy === 'futures' ? ' пт.' : ' ₽'}
                            </>
                          )}
                          {record.strategy === 'futures' && (
                            <>
                              {typeof record.params.maxContracts === 'number' && record.params.maxContracts > 0
                                ? ` · Макс. контр.: ${record.params.maxContracts}`
                                : ''}
                              {` · Клиринг: ${record.params.avoidClearingMinutes ?? 2} мин`}
                              {` · До эксп.: ${record.params.closeBeforeExpirationDays ?? 1} дн.`}
                              {record.params.autoCloseOnExpiration ? ' · Автозакрытие к эксп.' : ''}
                            </>
                          )}
                        </span>
                      )}
                    </div>

                    {onApplyStrategy && (
                      <button
                        type="button"
                        onClick={() => onApplyStrategy(buildBotConfigFromBacktestParams(record))}
                        className="px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 shadow-xs cursor-pointer whitespace-nowrap"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        <span>
                          {isAuthenticated
                            ? 'Применить стратегию в Мастере'
                            : 'Войти и создать робота'}
                        </span>
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="p-3 rounded-xl border border-gray-200 dark:border-slate-800 bg-gray-50 dark:bg-slate-800/40 flex items-center gap-2 text-xs text-gray-600 dark:text-slate-400">
                    <Lock className="w-4 h-4 text-gray-400 dark:text-slate-500 shrink-0" />
                    <span>
                      {marketplaceId
                        ? 'Автор открыл просмотр графиков, доходности и сделок бэктеста, но точные настройки стратегии скрыты до покупки шаблона в Маркетплейсе.'
                        : 'Автор открыл просмотр графиков и итоговых метрик, но скрыл точные настройки параметров стратегии.'}
                    </span>
                  </div>
                )}

                {Array.isArray(report.warnings) && report.warnings.length > 0 && (
                  <div className="p-3 rounded-xl border border-amber-200/80 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/25 space-y-1.5 text-xs">
                    <div className="font-semibold text-amber-900 dark:text-amber-200 flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                      <span>Ограничения и допущения моделирования</span>
                    </div>
                    <ul className="space-y-1 text-[11px] text-amber-900/90 dark:text-amber-200/90">
                      {report.warnings.map((w, idx) => (
                        <li key={`${w.code}_${idx}`} className="flex items-start gap-1.5 leading-snug">
                          {w.severity === 'warn' ? (
                            <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                          ) : (
                            <Info className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400 shrink-0 mt-0.5" />
                          )}
                          <span>
                            <strong className="font-semibold">{w.title}:</strong> {w.message}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* 5-Column KPI Strip */}
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 border border-gray-200 dark:border-slate-800 rounded-xl divide-y sm:divide-y-0 sm:divide-x divide-gray-200 dark:divide-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
                  <div className="p-3.5">
                    <div className="text-[11px] text-gray-500 dark:text-slate-400">Чистая прибыль</div>
                    <div
                      className={`text-lg font-bold font-mono tabular-nums mt-0.5 ${
                        summary.net_profit_rub >= 0
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-rose-600 dark:text-rose-400'
                      }`}
                    >
                      {summary.net_profit_rub >= 0 ? '+' : ''}
                      {summary.net_profit_rub.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽
                    </div>
                    <div className="text-[11px] font-mono tabular-nums text-gray-500 dark:text-slate-400">
                      {summary.net_profit_pct >= 0 ? '+' : ''}
                      {summary.net_profit_pct.toFixed(2)}% к капиталу
                    </div>
                  </div>

                  <div className="p-3.5">
                    <div className="text-[11px] text-gray-500 dark:text-slate-400">Buy &amp; Hold за период</div>
                    <div
                      className={`text-lg font-bold font-mono tabular-nums mt-0.5 ${
                        summary.buy_and_hold_pct >= 0
                          ? 'text-gray-900 dark:text-white'
                          : 'text-rose-600 dark:text-rose-400'
                      }`}
                    >
                      {summary.buy_and_hold_pct >= 0 ? '+' : ''}
                      {summary.buy_and_hold_pct.toFixed(2)}%
                    </div>
                    <div className="text-[11px] font-mono tabular-nums text-gray-500 dark:text-slate-400">
                      Итог: {summary.final_equity.toLocaleString('ru-RU', { maximumFractionDigits: 0 })} ₽
                    </div>
                  </div>

                  <div className="p-3.5">
                    <div className="text-[11px] text-gray-500 dark:text-slate-400">Макс. просадка</div>
                    <div className="text-lg font-bold font-mono tabular-nums text-rose-600 dark:text-rose-400 mt-0.5">
                      -{summary.max_drawdown_pct.toFixed(2)}%
                    </div>
                    <div className="text-[11px] font-mono tabular-nums text-gray-500 dark:text-slate-400">
                      -{summary.max_drawdown_rub.toLocaleString('ru-RU', { maximumFractionDigits: 0 })} ₽
                    </div>
                  </div>

                  <div className="p-3.5">
                    <div className="text-[11px] text-gray-500 dark:text-slate-400">Win Rate / Profit Factor</div>
                    <div className="text-lg font-bold font-mono tabular-nums text-gray-900 dark:text-white mt-0.5">
                      {summary.win_rate_pct.toFixed(1)}%
                    </div>
                    <div className="text-[11px] font-mono tabular-nums text-gray-500 dark:text-slate-400">
                      PF: {summary.profit_factor === 999 ? '∞' : (summary.profit_factor ?? 0).toFixed(2)} ({summary.win_trades}W / {summary.loss_trades}L)
                    </div>
                  </div>

                  <div className="p-3.5 col-span-2 sm:col-span-1">
                    <div className="text-[11px] text-gray-500 dark:text-slate-400">
                      {record.strategy === 'antigeil' ? 'Циклов / Исполнений' : 'Сделок / Исполнений'}
                    </div>
                    <div className="text-lg font-bold font-mono tabular-nums text-indigo-600 dark:text-indigo-400 mt-0.5">
                      {record.strategy === 'antigeil' ? (summary.cycles_completed ?? summary.total_trades) : summary.total_trades}{' '}
                      <span className="text-xs font-normal text-gray-400 dark:text-slate-500">
                        / {summary.total_fills}
                      </span>
                    </div>
                    <div className="text-[11px] font-mono tabular-nums text-gray-500 dark:text-slate-400">
                      Комиссия: {summary.total_commission_rub.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽
                      {report.commission_info?.mode === 'per_contract'
                        ? ` (${report.commission_info.per_contract_rub.toFixed(2)}+${report.commission_info.exchange_fee_rub.toFixed(2)} ₽)`
                        : ''}
                    </div>
                  </div>
                </div>

                {/* Strategy & FORTS Contract Summary Line */}
                <div className="px-4 py-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/50 border border-gray-200/80 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 text-xs">
                  {record.strategy === 'antigeil' ? (
                    <div className="flex flex-wrap items-center gap-4 text-gray-700 dark:text-slate-300 font-mono tabular-nums">
                      <span>
                        Макс. шаг сетки: <strong>#{summary.max_step_reached ?? 0}</strong>
                      </span>
                      <span>
                        Ср. цикл: <strong>{(summary.avg_cycle_duration_hours ?? 0).toFixed(1)} ч</strong>
                      </span>
                      <span>
                        Макс. цикл: <strong>{(summary.max_cycle_duration_hours ?? 0).toFixed(1)} ч</strong>
                      </span>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-4 text-gray-700 dark:text-slate-300 font-mono tabular-nums">
                      <span>
                        LONG: <strong>{summary.long_trades ?? 0}</strong> ({(summary.long_pnl_rub ?? 0) >= 0 ? '+' : ''}
                        {(summary.long_pnl_rub ?? 0).toFixed(0)} ₽)
                      </span>
                      <span>
                        SHORT: <strong>{summary.short_trades ?? 0}</strong> ({(summary.short_pnl_rub ?? 0) >= 0 ? '+' : ''}
                        {(summary.short_pnl_rub ?? 0).toFixed(0)} ₽)
                      </span>
                      {isFuturesReport && (
                        <>
                          {typeof summary.initial_margin === 'number' && summary.initial_margin > 0 && (
                            <span>
                              ГО: <strong>{summary.initial_margin.toLocaleString('ru-RU', { maximumFractionDigits: 0 })} ₽</strong>
                            </span>
                          )}
                          {typeof summary.step_price === 'number' && summary.step_price > 0 && (
                            <span>
                              Шаг/ст.шага: <strong>{summary.price_step ?? report.dataset.price_step}/{summary.step_price} ₽</strong>
                            </span>
                          )}
                          {(summary.expiration_date || report.dataset.expiration_date) && (
                            <span>
                              Эксп.: <strong>{summary.expiration_date || report.dataset.expiration_date}</strong>
                            </span>
                          )}
                          {typeof summary.clearing_settlements_count === 'number' && summary.clearing_settlements_count > 0 && (
                            <span>
                              Клиринги: <strong>{summary.clearing_settlements_count}</strong>{' '}
                              (ВМ: <strong>{(summary.clearing_settled_vm_rub ?? 0) >= 0 ? '+' : ''}{(summary.clearing_settled_vm_rub ?? 0).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽</strong>)
                            </span>
                          )}
                        </>
                      )}
                      {summary.exit_reasons && Object.keys(summary.exit_reasons).length > 0 && (
                        <span className="font-sans text-gray-500 dark:text-slate-400">
                          Выходы:{' '}
                          {Object.entries(summary.exit_reasons)
                            .map(([r, cnt]) => `${formatExitReason(r)}: ${cnt}`)
                            .join(' · ')}
                        </span>
                      )}
                    </div>
                  )}

                  {summary.open_position_at_end && (
                    <div className="text-xs font-mono tabular-nums text-amber-700 dark:text-amber-300">
                      Открыта позиция на конец периода: {summary.open_position_at_end.side.toUpperCase()}{' '}
                      {summary.open_position_at_end.quantity} {isFuturesReport ? 'контр.' : 'шт.'} @{' '}
                      {formatMoexPrice(summary.open_position_at_end.average_price, priceScale)} {isFuturesReport ? 'пт.' : '₽'} (
                      {summary.open_position_at_end.unrealized_pnl_rub >= 0 ? '+' : ''}
                      {summary.open_position_at_end.unrealized_pnl_rub.toFixed(2)} ₽)
                    </div>
                  )}
                </div>

                {canViewConfig && (report.elliott || summary.elliott) && (
                  <div className="px-4 py-2.5 rounded-xl bg-amber-50/60 dark:bg-amber-950/25 border border-amber-200/80 dark:border-amber-900/50 flex flex-wrap items-center justify-between gap-3 text-xs">
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-amber-950 dark:text-amber-200 font-mono tabular-nums">
                      <span className="font-sans font-semibold text-amber-800 dark:text-amber-300">
                        Эллиотт: {formatElliottPatternName((report.elliott || summary.elliott)?.pattern_type, (report.elliott || summary.elliott)?.sub_type)}
                        {(report.elliott || summary.elliott)?.pattern_direction === 'up'
                          ? ' ↑'
                          : (report.elliott || summary.elliott)?.pattern_direction === 'down'
                            ? ' ↓'
                            : ''}
                      </span>
                      {(report.elliott || summary.elliott)?.current_wave && (
                        <span>
                          Волна: <strong>W{(report.elliott || summary.elliott)?.current_wave}</strong>
                        </span>
                      )}
                      {(report.elliott || summary.elliott)?.invalidation_price != null && (
                        <span>
                          Отмена:{' '}
                          <strong className="text-rose-600 dark:text-rose-400">
                            {formatMoexPrice((report.elliott || summary.elliott)!.invalidation_price!, priceScale)} {isFuturesReport ? 'пт.' : '₽'}
                          </strong>
                        </span>
                      )}
                      {(report.elliott || summary.elliott)?.primary_cluster && (
                        <span>
                          Кластер:{' '}
                          <strong>
                            {formatMoexPrice((report.elliott || summary.elliott)!.primary_cluster!.low_price, priceScale)}–
                            {formatMoexPrice((report.elliott || summary.elliott)!.primary_cluster!.high_price, priceScale)}
                          </strong>
                        </span>
                      )}
                    </div>
                  </div>
                )}

                {/* VIEW TABS */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-1 p-1 rounded-xl bg-gray-100 dark:bg-slate-800 border border-gray-200/70 dark:border-slate-700/70">
                    <button
                      type="button"
                      onClick={() => setActiveTab('equity')}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer flex items-center gap-1.5 ${
                        activeTab === 'equity'
                          ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white shadow-2xs'
                          : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
                      }`}
                    >
                      <Activity className="w-3.5 h-3.5" />
                      <span>Кривая капитала</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab('candles')}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer flex items-center gap-1.5 ${
                        activeTab === 'candles'
                          ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white shadow-2xs'
                          : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
                      }`}
                    >
                      <BarChart3 className="w-3.5 h-3.5" />
                      <span>График цены и сделок</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab('trades')}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer flex items-center gap-1.5 ${
                        activeTab === 'trades'
                          ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white shadow-2xs'
                          : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
                      }`}
                    >
                      <span>Журнал сделок ({report.trades.length})</span>
                    </button>
                  </div>

                  {activeTab === 'trades' && (
                    <div className="flex items-center gap-2">
                      <div className="flex items-center gap-1 p-0.5 rounded-lg bg-gray-100 dark:bg-slate-800 border border-gray-200 dark:border-slate-700">
                        <button
                          type="button"
                          onClick={() => setTradesViewMode('trades')}
                          className={`px-2.5 py-1 rounded-md text-[11px] font-medium cursor-pointer ${
                            tradesViewMode === 'trades'
                              ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white'
                              : 'text-gray-500 dark:text-slate-400'
                          }`}
                        >
                          Циклы / Сделки ({report.trades.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => setTradesViewMode('fills')}
                          className={`px-2.5 py-1 rounded-md text-[11px] font-medium cursor-pointer ${
                            tradesViewMode === 'fills'
                              ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white'
                              : 'text-gray-500 dark:text-slate-400'
                          }`}
                        >
                          Все ордера ({report.fills.length})
                        </button>
                      </div>
                      <button
                        type="button"
                        onClick={handleDownloadCsv}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700 cursor-pointer whitespace-nowrap"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>Скачать CSV</span>
                      </button>
                    </div>
                  )}
                </div>

                {/* TAB CONTENT */}
                <div className="p-4 rounded-xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900">
                  {activeTab === 'equity' && (
                    <EquityDrawdownChart
                      points={report.equity_curve}
                      initialCash={summary.initial_cash}
                      priceScale={priceScale}
                      isFutures={isFuturesReport}
                    />
                  )}

                  {activeTab === 'candles' && (
                    <PriceCandlesTradesChart
                      candles={report.candles}
                      fills={report.fills}
                      priceScale={priceScale}
                      rsiOverbought={summary.rsi_overbought ?? record?.params?.rsiOverbought}
                      rsiOversold={summary.rsi_oversold ?? record?.params?.rsiOversold}
                      elliott={canViewConfig ? (report.elliott ?? summary.elliott ?? null) : null}
                    />
                  )}

                  {activeTab === 'trades' && (
                    <div className="overflow-x-auto max-h-80">
                      {tradesViewMode === 'trades' ? (
                        report.trades.length === 0 ? (
                          <div className="py-10 text-center text-xs text-gray-500 dark:text-slate-400">
                            За выбранный период не было полностью завершённых сделок.
                          </div>
                        ) : (
                          <table className="w-full text-left text-xs">
                            <thead className="bg-gray-50 dark:bg-slate-800/80 text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-700 sticky top-0">
                              <tr>
                                <th className="py-2.5 px-3">#</th>
                                <th className="py-2.5 px-3">Сторона</th>
                                <th className="py-2.5 px-3">Вход (МСК)</th>
                                <th className="py-2.5 px-3">Выход (МСК)</th>
                                <th className="py-2.5 px-3 text-right">Цена входа</th>
                                <th className="py-2.5 px-3 text-right">Цена выхода</th>
                                <th className="py-2.5 px-3 text-right">{isFuturesReport ? 'Контр.' : 'Шт.'}</th>
                                <th className="py-2.5 px-3">Причина</th>
                                <th className="py-2.5 px-3 text-right">Комиссия</th>
                                <th className="py-2.5 px-3 text-right">
                                  {isFuturesReport ? 'P&L (ROE ГО %)' : 'P&L'}
                                </th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-gray-100 dark:divide-slate-800 font-mono tabular-nums">
                              {report.trades.map((tr) => (
                                <tr key={tr.id} className="hover:bg-gray-50 dark:hover:bg-slate-800/50">
                                  <td className="py-2 px-3 text-gray-500 dark:text-slate-400">{tr.id}</td>
                                  <td className="py-2 px-3 font-semibold text-gray-800 dark:text-slate-200">
                                    {tr.side}
                                    {tr.steps_used && tr.steps_used > 1 ? ` (${tr.steps_used} ш.)` : ''}
                                  </td>
                                  <td className="py-2 px-3 text-gray-600 dark:text-slate-300">
                                    {formatMskFull(tr.entry_time || tr.entry_ts_ms)}
                                  </td>
                                  <td className="py-2 px-3 text-gray-600 dark:text-slate-300">
                                    {formatMskFull(tr.exit_time || tr.exit_ts_ms)}
                                  </td>
                                  <td className="py-2 px-3 text-right">
                                    {formatMoexPrice(tr.entry_price, priceScale)}
                                  </td>
                                  <td className="py-2 px-3 text-right">
                                    {formatMoexPrice(tr.exit_price, priceScale)}
                                  </td>
                                  <td className="py-2 px-3 text-right">{tr.quantity}</td>
                                  <td className="py-2 px-3 font-sans text-gray-600 dark:text-slate-300 whitespace-nowrap">
                                    {formatTradeReason(tr)}
                                  </td>
                                  <td className="py-2 px-3 text-right text-gray-500 dark:text-slate-400">
                                    {tr.commission.toFixed(2)} ₽
                                  </td>
                                  <td
                                    className={`py-2 px-3 text-right font-semibold ${
                                      tr.pnl_rub >= 0
                                        ? 'text-emerald-600 dark:text-emerald-400'
                                        : 'text-rose-600 dark:text-rose-400'
                                    }`}
                                  >
                                    {tr.pnl_rub >= 0 ? '+' : ''}
                                    {tr.pnl_rub.toFixed(2)} ₽ ({tr.pnl_pct >= 0 ? '+' : ''}
                                    {tr.pnl_pct.toFixed(2)}%)
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )
                      ) : (
                        <table className="w-full text-left text-xs">
                          <thead className="bg-gray-50 dark:bg-slate-800/80 text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-700 sticky top-0">
                            <tr>
                              <th className="py-2.5 px-3">Время (МСК)</th>
                              <th className="py-2.5 px-3">Операция</th>
                              <th className="py-2.5 px-3 text-right">Цена</th>
                              <th className="py-2.5 px-3 text-right">Кол-во</th>
                              <th className="py-2.5 px-3 text-right">Сумма</th>
                              <th className="py-2.5 px-3 text-right">Комиссия</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-gray-100 dark:divide-slate-800 font-mono tabular-nums">
                            {report.fills.map((fl, i) => (
                              <tr key={i} className="hover:bg-gray-50 dark:hover:bg-slate-800/50">
                                <td className="py-2 px-3 text-gray-600 dark:text-slate-300">
                                  {formatMskFull(fl.time || fl.createdAt || fl.ts_ms)}
                                </td>
                                <td
                                  className={`py-2 px-3 font-semibold ${
                                    fl.side === 'BUY'
                                      ? 'text-emerald-600 dark:text-emerald-400'
                                      : 'text-rose-600 dark:text-rose-400'
                                  }`}
                                >
                                  {fl.side}
                                  {fl.step !== undefined ? ` (шаг ${fl.step})` : ''}
                                </td>
                                <td className="py-2 px-3 text-right">
                                  {formatMoexPrice(fl.price, priceScale)} {isFuturesReport ? 'пт.' : '₽'}
                                </td>
                                <td className="py-2 px-3 text-right">{fl.quantity}</td>
                                <td className="py-2 px-3 text-right">
                                  {(fl.notional ?? fl.price * fl.quantity).toLocaleString('ru-RU', {
                                    maximumFractionDigits: 2,
                                  })}{' '}
                                  ₽
                                </td>
                                <td className="py-2 px-3 text-right text-gray-500 dark:text-slate-400">
                                  {Number(fl.commission || 0).toFixed(2)} ₽
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* FOOTER */}
          <div className="px-5 py-3 border-t border-gray-200 dark:border-slate-800 bg-gray-50/70 dark:bg-slate-800/40 flex items-center justify-between gap-3 shrink-0">
            <div className="text-[11px] text-gray-500 dark:text-slate-400">
              Публичный отчёт исторического бэктеста BOTIK PRO. Результаты в прошлом не гарантируют будущую доходность.
            </div>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold text-gray-700 dark:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-700 transition-colors cursor-pointer shrink-0"
            >
              Закрыть
            </button>
          </div>
        </div>
      </div>

      {record && report && (
        <BacktestPngCardModal
          isOpen={showPngModal}
          onClose={() => setShowPngModal(false)}
          report={report}
          title={record.title}
          authorName={record.authorName}
          startDate={record.startDate}
          endDate={record.endDate}
        />
      )}
    </>
  );
};
