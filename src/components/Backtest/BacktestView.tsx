import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Bot,
  Calculator,
  ChevronDown,
  ChevronUp,
  FlaskConical,
  History,
  Play,
  SlidersHorizontal,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { AntigeilRiskMode, BotConfig, PresetConfig } from '../../types/bot';
import { DEFAULT_PRESETS } from '../../services/botStorage';
import {
  ANTIGEIL_RISK_LIMITS,
  normalizeAntigeilRiskMode,
  normalizeAntigeilParamsForRiskMode,
} from '../../services/martingaleCalculator';
import { POPULAR_MOEX_FUTURES, POPULAR_MOEX_STOCKS } from '../../services/moexApi';
import { BacktestModal } from '../Modals/BacktestModal';
import { MartingaleVisualizer } from '../Calculator/MartingaleVisualizer';
import { formatStrategyList } from '../../utils/elliottDisplay';

export type BacktestPageTab = 'runner' | 'history' | 'calculator';
type ConfigSourceMode = 'bot' | 'preset' | 'custom';
type StrategyKind = 'antigeil' | 'multik' | 'futures';

interface BacktestViewProps {
  configs: BotConfig[];
  customPresets: PresetConfig[];
  initialBotConfig?: BotConfig | null;
  onConsumeInitialBotConfig?: () => void;
  initialSubTab?: BacktestPageTab;
  onConsumeInitialSubTab?: () => void;
  onCreateBotFromConfig: (config: Partial<BotConfig>) => void;
}

function deriveStrategiesList(cfg: Partial<BotConfig>): string[] {
  const list: string[] = [];
  if (cfg.useMa) {
    if (cfg.maStrategy === 'divergence_v2_price') list.push('ma_divergence_v2_price');
    else if (cfg.maStrategy === 'divergence') list.push('ma_divergence');
    else list.push('ma_cross');
  }
  if (cfg.useMacd) list.push('macd');
  if (cfg.useMacdHist) list.push('macd_hist');
  if (cfg.useRsi) list.push('rsi');
  if (cfg.useElliott) list.push('elliott_wave');
  if (cfg.useTema) list.push('tema');
  return list;
}

function hydrateFlagsFromConfig(cfg: Partial<BotConfig>): Partial<BotConfig> {
  const strats = (cfg.strategies || []).map((s) => String(s).toLowerCase());
  const hasAnyList = strats.length > 0;
  const useMa =
    cfg.useMa ?? (hasAnyList ? strats.some((s) => s === 'ma' || s.startsWith('ma_')) : true);
  const useMacd =
    cfg.useMacd ?? (hasAnyList ? strats.includes('macd') : false);
  const useMacdHist =
    cfg.useMacdHist ?? (hasAnyList ? strats.includes('macd_hist') : false);
  const useRsi =
    cfg.useRsi ?? (hasAnyList ? strats.includes('rsi') : false);
  const useElliott = Boolean(
    cfg.useElliott || strats.some((s) => s.includes('elliott'))
  );
  const useTema = Boolean(
    cfg.useTema || strats.includes('tema')
  );

  const hydrated: Partial<BotConfig> = {
    ...cfg,
    useMa,
    useMacd,
    useMacdHist,
    useRsi,
    useElliott,
    useTema,
  };
  hydrated.strategies = deriveStrategiesList(hydrated);
  return hydrated;
}

function buildConfigFromPreset(preset: PresetConfig): Partial<BotConfig> {
  const botType: StrategyKind =
    preset.botType === 'futures'
      ? 'futures'
      : preset.botType === 'multik'
        ? 'multik'
        : 'antigeil';
  const isFutures = botType === 'futures';

  const presetRiskMode = normalizeAntigeilRiskMode(preset.riskMode);
  const antigeilNorm = normalizeAntigeilParamsForRiskMode(presetRiskMode, {
    C: preset.C,
    P: preset.P,
    Z: preset.Z,
  });

  return hydrateFlagsFromConfig({
    name: preset.name,
    ticker: preset.ticker || (isFutures ? 'CNYRUBF' : 'SBER'),
    botType,
    riskMode: botType === 'antigeil' ? presetRiskMode : undefined,
    classCode: preset.classCode || (isFutures ? 'SPBFUT' : 'TQBR'),
    E: preset.recommendedWallet || 50000,
    C: botType === 'antigeil' ? antigeilNorm.C : (preset.C ?? 0.8),
    P: botType === 'antigeil' ? antigeilNorm.P : (preset.P ?? 1.5),
    Z: botType === 'antigeil' ? antigeilNorm.Z : (preset.Z ?? 0.8),
    orderType: preset.orderType || 'market',
    tradeMode: preset.tradeMode || 'both',
    timeframe: preset.timeframe || 'M5',
    maxPositionPercent: preset.maxPositionPercent ?? 50,
    dailyLossLimit: preset.dailyLossLimit ?? 0,
    adverseExitPercent: preset.adverseExitPercent ?? 0.7,
    useTrailingStop: preset.useTrailingStop ?? false,
    useBreakeven: preset.useBreakeven ?? false,
    breakevenPercent: preset.breakevenPercent ?? 1.5,
    strategies: preset.strategies,
    signalCombineMode: preset.signalCombineMode || 'any',
    strategyWeights: preset.strategyWeights,
    useMa: preset.useMa,
    fastPeriod: preset.fastPeriod ?? 9,
    slowPeriod: preset.slowPeriod ?? 21,
    maStrategy: preset.maStrategy || 'cross',
    divergencePercent: preset.divergencePercent ?? 0.5,
    divergenceEntryDistance: preset.divergenceEntryDistance ?? 0.01,
    maHysteresis: preset.maHysteresis ?? 0,
    useMacd: preset.useMacd,
    macdFast: preset.macdFast ?? 12,
    macdSlow: preset.macdSlow ?? 26,
    macdSignal: preset.macdSignal ?? 9,
    macdHysteresis: preset.macdHysteresis ?? 0,
    useMacdHist: preset.useMacdHist,
    histBarsThreshold: preset.histBarsThreshold ?? 3,
    useRsi: preset.useRsi,
    rsiPeriod: preset.rsiPeriod ?? 14,
    rsiOverbought: preset.rsiOverbought ?? 70,
    rsiOversold: preset.rsiOversold ?? 30,
    useBias: preset.useBias ?? false,
    useElliott: preset.useElliott,
    elliottZigzagPct: preset.elliottZigzagPct ?? 1.5,
    elliottPivotBars: preset.elliottPivotBars ?? 3,
    elliottClusterTolerancePct: preset.elliottClusterTolerancePct ?? 0.6,
    elliottRequireConfirmation: preset.elliottRequireConfirmation ?? true,
    useTema: preset.useTema,
    temaPeriod: preset.temaPeriod ?? 9,
    temaLongBars: preset.temaLongBars ?? 3,
    temaShortBars: preset.temaShortBars ?? 1,
    temaFlatExitBars: preset.temaFlatExitBars ?? 0,
    ...(isFutures
      ? {
          maxContracts: preset.maxContracts ?? 5,
          closeBeforeExpirationDays: preset.closeBeforeExpirationDays ?? 1,
          autoCloseOnExpiration: preset.autoCloseOnExpiration ?? true,
          avoidClearingMinutes: preset.avoidClearingMinutes ?? 2,
          allowMinOneContract: preset.allowMinOneContract ?? false,
          fallbackStepPrice: preset.fallbackStepPrice,
          fallbackInitialMargin: preset.fallbackInitialMargin,
          stepPrice: preset.stepPrice,
          initialMargin: preset.initialMargin,
          expirationDate: preset.expirationDate,
          basicAsset: preset.basicAsset,
        }
      : {}),
  });
}

function buildCustomDefaults(kind: StrategyKind): Partial<BotConfig> {
  const isFutures = kind === 'futures';
  return hydrateFlagsFromConfig({
    name:
      kind === 'futures'
        ? 'Тест Фьючерсы'
        : kind === 'multik'
          ? 'Тест Мультик'
          : 'Тест Антигейл',
    botType: kind,
    ...(kind === 'antigeil' ? { riskMode: 'low' as AntigeilRiskMode } : {}),
    ticker: isFutures ? 'CNYRUBF' : 'SBER',
    classCode: isFutures ? 'SPBFUT' : 'TQBR',
    broker: 'bcs',
    timeframe: kind === 'antigeil' ? 'H1' : 'M5',
    E: 50000,
    C: 0.8,
    P: 1.5,
    Z: 0.8,
    orderType: 'market',
    tradeMode: 'both',
    maxPositionPercent: 50,
    signalCombineMode: 'any',
    useMa: true,
    fastPeriod: 9,
    slowPeriod: 21,
    maStrategy: 'cross',
    divergencePercent: 0.5,
    divergenceEntryDistance: 0.01,
    maHysteresis: 0,
    useMacd: false,
    macdFast: 12,
    macdSlow: 26,
    macdSignal: 9,
    macdHysteresis: 0,
    useMacdHist: false,
    histBarsThreshold: 3,
    useRsi: false,
    rsiPeriod: 14,
    rsiOverbought: 70,
    rsiOversold: 30,
    useElliott: false,
    elliottZigzagPct: 1.5,
    elliottPivotBars: 3,
    elliottClusterTolerancePct: 0.6,
    elliottRequireConfirmation: true,
    useTema: false,
    temaPeriod: 9,
    temaLongBars: 3,
    temaShortBars: 1,
    temaFlatExitBars: 0,
    adverseExitPercent: 0.7,
    useTrailingStop: false,
    useBreakeven: false,
    breakevenPercent: 1.5,
    useBias: false,
    ...(isFutures
      ? {
          maxContracts: 5,
          closeBeforeExpirationDays: 1,
          autoCloseOnExpiration: true,
          avoidClearingMinutes: 2,
          allowMinOneContract: false,
        }
      : {}),
  });
}

export const BacktestView: React.FC<BacktestViewProps> = ({
  configs,
  customPresets,
  initialBotConfig,
  onConsumeInitialBotConfig,
  initialSubTab,
  onConsumeInitialSubTab,
  onCreateBotFromConfig,
}) => {
  const [pageTab, setPageTab] = useState<BacktestPageTab>(() => initialSubTab || 'runner');
  const [savedCount, setSavedCount] = useState<number>(0);

  const allPresets = useMemo(
    () => [...customPresets, ...DEFAULT_PRESETS],
    [customPresets]
  );

  const [sourceMode, setSourceMode] = useState<ConfigSourceMode>(() => {
    if (initialBotConfig) return 'bot';
    return configs.length > 0 ? 'bot' : 'custom';
  });

  const [selectedBotId, setSelectedBotId] = useState<string>(() => {
    if (initialBotConfig?.id) return initialBotConfig.id;
    return configs[0]?.id || '';
  });

  const [selectedPresetId, setSelectedPresetId] = useState<string>(
    () => allPresets[0]?.id || DEFAULT_PRESETS[0].id
  );

  const [workingConfig, setWorkingConfig] = useState<Partial<BotConfig>>(() => {
    if (initialBotConfig) {
      return hydrateFlagsFromConfig({ ...initialBotConfig });
    }
    if (configs[0]) {
      return hydrateFlagsFromConfig({ ...configs[0] });
    }
    return buildCustomDefaults('antigeil');
  });

  const [sourceBotId, setSourceBotId] = useState<string | undefined>(() => {
    if (initialBotConfig?.id) return initialBotConfig.id;
    return configs[0]?.id;
  });

  const [configResetKey, setConfigResetKey] = useState<string>(() =>
    initialBotConfig?.id
      ? `bot-${initialBotConfig.id}`
      : configs[0]?.id
        ? `bot-${configs[0].id}`
        : 'custom-init'
  );

  const [isStrategyEditorOpen, setIsStrategyEditorOpen] = useState<boolean>(
    () => !initialBotConfig && configs.length === 0
  );

  // Sync incoming bot from Dashboard card / compact table click
  useEffect(() => {
    if (!initialBotConfig) return;
    setPageTab('runner');
    setSourceMode('bot');
    setSelectedBotId(initialBotConfig.id);
    setSourceBotId(initialBotConfig.id);
    setWorkingConfig(hydrateFlagsFromConfig({ ...initialBotConfig }));
    setIsStrategyEditorOpen(false);
    setConfigResetKey(`bot-${initialBotConfig.id}-${Date.now()}`);
    onConsumeInitialBotConfig?.();
  }, [initialBotConfig, onConsumeInitialBotConfig]);

  // Sync incoming deep-linked sub-tab (e.g., legacy /calculator route -> calculator tab)
  useEffect(() => {
    if (!initialSubTab) return;
    setPageTab(initialSubTab);
    onConsumeInitialSubTab?.();
  }, [initialSubTab, onConsumeInitialSubTab]);

  // Keep selectedBotId valid if configs load asynchronously from server
  useEffect(() => {
    if (sourceMode !== 'bot') return;
    if (configs.length === 0) return;
    const exists = configs.some((c) => c.id === selectedBotId);
    if (!exists && configs[0]) {
      setSelectedBotId(configs[0].id);
      setSourceBotId(configs[0].id);
      setWorkingConfig(hydrateFlagsFromConfig({ ...configs[0] }));
      setConfigResetKey(`bot-${configs[0].id}-sync`);
    }
  }, [configs, selectedBotId, sourceMode]);

  const handleSelectSourceMode = (nextMode: ConfigSourceMode) => {
    setSourceMode(nextMode);
    if (nextMode === 'bot') {
      const target = configs.find((c) => c.id === selectedBotId) || configs[0];
      if (target) {
        setSelectedBotId(target.id);
        setSourceBotId(target.id);
        setWorkingConfig(hydrateFlagsFromConfig({ ...target }));
        setIsStrategyEditorOpen(false);
        setConfigResetKey(`bot-${target.id}-${Date.now()}`);
      } else {
        setSourceBotId(undefined);
      }
    } else if (nextMode === 'preset') {
      const target = allPresets.find((p) => p.id === selectedPresetId) || allPresets[0];
      if (target) {
        setSelectedPresetId(target.id);
        setSourceBotId(undefined);
        setWorkingConfig(buildConfigFromPreset(target));
        setIsStrategyEditorOpen(false);
        setConfigResetKey(`preset-${target.id}-${Date.now()}`);
      }
    } else {
      setSourceBotId(undefined);
      setIsStrategyEditorOpen(true);
      const currentKind: StrategyKind =
        workingConfig.botType === 'futures'
          ? 'futures'
          : workingConfig.botType === 'multik'
            ? 'multik'
            : 'antigeil';
      setWorkingConfig(buildCustomDefaults(currentKind));
      setConfigResetKey(`custom-${currentKind}-${Date.now()}`);
    }
  };

  const handlePickBot = (botId: string) => {
    setSelectedBotId(botId);
    const bot = configs.find((c) => c.id === botId);
    if (!bot) return;
    setSourceBotId(bot.id);
    setWorkingConfig(hydrateFlagsFromConfig({ ...bot }));
    setConfigResetKey(`bot-${bot.id}-${Date.now()}`);
  };

  const handlePickPreset = (presetId: string) => {
    setSelectedPresetId(presetId);
    const preset = allPresets.find((p) => p.id === presetId);
    if (!preset) return;
    setSourceBotId(undefined);
    setWorkingConfig(buildConfigFromPreset(preset));
    setConfigResetKey(`preset-${preset.id}-${Date.now()}`);
  };

  const handleSwitchCustomKind = (kind: StrategyKind) => {
    setSourceBotId(undefined);
    setWorkingConfig(buildCustomDefaults(kind));
    setConfigResetKey(`custom-${kind}-${Date.now()}`);
  };

  const patchWorkingConfig = useCallback((patch: Partial<BotConfig>) => {
    setWorkingConfig((prev) => {
      const merged: Partial<BotConfig> = { ...prev, ...patch };
      if (merged.botType === 'multik' || merged.botType === 'futures') {
        merged.strategies = deriveStrategiesList(merged);
      }
      return merged;
    });
  }, []);

  const handleLoadFromCalculator = useCallback((calcCfg: Partial<BotConfig>) => {
    setSourceMode('custom');
    setSourceBotId(undefined);
    setWorkingConfig(
      hydrateFlagsFromConfig({
        ...buildCustomDefaults('antigeil'),
        ...calcCfg,
        botType: 'antigeil',
        classCode: 'TQBR',
      })
    );
    setIsStrategyEditorOpen(true);
    setConfigResetKey(`calc-${calcCfg.ticker || 'SBER'}-${Date.now()}`);
    setPageTab('runner');
  }, []);

  const activeKind: StrategyKind =
    workingConfig.botType === 'futures'
      ? 'futures'
      : workingConfig.botType === 'multik'
        ? 'multik'
        : 'antigeil';

  const isTrendKind = activeKind === 'multik' || activeKind === 'futures';
  const tickerList = activeKind === 'futures' ? POPULAR_MOEX_FUTURES : POPULAR_MOEX_STOCKS;
  const activeTicker = (workingConfig.ticker || (activeKind === 'futures' ? 'CNYRUBF' : 'SBER')).toUpperCase();
  const activeStrategiesCount = isTrendKind
    ? [
        workingConfig.useMa,
        workingConfig.useMacd,
        workingConfig.useMacdHist,
        workingConfig.useRsi,
        workingConfig.useElliott,
        workingConfig.useTema,
      ].filter(Boolean).length
    : 1;

  const runnerHistorySection: 'runner' | 'history' =
    pageTab === 'history' ? 'history' : 'runner';

  const strategyTopSlot = (
    <div className="pb-5 border-b border-gray-200 dark:border-slate-800 space-y-4">
      {/* Row 1: Source mode + selector + create bot CTA */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-gray-100 dark:bg-slate-800 border border-gray-200/80 dark:border-slate-700/70 shrink-0">
            <button
              type="button"
              onClick={() => handleSelectSourceMode('bot')}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer flex items-center gap-1.5 ${
                sourceMode === 'bot'
                  ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white shadow-2xs'
                  : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
              }`}
            >
              <Bot className="w-3.5 h-3.5" />
              <span>Свой робот</span>
            </button>
            <button
              type="button"
              onClick={() => handleSelectSourceMode('preset')}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer flex items-center gap-1.5 ${
                sourceMode === 'preset'
                  ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white shadow-2xs'
                  : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>Пресет</span>
            </button>
            <button
              type="button"
              onClick={() => handleSelectSourceMode('custom')}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer flex items-center gap-1.5 ${
                sourceMode === 'custom'
                  ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white shadow-2xs'
                  : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
              }`}
            >
              <Wrench className="w-3.5 h-3.5" />
              <span>С нуля</span>
            </button>
          </div>

          {/* Source-specific selector */}
          {sourceMode === 'bot' && (
            configs.length > 0 ? (
              <select
                value={selectedBotId}
                onChange={(e) => handlePickBot(e.target.value)}
                aria-label="Выбор робота для бэктеста"
                className="min-w-[220px] max-w-full sm:max-w-xs px-3 py-2 rounded-xl bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-xs font-semibold text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
              >
                {configs.map((bot) => {
                  const typeLabel =
                    bot.botType === 'futures'
                      ? 'Futures'
                      : bot.botType === 'multik'
                        ? 'Multik'
                        : 'Antigeil';
                  return (
                    <option key={bot.id} value={bot.id}>
                      {bot.name} — {bot.ticker} ({typeLabel})
                    </option>
                  );
                })}
              </select>
            ) : (
              <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-slate-400">
                <span>У вас пока нет созданных роботов.</span>
                <button
                  type="button"
                  onClick={() => handleSelectSourceMode('preset')}
                  className="text-indigo-600 dark:text-indigo-400 font-semibold hover:underline cursor-pointer"
                >
                  Выбрать пресет
                </button>
                <span aria-hidden="true">·</span>
                <button
                  type="button"
                  onClick={() => handleSelectSourceMode('custom')}
                  className="text-indigo-600 dark:text-indigo-400 font-semibold hover:underline cursor-pointer"
                >
                  Настроить с нуля
                </button>
              </div>
            )
          )}

          {sourceMode === 'preset' && (
            <select
              value={selectedPresetId}
              onChange={(e) => handlePickPreset(e.target.value)}
              aria-label="Выбор пресета для бэктеста"
              className="min-w-[220px] max-w-full sm:max-w-xs px-3 py-2 rounded-xl bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-xs font-semibold text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
            >
              {customPresets.length > 0 && (
                <optgroup label="Мои пресеты">
                  {customPresets.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.ticker || 'SBER'})
                    </option>
                  ))}
                </optgroup>
              )}
              <optgroup label="Готовые пресеты">
                {DEFAULT_PRESETS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} — {p.badge}
                  </option>
                ))}
              </optgroup>
            </select>
          )}

          {sourceMode === 'custom' && (
            <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-gray-50 dark:bg-slate-800/70 border border-gray-200 dark:border-slate-700">
              {(
                [
                  { id: 'antigeil', label: 'Антигейл' },
                  { id: 'multik', label: 'Мультик' },
                  { id: 'futures', label: 'Фьючерсы' },
                ] as { id: StrategyKind; label: string }[]
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleSwitchCustomKind(item.id)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                    activeKind === item.id
                      ? 'bg-indigo-600 text-white'
                      : 'text-gray-600 dark:text-slate-300 hover:text-gray-900 dark:hover:text-white'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setIsStrategyEditorOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-gray-200 dark:border-slate-700 bg-gray-50 dark:bg-slate-800 text-xs font-semibold text-gray-700 dark:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-700 transition-colors whitespace-nowrap cursor-pointer"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>Параметры стратегии</span>
            {isStrategyEditorOpen ? (
              <ChevronUp className="w-3.5 h-3.5" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5" />
            )}
          </button>

          <button
            type="button"
            onClick={() => onCreateBotFromConfig(workingConfig)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/70 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>Создать робота с этими параметрами</span>
          </button>
        </div>
      </div>

      {/* Row 2: Clean unboxed summary metadata line */}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-gray-500 dark:text-slate-400">
        <span className="font-semibold text-gray-900 dark:text-white font-mono">{activeTicker}</span>
        <span aria-hidden="true">·</span>
        <span>
          {activeKind === 'futures'
            ? 'Фьючерсы (FORTS / SPBFUT)'
            : activeKind === 'multik'
              ? 'Мультик (индикаторы)'
              : 'Антигейл (мартингейл)'}
        </span>
        <span aria-hidden="true">·</span>
        {activeKind === 'antigeil' ? (
          <span className="font-mono tabular-nums text-gray-700 dark:text-slate-300">
            {workingConfig.riskMode === 'high' ? 'Высокий риск (20%×5) · ' : 'Низкий риск · '}
            −{workingConfig.P ?? 1.5}% / {workingConfig.riskMode === 'high' ? 1.0 : (workingConfig.C ?? 0.8)}x / +{workingConfig.Z ?? 0.8}% ·{' '}
            {workingConfig.orderType === 'limit' ? 'Лимит' : 'Рынок'}
          </span>
        ) : (
          <span className="font-mono tabular-nums text-gray-700 dark:text-slate-300">
            {(workingConfig.tradeMode || 'both').toUpperCase()} · {formatStrategyList(workingConfig.strategies)}
            {workingConfig.useBias ? ' · Bias' : ''}
            {workingConfig.useBreakeven ? ` · Б/у ${workingConfig.breakevenPercent ?? 1.5}%` : ''}
          </span>
        )}
        {sourceMode === 'bot' && (
          <>
            <span aria-hidden="true">·</span>
            <span className="text-gray-400 dark:text-slate-500">
              Правки здесь не меняют сохранённого робота
            </span>
          </>
        )}
      </div>

      {/* Row 3: Collapsible Strategy Parameters Editor */}
      {isStrategyEditorOpen && (
        <div className="pt-3 border-t border-gray-100 dark:border-slate-800/80 space-y-4">
          {/* Common: Ticker + basic settings */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div>
              <label className="block text-xs font-medium text-gray-600 dark:text-slate-400 mb-1">
                Тикер ({activeKind === 'futures' ? 'SPBFUT' : 'TQBR'})
              </label>
              <div className="flex gap-1.5">
                <select
                  value={tickerList.some((s) => s.ticker === activeTicker) ? activeTicker : '__custom__'}
                  onChange={(e) => {
                    if (e.target.value !== '__custom__') {
                      patchWorkingConfig({
                        ticker: e.target.value,
                        classCode: activeKind === 'futures' ? 'SPBFUT' : 'TQBR',
                      });
                    }
                  }}
                  className="w-1/2 px-2.5 py-2 rounded-lg bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-xs font-semibold text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  {tickerList.map((s) => (
                    <option key={s.ticker} value={s.ticker}>
                      {s.ticker}
                    </option>
                  ))}
                  {!tickerList.some((s) => s.ticker === activeTicker) && (
                    <option value="__custom__">{activeTicker}</option>
                  )}
                </select>
                <input
                  type="text"
                  value={activeTicker}
                  onChange={(e) =>
                    patchWorkingConfig({
                      ticker: e.target.value.toUpperCase().replace(/[^A-Z0-9._-]/g, ''),
                      classCode: activeKind === 'futures' ? 'SPBFUT' : 'TQBR',
                    })
                  }
                  placeholder="Тикер"
                  className="w-1/2 px-2.5 py-2 rounded-lg bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-xs font-mono font-semibold uppercase text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
            </div>

            {activeKind === 'antigeil' ? (() => {
              const agRiskMode = normalizeAntigeilRiskMode(workingConfig.riskMode);
              const agLimits = ANTIGEIL_RISK_LIMITS[agRiskMode];
              const handleBacktestRiskModeChange = (nextMode: AntigeilRiskMode) => {
                if (nextMode === agRiskMode) return;
                const norm = normalizeAntigeilParamsForRiskMode(
                  nextMode,
                  { P: workingConfig.P, C: workingConfig.C, Z: workingConfig.Z },
                  { resetLowCFromLocked: agRiskMode === 'high' && nextMode === 'low' }
                );
                patchWorkingConfig({
                  riskMode: nextMode,
                  P: norm.P,
                  C: norm.C,
                  Z: norm.Z,
                });
              };
              return (
              <>
                <div>
                  <label className="block text-xs font-medium text-gray-600 dark:text-slate-400 mb-1">
                    Режим риска
                  </label>
                  <select
                    aria-label="Режим риска Антигейл"
                    value={agRiskMode}
                    onChange={(e) => handleBacktestRiskModeChange(e.target.value as AntigeilRiskMode)}
                    className="w-full px-3 py-2 rounded-lg bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-xs font-semibold text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  >
                    <option value="low">Низкий риск (Авто 5–20%)</option>
                    <option value="high">Высокий риск (20% × 5, C=1.0)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-600 dark:text-slate-400 mb-1">
                    Шаг падения P ({agLimits.pMin}–{agLimits.pMax}%)
                  </label>
                  <input
                    type="number"
                    aria-label="Шаг падения P"
                    min={agLimits.pMin}
                    max={agLimits.pMax}
                    step={agRiskMode === 'high' ? 0.5 : 0.1}
                    value={workingConfig.P ?? agLimits.pDefault}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      patchWorkingConfig({
                        P: Number.isFinite(v)
                          ? Math.min(agLimits.pMax, Math.max(agLimits.pMin, v))
                          : agLimits.pDefault,
                      });
                    }}
                    className="w-full px-3 py-2 rounded-lg bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                  />
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="block text-xs font-medium text-gray-600 dark:text-slate-400 mb-1">
                      {agRiskMode === 'high' ? 'C (фикс.)' : 'Множ. C'}
                    </label>
                    <input
                      type="number"
                      aria-label="Множитель лотности C"
                      min={0.1}
                      max={1.0}
                      step={0.05}
                      disabled={agRiskMode === 'high'}
                      value={agRiskMode === 'high' ? 1.0 : (workingConfig.C ?? 0.8)}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        patchWorkingConfig({
                          C: Number.isFinite(v) ? Math.min(1.0, Math.max(0.1, v)) : 0.8,
                        });
                      }}
                      className={`w-full px-2 py-2 rounded-lg bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white ${
                        agRiskMode === 'high' ? 'opacity-60 cursor-not-allowed' : ''
                      }`}
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-600 dark:text-slate-400 mb-1">
                      Тейк Z ({agLimits.zMin}–{agLimits.zMax}%)
                    </label>
                    <input
                      type="number"
                      aria-label="Тейк-профит Z"
                      min={agLimits.zMin}
                      max={agLimits.zMax}
                      step={agRiskMode === 'high' ? 0.5 : 0.1}
                      value={workingConfig.Z ?? agLimits.zDefault}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        patchWorkingConfig({
                          Z: Number.isFinite(v)
                            ? Math.min(agLimits.zMax, Math.max(agLimits.zMin, v))
                            : agLimits.zDefault,
                        });
                      }}
                      className="w-full px-2 py-2 rounded-lg bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-600 dark:text-slate-400 mb-1">
                      Ордера
                    </label>
                    <select
                      value={workingConfig.orderType || 'market'}
                      onChange={(e) =>
                        patchWorkingConfig({ orderType: e.target.value as 'market' | 'limit' })
                      }
                      className="w-full px-1.5 py-2 rounded-lg bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-xs text-gray-900 dark:text-white"
                    >
                      <option value="market">Рынок</option>
                      <option value="limit">Лимит</option>
                    </select>
                  </div>
                </div>
              </>
              );
            })() : (
              <>
                <div>
                  <label className="block text-xs font-medium text-gray-600 dark:text-slate-400 mb-1">
                    Направление торговли
                  </label>
                  <select
                    value={workingConfig.tradeMode || 'both'}
                    onChange={(e) =>
                      patchWorkingConfig({
                        tradeMode: e.target.value as 'both' | 'long' | 'short',
                      })
                    }
                    className="w-full px-3 py-2 rounded-lg bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-xs text-gray-900 dark:text-white"
                  >
                    <option value="both">Лонг и Шорт (развороты)</option>
                    <option value="long">Только Лонг</option>
                    <option value="short">Только Шорт</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-600 dark:text-slate-400 mb-1">
                    Макс. позиция (% депозита)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    step={5}
                    value={workingConfig.maxPositionPercent ?? 50}
                    onChange={(e) =>
                      patchWorkingConfig({
                        maxPositionPercent: Math.max(1, Math.min(100, Number(e.target.value) || 50)),
                      })
                    }
                    className="w-full px-3 py-2 rounded-lg bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-600 dark:text-slate-400 mb-1">
                    Объединение сигналов
                  </label>
                  <select
                    value={workingConfig.signalCombineMode || 'any'}
                    onChange={(e) =>
                      patchWorkingConfig({
                        signalCombineMode: e.target.value as 'any' | 'all' | 'majority' | 'weighted',
                      })
                    }
                    className="w-full px-3 py-2 rounded-lg bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-xs text-gray-900 dark:text-white"
                  >
                    <option value="any">Любой сигнал (ИЛИ)</option>
                    <option value="all">Все активные (И)</option>
                    <option value="majority">Большинство</option>
                    <option value="weighted">Взвешенное голосование</option>
                  </select>
                </div>
              </>
            )}
          </div>

          {/* Multik & Futures: Indicators & Risk */}
          {isTrendKind && (
            <div className="space-y-3">
              {/* Strategy toggles */}
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-gray-500 dark:text-slate-400 mr-1">
                  Индикаторы:
                </span>
                {(
                  [
                    { key: 'useMa', label: 'MA (Скользящие)' },
                    { key: 'useMacd', label: 'MACD' },
                    { key: 'useMacdHist', label: 'MACD Гистограмма' },
                    { key: 'useRsi', label: 'RSI' },
                    { key: 'useElliott', label: 'Волны Эллиотта' },
                    { key: 'useTema', label: 'TEMA' },
                  ] as const
                ).map((item) => {
                  const enabled = Boolean(workingConfig[item.key]);
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => patchWorkingConfig({ [item.key]: !enabled })}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors whitespace-nowrap cursor-pointer ${
                        enabled
                          ? 'bg-indigo-600 text-white border-indigo-600'
                          : 'bg-gray-50 dark:bg-slate-800 text-gray-600 dark:text-slate-300 border-gray-200 dark:border-slate-700 hover:border-gray-300 dark:hover:border-slate-600'
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
                {activeStrategiesCount === 0 && (
                  <span className="text-xs text-rose-600 dark:text-rose-400 font-medium">
                    Включите хотя бы один индикатор для генерации сигналов
                  </span>
                )}
              </div>

              {/* Active indicator parameter blocks */}
              <div className="space-y-2.5">
                {workingConfig.useMa && (
                  <div className="p-3 rounded-xl bg-gray-50/80 dark:bg-slate-800/50 border border-gray-200/80 dark:border-slate-700/70 space-y-2">
                    <div className="text-xs font-semibold text-gray-800 dark:text-slate-200">
                      MA — Скользящие средние
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                      <div>
                        <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                          Режим MA
                        </label>
                        <select
                          value={workingConfig.maStrategy || 'cross'}
                          onChange={(e) =>
                            patchWorkingConfig({
                              maStrategy: e.target.value as 'cross' | 'divergence' | 'divergence_v2_price',
                            })
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs text-gray-900 dark:text-white"
                        >
                          <option value="cross">Пересечение</option>
                          <option value="divergence">Дивергенция</option>
                          <option value="divergence_v2_price">Дивергенция v2</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                          Быстрая MA
                        </label>
                        <input
                          type="number"
                          min={2}
                          max={200}
                          value={workingConfig.fastPeriod ?? 9}
                          onChange={(e) =>
                            patchWorkingConfig({ fastPeriod: Math.max(2, Math.round(Number(e.target.value) || 9)) })
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                          Медленная MA
                        </label>
                        <input
                          type="number"
                          min={3}
                          max={500}
                          value={workingConfig.slowPeriod ?? 21}
                          onChange={(e) =>
                            patchWorkingConfig({ slowPeriod: Math.max(3, Math.round(Number(e.target.value) || 21)) })
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                          Гистерезис (%)
                        </label>
                        <input
                          type="number"
                          min={0}
                          max={5}
                          step={0.05}
                          value={workingConfig.maHysteresis ?? 0}
                          onChange={(e) =>
                            patchWorkingConfig({ maHysteresis: Math.max(0, Number(e.target.value) || 0) })
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                        />
                      </div>
                      {(workingConfig.maStrategy === 'divergence' ||
                        workingConfig.maStrategy === 'divergence_v2_price') && (
                        <div>
                          <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                            Порог диверг. (%)
                          </label>
                          <input
                            type="number"
                            min={0.05}
                            max={20}
                            step={0.05}
                            value={workingConfig.divergencePercent ?? 0.5}
                            onChange={(e) =>
                              patchWorkingConfig({
                                divergencePercent: Math.max(0.05, Number(e.target.value) || 0.5),
                              })
                            }
                            className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                          />
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {(workingConfig.useMacd || workingConfig.useMacdHist) && (
                  <div className="p-3 rounded-xl bg-gray-50/80 dark:bg-slate-800/50 border border-gray-200/80 dark:border-slate-700/70 space-y-2">
                    <div className="text-xs font-semibold text-gray-800 dark:text-slate-200">
                      MACD {workingConfig.useMacd && workingConfig.useMacdHist ? '+ Гистограмма' : workingConfig.useMacdHist ? 'Гистограмма' : ''}
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                      <div>
                        <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                          Быстрая
                        </label>
                        <input
                          type="number"
                          min={2}
                          max={100}
                          value={workingConfig.macdFast ?? 12}
                          onChange={(e) =>
                            patchWorkingConfig({ macdFast: Math.max(2, Math.round(Number(e.target.value) || 12)) })
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                          Медленная
                        </label>
                        <input
                          type="number"
                          min={3}
                          max={200}
                          value={workingConfig.macdSlow ?? 26}
                          onChange={(e) =>
                            patchWorkingConfig({ macdSlow: Math.max(3, Math.round(Number(e.target.value) || 26)) })
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                          Сигнальная
                        </label>
                        <input
                          type="number"
                          min={2}
                          max={50}
                          value={workingConfig.macdSignal ?? 9}
                          onChange={(e) =>
                            patchWorkingConfig({ macdSignal: Math.max(2, Math.round(Number(e.target.value) || 9)) })
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                        />
                      </div>
                      {workingConfig.useMacd && (
                        <div>
                          <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                            Гистерезис
                          </label>
                          <input
                            type="number"
                            min={0}
                            max={5}
                            step={0.01}
                            value={workingConfig.macdHysteresis ?? 0}
                            onChange={(e) =>
                              patchWorkingConfig({ macdHysteresis: Math.max(0, Number(e.target.value) || 0) })
                            }
                            className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                          />
                        </div>
                      )}
                      {workingConfig.useMacdHist && (
                        <div>
                          <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                            Баров гист.
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={15}
                            value={workingConfig.histBarsThreshold ?? 3}
                            onChange={(e) =>
                              patchWorkingConfig({
                                histBarsThreshold: Math.max(1, Math.min(15, Math.round(Number(e.target.value) || 3))),
                              })
                            }
                            className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                          />
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {workingConfig.useRsi && (
                  <div className="p-3 rounded-xl bg-gray-50/80 dark:bg-slate-800/50 border border-gray-200/80 dark:border-slate-700/70 space-y-2">
                    <div className="text-xs font-semibold text-gray-800 dark:text-slate-200">
                      RSI — Индекс относительной силы
                    </div>
                    <div className="grid grid-cols-3 gap-2.5 max-w-md">
                      <div>
                        <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                          Период
                        </label>
                        <input
                          type="number"
                          min={2}
                          max={100}
                          value={workingConfig.rsiPeriod ?? 14}
                          onChange={(e) =>
                            patchWorkingConfig({ rsiPeriod: Math.max(2, Math.round(Number(e.target.value) || 14)) })
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                          Перепроданность
                        </label>
                        <input
                          type="number"
                          min={5}
                          max={49}
                          value={workingConfig.rsiOversold ?? 30}
                          onChange={(e) =>
                            patchWorkingConfig({ rsiOversold: Math.max(5, Math.min(49, Number(e.target.value) || 30)) })
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-gray-500 dark:text-slate-400 mb-1">
                          Перекупленность
                        </label>
                        <input
                          type="number"
                          min={51}
                          max={95}
                          value={workingConfig.rsiOverbought ?? 70}
                          onChange={(e) =>
                            patchWorkingConfig({ rsiOverbought: Math.max(51, Math.min(95, Number(e.target.value) || 70)) })
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                        />
                      </div>
                    </div>
                  </div>
                )}

                {workingConfig.useElliott && (
                  <div className="p-3 rounded-xl bg-amber-50/50 dark:bg-amber-950/20 border border-amber-200/80 dark:border-amber-900/50 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-amber-950 dark:text-amber-200">
                        Волны Эллиотта (Фибо-кластеры и разметка)
                      </span>
                      <span className="text-[11px] text-amber-800/80 dark:text-amber-300/80">
                        Прогрев до 600 баров истории
                      </span>
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 items-end">
                      <div>
                        <label className="block text-[11px] text-amber-900/80 dark:text-amber-300/80 mb-1">
                          Порог ZigZag (%)
                        </label>
                        <input
                          type="number"
                          min={0.05}
                          max={20}
                          step={0.1}
                          value={workingConfig.elliottZigzagPct ?? 1.5}
                          onChange={(e) =>
                            patchWorkingConfig({
                              elliottZigzagPct: Math.max(0.05, Math.min(20, Number(e.target.value) || 0.05)),
                            })
                          }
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
                          value={workingConfig.elliottPivotBars ?? 3}
                          onChange={(e) =>
                            patchWorkingConfig({
                              elliottPivotBars: Math.max(1, Math.min(20, Math.round(Number(e.target.value) || 1))),
                            })
                          }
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
                          value={workingConfig.elliottClusterTolerancePct ?? 0.6}
                          onChange={(e) =>
                            patchWorkingConfig({
                              elliottClusterTolerancePct: Math.max(0.05, Math.min(10, Number(e.target.value) || 0.05)),
                            })
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-800/70 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                        />
                      </div>
                      <label className="inline-flex items-center gap-2 text-xs text-amber-950 dark:text-amber-200 pb-1.5 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={workingConfig.elliottRequireConfirmation ?? true}
                          onChange={(e) =>
                            patchWorkingConfig({ elliottRequireConfirmation: e.target.checked })
                          }
                          className="w-4 h-4 accent-amber-600 rounded"
                        />
                        <span>Фильтр PA + MACD див.</span>
                      </label>
                    </div>
                  </div>
                )}

                {workingConfig.useTema && (
                  <div className="p-3 rounded-xl bg-fuchsia-50/50 dark:bg-fuchsia-950/20 border border-fuchsia-200/80 dark:border-fuchsia-900/50 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-fuchsia-950 dark:text-fuchsia-200">
                        TEMA — Тройное экспоненциальное среднее
                      </span>
                      <span className="text-[11px] text-fuchsia-800/80 dark:text-fuchsia-300/80">
                        Только закрытые бары · линия на графике
                      </span>
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                      <div>
                        <label className="block text-[11px] text-fuchsia-900/80 dark:text-fuchsia-300/80 mb-1">
                          Длина TEMA (1–50)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={50}
                          value={workingConfig.temaPeriod ?? 9}
                          onChange={(e) =>
                            patchWorkingConfig({
                              temaPeriod: Math.max(1, Math.min(50, Math.round(Number(e.target.value) || 9))),
                            })
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-fuchsia-200 dark:border-fuchsia-800/70 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-fuchsia-900/80 dark:text-fuchsia-300/80 mb-1">
                          Бары Лонг (1–10)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={10}
                          value={workingConfig.temaLongBars ?? 3}
                          onChange={(e) =>
                            patchWorkingConfig({
                              temaLongBars: Math.max(1, Math.min(10, Math.round(Number(e.target.value) || 1))),
                            })
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-fuchsia-200 dark:border-fuchsia-800/70 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-fuchsia-900/80 dark:text-fuchsia-300/80 mb-1">
                          Бары Шорт (1–10)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={10}
                          value={workingConfig.temaShortBars ?? 1}
                          onChange={(e) =>
                            patchWorkingConfig({
                              temaShortBars: Math.max(1, Math.min(10, Math.round(Number(e.target.value) || 1))),
                            })
                          }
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
                          value={workingConfig.temaFlatExitBars ?? 0}
                          onChange={(e) =>
                            patchWorkingConfig({
                              temaFlatExitBars: Math.max(0, Math.min(10, Math.round(Number(e.target.value) || 0))),
                            })
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-fuchsia-200 dark:border-fuchsia-800/70 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Risk management strip */}
              <div className="pt-2 flex flex-wrap items-center gap-x-5 gap-y-2.5 text-xs">
                <div className="flex items-center gap-2">
                  <label className="text-gray-600 dark:text-slate-400">Стоп-лосс (%):</label>
                  <input
                    type="number"
                    min={0}
                    max={50}
                    step={0.1}
                    value={workingConfig.adverseExitPercent ?? 0.7}
                    onChange={(e) =>
                      patchWorkingConfig({
                        adverseExitPercent: Math.max(0, Number(e.target.value) || 0),
                      })
                    }
                    className="w-20 px-2.5 py-1 rounded-lg bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                  />
                </div>

                <label className="inline-flex items-center gap-2 text-gray-700 dark:text-slate-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={Boolean(workingConfig.useTrailingStop)}
                    onChange={(e) => patchWorkingConfig({ useTrailingStop: e.target.checked })}
                    className="w-4 h-4 accent-indigo-600 rounded"
                  />
                  <span>Трейлинг-стоп</span>
                </label>

                <div className="flex items-center gap-2">
                  <label className="inline-flex items-center gap-2 text-gray-700 dark:text-slate-300 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={Boolean(workingConfig.useBreakeven)}
                      onChange={(e) => patchWorkingConfig({ useBreakeven: e.target.checked })}
                      className="w-4 h-4 accent-indigo-600 rounded"
                    />
                    <span>Безубыток</span>
                  </label>
                  {workingConfig.useBreakeven && (
                    <input
                      type="number"
                      min={0.1}
                      max={30}
                      step={0.1}
                      value={workingConfig.breakevenPercent ?? 1.5}
                      onChange={(e) =>
                        patchWorkingConfig({
                          breakevenPercent: Math.max(0.1, Number(e.target.value) || 1.5),
                        })
                      }
                      aria-label="Порог безубытка в процентах"
                      className="w-20 px-2 py-1 rounded-lg bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-xs font-mono tabular-nums text-gray-900 dark:text-white"
                    />
                  )}
                </div>

                <label className="inline-flex items-center gap-2 text-gray-700 dark:text-slate-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={Boolean(workingConfig.useBias)}
                    onChange={(e) => patchWorkingConfig({ useBias: e.target.checked })}
                    className="w-4 h-4 accent-indigo-600 rounded"
                  />
                  <span>Вход по тренду (Bias)</span>
                </label>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div className="max-w-7xl mx-auto py-6 px-4 sm:px-6 lg:px-8 space-y-6">
      {/* UNIFIED PAGE HEADER WITH 3-TAB SWITCHER */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2.5">
            <FlaskConical className="w-6 h-6 text-indigo-600 dark:text-indigo-400 shrink-0" />
            <span>Бэктест стратегий</span>
          </h1>
          <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
            Проверка роботов и стратегий на истории MOEX, архив прогонов и калькулятор лесенки Антигейл
          </p>
        </div>

        <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 shadow-2xs self-start md:self-auto overflow-x-auto max-w-full">
          <button
            type="button"
            onClick={() => setPageTab('runner')}
            className={`px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer flex items-center gap-1.5 ${
              pageTab === 'runner'
                ? 'bg-indigo-600 text-white shadow-2xs'
                : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
            }`}
          >
            <Play className="w-3.5 h-3.5" />
            <span>Расчёт</span>
          </button>
          <button
            type="button"
            onClick={() => setPageTab('history')}
            className={`px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer flex items-center gap-1.5 ${
              pageTab === 'history'
                ? 'bg-indigo-600 text-white shadow-2xs'
                : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            <span>История ({savedCount})</span>
          </button>
          <button
            type="button"
            onClick={() => setPageTab('calculator')}
            className={`px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer flex items-center gap-1.5 ${
              pageTab === 'calculator'
                ? 'bg-indigo-600 text-white shadow-2xs'
                : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
            }`}
          >
            <Calculator className="w-3.5 h-3.5" />
            <span>Калькулятор лесенки</span>
          </button>
        </div>
      </div>

      {/* BACKTEST RUNNER & HISTORY (kept mounted while switching to Calculator so reports stay intact) */}
      <div className={pageTab === 'calculator' ? 'hidden' : 'block'}>
        <BacktestModal
          isOpen={true}
          onClose={() => {}}
          variant="page"
          config={workingConfig}
          sourceBotId={sourceBotId}
          controlledSection={runnerHistorySection}
          onSectionChange={(sec) => setPageTab(sec)}
          onSavedCountChange={setSavedCount}
          topSlot={strategyTopSlot}
          configResetKey={configResetKey}
          hideStrategyOverrides={true}
        />
      </div>

      {/* LADDER CALCULATOR TAB */}
      {pageTab === 'calculator' && (
        <MartingaleVisualizer
          embedded
          onUseConfig={onCreateBotFromConfig}
          onBacktestConfig={handleLoadFromCalculator}
        />
      )}
    </div>
  );
};
