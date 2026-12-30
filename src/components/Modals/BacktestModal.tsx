import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Bookmark,
  BookmarkCheck,
  Calendar,
  Check,
  Clock,
  Copy,
  Download,
  ExternalLink,
  FlaskConical,
  Globe,
  History,
  Image as ImageIcon,
  Info,
  Loader2,
  Lock,
  Play,
  Share2,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { BotConfig, SUPPORTED_BROKERS } from '../../types/bot';
import {
  BacktestCapabilities,
  BacktestJobSnapshot,
  BacktestModeId,
  BacktestReport,
  BacktestRunRequest,
  BacktestStrategyType,
  BacktestTimeframe,
  SavedBacktestMeta,
} from '../../types/backtest';
import { botApiService } from '../../services/botApiService';
import { EquityDrawdownChart, PriceCandlesTradesChart } from './BacktestCharts';
import { BacktestPngCardModal } from './BacktestPngCardModal';
import { formatMoexPrice } from '../../utils/formatPrice';
import { formatExitReason, formatTradeReason } from '../../utils/backtestReason';
import { formatElliottPatternName, formatStrategyList } from '../../utils/elliottDisplay';
import { AntigeilForwardGridCard } from '../Backtest/AntigeilForwardGridCard';

interface BacktestModalProps {
  isOpen: boolean;
  onClose: () => void;
  config: Partial<BotConfig>;
  sourceBotId?: string;
  variant?: 'modal' | 'page';
  controlledSection?: 'runner' | 'history';
  onSectionChange?: (section: 'runner' | 'history') => void;
  onSavedCountChange?: (count: number) => void;
  topSlot?: React.ReactNode;
  configResetKey?: string;
  hideStrategyOverrides?: boolean;
}

const FALLBACK_CAPABILITIES: BacktestCapabilities = {
  modes: [
    {
      id: 'tf_closed',
      label: 'По закрытым свечам ТФ (до 1 года)',
      description:
        'Индикаторы по закрытым свечам выбранного ТФ; Breakeven, Adverse Exit и Тейк проверяются на младшем ТФ при выходе за пороги.',
      maxRangeDays: 365,
      defaultDays: 90,
      speedHint: '0.3–2 сек',
    },
    {
      id: 'm1_fast',
      label: 'По минутным свечам (быстрый)',
      description: 'Внутриминутный путь цены O → L/H → H/L → C. Подходит для длинных периодов.',
      maxRangeDays: 90,
      defaultDays: 14,
      speedHint: '1–4 сек',
    },
    {
      id: 'm1_liquidity',
      label: 'Гибридный M1 + спред и объём',
      description: 'Микро-тики внутри M1 с учётом спреда, проскальзывания и объёма бара.',
      maxRangeDays: 30,
      defaultDays: 7,
      speedHint: '2–8 сек',
    },
    {
      id: 'ticks_real',
      label: 'Тиковый (реальные сделки биржи)',
      description: 'Сведение лимиток, стопов и тейков по реальным биржевым сделкам AllTrades.',
      maxRangeDays: 7,
      defaultDays: 2,
      speedHint: '3–15 сек',
    },
  ],
  timeframes: ['M1', 'M5', 'M10', 'M15', 'M30', 'H1', 'H4', 'D', 'W'],
  brokerCommissions: {
    bcs: 0.0003,
    tinkoff: 0.0004,
    tbank: 0.0004,
    finam: 0.00035,
    alor: 0.0003,
    paper: 0.0004,
  },
  brokerFuturesCommissions: {
    bcs: 0.00025,
    tinkoff: 0.0004,
    tbank: 0.0004,
    finam: 0.00025,
    alor: 0.0002,
    paper: 0.0004,
  },
  brokerFuturesTariffs: {
    bcs: [
      { id: 'bcs_percent', label: 'БКС Процентный (0.025%)', mode: 'percent', commissionPercent: 0.025, exchangeFeePerContract: 0 },
      { id: 'bcs_per_contract', label: 'БКС За контракт (3 ₽ + сбор 1.5 ₽)', mode: 'per_contract', commissionPerContract: 3.0, exchangeFeePerContract: 1.5 },
    ],
    tinkoff: [
      { id: 'tbank_investor', label: 'Т-Банк Инвестор (0.04%)', mode: 'percent', commissionPercent: 0.04, exchangeFeePerContract: 0 },
      { id: 'tbank_trader', label: 'Т-Банк Трейдер (0.015%)', mode: 'percent', commissionPercent: 0.015, exchangeFeePerContract: 0 },
      { id: 'tbank_premium', label: 'Т-Банк Премиум (0.01%)', mode: 'percent', commissionPercent: 0.01, exchangeFeePerContract: 0 },
    ],
    tbank: [
      { id: 'tbank_investor', label: 'Т-Банк Инвестор (0.04%)', mode: 'percent', commissionPercent: 0.04, exchangeFeePerContract: 0 },
      { id: 'tbank_trader', label: 'Т-Банк Трейдер (0.015%)', mode: 'percent', commissionPercent: 0.015, exchangeFeePerContract: 0 },
      { id: 'tbank_premium', label: 'Т-Банк Премиум (0.01%)', mode: 'percent', commissionPercent: 0.01, exchangeFeePerContract: 0 },
    ],
    finam: [
      { id: 'finam_percent', label: 'Финам Процентный (0.025%)', mode: 'percent', commissionPercent: 0.025, exchangeFeePerContract: 0 },
      { id: 'finam_per_contract', label: 'Финам За контракт (1.77 ₽ + сбор 1.5 ₽)', mode: 'per_contract', commissionPerContract: 1.77, exchangeFeePerContract: 1.5 },
    ],
    alor: [
      { id: 'alor_percent', label: 'Алор Процентный (0.02%)', mode: 'percent', commissionPercent: 0.02, exchangeFeePerContract: 0 },
      { id: 'alor_per_contract', label: 'Алор За контракт (1.5 ₽ + сбор 1.5 ₽)', mode: 'per_contract', commissionPerContract: 1.5, exchangeFeePerContract: 1.5 },
    ],
    paper: [
      { id: 'paper_default', label: 'Симуляция (0.04%)', mode: 'percent', commissionPercent: 0.04, exchangeFeePerContract: 0 },
    ],
  },
  limits: {
    maxConcurrentGlobal: 3,
    maxConcurrentPerUser: 1,
    rateLimitMaxRuns: 15,
    rateLimitWindowSeconds: 300,
  },
};

function resolveDefaultCommissionPct(
  caps: BacktestCapabilities,
  brokerId: string,
  isFutures: boolean
): number {
  const rate = isFutures
    ? (caps.brokerFuturesCommissions?.[brokerId] ?? 0.00025)
    : (caps.brokerCommissions[brokerId] ?? 0.0004);
  return Number((rate * 100).toFixed(4));
}

function getMskDateStr(offsetDays = 0): string {
  const mskMs = Date.now() + 3 * 3600 * 1000 + offsetDays * 86400 * 1000;
  const d = new Date(mskMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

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

const TICKS_SOURCE_LABELS: Record<string, string> = {
  h1_ohlc: 'Часовые свечи H1 (OHLC, без младшего ТФ)',
  tf_ohlc: 'Свечи ТФ (OHLC, без младшего ТФ)',
  sub_tf_closed: 'Закрытые свечи ТФ + младший ТФ',
  moex_iss_trades: 'MOEX AllTrades (биржевые сделки)',
  alor_history: 'Алор Open API (AllTrades)',
  mixed: 'MOEX / Алор + M1 микро-тики',
  synthetic_from_m1: 'Синтетические микро-тики из M1',
  none: 'Минутные свечи M1',
};

export const BacktestModal: React.FC<BacktestModalProps> = ({
  isOpen,
  onClose,
  config,
  sourceBotId,
  variant = 'modal',
  controlledSection,
  onSectionChange,
  onSavedCountChange,
  topSlot,
  configResetKey,
  hideStrategyOverrides = false,
}) => {
  const isPageMode = variant === 'page';
  const isFuturesBot = config.botType === 'futures';
  const strategy: BacktestStrategyType = isFuturesBot
    ? 'futures'
    : config.botType === 'multik'
      ? 'multik'
      : 'antigeil';
  const ticker = (config.ticker || 'SBER').trim().toUpperCase();

  const [capabilities, setCapabilities] = useState<BacktestCapabilities>(FALLBACK_CAPABILITIES);
  const [mode, setMode] = useState<BacktestModeId>('tf_closed');
  const [endDate, setEndDate] = useState<string>(() => getMskDateStr(0));
  const [startDate, setStartDate] = useState<string>(() =>
    getMskDateStr(strategy === 'antigeil' ? -365 : -90)
  );
  const [timeframe, setTimeframe] = useState<string>(() =>
    strategy === 'antigeil' ? 'H1' : config.timeframe || 'M5'
  );
  const [broker, setBroker] = useState<string>(() => config.broker || 'bcs');
  const [initialCash, setInitialCash] = useState<number>(() =>
    strategy === 'antigeil' ? Math.max(1000, config.E || 50000) : 100000
  );
  const [commissionPct, setCommissionPct] = useState<number>(() =>
    resolveDefaultCommissionPct(FALLBACK_CAPABILITIES, config.broker || 'bcs', isFuturesBot)
  );
  const [commissionMode, setCommissionMode] = useState<'percent' | 'per_contract'>('percent');
  const [commissionPerContract, setCommissionPerContract] = useState<number>(0);
  const [exchangeFeePerContract, setExchangeFeePerContract] = useState<number>(0);
  const [commissionTariff, setCommissionTariff] = useState<string>(() =>
    (FALLBACK_CAPABILITIES.brokerFuturesTariffs?.[config.broker || 'bcs']?.[0]?.id) || ''
  );
  const [spreadSteps, setSpreadSteps] = useState<number>(1);
  const [respectMoexSchedule, setRespectMoexSchedule] = useState<boolean>(true);
  const [showAdvanced, setShowAdvanced] = useState<boolean>(false);

  // Stage 6: FORTS (Futures) simulation overrides
  const [maxContracts, setMaxContracts] = useState<string>(() =>
    config.maxContracts && config.maxContracts > 0 ? String(config.maxContracts) : ''
  );
  const [avoidClearingMinutes, setAvoidClearingMinutes] = useState<number>(
    () => config.avoidClearingMinutes ?? 2
  );
  const [closeBeforeExpirationDays, setCloseBeforeExpirationDays] = useState<number>(
    () => config.closeBeforeExpirationDays ?? 1
  );
  const [autoCloseOnExpiration, setAutoCloseOnExpiration] = useState<boolean>(
    () => config.autoCloseOnExpiration ?? true
  );
  const [allowMinOneContract, setAllowMinOneContract] = useState<boolean>(
    () => Boolean(config.allowMinOneContract)
  );
  const [fallbackStepPrice, setFallbackStepPrice] = useState<string>(() => {
    const v = config.fallbackStepPrice ?? config.stepPrice;
    return v && v > 0 ? String(v) : '';
  });
  const [fallbackInitialMargin, setFallbackInitialMargin] = useState<string>(() => {
    const v = config.fallbackInitialMargin ?? config.initialMargin;
    return v && v > 0 ? String(v) : '';
  });

  // Stage 5: Elliott Wave simulation overrides (Multik & Futures)
  const initialHasElliott = Boolean(
    config.useElliott || config.strategies?.some((s) => String(s).toLowerCase().includes('elliott'))
  );
  const [useElliott, setUseElliott] = useState<boolean>(initialHasElliott);
  const [elliottZigzagPct, setElliottZigzagPct] = useState<number>(() => config.elliottZigzagPct ?? 1.5);
  const [elliottPivotBars, setElliottPivotBars] = useState<number>(() => config.elliottPivotBars ?? 3);
  const [elliottClusterTolerancePct, setElliottClusterTolerancePct] = useState<number>(
    () => config.elliottClusterTolerancePct ?? 0.6
  );
  const [elliottRequireConfirmation, setElliottRequireConfirmation] = useState<boolean>(
    () => config.elliottRequireConfirmation ?? true
  );

  // TEMA simulation overrides (Multik & Futures)
  const initialHasTema = Boolean(
    config.useTema || config.strategies?.some((s) => String(s).toLowerCase() === 'tema')
  );
  const [useTema, setUseTema] = useState<boolean>(initialHasTema);
  const [temaPeriod, setTemaPeriod] = useState<number>(() => config.temaPeriod ?? 9);
  const [temaLongBars, setTemaLongBars] = useState<number>(() => config.temaLongBars ?? 3);
  const [temaShortBars, setTemaShortBars] = useState<number>(() => config.temaShortBars ?? 1);
  const [temaFlatExitBars, setTemaFlatExitBars] = useState<number>(() => config.temaFlatExitBars ?? 0);

  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [elapsedSec, setElapsedSec] = useState<number>(0);
  const [jobProgress, setJobProgress] = useState<BacktestJobSnapshot | null>(null);
  const [streamNotice, setStreamNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [report, setReport] = useState<BacktestReport | null>(null);
  const [lastRunParams, setLastRunParams] = useState<BacktestRunRequest | null>(null);
  const [activeResultTab, setActiveResultTab] = useState<'equity' | 'candles' | 'trades'>('equity');
  const [tradesViewMode, setTradesViewMode] = useState<'trades' | 'fills'>('trades');

  // Stage 2: Saved backtests history & save UI state
  const [modalSection, setModalSection] = useState<'runner' | 'history'>('runner');
  const activeSection: 'runner' | 'history' = controlledSection ?? modalSection;
  const setActiveSection = (next: 'runner' | 'history') => {
    setModalSection(next);
    onSectionChange?.(next);
  };
  const [savedList, setSavedList] = useState<SavedBacktestMeta[]>([]);
  const [isHistoryLoading, setIsHistoryLoading] = useState<boolean>(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historySearch, setHistorySearch] = useState<string>('');
  const [loadingSavedId, setLoadingSavedId] = useState<string | null>(null);
  const [deletingSavedId, setDeletingSavedId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [activeSavedRecord, setActiveSavedRecord] = useState<SavedBacktestMeta | null>(null);
  const [showSaveBar, setShowSaveBar] = useState<boolean>(false);
  const [saveTitleInput, setSaveTitleInput] = useState<string>('');
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Stage 3: Share & PNG card export UI state
  const [showSharePanel, setShowSharePanel] = useState<boolean>(false);
  const [isUpdatingShare, setIsUpdatingShare] = useState<boolean>(false);
  const [shareCopied, setShareCopied] = useState<boolean>(false);
  const [showPngCardModal, setShowPngCardModal] = useState<boolean>(false);

  const abortRef = useRef<AbortController | null>(null);
  const activeJobIdRef = useRef<string | null>(null);

  useEffect(() => {
    onSavedCountChange?.(savedList.length);
  }, [savedList.length, onSavedCountChange]);

  const loadSavedHistory = async () => {
    setIsHistoryLoading(true);
    setHistoryError(null);
    const res = await botApiService.getSavedBacktests();
    setIsHistoryLoading(false);
    if (res.success && Array.isArray(res.data)) {
      setSavedList(res.data);
    } else if (res.error) {
      setHistoryError(res.error);
    }
  };

  useEffect(() => {
    if (isOpen && controlledSection === 'history') {
      loadSavedHistory();
    }
  }, [isOpen, controlledSection]);

  useEffect(() => {
    if (!isOpen) return;
    let mounted = true;
    botApiService.getBacktestCapabilities().then((caps) => {
      if (mounted && caps) {
        setCapabilities(caps);
        setCommissionPct(resolveDefaultCommissionPct(caps, broker, isFuturesBot));
      }
    });
    loadSavedHistory();
    return () => {
      mounted = false;
    };
  }, [isOpen]);

  // Sync defaults when modal opens with a new bot/config (in page mode, sync on explicit configResetKey change)
  useEffect(() => {
    if (!isOpen) return;
    setErrorMsg(null);
    setReport(null);
    setLastRunParams(null);
    setActiveSavedRecord(null);
    setShowSaveBar(false);
    setShowSharePanel(false);
    setShareCopied(false);
    setShowPngCardModal(false);
    setSaveError(null);
    if (!isPageMode) {
      setModalSection('runner');
    }
    setConfirmDeleteId(null);
    if (strategy === 'antigeil') {
      setMode('tf_closed');
      setTimeframe('H1');
      setEndDate(getMskDateStr(0));
      setStartDate(getMskDateStr(-365));
    } else {
      setTimeframe(config.timeframe || 'M5');
      setEndDate(getMskDateStr(0));
      setStartDate(getMskDateStr(-90));
    }
    const b = config.broker || 'bcs';
    setBroker(b);
    setCommissionMode('percent');
    setCommissionPerContract(0);
    setExchangeFeePerContract(0);
    setCommissionTariff(capabilities.brokerFuturesTariffs?.[b]?.[0]?.id || '');
    setCommissionPct(resolveDefaultCommissionPct(capabilities, b, isFuturesBot));
    setInitialCash(strategy === 'antigeil' ? Math.max(1000, config.E || 50000) : 100000);
    setMaxContracts(config.maxContracts && config.maxContracts > 0 ? String(config.maxContracts) : '');
    setAvoidClearingMinutes(config.avoidClearingMinutes ?? 2);
    setCloseBeforeExpirationDays(config.closeBeforeExpirationDays ?? 1);
    setAutoCloseOnExpiration(config.autoCloseOnExpiration ?? true);
    setAllowMinOneContract(Boolean(config.allowMinOneContract));
    const fbStep = config.fallbackStepPrice ?? config.stepPrice;
    setFallbackStepPrice(fbStep && fbStep > 0 ? String(fbStep) : '');
    const fbIm = config.fallbackInitialMargin ?? config.initialMargin;
    setFallbackInitialMargin(fbIm && fbIm > 0 ? String(fbIm) : '');
    setUseElliott(
      Boolean(config.useElliott || config.strategies?.some((s) => String(s).toLowerCase().includes('elliott')))
    );
    setElliottZigzagPct(config.elliottZigzagPct ?? 1.5);
    setElliottPivotBars(config.elliottPivotBars ?? 3);
    setElliottClusterTolerancePct(config.elliottClusterTolerancePct ?? 0.6);
    setElliottRequireConfirmation(config.elliottRequireConfirmation ?? true);
    setUseTema(
      Boolean(config.useTema || config.strategies?.some((s) => String(s).toLowerCase() === 'tema'))
    );
    setTemaPeriod(config.temaPeriod ?? 9);
    setTemaLongBars(config.temaLongBars ?? 3);
    setTemaShortBars(config.temaShortBars ?? 1);
    setTemaFlatExitBars(config.temaFlatExitBars ?? 0);
  }, isPageMode
    ? [isOpen, configResetKey]
    : [
        isOpen,
        ticker,
        strategy,
        config.E,
        config.timeframe,
        config.broker,
        config.maxContracts,
        config.avoidClearingMinutes,
        config.closeBeforeExpirationDays,
        config.autoCloseOnExpiration,
        config.allowMinOneContract,
        config.fallbackStepPrice,
        config.stepPrice,
        config.fallbackInitialMargin,
        config.initialMargin,
        config.useElliott,
        config.elliottZigzagPct,
        config.elliottPivotBars,
        config.elliottClusterTolerancePct,
        config.elliottRequireConfirmation,
        config.useTema,
        config.temaPeriod,
        config.temaLongBars,
        config.temaShortBars,
        config.temaFlatExitBars,
      ]);

  // In page mode, keep commission defaults synced when strategy type switches between spot and futures
  useEffect(() => {
    if (!isPageMode || !isOpen) return;
    if (isFuturesBot) {
      const list = capabilities.brokerFuturesTariffs?.[broker] || FALLBACK_CAPABILITIES.brokerFuturesTariffs?.[broker] || [];
      if (list.length > 0 && !commissionTariff) {
        applyTariffPreset(list[0].id, broker);
        return;
      }
    } else if (commissionMode === 'per_contract') {
      setCommissionMode('percent');
      setCommissionPerContract(0);
      setExchangeFeePerContract(0);
      setCommissionTariff('');
    }
    setCommissionPct(resolveDefaultCommissionPct(capabilities, broker, isFuturesBot));
  }, [isPageMode, isOpen, isFuturesBot]);

  // Abort in-flight request and cancel queued/running job if modal closes
  useEffect(() => {
    if (!isOpen && (abortRef.current || activeJobIdRef.current)) {
      if (activeJobIdRef.current) {
        void botApiService.cancelBacktestJob(activeJobIdRef.current);
        activeJobIdRef.current = null;
      }
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
      setIsRunning(false);
      setJobProgress(null);
      setStreamNotice(null);
    }
  }, [isOpen]);

  // Ensure remote job is cancelled if component unmounts mid-run
  useEffect(() => {
    return () => {
      if (activeJobIdRef.current) {
        void botApiService.cancelBacktestJob(activeJobIdRef.current);
        activeJobIdRef.current = null;
      }
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
    };
  }, []);

  // Live elapsed timer while running
  useEffect(() => {
    if (!isRunning) {
      setElapsedSec(0);
      return;
    }
    const started = Date.now();
    const id = window.setInterval(() => {
      setElapsedSec((Date.now() - started) / 1000);
    }, 200);
    return () => window.clearInterval(id);
  }, [isRunning]);

  const activeModeMeta = useMemo(
    () => capabilities.modes.find((m) => m.id === mode) || capabilities.modes[0],
    [capabilities, mode]
  );

  const effectiveMaxRangeDays = useMemo(
    () => (mode === 'tf_closed' && timeframe === 'W' ? 1825 : activeModeMeta.maxRangeDays),
    [mode, timeframe, activeModeMeta.maxRangeDays]
  );

  const clampDatesToLimit = (maxDays: number, defaultDays: number) => {
    const endMs = Date.parse(`${endDate}T00:00:00Z`);
    const startMs = Date.parse(`${startDate}T00:00:00Z`);
    if (!Number.isNaN(endMs) && !Number.isNaN(startMs)) {
      const spanDays = (endMs - startMs) / 86400_000;
      if (spanDays > maxDays || spanDays < 0) {
        const clampedStart = new Date(endMs - defaultDays * 86400 * 1000);
        const y = clampedStart.getUTCFullYear();
        const m = String(clampedStart.getUTCMonth() + 1).padStart(2, '0');
        const d = String(clampedStart.getUTCDate()).padStart(2, '0');
        setStartDate(`${y}-${m}-${d}`);
      }
    }
  };

  const handleModeChange = (nextMode: BacktestModeId) => {
    setMode(nextMode);
    setErrorMsg(null);
    if (strategy === 'antigeil' && nextMode === 'tf_closed') {
      setTimeframe('H1');
    }
    const meta = capabilities.modes.find((m) => m.id === nextMode);
    if (!meta) return;
    const effectiveTf = strategy === 'antigeil' && nextMode === 'tf_closed' ? 'H1' : timeframe;
    const nextMax = nextMode === 'tf_closed' && effectiveTf === 'W' ? 1825 : meta.maxRangeDays;
    const defaultSpan = strategy === 'antigeil' && nextMode === 'tf_closed' ? 365 : meta.defaultDays;
    clampDatesToLimit(nextMax, defaultSpan);
  };

  const handleTimeframeChange = (nextTf: BacktestTimeframe) => {
    setTimeframe(nextTf);
    setErrorMsg(null);
    const nextMax = mode === 'tf_closed' && nextTf === 'W' ? 1825 : activeModeMeta.maxRangeDays;
    clampDatesToLimit(nextMax, activeModeMeta.defaultDays);
  };

  const applyRangePreset = (days: number) => {
    const today = getMskDateStr(0);
    setEndDate(today);
    setStartDate(getMskDateStr(-days));
    setErrorMsg(null);
  };

  const applyTariffPreset = (tariffId: string, nextBroker = broker) => {
    setCommissionTariff(tariffId);
    const list = capabilities.brokerFuturesTariffs?.[nextBroker] || FALLBACK_CAPABILITIES.brokerFuturesTariffs?.[nextBroker] || [];
    const preset = list.find((t) => t.id === tariffId);
    if (!preset) return;
    setCommissionMode(preset.mode);
    if (preset.mode === 'per_contract') {
      setCommissionPerContract(preset.commissionPerContract ?? 0);
    } else if (typeof preset.commissionPercent === 'number') {
      setCommissionPct(preset.commissionPercent);
      setCommissionPerContract(0);
    }
    setExchangeFeePerContract(preset.exchangeFeePerContract ?? 0);
  };

  const handleBrokerChange = (nextBroker: string) => {
    setBroker(nextBroker);
    if (isFuturesBot) {
      const list = capabilities.brokerFuturesTariffs?.[nextBroker] || FALLBACK_CAPABILITIES.brokerFuturesTariffs?.[nextBroker] || [];
      if (list.length > 0) {
        applyTariffPreset(list[0].id, nextBroker);
        return;
      }
    }
    setCommissionMode('percent');
    setCommissionPerContract(0);
    setExchangeFeePerContract(0);
    setCommissionTariff('');
    setCommissionPct(resolveDefaultCommissionPct(capabilities, nextBroker, isFuturesBot));
  };

  const handleCancelRun = () => {
    const jobIdToCancel = activeJobIdRef.current;
    activeJobIdRef.current = null;
    if (jobIdToCancel) {
      void botApiService.cancelBacktestJob(jobIdToCancel);
    }
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    setIsRunning(false);
    setJobProgress(null);
    setStreamNotice(null);
  };

  const handleRunBacktest = async () => {
    if (isRunning) return;
    setErrorMsg(null);
    setJobProgress(null);
    setStreamNotice(null);

    if (abortRef.current) {
      abortRef.current.abort();
    }
    const ac = new AbortController();
    abortRef.current = ac;
    activeJobIdRef.current = null;
    setIsRunning(true);

    const parsedMaxC = Number(maxContracts);
    const parsedFbStep = Number(fallbackStepPrice);
    const parsedFbIm = Number(fallbackInitialMargin);

    const payload: BacktestRunRequest = {
      ...(sourceBotId ? { botId: sourceBotId } : {}),
      name: config.name,
      strategy,
      botType: strategy,
      mode,
      ticker,
      classCode: isFuturesBot ? config.classCode || 'SPBFUT' : config.classCode || 'TQBR',
      timeframe: strategy === 'antigeil' && mode === 'tf_closed' ? 'H1' : timeframe,
      ...(strategy === 'antigeil' ? { warmupBars: 0 } : {}),
      broker,
      startDate,
      endDate,
      initialCash,
      commissionPercent: commissionPct,
      ...(isFuturesBot
        ? {
            commissionMode,
            commissionPerContract,
            exchangeFeePerContract,
            ...(commissionTariff && commissionTariff !== 'custom' ? { commissionTariff } : {}),
          }
        : {}),
      spreadSteps,
      respectMoexSchedule,
      // Strategy-specific params
      riskMode: config.riskMode === 'high' ? 'high' : 'low',
      E: strategy === 'antigeil' ? initialCash : (config.E || 50000),
      P: config.P ?? (config.riskMode === 'high' ? 5.0 : 1.5),
      Z: config.Z ?? (config.riskMode === 'high' ? 5.0 : 0.8),
      C: config.riskMode === 'high' ? 1.0 : (config.C ?? 0.8),
      orderType: config.orderType || 'market',
      startAmountM: config.startAmountM,
      startLots: config.startLots,
      // Multik / Futures indicator params
      tradeMode: config.tradeMode || 'both',
      maxPositionPercent: config.maxPositionPercent ?? 50,
      strategies: config.strategies,
      signalCombineMode: config.signalCombineMode || 'any',
      strategyWeights: config.strategyWeights,
      useMa: config.useMa ?? true,
      fastPeriod: config.fastPeriod ?? 9,
      slowPeriod: config.slowPeriod ?? 21,
      maStrategy: config.maStrategy || 'cross',
      divergencePercent: config.divergencePercent ?? 0.5,
      divergenceEntryDistance: config.divergenceEntryDistance ?? 0.01,
      maHysteresis: config.maHysteresis ?? 0,
      useMacd: config.useMacd ?? false,
      macdFast: config.macdFast ?? 12,
      macdSlow: config.macdSlow ?? 26,
      macdSignal: config.macdSignal ?? 9,
      macdHysteresis: config.macdHysteresis ?? 0,
      useMacdHist: config.useMacdHist ?? false,
      histBarsThreshold: config.histBarsThreshold ?? 3,
      adverseExitPercent: config.adverseExitPercent ?? 0.7,
      useTrailingStop: config.useTrailingStop ?? false,
      useBreakeven: config.useBreakeven ?? false,
      breakevenPercent: config.breakevenPercent ?? 1.5,
      useBias: config.useBias ?? false,
      useRsi: config.useRsi ?? false,
      rsiPeriod: config.rsiPeriod ?? 14,
      rsiOverbought: config.rsiOverbought ?? 70,
      rsiOversold: config.rsiOversold ?? 30,
      useElliott: hideStrategyOverrides
        ? Boolean(config.useElliott || config.strategies?.some((s) => String(s).toLowerCase().includes('elliott')))
        : useElliott,
      elliottZigzagPct: hideStrategyOverrides ? (config.elliottZigzagPct ?? 1.5) : elliottZigzagPct,
      elliottPivotBars: hideStrategyOverrides ? (config.elliottPivotBars ?? 3) : elliottPivotBars,
      elliottClusterTolerancePct: hideStrategyOverrides
        ? (config.elliottClusterTolerancePct ?? 0.6)
        : elliottClusterTolerancePct,
      elliottRequireConfirmation: hideStrategyOverrides
        ? (config.elliottRequireConfirmation ?? true)
        : elliottRequireConfirmation,
      useTema: hideStrategyOverrides
        ? Boolean(config.useTema || config.strategies?.some((s) => String(s).toLowerCase() === 'tema'))
        : useTema,
      temaPeriod: hideStrategyOverrides ? (config.temaPeriod ?? 9) : temaPeriod,
      temaLongBars: hideStrategyOverrides ? (config.temaLongBars ?? 3) : temaLongBars,
      temaShortBars: hideStrategyOverrides ? (config.temaShortBars ?? 1) : temaShortBars,
      temaFlatExitBars: hideStrategyOverrides ? (config.temaFlatExitBars ?? 0) : temaFlatExitBars,
      ...(strategy !== 'antigeil'
        ? {
            strategies: (() => {
              const effElliott = hideStrategyOverrides
                ? Boolean(config.useElliott || config.strategies?.some((s) => String(s).toLowerCase().includes('elliott')))
                : useElliott;
              const effTema = hideStrategyOverrides
                ? Boolean(config.useTema || config.strategies?.some((s) => String(s).toLowerCase() === 'tema'))
                : useTema;
              let list = [...(config.strategies || ['ma_cross'])];
              if (effElliott) {
                if (!list.some((s) => String(s).toLowerCase().includes('elliott'))) list.push('elliott_wave');
              } else {
                list = list.filter((s) => !String(s).toLowerCase().includes('elliott'));
              }
              if (effTema) {
                if (!list.some((s) => String(s).toLowerCase() === 'tema')) list.push('tema');
              } else {
                list = list.filter((s) => String(s).toLowerCase() !== 'tema');
              }
              return list;
            })(),
          }
        : {}),
      ...(isFuturesBot
        ? {
            maxContracts: Number.isFinite(parsedMaxC) && parsedMaxC > 0 ? Math.round(parsedMaxC) : null,
            closeBeforeExpirationDays,
            autoCloseOnExpiration,
            avoidClearingMinutes,
            allowMinOneContract,
            fallbackStepPrice: Number.isFinite(parsedFbStep) && parsedFbStep > 0 ? parsedFbStep : null,
            fallbackInitialMargin: Number.isFinite(parsedFbIm) && parsedFbIm > 0 ? parsedFbIm : null,
            ...(config.expirationDate ? { expirationDate: config.expirationDate } : {}),
          }
        : {}),
    };

    const res = await botApiService.runBacktestWithProgress(payload, {
      signal: ac.signal,
      onJobCreated: (jobId) => {
        if (abortRef.current === ac) {
          activeJobIdRef.current = jobId;
        }
      },
      onProgress: (snap) => {
        if (abortRef.current === ac) {
          setJobProgress(snap);
        }
      },
      onStreamNotice: (notice) => {
        if (abortRef.current === ac) {
          setStreamNotice(notice);
        }
      },
    });
    if (abortRef.current === ac) {
      abortRef.current = null;
      activeJobIdRef.current = null;
    }
    setIsRunning(false);
    setJobProgress(null);
    setStreamNotice(null);

    if (!res.success || !res.data) {
      if (res.code !== 'ABORTED') {
        setErrorMsg(res.error || 'Не удалось выполнить бэктест.');
      }
      return;
    }

    setReport(res.data);
    setLastRunParams(payload);
    setActiveSavedRecord(null);
    setShowSaveBar(false);
    setShowSharePanel(false);
    setSaveError(null);
    setActiveResultTab('equity');
  };

  const buildSuggestedTitle = (r: BacktestReport, usedTicker: string, usedStrat: string, usedTf: string) => {
    const stratLabel =
      usedStrat === 'futures' ? 'Futures' : usedStrat === 'multik' ? 'Multik' : 'Antigeil';
    const pnl = Number(r.summary?.net_profit_pct ?? 0);
    const sign = pnl >= 0 ? '+' : '';
    return `${usedTicker} • ${stratLabel} (${usedTf}) • ${sign}${pnl.toFixed(2)}%`;
  };

  const handleOpenSaveBar = () => {
    if (!report) return;
    const t = lastRunParams?.ticker || report.dataset.ticker || ticker;
    const s = lastRunParams?.strategy || report.strategy || strategy;
    const tf = lastRunParams?.timeframe || report.dataset.timeframe || timeframe;
    setSaveTitleInput(buildSuggestedTitle(report, t, s, tf));
    setSaveError(null);
    setShowSaveBar(true);
  };

  const handleConfirmSave = async (e?: React.FormEvent, makePublicOnCreate = false) => {
    if (e) e.preventDefault();
    if (!report || isSaving) return;

    setIsSaving(true);
    setSaveError(null);

    const paramsToSave: Partial<BacktestRunRequest> = lastRunParams || {
      strategy: report.strategy,
      mode: report.mode,
      ticker: report.dataset.ticker,
      timeframe: report.dataset.timeframe,
      broker,
      startDate,
      endDate,
      initialCash,
      commissionPercent: commissionPct,
      spreadSteps,
      respectMoexSchedule,
    };

    const t = paramsToSave.ticker || report.dataset.ticker || ticker;
    const s = paramsToSave.strategy || report.strategy || strategy;
    const tf = paramsToSave.timeframe || report.dataset.timeframe || timeframe;

    const res = await botApiService.saveBacktest({
      title: saveTitleInput.trim() || buildSuggestedTitle(report, t, s, tf),
      params: paramsToSave,
      report,
      isPublic: makePublicOnCreate,
      includeConfig: true,
    });

    setIsSaving(false);

    if (!res.success || !res.data) {
      setSaveError(res.error || 'Не удалось сохранить бэктест.');
      return;
    }

    const { report: _omit, ...meta } = res.data;
    setActiveSavedRecord(meta);
    setShowSaveBar(false);
    setSavedList((prev) => [meta, ...prev.filter((item) => item.id !== meta.id)]);
    if (makePublicOnCreate) {
      setShowSharePanel(true);
    }
  };

  const handleToggleShareButton = async () => {
    if (!report) return;
    if (!activeSavedRecord) {
      await handleConfirmSave(undefined, true);
      return;
    }
    setShowSharePanel((v) => !v);
  };

  const handleUpdateShareSettings = async (patch: { isPublic?: boolean; includeConfig?: boolean }) => {
    if (!activeSavedRecord || isUpdatingShare) return;
    setIsUpdatingShare(true);
    setSaveError(null);
    const res = await botApiService.updateBacktestShare(activeSavedRecord.id, patch);
    setIsUpdatingShare(false);

    if (!res.success || !res.data) {
      setSaveError(res.error || 'Не удалось обновить настройки публикации.');
      return;
    }

    const updated = res.data;
    setActiveSavedRecord(updated);
    setSavedList((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
  };

  const handleCopyShareLink = async () => {
    if (!activeSavedRecord) return;
    const shareUrl = `${window.location.origin}/?backtest=${encodeURIComponent(activeSavedRecord.shareToken)}`;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setShareCopied(true);
      setTimeout(() => setShareCopied(false), 2200);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleLoadSavedItem = async (item: SavedBacktestMeta, openShare = false) => {
    if (loadingSavedId) return;
    setLoadingSavedId(item.id);
    setHistoryError(null);
    const res = await botApiService.getSavedBacktestById(item.id);
    setLoadingSavedId(null);

    if (!res.success || !res.data) {
      setHistoryError(res.error || 'Не удалось загрузить сохранённый бэктест.');
      return;
    }

    const { report: loadedReport, ...meta } = res.data;
    setReport(loadedReport);
    setActiveSavedRecord(meta);
    setLastRunParams((meta.params as BacktestRunRequest) || null);
    setShowSaveBar(false);
    setShowSharePanel(openShare);
    setSaveError(null);
    setErrorMsg(null);
    setActiveResultTab('equity');
    setActiveSection('runner');
  };

  const handleDeleteSavedItem = async (id: string) => {
    if (deletingSavedId) return;
    setDeletingSavedId(id);
    setHistoryError(null);
    const res = await botApiService.deleteSavedBacktest(id);
    setDeletingSavedId(null);
    setConfirmDeleteId(null);

    if (!res.success) {
      setHistoryError(res.error || 'Не удалось удалить бэктест.');
      return;
    }

    setSavedList((prev) => prev.filter((item) => item.id !== id));
    if (activeSavedRecord?.id === id) {
      setActiveSavedRecord(null);
      setShowSharePanel(false);
    }
  };

  const handleDownloadCsv = () => {
    if (!report) return;
    const isFutDl = report.strategy === 'futures' || Boolean(report.dataset?.is_futures);
    const rows =
      tradesViewMode === 'trades'
        ? [
            ['#', 'Сторона', 'Вход (UTC)', 'Выход (UTC)', 'Цена входа', 'Цена выхода', 'Кол-во', 'Причина', 'Комиссия (RUB)', 'P&L (RUB)', isFutDl ? 'P&L (% ГО)' : 'P&L (%)'],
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
    const dlTicker = (report.dataset?.ticker || lastRunParams?.ticker || ticker).trim().toUpperCase();
    const dlStrategy = report.strategy || lastRunParams?.strategy || strategy;
    const dlMode = report.mode || lastRunParams?.mode || mode;
    a.download = `backtest_${dlTicker}_${dlStrategy}_${dlMode}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const filteredSavedList = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    if (!q) return savedList;
    return savedList.filter(
      (item) =>
        (item.title || '').toLowerCase().includes(q) ||
        (item.ticker || '').toLowerCase().includes(q) ||
        (item.strategy || '').toLowerCase().includes(q)
    );
  }, [savedList, historySearch]);

  if (!isOpen) return null;

  const summary = report?.summary;
  const priceScale = report?.dataset?.price_scale ?? 2;
  const reportStrategy: BacktestStrategyType =
    report?.strategy === 'futures'
      ? 'futures'
      : report?.strategy === 'multik'
        ? 'multik'
        : report?.strategy === 'antigeil'
          ? 'antigeil'
          : strategy;
  const isFuturesReport = reportStrategy === 'futures' || Boolean(report?.dataset?.is_futures);

  return (
    <div
      className={
        isPageMode
          ? 'w-full'
          : 'fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4 overflow-y-auto animate-fadeIn'
      }
      role={isPageMode ? undefined : 'dialog'}
      aria-modal={isPageMode ? undefined : true}
      aria-labelledby={isPageMode ? undefined : 'backtest-modal-title'}
    >
      <div
        className={
          isPageMode
            ? 'w-full bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-2xl shadow-xs flex flex-col overflow-hidden'
            : 'w-full max-w-6xl max-h-[94vh] bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-2xl shadow-2xl flex flex-col overflow-hidden animate-scaleUp'
        }
      >
        {/* HEADER (modal mode only; page mode renders unified header in BacktestView) */}
        {!isPageMode && (
          <div className="px-5 py-4 border-b border-gray-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 shrink-0">
            <div className="min-w-0">
              <h2
                id="backtest-modal-title"
                className="text-lg font-bold text-gray-900 dark:text-white flex items-center gap-2 truncate"
              >
                <FlaskConical className="w-5 h-5 text-indigo-600 dark:text-indigo-400 shrink-0" />
                <span>Исторический бэктест стратегии</span>
              </h2>
              <div className="text-xs text-gray-500 dark:text-slate-400 mt-0.5 flex flex-wrap items-center gap-2">
                <span className="font-semibold text-gray-800 dark:text-slate-200">{ticker}</span>
                <span aria-hidden="true">·</span>
                <span>
                  {isFuturesBot
                    ? 'Futures (FORTS / SPBFUT)'
                    : strategy === 'multik'
                    ? 'Multik (MA / MACD / RSI / Эллиотт / TEMA)'
                    : 'Antigeil (Мартингейл)'}
                </span>
                {strategy === 'antigeil' ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">
                      −{config.P ?? 1.5}% / {config.C ?? 0.8}x / +{config.Z ?? 0.8}%
                    </span>
                  </>
                ) : (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">
                      {(config.tradeMode || 'both').toUpperCase()} · {formatStrategyList(config.strategies)}
                    </span>
                  </>
                )}
              </div>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              <div className="flex items-center gap-1 p-1 rounded-xl bg-gray-100 dark:bg-slate-800 border border-gray-200/70 dark:border-slate-700/70">
                <button
                  type="button"
                  onClick={() => setActiveSection('runner')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer flex items-center gap-1.5 ${
                    activeSection === 'runner'
                      ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white shadow-2xs'
                      : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
                  }`}
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>Расчёт</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveSection('history');
                    loadSavedHistory();
                  }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer flex items-center gap-1.5 ${
                    activeSection === 'history'
                      ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white shadow-2xs'
                      : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
                  }`}
                >
                  <History className="w-3.5 h-3.5" />
                  <span>История ({savedList.length})</span>
                </button>
              </div>

              <button
                type="button"
                onClick={onClose}
                aria-label="Закрыть окно бэктеста"
                className="p-2 rounded-xl text-gray-500 hover:text-gray-900 dark:text-slate-400 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>
        )}

        {/* BODY SCROLLABLE */}
        <div className={isPageMode ? 'p-4 sm:p-6 space-y-6' : 'flex-1 overflow-y-auto p-5 space-y-5'}>
          {activeSection === 'history' ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-bold text-gray-900 dark:text-white">
                    Сохранённые прогоны на истории
                  </h3>
                  <p className="text-xs text-gray-500 dark:text-slate-400">
                    Храните до 30 отчётов с кривой капитала, графиком сделок и статистикой
                  </p>
                </div>

                {savedList.length > 3 && (
                  <input
                    type="text"
                    value={historySearch}
                    onChange={(e) => setHistorySearch(e.target.value)}
                    placeholder="Поиск по тикеру или названию..."
                    className="w-full sm:w-64 px-3 py-1.5 rounded-lg bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-xs text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                )}
              </div>

              {historyError && (
                <div className="p-3 rounded-xl border border-rose-200 dark:border-rose-900/70 bg-rose-50 dark:bg-rose-950/40 text-xs text-rose-800 dark:text-rose-200 flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{historyError}</span>
                </div>
              )}

              {isHistoryLoading && savedList.length === 0 ? (
                <div className="py-12 flex flex-col items-center justify-center gap-2 text-xs text-gray-500 dark:text-slate-400">
                  <Loader2 className="w-6 h-6 animate-spin text-indigo-600 dark:text-indigo-400" />
                  <span>Загрузка сохранённых бэктестов...</span>
                </div>
              ) : filteredSavedList.length === 0 ? (
                <div className="p-10 rounded-xl border border-dashed border-gray-200 dark:border-slate-700 text-center space-y-2">
                  <Bookmark className="w-8 h-8 text-gray-400 dark:text-slate-500 mx-auto" />
                  <div className="text-sm font-semibold text-gray-800 dark:text-slate-200">
                    {savedList.length === 0
                      ? 'У вас пока нет сохранённых бэктестов'
                      : 'Ничего не найдено по вашему запросу'}
                  </div>
                  <p className="text-xs text-gray-500 dark:text-slate-400 max-w-md mx-auto">
                    {savedList.length === 0
                      ? 'Запустите расчёт на вкладке «Расчёт» и нажмите «Сохранить в историю», чтобы вернуться к результатам позже.'
                      : 'Попробуйте изменить поисковый запрос или очистить фильтр.'}
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-gray-200 dark:divide-slate-800 border border-gray-200 dark:border-slate-800 rounded-xl overflow-hidden bg-white dark:bg-slate-900">
                  {filteredSavedList.map((item) => {
                    const pnlPct = Number(item.summary?.net_profit_pct ?? 0);
                    const pnlRub = Number(item.summary?.net_profit_rub ?? 0);
                    const maxDdPct = Number(item.summary?.max_drawdown_pct ?? 0);
                    const winRate = Number(item.summary?.win_rate_pct ?? 0);
                    const isLoadingThis = loadingSavedId === item.id;
                    const isDeletingThis = deletingSavedId === item.id;
                    const isConfirmingDelete = confirmDeleteId === item.id;
                    const modeLabel =
                      capabilities.modes.find((m) => m.id === item.mode)?.label || item.mode;

                    return (
                      <div
                        key={item.id}
                        className="p-4 hover:bg-gray-50/80 dark:hover:bg-slate-800/40 transition-colors flex flex-col md:flex-row md:items-center justify-between gap-4"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-sm text-gray-900 dark:text-white truncate">
                              {item.title}
                            </span>
                            {item.isPublic && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-semibold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/60">
                                <ExternalLink className="w-2.5 h-2.5" />
                                По ссылке
                              </span>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-gray-500 dark:text-slate-400">
                            <span className="font-semibold text-gray-800 dark:text-slate-200">
                              {item.ticker}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span>
                              {item.strategy === 'futures'
                                ? 'Futures'
                                : item.strategy === 'multik'
                                  ? 'Multik'
                                  : 'Antigeil'}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono">{item.timeframe}</span>
                            <span aria-hidden="true">·</span>
                            <span>{modeLabel}</span>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums">
                              {item.startDate} — {item.endDate}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span className="inline-flex items-center gap-1 text-[11px]">
                              <Clock className="w-3 h-3" />
                              {formatMskFull(item.createdAt)}
                            </span>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center justify-between md:justify-end gap-4 shrink-0">
                          <div className="flex items-center gap-4 text-right font-mono tabular-nums">
                            <div>
                              <div
                                className={`text-sm font-bold ${
                                  pnlRub >= 0
                                    ? 'text-emerald-600 dark:text-emerald-400'
                                    : 'text-rose-600 dark:text-rose-400'
                                }`}
                              >
                                {pnlPct >= 0 ? '+' : ''}
                                {pnlPct.toFixed(2)}%
                              </div>
                              <div className="text-[11px] text-gray-500 dark:text-slate-400">
                                {pnlRub >= 0 ? '+' : ''}
                                {pnlRub.toLocaleString('ru-RU', { maximumFractionDigits: 0 })} ₽
                              </div>
                            </div>

                            <div className="hidden sm:block">
                              <div className="text-xs font-semibold text-rose-600 dark:text-rose-400">
                                -{maxDdPct.toFixed(2)}%
                              </div>
                              <div className="text-[10px] text-gray-400 dark:text-slate-500">
                                Просадка
                              </div>
                            </div>

                            <div className="hidden sm:block">
                              <div className="text-xs font-semibold text-gray-800 dark:text-slate-200">
                                {winRate.toFixed(0)}%
                              </div>
                              <div className="text-[10px] text-gray-400 dark:text-slate-500">
                                WinRate
                              </div>
                            </div>
                          </div>

                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={Boolean(loadingSavedId) || isDeletingThis}
                              onClick={() => handleLoadSavedItem(item, false)}
                              className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60 whitespace-nowrap"
                            >
                              {isLoadingThis ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <BarChart3 className="w-3.5 h-3.5" />
                              )}
                              <span>Открыть</span>
                            </button>

                            <button
                              type="button"
                              disabled={Boolean(loadingSavedId) || isDeletingThis}
                              onClick={() => handleLoadSavedItem(item, true)}
                              title="Поделиться ссылкой"
                              aria-label={`Поделиться бэктестом ${item.title}`}
                              className="p-1.5 rounded-lg border border-gray-200 dark:border-slate-700 text-gray-500 hover:text-indigo-600 dark:text-slate-400 dark:hover:text-indigo-400 hover:border-indigo-200 dark:hover:border-indigo-800 transition-colors cursor-pointer disabled:opacity-60"
                            >
                              <Share2 className="w-3.5 h-3.5" />
                            </button>

                            {isConfirmingDelete ? (
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  disabled={isDeletingThis}
                                  onClick={() => handleDeleteSavedItem(item.id)}
                                  className="px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold cursor-pointer disabled:opacity-60"
                                >
                                  {isDeletingThis ? '...' : 'Да'}
                                </button>
                                <button
                                  type="button"
                                  disabled={isDeletingThis}
                                  onClick={() => setConfirmDeleteId(null)}
                                  className="px-2 py-1.5 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs text-gray-600 dark:text-slate-300 cursor-pointer"
                                >
                                  Нет
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(item.id)}
                                title="Удалить из истории"
                                aria-label={`Удалить бэктест ${item.title}`}
                                className="p-1.5 rounded-lg border border-gray-200 dark:border-slate-700 text-gray-500 hover:text-rose-600 dark:text-slate-400 dark:hover:text-rose-400 hover:border-rose-200 dark:hover:border-rose-800 transition-colors cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <>
          {topSlot}
          {/* CONFIGURATION PANEL */}
          <div className="space-y-4">
            {isFuturesBot && (
              <div className="p-3.5 rounded-xl border border-cyan-200 dark:border-cyan-900/60 bg-cyan-50/70 dark:bg-cyan-950/30 space-y-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 text-cyan-900 dark:text-cyan-200">
                  <span className="font-semibold">
                    Срочный рынок MOEX FORTS ({config.classCode || 'SPBFUT'})
                  </span>
                  <span className="text-[11px] text-cyan-800/85 dark:text-cyan-300/85">
                    ГО, стоимость шага цены, вариационная маржа и клиринг 14:00 / 18:50 МСК моделируются автоматически
                  </span>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 items-end">
                  <div>
                    <label className="block text-[11px] text-cyan-900/80 dark:text-cyan-300/80 mb-1">
                      Макс. контрактов
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={100000}
                      placeholder="Без лимита"
                      value={maxContracts}
                      onChange={(e) => setMaxContracts(e.target.value)}
                      disabled={isRunning}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-cyan-200 dark:border-cyan-800/70 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-cyan-900/80 dark:text-cyan-300/80 mb-1">
                      Буфер клиринга (мин)
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={15}
                      value={avoidClearingMinutes}
                      onChange={(e) => setAvoidClearingMinutes(Math.max(0, Math.min(15, Math.round(Number(e.target.value) || 0))))}
                      disabled={isRunning}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-cyan-200 dark:border-cyan-800/70 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-cyan-900/80 dark:text-cyan-300/80 mb-1">
                      Запрет входа до эксп. (дн.)
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={90}
                      value={closeBeforeExpirationDays}
                      onChange={(e) => setCloseBeforeExpirationDays(Math.max(0, Math.min(90, Math.round(Number(e.target.value) || 0))))}
                      disabled={isRunning}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-cyan-200 dark:border-cyan-800/70 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-cyan-900/80 dark:text-cyan-300/80 mb-1">
                      Резерв ГО / шаг (₽)
                    </label>
                    <div className="flex gap-1.5">
                      <input
                        type="number"
                        min={1}
                        step="any"
                        placeholder="ГО ₽"
                        title="Резервное ГО на 1 контракт (₽), если биржа не отдала"
                        value={fallbackInitialMargin}
                        onChange={(e) => setFallbackInitialMargin(e.target.value)}
                        disabled={isRunning}
                        className="w-1/2 px-2 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-cyan-200 dark:border-cyan-800/70 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                      />
                      <input
                        type="number"
                        min={0.01}
                        step="any"
                        placeholder="Ст.шага"
                        title="Резервная стоимость шага цены (₽)"
                        value={fallbackStepPrice}
                        onChange={(e) => setFallbackStepPrice(e.target.value)}
                        disabled={isRunning}
                        className="w-1/2 px-2 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-cyan-200 dark:border-cyan-800/70 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                      />
                    </div>
                  </div>
                  <div className="flex flex-col gap-1.5 pb-0.5">
                    <label className="inline-flex items-center gap-2 text-xs text-cyan-950 dark:text-cyan-200 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={autoCloseOnExpiration}
                        onChange={(e) => setAutoCloseOnExpiration(e.target.checked)}
                        disabled={isRunning}
                        className="w-4 h-4 accent-cyan-600 rounded"
                      />
                      <span>Автозакрытие за {closeBeforeExpirationDays} дн. до эксп.</span>
                    </label>
                    <label
                      className="inline-flex items-center gap-2 text-[11px] text-cyan-900/90 dark:text-cyan-300/90 cursor-pointer select-none"
                      title="Разрешить вход 1 контрактом, даже если ГО превышает процентный лимит депозита"
                    >
                      <input
                        type="checkbox"
                        checked={allowMinOneContract}
                        onChange={(e) => setAllowMinOneContract(e.target.checked)}
                        disabled={isRunning}
                        className="w-3.5 h-3.5 accent-cyan-600 rounded"
                      />
                      <span>Мин. 1 контр. (сверх % лимита)</span>
                    </label>
                  </div>
                </div>
              </div>
            )}
            {!hideStrategyOverrides && strategy !== 'antigeil' && (
              <div className="p-3 rounded-xl border border-amber-200/80 dark:border-amber-900/50 bg-amber-50/50 dark:bg-amber-950/20 space-y-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex items-center gap-2 font-semibold text-amber-950 dark:text-amber-200 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={useElliott}
                      onChange={(e) => setUseElliott(e.target.checked)}
                      disabled={isRunning}
                      className="w-4 h-4 accent-amber-600 rounded"
                    />
                    <span>Волны Эллиотта (Фибо-кластеры и разметка)</span>
                  </label>
                  {useElliott && (
                    <span className="text-[11px] text-amber-800/80 dark:text-amber-300/80">
                      Прогрев до 600 баров истории для разметки волн
                    </span>
                  )}
                </div>

                {useElliott && (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 items-end pt-1">
                    <div>
                      <label className="block text-[11px] text-amber-900/80 dark:text-amber-300/80 mb-1">
                        Порог ZigZag (%)
                      </label>
                      <input
                        type="number"
                        min={0.05}
                        max={20}
                        step={0.1}
                        value={elliottZigzagPct}
                        onChange={(e) => setElliottZigzagPct(Math.max(0.05, Math.min(20, Number(e.target.value) || 0.05)))}
                        disabled={isRunning}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-800/70 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-amber-900/80 dark:text-amber-300/80 mb-1">
                        Окно пивота (бары)
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={20}
                        step={1}
                        value={elliottPivotBars}
                        onChange={(e) => setElliottPivotBars(Math.max(1, Math.min(20, Math.round(Number(e.target.value) || 1))))}
                        disabled={isRunning}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-800/70 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-amber-900/80 dark:text-amber-300/80 mb-1">
                        Допуск кластера (%)
                      </label>
                      <input
                        type="number"
                        min={0.05}
                        max={10}
                        step={0.05}
                        value={elliottClusterTolerancePct}
                        onChange={(e) => setElliottClusterTolerancePct(Math.max(0.05, Math.min(10, Number(e.target.value) || 0.05)))}
                        disabled={isRunning}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-800/70 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                      />
                    </div>
                    <div className="pb-1">
                      <label className="inline-flex items-center gap-2 text-xs text-amber-950 dark:text-amber-200 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={elliottRequireConfirmation}
                          onChange={(e) => setElliottRequireConfirmation(e.target.checked)}
                          disabled={isRunning}
                          className="w-4 h-4 accent-amber-600 rounded"
                        />
                        <span>Фильтр PA + MACD див.</span>
                      </label>
                    </div>
                  </div>
                )}
              </div>
            )}
            {!hideStrategyOverrides && strategy !== 'antigeil' && (
              <div className="p-3 rounded-xl border border-fuchsia-200/80 dark:border-fuchsia-900/50 bg-fuchsia-50/50 dark:bg-fuchsia-950/20 space-y-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex items-center gap-2 font-semibold text-fuchsia-950 dark:text-fuchsia-200 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={useTema}
                      onChange={(e) => setUseTema(e.target.checked)}
                      disabled={isRunning}
                      className="w-4 h-4 accent-fuchsia-600 rounded"
                    />
                    <span>TEMA (Тройное экспоненциальное среднее)</span>
                  </label>
                  {useTema && (
                    <span className="text-[11px] text-fuchsia-800/80 dark:text-fuchsia-300/80">
                      Обработка строго по закрытым барам · линия на графике
                    </span>
                  )}
                </div>

                {useTema && (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 items-end pt-1">
                    <div>
                      <label className="block text-[11px] text-fuchsia-900/80 dark:text-fuchsia-300/80 mb-1">
                        Длина TEMA (1–50)
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={50}
                        step={1}
                        value={temaPeriod}
                        onChange={(e) => setTemaPeriod(Math.max(1, Math.min(50, Math.round(Number(e.target.value) || 1))))}
                        disabled={isRunning}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-fuchsia-200 dark:border-fuchsia-800/70 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-fuchsia-900/80 dark:text-fuchsia-300/80 mb-1">
                        Бары LONG (1–10)
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={10}
                        step={1}
                        value={temaLongBars}
                        onChange={(e) => setTemaLongBars(Math.max(1, Math.min(10, Math.round(Number(e.target.value) || 1))))}
                        disabled={isRunning}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-fuchsia-200 dark:border-fuchsia-800/70 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-fuchsia-900/80 dark:text-fuchsia-300/80 mb-1">
                        Бары SHORT (1–10)
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={10}
                        step={1}
                        value={temaShortBars}
                        onChange={(e) => setTemaShortBars(Math.max(1, Math.min(10, Math.round(Number(e.target.value) || 1))))}
                        disabled={isRunning}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-fuchsia-200 dark:border-fuchsia-800/70 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-fuchsia-900/80 dark:text-fuchsia-300/80 mb-1">
                        Флэт-выход (0–10)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={10}
                        step={1}
                        value={temaFlatExitBars}
                        onChange={(e) => setTemaFlatExitBars(Math.max(0, Math.min(10, Math.round(Number(e.target.value) || 0))))}
                        disabled={isRunning}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-fuchsia-200 dark:border-fuchsia-800/70 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                      />
                    </div>
                  </div>
                )}
              </div>
            )}
            {/* 0. Role 1 for Antigeil: Forward Averaging Grid from Current Price */}
            {strategy === 'antigeil' && (
              <AntigeilForwardGridCard
                ticker={ticker}
                E={initialCash}
                P={config.P ?? (config.riskMode === 'high' ? 5.0 : 1.5)}
                Z={config.Z ?? (config.riskMode === 'high' ? 5.0 : 0.8)}
                C={config.riskMode === 'high' ? 1.0 : (config.C ?? 0.8)}
                riskMode={config.riskMode === 'high' ? 'high' : 'low'}
                referencePrice={
                  report?.candles && report.candles.length > 0
                    ? report.candles[report.candles.length - 1].close
                    : undefined
                }
              />
            )}

            {/* 1. Simulation Modes */}
            <div>
              <div className="text-xs font-semibold text-gray-500 dark:text-slate-400 mb-2">
                {strategy === 'antigeil'
                  ? 'Стресс-тест сетки на истории · режим симуляции'
                  : 'Режим точности симуляции'}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                {capabilities.modes.map((m) => {
                  const selected = mode === m.id;
                  const isAntigeilH1Card = strategy === 'antigeil' && m.id === 'tf_closed';
                  const displayLabel = isAntigeilH1Card
                    ? 'Годовой стресс-тест H1 (OHLC)'
                    : m.label;
                  const displayDesc = isAntigeilH1Card
                    ? 'Лёгкий прогон по часовым свечам H1 без младшего ТФ и прогрева (~3 500 свечей). Показывает просадки, макс. шаг и срок зависания.'
                    : m.description;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => handleModeChange(m.id)}
                      disabled={isRunning}
                      className={`p-3.5 rounded-xl border text-left transition-colors cursor-pointer disabled:opacity-60 ${
                        selected
                          ? 'bg-indigo-50/70 dark:bg-indigo-950/40 border-indigo-500 dark:border-indigo-500'
                          : 'bg-gray-50/70 dark:bg-slate-800/50 border-gray-200 dark:border-slate-700 hover:border-gray-300 dark:hover:border-slate-600'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-sm text-gray-900 dark:text-white">
                          {displayLabel}
                        </span>
                        <span className="text-[11px] font-mono tabular-nums text-indigo-600 dark:text-indigo-400 shrink-0">
                          {m.id === 'tf_closed' && timeframe === 'W' && strategy !== 'antigeil'
                            ? 'до 5 лет (250 св.)'
                            : `до ${m.maxRangeDays} дн.`}
                        </span>
                      </div>
                      <p className="text-xs text-gray-500 dark:text-slate-400 mt-1 leading-relaxed">
                        {displayDesc}
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 2. Period, Timeframe, Capital & Run Action */}
            <div className="p-4 rounded-xl border border-gray-200 dark:border-slate-800 bg-gray-50/60 dark:bg-slate-800/40 space-y-3.5">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end">
                <div>
                  <label className="block text-xs font-medium text-gray-600 dark:text-slate-300 mb-1">
                    Дата начала
                  </label>
                  <div className="relative">
                    <input
                      type="date"
                      value={startDate}
                      max={endDate}
                      onChange={(e) => setStartDate(e.target.value)}
                      disabled={isRunning}
                      className="w-full px-3 py-2 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-gray-600 dark:text-slate-300 mb-1">
                    Дата окончания
                  </label>
                  <input
                    type="date"
                    value={endDate}
                    min={startDate}
                    max={getMskDateStr(0)}
                    onChange={(e) => setEndDate(e.target.value)}
                    disabled={isRunning}
                    className="w-full px-3 py-2 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-gray-600 dark:text-slate-300 mb-1">
                    Таймфрейм свечей
                  </label>
                  {strategy === 'antigeil' && mode === 'tf_closed' ? (
                    <div
                      title="Для стресс-теста Antigeil используется только часовой таймфрейм H1 (OHLC) без младшего ТФ и прогрева для минимальной нагрузки на CPU"
                      className="w-full px-3 py-2 rounded-lg bg-gray-100 dark:bg-slate-800/80 border border-gray-200 dark:border-slate-700 text-xs font-mono text-gray-700 dark:text-slate-200 flex items-center justify-between gap-2"
                    >
                      <span className="font-semibold">H1</span>
                      <span className="font-sans text-[11px] text-gray-500 dark:text-slate-400 truncate">
                        OHLC · без мл. ТФ
                      </span>
                    </div>
                  ) : (
                    <select
                      value={timeframe}
                      onChange={(e) => handleTimeframeChange(e.target.value as BacktestTimeframe)}
                      disabled={isRunning}
                      className="w-full px-3 py-2 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono text-gray-900 dark:text-white"
                    >
                      {capabilities.timeframes.map((tf) => (
                        <option key={tf} value={tf}>
                          {tf}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <div>
                  <label className="block text-xs font-medium text-gray-600 dark:text-slate-300 mb-1">
                    {strategy === 'antigeil' ? 'Бюджет E (₽)' : 'Начальный капитал (₽)'}
                  </label>
                  <input
                    type="number"
                    min={1000}
                    max={100000000}
                    step={1000}
                    value={initialCash}
                    onChange={(e) => setInitialCash(Math.max(100, Number(e.target.value) || 1000))}
                    disabled={isRunning}
                    className="w-full px-3 py-2 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                  />
                </div>

                <div className="flex items-center gap-2">
                  {isRunning ? (
                    <button
                      type="button"
                      onClick={handleCancelRun}
                      className="w-full py-2 px-4 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold flex items-center justify-center gap-2 transition-colors whitespace-nowrap cursor-pointer"
                    >
                      <X className="w-4 h-4" />
                      <span>
                        {jobProgress?.status === 'queued'
                          ? `Отменить из очереди (${elapsedSec.toFixed(1)}с)`
                          : `Отменить (${elapsedSec.toFixed(1)}с)`}
                      </span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handleRunBacktest}
                      className="w-full py-2 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold flex items-center justify-center gap-2 shadow-xs transition-colors whitespace-nowrap cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5 fill-current" />
                      <span>Запустить бэктест</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Quick Period Presets + Advanced Params Toggle */}
              <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-gray-200/70 dark:border-slate-700/70">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-gray-500 dark:text-slate-400 inline-flex items-center gap-1 mr-1">
                    <Calendar className="w-3.5 h-3.5" />
                    Быстрый период:
                  </span>
                  {(effectiveMaxRangeDays >= 1825
                    ? [30, 90, 180, 365, 730, 1095, 1825]
                    : [2, 7, 14, 30, 90, 180, 365]
                  ).map((days) => {
                    const allowed = days <= effectiveMaxRangeDays;
                    const label =
                      days === 365
                        ? '1 год'
                        : days === 730
                          ? '2 года'
                          : days === 1095
                            ? '3 года'
                            : days === 1825
                              ? '5 лет'
                              : `${days} дн.`;
                    return (
                      <button
                        key={days}
                        type="button"
                        disabled={!allowed || isRunning}
                        onClick={() => applyRangePreset(days)}
                        className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors whitespace-nowrap ${
                          allowed
                            ? 'bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-gray-700 dark:text-slate-300 hover:border-indigo-400 cursor-pointer'
                            : 'bg-gray-100 dark:bg-slate-800/40 text-gray-400 dark:text-slate-600 border border-transparent cursor-not-allowed'
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer whitespace-nowrap"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  <span>{showAdvanced ? 'Скрыть параметры биржи' : 'Комиссия, спред и расписание'}</span>
                </button>
              </div>

              {showAdvanced && (
                <div className="space-y-3 pt-2 border-t border-gray-200/70 dark:border-slate-700/70">
                  <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                    <div>
                      <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                        Профиль брокера
                      </label>
                      <select
                        value={broker}
                        onChange={(e) => handleBrokerChange(e.target.value)}
                        className="w-full px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs text-gray-900 dark:text-white"
                      >
                        {Object.values(SUPPORTED_BROKERS).map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.shortName}
                          </option>
                        ))}
                      </select>
                    </div>
                    {isFuturesBot && commissionMode === 'per_contract' ? (
                      <div>
                        <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                          Комиссия брокера (₽/контр.)
                        </label>
                        <input
                          type="number"
                          min={0}
                          max={10000}
                          step={0.1}
                          value={commissionPerContract}
                          onChange={(e) => {
                            setCommissionPerContract(Math.max(0, Number(e.target.value) || 0));
                            setCommissionTariff('custom');
                          }}
                          className="w-full px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                        />
                      </div>
                    ) : (
                      <div>
                        <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                          Комиссия сделки (%)
                        </label>
                        <input
                          type="number"
                          min={0}
                          max={5}
                          step={isFuturesBot ? 0.005 : 0.005}
                          value={commissionPct}
                          onChange={(e) => {
                            setCommissionPct(Math.max(0, Number(e.target.value) || 0));
                            setCommissionTariff('custom');
                          }}
                          className="w-full px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                        />
                      </div>
                    )}
                    <div>
                      <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                        Спред стакана (шагов цены)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={20}
                        step={1}
                        value={spreadSteps}
                        onChange={(e) => setSpreadSteps(Math.max(0, Math.round(Number(e.target.value) || 0)))}
                        className="w-full px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                      />
                    </div>
                    <div className="flex items-end pb-1">
                      <label className="inline-flex items-center gap-2 text-xs text-gray-700 dark:text-slate-300 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={respectMoexSchedule}
                        onChange={(e) => setRespectMoexSchedule(e.target.checked)}
                        className="w-4 h-4 accent-indigo-600 rounded"
                      />
                      <span>Фильтр торговых сессий MOEX</span>
                    </label>
                  </div>
                </div>
                {isFuturesBot && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-gray-200/50 dark:border-slate-700/50">
                    <div>
                      <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                        Тариф брокера FORTS
                      </label>
                      <select
                        value={commissionTariff}
                        onChange={(e) => {
                          const val = e.target.value;
                          if (val === 'custom') {
                            setCommissionTariff('custom');
                          } else {
                            applyTariffPreset(val);
                          }
                        }}
                        className="w-full px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs text-gray-900 dark:text-white"
                      >
                        {(
                          capabilities.brokerFuturesTariffs?.[broker] ||
                          FALLBACK_CAPABILITIES.brokerFuturesTariffs?.[broker] ||
                          []
                        ).map((preset) => (
                          <option key={preset.id} value={preset.id}>
                            {preset.label}
                          </option>
                        ))}
                        <option value="custom">Своя настройка</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                        Способ расчёта комиссии
                      </label>
                      <select
                        value={commissionMode}
                        onChange={(e) => {
                          const nextMode = e.target.value === 'per_contract' ? 'per_contract' : 'percent';
                          setCommissionMode(nextMode);
                          setCommissionTariff('custom');
                        }}
                        className="w-full px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs text-gray-900 dark:text-white"
                      >
                        <option value="percent">% от суммы контракта</option>
                        <option value="per_contract">Фикс ₽ за контракт</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                        Биржевой сбор (₽/контр.)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={1000}
                        step={0.1}
                        value={exchangeFeePerContract}
                        onChange={(e) => {
                          setExchangeFeePerContract(Math.max(0, Number(e.target.value) || 0));
                          setCommissionTariff('custom');
                        }}
                        className="w-full px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                      />
                    </div>
                  </div>
                )}
              </div>
              )}
            </div>
          </div>

          {/* LOADING / QUEUE PROGRESS STATE */}
          {isRunning && (() => {
            const isQueued = jobProgress?.status === 'queued';
            const laneLabel =
              jobProgress?.lane === 'heavy'
                ? 'Тяжёлая очередь'
                : jobProgress?.lane === 'fast'
                  ? 'Быстрая очередь'
                  : null;
            const progressPct = Math.max(0, Math.min(100, Math.round(jobProgress?.percent ?? 0)));
            const stageLabel = isQueued
              ? `В очереди · позиция #${jobProgress?.queuePosition ?? 1}`
              : jobProgress?.stage || 'Запуск симуляции на истории MOEX...';

            return (
              <div className="p-6 sm:p-8 rounded-xl border border-gray-200 dark:border-slate-800 bg-gray-50/70 dark:bg-slate-800/40 flex flex-col items-center justify-center text-center gap-4">
                <div className="flex items-center gap-2.5">
                  {isQueued ? (
                    <Clock className="w-7 h-7 text-amber-500 dark:text-amber-400 animate-pulse" />
                  ) : (
                    <Loader2 className="w-7 h-7 text-indigo-600 dark:text-indigo-400 animate-spin" />
                  )}
                  {laneLabel && (
                    <span
                      className={`px-2 py-0.5 rounded-md text-[11px] font-medium border ${
                        jobProgress?.lane === 'heavy'
                          ? 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800/60'
                          : 'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/40 dark:text-indigo-300 dark:border-indigo-800/60'
                      }`}
                    >
                      {laneLabel}
                    </span>
                  )}
                </div>

                <div className="space-y-1 max-w-md w-full">
                  <div className="text-sm font-semibold text-gray-900 dark:text-white">
                    {stageLabel}{' '}
                    <span className="font-mono tabular-nums text-gray-500 dark:text-slate-400">
                      ({elapsedSec.toFixed(1)} с)
                    </span>
                  </div>

                  {isQueued ? (
                    <p className="text-xs text-gray-500 dark:text-slate-400">
                      {jobProgress && jobProgress.queuedAhead > 0
                        ? `Перед вами ещё ${jobProgress.queuedAhead} расчёт(а). Расчёт начнётся автоматически, как только освободится слот.`
                        : 'Ваш расчёт следующий в очереди — ожидаем освобождение слота.'}
                    </p>
                  ) : (
                    <div className="space-y-1.5 pt-1">
                      <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-gray-500 dark:text-slate-400">
                        <span>Прогресс расчёта</span>
                        <span className="font-semibold text-indigo-600 dark:text-indigo-400">
                          {progressPct}%
                        </span>
                      </div>
                      <div className="w-full h-2 rounded-full bg-gray-200 dark:bg-slate-700 overflow-hidden">
                        <div
                          className="h-full rounded-full bg-indigo-600 dark:bg-indigo-500 transition-all duration-300"
                          style={{ width: `${Math.max(progressPct, 3)}%` }}
                        />
                      </div>
                    </div>
                  )}

                  <p className="text-xs text-gray-500 dark:text-slate-400 pt-1">
                    Период {startDate} — {endDate} · стратегия{' '}
                    {strategy === 'futures' ? 'Futures (FORTS)' : strategy === 'multik' ? 'Multik' : 'Antigeil'}.
                  </p>

                  {streamNotice && (
                    <p className="text-[11px] text-amber-600 dark:text-amber-400 pt-1">
                      {streamNotice}
                    </p>
                  )}
                </div>

                <button
                  type="button"
                  onClick={handleCancelRun}
                  className="px-3.5 py-1.5 rounded-lg border border-rose-200 dark:border-rose-800/70 bg-white dark:bg-slate-900 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-rose-600 dark:text-rose-400 text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                  <span>{isQueued ? 'Убрать из очереди' : 'Остановить расчёт'}</span>
                </button>
              </div>
            );
          })()}

          {/* ERROR STATE */}
          {!isRunning && errorMsg && (
            <div className="p-4 rounded-xl border border-rose-200 dark:border-rose-900/70 bg-rose-50 dark:bg-rose-950/40 flex items-start gap-3 text-sm text-rose-800 dark:text-rose-200">
              <AlertTriangle className="w-5 h-5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <div className="font-semibold">Не удалось завершить бэктест</div>
                <div className="text-xs">{errorMsg}</div>
              </div>
            </div>
          )}

          {/* EMPTY PRE-RUN STATE */}
          {!isRunning && !errorMsg && !report && (
            <div className="p-10 rounded-xl border border-dashed border-gray-200 dark:border-slate-700 text-center space-y-2">
              <BarChart3 className="w-8 h-8 text-gray-400 dark:text-slate-500 mx-auto" />
              <div className="text-sm font-semibold text-gray-800 dark:text-slate-200">
                Выберите режим, период и нажмите «Запустить бэктест»
              </div>
              <p className="text-xs text-gray-500 dark:text-slate-400 max-w-lg mx-auto">
                Вы увидите кривую доходности, максимальную просадку, наложение сделок на свечи и подробный журнал циклов и комиссий.
              </p>
            </div>
          )}

          {/* RESULTS REPORT */}
          {!isRunning && report && summary && (
            <div className="space-y-4">
              {/* Save / Saved Status + Share Action Bar */}
              <div className="p-3.5 rounded-xl border border-gray-200 dark:border-slate-800 bg-gray-50/70 dark:bg-slate-800/40 flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-slate-400">
                    {activeSavedRecord ? (
                      <>
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/60 font-medium">
                          <BookmarkCheck className="w-3.5 h-3.5 shrink-0" />
                          <span className="truncate max-w-xs sm:max-w-md">{activeSavedRecord.title}</span>
                        </span>
                        {activeSavedRecord.isPublic && (
                          <span className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60 text-[11px] font-medium">
                            <Globe className="w-3 h-3" />
                            <span>Публичная ссылка активна</span>
                          </span>
                        )}
                      </>
                    ) : (
                      <span className="text-gray-600 dark:text-slate-300 font-medium">
                        Результат прогона готов — сохраните или поделитесь с другими
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {!activeSavedRecord && !showSaveBar && (
                      <button
                        type="button"
                        onClick={handleOpenSaveBar}
                        disabled={isSaving}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-indigo-200 dark:border-indigo-800/70 text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 transition-colors cursor-pointer whitespace-nowrap disabled:opacity-60"
                      >
                        <Bookmark className="w-3.5 h-3.5" />
                        <span>Сохранить в историю</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setShowPngCardModal(true)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-medium text-gray-700 dark:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <ImageIcon className="w-3.5 h-3.5" />
                      <span>Карточка PNG</span>
                    </button>

                    <button
                      type="button"
                      onClick={handleToggleShareButton}
                      disabled={isSaving}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap disabled:opacity-60 ${
                        showSharePanel
                          ? 'bg-indigo-600 text-white'
                          : 'bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-900/60'
                      }`}
                    >
                      {isSaving ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Share2 className="w-3.5 h-3.5" />
                      )}
                      <span>Поделиться</span>
                    </button>
                  </div>
                </div>

                {showSaveBar && !activeSavedRecord && (
                  <form
                    onSubmit={(e) => handleConfirmSave(e, false)}
                    className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-2 border-t border-gray-200/70 dark:border-slate-700/70"
                  >
                    <input
                      type="text"
                      value={saveTitleInput}
                      onChange={(e) => setSaveTitleInput(e.target.value)}
                      maxLength={120}
                      placeholder="Название бэктеста (например, SBER скальпинг)"
                      disabled={isSaving}
                      className="flex-1 px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    />
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="submit"
                        disabled={isSaving}
                        className="px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60 whitespace-nowrap"
                      >
                        {isSaving ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Check className="w-3.5 h-3.5" />
                        )}
                        <span>Сохранить</span>
                      </button>
                      <button
                        type="button"
                        disabled={isSaving}
                        onClick={() => setShowSaveBar(false)}
                        className="px-3 py-1.5 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        Отмена
                      </button>
                    </div>
                  </form>
                )}

                {showSharePanel && activeSavedRecord && (
                  <div className="pt-3 border-t border-gray-200/70 dark:border-slate-700/70 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <label className="inline-flex items-center gap-2 text-xs font-medium text-gray-800 dark:text-slate-200 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={activeSavedRecord.isPublic}
                          disabled={isUpdatingShare}
                          onChange={(e) =>
                            handleUpdateShareSettings({ isPublic: e.target.checked })
                          }
                          className="w-4 h-4 accent-indigo-600 rounded"
                        />
                        <span className="inline-flex items-center gap-1.5">
                          {activeSavedRecord.isPublic ? (
                            <Globe className="w-3.5 h-3.5 text-emerald-500" />
                          ) : (
                            <Lock className="w-3.5 h-3.5 text-gray-400" />
                          )}
                          <span>Открыть доступ по публичной ссылке</span>
                        </span>
                      </label>

                      <label className="inline-flex items-center gap-2 text-xs text-gray-700 dark:text-slate-300 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={activeSavedRecord.includeConfig}
                          disabled={isUpdatingShare}
                          onChange={(e) =>
                            handleUpdateShareSettings({ includeConfig: e.target.checked })
                          }
                          className="w-4 h-4 accent-indigo-600 rounded"
                        />
                        <span>Показывать и разрешить копирование параметров стратегии</span>
                      </label>
                    </div>

                    {activeSavedRecord.isPublic ? (
                      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                        <input
                          type="text"
                          readOnly
                          value={`${window.location.origin}/?backtest=${activeSavedRecord.shareToken}`}
                          onClick={(e) => (e.target as HTMLInputElement).select()}
                          className="flex-1 px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono text-gray-700 dark:text-slate-200 select-all"
                        />
                        <button
                          type="button"
                          onClick={handleCopyShareLink}
                          className="px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
                        >
                          {shareCopied ? (
                            <>
                              <Check className="w-3.5 h-3.5" />
                              <span>Скопировано</span>
                            </>
                          ) : (
                            <>
                              <Copy className="w-3.5 h-3.5" />
                              <span>Копировать ссылку</span>
                            </>
                          )}
                        </button>
                      </div>
                    ) : (
                      <p className="text-[11px] text-gray-500 dark:text-slate-400">
                        Публичная ссылка сейчас отключена — отчёт видите только вы в своей истории.
                      </p>
                    )}
                  </div>
                )}

                {saveError && (
                  <div className="text-xs text-rose-600 dark:text-rose-400 flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>{saveError}</span>
                  </div>
                )}
              </div>

              {/* Dataset Meta Strip (unboxed typography with separators) */}
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500 dark:text-slate-400">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-gray-800 dark:text-slate-200">
                    {report.dataset.ticker} · {report.dataset.timeframe}
                    {report.mode === 'tf_closed' &&
                    report.dataset.ticks_source === 'sub_tf_closed' &&
                    report.dataset.sub_timeframe
                      ? ` → ${report.dataset.sub_timeframe}`
                      : ''}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{TICKS_SOURCE_LABELS[report.dataset.ticks_source] || report.dataset.ticks_source}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    {report.dataset.ticks_source === 'h1_ohlc' || report.dataset.ticks_source === 'tf_ohlc'
                      ? `${report.dataset.timeframe}: ${report.dataset.tf_count.toLocaleString('ru-RU')} св. · прогрев: 0`
                      : report.mode === 'tf_closed'
                        ? `${report.dataset.timeframe}: ${report.dataset.tf_count.toLocaleString('ru-RU')} · ${report.dataset.sub_timeframe || 'Мл.'}: ${(report.dataset.sub_tf_count ?? report.dataset.m1_count).toLocaleString('ru-RU')}`
                        : `M1: ${report.dataset.m1_count.toLocaleString('ru-RU')}`}
                    {report.dataset.ticks_count > 0 && ` · Тиков: ${report.dataset.ticks_count.toLocaleString('ru-RU')}`}
                    {typeof summary.sub_tf_descents === 'number' &&
                      report.dataset.ticks_source === 'sub_tf_closed' &&
                      ` · Спусков: ${summary.sub_tf_descents}/${report.dataset.tf_count}`}
                  </span>
                </div>
                <div className="font-mono tabular-nums">
                  Расчёт: {(report.elapsed_ms / 1000).toFixed(2)} с ·{' '}
                  {report.commission_info?.mode === 'per_contract'
                    ? `Комиссия ${report.commission_info.per_contract_rub.toFixed(2)} ₽/контр.${
                        report.commission_info.exchange_fee_rub > 0
                          ? ` + бирж. сбор ${report.commission_info.exchange_fee_rub.toFixed(2)} ₽`
                          : ''
                      }`
                    : `Комиссия ${(report.commission_rate * 100).toFixed(3)}%${
                        report.commission_info?.exchange_fee_rub && report.commission_info.exchange_fee_rub > 0
                          ? ` + сбор ${report.commission_info.exchange_fee_rub.toFixed(2)} ₽/контр.`
                          : ''
                      }`}
                </div>
              </div>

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

              {/* 5-Column KPI Strip (single elevation, hairline dividers) */}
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
                    {reportStrategy === 'antigeil' ? 'Циклов / Исполнений' : 'Сделок / Исполнений'}
                  </div>
                  <div className="text-lg font-bold font-mono tabular-nums text-indigo-600 dark:text-indigo-400 mt-0.5">
                    {reportStrategy === 'antigeil' ? (summary.cycles_completed ?? summary.total_trades) : summary.total_trades}{' '}
                    <span className="text-xs font-normal text-gray-400 dark:text-slate-500">
                      / {summary.total_fills}
                    </span>
                  </div>
                  <div className="text-[11px] font-mono tabular-nums text-gray-500 dark:text-slate-400">
                    Комиссия: {summary.total_commission_rub.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽
                  </div>
                </div>
              </div>

              {/* Strategy-specific Summary Line */}
              <div className="px-4 py-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/50 border border-gray-200/80 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 text-xs">
                {reportStrategy === 'antigeil' ? (() => {
                  const maxHoldH = summary.max_hold_duration_hours ?? summary.max_cycle_duration_hours ?? 0;
                  const maxHoldDays = maxHoldH / 24;
                  const holdLabel =
                    maxHoldH >= 24
                      ? `${maxHoldDays.toFixed(1)} дн. (${maxHoldH.toFixed(0)} ч)`
                      : `${maxHoldH.toFixed(1)} ч`;
                  return (
                    <div className="flex flex-wrap items-center gap-4 text-gray-700 dark:text-slate-300 font-mono tabular-nums">
                      <span>
                        Макс. шаг сетки: <strong>#{summary.max_step_reached ?? 0}</strong>
                      </span>
                      <span>
                        Макс. зависание: <strong>{holdLabel}</strong>
                      </span>
                      <span>
                        Ср. цикл: <strong>{(summary.avg_cycle_duration_hours ?? 0).toFixed(1)} ч</strong>
                      </span>
                      {typeof summary.cycles_per_month === 'number' && (
                        <span>
                          Циклов/мес: <strong>{summary.cycles_per_month.toFixed(1)}</strong>
                        </span>
                      )}
                      <span>
                        Упираний в бюджет E: <strong>{summary.budget_exhausted_count ?? 0}</strong>
                      </span>
                    </div>
                  );
                })() : (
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

              {(report.elliott || summary.elliott) && (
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
                  <div className="flex items-center gap-2 text-[11px] font-medium">
                    {(report.elliott || summary.elliott)?.price_action_confirmed && (
                      <span className="text-emerald-700 dark:text-emerald-400">PA ✓</span>
                    )}
                    {(report.elliott || summary.elliott)?.divergence_detected && (
                      <span className="text-amber-700 dark:text-amber-300">MACD див.</span>
                    )}
                    {(report.elliott || summary.elliott)?.wave3_max_macd_confirmed && (
                      <span className="text-indigo-700 dark:text-indigo-300">W3 MACD</span>
                    )}
                  </div>
                </div>
              )}

              {/* VIEW TABS */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-1 p-1 rounded-xl bg-gray-100 dark:bg-slate-800 border border-gray-200/70 dark:border-slate-700/70">
                  <button
                    type="button"
                    onClick={() => setActiveResultTab('equity')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer flex items-center gap-1.5 ${
                      activeResultTab === 'equity'
                        ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white shadow-2xs'
                        : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
                    }`}
                  >
                    <Activity className="w-3.5 h-3.5" />
                    <span>Кривая капитала</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveResultTab('candles')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer flex items-center gap-1.5 ${
                      activeResultTab === 'candles'
                        ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white shadow-2xs'
                        : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
                    }`}
                  >
                    <BarChart3 className="w-3.5 h-3.5" />
                    <span>График цены и сделок</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveResultTab('trades')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer flex items-center gap-1.5 ${
                      activeResultTab === 'trades'
                        ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white shadow-2xs'
                        : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
                    }`}
                  >
                    <span>Журнал сделок ({report.trades.length})</span>
                  </button>
                </div>

                {activeResultTab === 'trades' && (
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
                {activeResultTab === 'equity' && (
                  <EquityDrawdownChart
                    points={report.equity_curve}
                    initialCash={summary.initial_cash}
                    priceScale={priceScale}
                    isFutures={isFuturesReport}
                  />
                )}

                {activeResultTab === 'candles' && (
                  <PriceCandlesTradesChart
                    candles={report.candles}
                    fills={report.fills}
                    priceScale={priceScale}
                    rsiOverbought={summary.rsi_overbought ?? lastRunParams?.rsiOverbought ?? config.rsiOverbought}
                    rsiOversold={summary.rsi_oversold ?? lastRunParams?.rsiOversold ?? config.rsiOversold}
                    elliott={report.elliott ?? summary.elliott ?? null}
                  />
                )}

                {activeResultTab === 'trades' && (
                  <div className="overflow-x-auto max-h-80">
                    {tradesViewMode === 'trades' ? (
                      report.trades.length === 0 ? (
                        <div className="py-10 text-center text-xs text-gray-500 dark:text-slate-400">
                          За выбранный период не было полностью завершённых сделок. Переключитесь на «Все ордера» или расширьте диапазон дат.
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
                    ) : report.fills.length === 0 ? (
                      <div className="py-10 text-center text-xs text-gray-500 dark:text-slate-400">
                        За период не было исполнено ни одной заявки.
                      </div>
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
            </>
          )}
        </div>

        {/* FOOTER */}
        <div className="px-5 py-3 border-t border-gray-200 dark:border-slate-800 bg-gray-50/70 dark:bg-slate-800/40 flex items-center justify-between gap-3 shrink-0">
          <div className="text-[11px] text-gray-500 dark:text-slate-400">
            Результаты на истории не гарантируют будущую доходность. Расчёт не затрагивает реальные счета и файлы роботов.
          </div>
          {!isPageMode && (
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold text-gray-700 dark:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-700 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              Закрыть
            </button>
          )}
        </div>
      </div>

      {report && (
        <BacktestPngCardModal
          isOpen={showPngCardModal}
          onClose={() => setShowPngCardModal(false)}
          report={report}
          title={activeSavedRecord?.title || config.name}
          authorName={activeSavedRecord?.authorName}
          startDate={activeSavedRecord?.startDate || startDate}
          endDate={activeSavedRecord?.endDate || endDate}
        />
      )}
    </div>
  );
};
