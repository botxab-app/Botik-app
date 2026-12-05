import React, { useState, useEffect, useRef } from 'react';
import { 
  Check, 
  ChevronRight, 
  ChevronLeft, 
  Sparkles, 
  TrendingDown, 
  Target, 
  Wallet, 
  ShieldAlert, 
  Layers, 
  Info, 
  Play, 
  Save, 
  Zap,
  ArrowRight,
  HelpCircle,
  BarChart3,
  Sliders,
  DollarSign,
  Loader2,
  Search,
  KeyRound,
  AlertTriangle,
  AlertCircle,
  CheckCircle2,
  Cpu,
  Eye,
  EyeOff,
  Lock,
  Crown,
  RefreshCw,
  FlaskConical
} from 'lucide-react';
import confetti from 'canvas-confetti';
import { BotConfig, MoexSecurity, SimulationResult, BrokerType, SUPPORTED_BROKERS, BrokerApiKeyProfile } from '../../types/bot';
import { User } from '../../types/auth';
import { POPULAR_MOEX_STOCKS, fetchMoexTickerInfo, searchMoexSecurities, MoexSearchResult } from '../../services/moexApi';
import { simulateMartingaleGrid, calculateInitialCapital } from '../../services/martingaleCalculator';
import { formatMoexPrice } from '../../utils/formatPrice';
import { loadBrokerTokens, saveBrokerToken, BrokerTokensMap, loadBrokerKeysCache } from '../../services/botStorage';
import { botApiService, BotProcessStatus } from '../../services/botApiService';
import { BacktestModal } from '../Modals/BacktestModal';
import { 
  MultikStep2ModeTimeframe, 
  MultikStep3Indicators, 
  MultikStep4SignalsRisk 
} from './MultikSteps';

interface StepWizardProps {
  initialConfig?: Partial<BotConfig>;
  onSave: (config: BotConfig, autoStart: boolean) => void;
  onCancel: () => void;
  globalRefreshToken: string;
  brokerTokens?: BrokerTokensMap;
  brokerKeys?: BrokerApiKeyProfile[];
  onSaveToken?: (token: string, broker?: BrokerType) => void;
  onNavigateToToken?: () => void;
  userId?: string;
  currentUser?: User | null;
  onRequireProModal?: (botName: string) => void;
  isBotRunning?: boolean;
  processInfo?: BotProcessStatus;
  onSaveAndRestart?: (config: BotConfig) => Promise<void> | void;
}

export const StepWizard: React.FC<StepWizardProps> = ({
  initialConfig,
  onSave,
  onCancel,
  globalRefreshToken,
  brokerTokens: incomingBrokerTokens,
  brokerKeys: incomingBrokerKeys,
  onSaveToken,
  onNavigateToToken,
  userId,
  currentUser,
  onRequireProModal,
  isBotRunning,
  processInfo,
  onSaveAndRestart,
}) => {
  // Bot type: 'antigeil' (default) vs 'multik'
  const isProOrAdmin = currentUser?.role === 'pro' || currentUser?.role === 'admin';
  const [botType, setBotType] = useState<'antigeil' | 'multik'>(
    initialConfig?.botType || 'antigeil'
  );
  const [hasChosenBotType, setHasChosenBotType] = useState<boolean>(
    Boolean(initialConfig?.id || initialConfig?.botType)
  );

  const [currentStep, setCurrentStep] = useState<number>(() => {
    return (initialConfig?.id || initialConfig?.botType) ? 1 : 0;
  });
  
  // Multik Specific States
  const [tradeMode, setTradeMode] = useState<'long' | 'short' | 'both'>(
    initialConfig?.tradeMode || 'both'
  );
  const [timeframe, setTimeframe] = useState<string>(
    initialConfig?.timeframe || 'M5'
  );
  const [strategies, setStrategies] = useState<string[]>(() => {
    const raw = initialConfig?.strategies || ['ma_cross'];
    return raw.map(s => s === 'ma_divergence' ? 'ma_divergence_v2_price' : s);
  });
  const liveMultikState = (initialConfig as any)?.state?.multik_state;

  const [strategyWeights, setStrategyWeights] = useState<Record<string, number>>(() => {
    const rawWeights = initialConfig?.strategyWeights || liveMultikState?.strategy_weights;
    const base = {
      ma_cross: 1,
      ma_divergence_v2_price: 1,
      macd: 1,
      macd_hist: 1,
      rsi: 1,
      ...(rawWeights && typeof rawWeights === 'object' ? rawWeights : {})
    };
    if ((base as any).ma_divergence && !base.ma_divergence_v2_price) {
      base.ma_divergence_v2_price = (base as any).ma_divergence;
    }
    return base;
  });
  const [useMa, setUseMa] = useState<boolean>(() => {
    if (initialConfig?.useMa !== undefined) return initialConfig.useMa;
    if (liveMultikState?.use_ma !== undefined) return Boolean(liveMultikState.use_ma);
    if (initialConfig?.strategies) {
      return initialConfig.strategies.some(s => s.startsWith('ma_'));
    }
    return true;
  });
  const [signalCombineMode, setSignalCombineMode] = useState<'any' | 'all' | 'majority' | 'weighted'>(
    initialConfig?.signalCombineMode || liveMultikState?.signal_combine_mode || 'any'
  );
  const [fastPeriod, setFastPeriod] = useState<number>(
    initialConfig?.fastPeriod ?? liveMultikState?.fast_period ?? 9
  );
  const [slowPeriod, setSlowPeriod] = useState<number>(
    initialConfig?.slowPeriod ?? liveMultikState?.slow_period ?? 21
  );
  const [maStrategy, setMaStrategy] = useState<'cross' | 'divergence' | 'divergence_v2_price'>(() => {
    const raw = initialConfig?.maStrategy || liveMultikState?.ma_strategy;
    if (raw === 'divergence') return 'divergence_v2_price';
    if (raw === 'divergence_v2_price' || raw === 'cross') return raw;
    if (initialConfig?.strategies?.some(s => s.startsWith('ma_divergence'))) return 'divergence_v2_price';
    return 'cross';
  });
  const [divergencePercent, setDivergencePercent] = useState<number>(
    initialConfig?.divergencePercent ?? liveMultikState?.divergence_percent ?? 0.5
  );
  const [divergenceEntryDistance, setDivergenceEntryDistance] = useState<number>(
    initialConfig?.divergenceEntryDistance ?? liveMultikState?.divergence_entry_distance ?? 0.01
  );
  const [useMacd, setUseMacd] = useState<boolean>(
    initialConfig?.useMacd ?? liveMultikState?.use_macd ?? Boolean(initialConfig?.strategies?.includes('macd'))
  );
  const [macdFast, setMacdFast] = useState<number>(
    initialConfig?.macdFast ?? liveMultikState?.macd_fast ?? 12
  );
  const [macdSlow, setMacdSlow] = useState<number>(
    initialConfig?.macdSlow ?? liveMultikState?.macd_slow ?? 26
  );
  const [macdSignal, setMacdSignal] = useState<number>(
    initialConfig?.macdSignal ?? liveMultikState?.macd_signal ?? 9
  );
  const [useMacdHist, setUseMacdHist] = useState<boolean>(
    initialConfig?.useMacdHist ?? liveMultikState?.use_macd_hist ?? Boolean(initialConfig?.strategies?.includes('macd_hist'))
  );
  const [histBarsThreshold, setHistBarsThreshold] = useState<number>(
    initialConfig?.histBarsThreshold ?? liveMultikState?.hist_bars_threshold ?? 3
  );
  const [useRsi, setUseRsi] = useState<boolean>(
    initialConfig?.useRsi ?? liveMultikState?.use_rsi ?? Boolean(initialConfig?.strategies?.includes('rsi'))
  );
  const [rsiPeriod, setRsiPeriod] = useState<number>(
    initialConfig?.rsiPeriod ?? liveMultikState?.rsi_period ?? 14
  );
  const [rsiOverbought, setRsiOverbought] = useState<number>(
    initialConfig?.rsiOverbought ?? liveMultikState?.rsi_overbought ?? 70
  );
  const [rsiOversold, setRsiOversold] = useState<number>(
    initialConfig?.rsiOversold ?? liveMultikState?.rsi_oversold ?? 30
  );
  const [maxPositionPercent, setMaxPositionPercent] = useState<number>(
    initialConfig?.maxPositionPercent ?? liveMultikState?.max_position_percent ?? 50
  );
  const [dailyLossLimit, setDailyLossLimit] = useState<number>(
    initialConfig?.dailyLossLimit ?? liveMultikState?.daily_loss_limit ?? 0
  );
  const [adverseExitPercent, setAdverseExitPercent] = useState<number>(
    initialConfig?.adverseExitPercent ?? liveMultikState?.adverse_exit_percent ?? 0.7
  );
  const [useTrailingStop, setUseTrailingStop] = useState<boolean>(
    initialConfig?.useTrailingStop ?? liveMultikState?.use_trailing_stop ?? false
  );
  const [useBreakeven, setUseBreakeven] = useState<boolean>(
    initialConfig?.useBreakeven ?? liveMultikState?.use_breakeven ?? false
  );
  const [breakevenPercent, setBreakevenPercent] = useState<number>(
    initialConfig?.breakevenPercent ?? liveMultikState?.breakeven_percent ?? 1.5
  );
  const [useBias, setUseBias] = useState<boolean>(
    initialConfig?.useBias ?? liveMultikState?.use_bias ?? false
  );
  const [openTestPosition, setOpenTestPosition] = useState<boolean>(
    initialConfig?.openTestPosition ?? false
  );
  const [showBacktestModal, setShowBacktestModal] = useState<boolean>(false);

  // Form state
  const [ticker, setTicker] = useState<string>(initialConfig?.ticker || 'SBER');
  const [customTickerInput, setCustomTickerInput] = useState<string>('');
  const [selectedSecurity, setSelectedSecurity] = useState<MoexSecurity | null>(
    POPULAR_MOEX_STOCKS.find(s => s.ticker === (initialConfig?.ticker || 'SBER')) || POPULAR_MOEX_STOCKS[0]
  );
  const [isLoadingTicker, setIsLoadingTicker] = useState<boolean>(false);
  const [tickerError, setTickerError] = useState<string | null>(null);

  // Autocomplete search state (Variant A - MOEX ISS API)
  const [searchResults, setSearchResults] = useState<MoexSearchResult[]>([]);
  const [isSearching, setIsSearching] = useState<boolean>(false);
  const [showDropdown, setShowDropdown] = useState<boolean>(false);
  const searchContainerRef = useRef<HTMLDivElement>(null);

  // Debounced search when customTickerInput changes
  useEffect(() => {
    const query = customTickerInput.trim();
    if (!query) {
      setSearchResults([]);
      setIsSearching(false);
      setShowDropdown(false);
      return;
    }

    setIsSearching(true);
    const timer = setTimeout(async () => {
      try {
        const results = await searchMoexSecurities(query);
        setSearchResults(results);
        setShowDropdown(true);
      } catch (err) {
        console.warn('Search error:', err);
      } finally {
        setIsSearching(false);
      }
    }, 250);

    return () => clearTimeout(timer);
  }, [customTickerInput]);

  // Close dropdown on click outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (searchContainerRef.current && !searchContainerRef.current.contains(event.target as Node)) {
        setShowDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Strategy parameters matching martingale v 3.py
  const liveBotState = (initialConfig as any)?.state;
  const [E, setE] = useState<number>(() => {
    if (initialConfig?.E !== undefined) return initialConfig.E;
    if (liveBotState?.E !== undefined) return Number(liveBotState.E);
    return initialConfig?.botType === 'multik' ? 0 : 50000;
  });
  const [eInputValue, setEInputValue] = useState<string>(() => {
    if (initialConfig?.E !== undefined) return String(initialConfig.E);
    if (liveBotState?.E !== undefined) return String(liveBotState.E);
    return initialConfig?.botType === 'multik' ? '0' : '50000';
  });
  const [C, setC] = useState<number>(initialConfig?.C ?? liveBotState?.C ?? 0.8);
  const [P, setP] = useState<number>(initialConfig?.P ?? liveBotState?.P ?? 1.5);
  const [Z, setZ] = useState<number>(initialConfig?.Z ?? liveBotState?.Z ?? 0.8);
  const [orderType, setOrderType] = useState<'market' | 'limit'>(
    initialConfig?.orderType || liveBotState?.order_type || 'market'
  );
  const [name, setName] = useState<string>(
    initialConfig?.name || `Робот ${initialConfig?.ticker || 'SBER'} #1`
  );
  const [color, setColor] = useState<string>(initialConfig?.color || '#10b981');
  const [notes, setNotes] = useState<string>(initialConfig?.notes || '');

  // Named Broker Keys list (multiple keys per broker)
  const [keysList, setKeysList] = useState<BrokerApiKeyProfile[]>(() => {
    if (incomingBrokerKeys && incomingBrokerKeys.length > 0) return incomingBrokerKeys;
    return loadBrokerKeysCache(userId);
  });

  // Trading Mode and Broker Adapter state (Unified Connector)
  const [broker, setBroker] = useState<BrokerType>(() => {
    if (initialConfig?.broker && initialConfig.broker !== 'paper') return initialConfig.broker;
    return 'bcs';
  });

  const [selectedKeyId, setSelectedKeyId] = useState<string>(() => {
    if (initialConfig?.keyId) return initialConfig.keyId;
    const initBroker = (initialConfig?.broker && initialConfig.broker !== 'paper') ? initialConfig.broker : 'bcs';
    const initialKeys = incomingBrokerKeys && incomingBrokerKeys.length > 0 ? incomingBrokerKeys : loadBrokerKeysCache(userId);
    const def = initialKeys.find(k => k.broker === initBroker && k.isDefault) || initialKeys.find(k => k.broker === initBroker);
    return def ? def.id : '';
  });

  const [brokerAccountId, setBrokerAccountId] = useState<string>(() => {
    if (initialConfig?.brokerAccountId) return initialConfig.brokerAccountId;
    const initialKeys = incomingBrokerKeys && incomingBrokerKeys.length > 0 ? incomingBrokerKeys : loadBrokerKeysCache(userId);
    const key = initialKeys.find(k => k.id === initialConfig?.keyId) || initialKeys.find(k => k.broker === (initialConfig?.broker || 'bcs') && k.isDefault);
    return key?.accountId || '';
  });

  // Broker-specific tokens map loaded from storage or props
  const [brokerTokens, setBrokerTokens] = useState<BrokerTokensMap>(() => {
    const loaded = loadBrokerTokens(userId);
    const combined = { ...loaded, ...(incomingBrokerTokens || {}) };
    if (globalRefreshToken && !combined.bcs) {
      combined.bcs = globalRefreshToken;
    }
    if (initialConfig?.broker && initialConfig.broker !== 'paper' && initialConfig?.refreshToken) {
      combined[initialConfig.broker] = initialConfig.refreshToken;
    }
    return combined;
  });

  // Keep in sync with incomingBrokerTokens & incomingBrokerKeys prop
  useEffect(() => {
    if (incomingBrokerTokens && Object.keys(incomingBrokerTokens).length > 0) {
      setBrokerTokens((prev) => ({ ...prev, ...incomingBrokerTokens }));
    }
  }, [incomingBrokerTokens]);

  useEffect(() => {
    if (incomingBrokerKeys && incomingBrokerKeys.length > 0) {
      setKeysList(incomingBrokerKeys);
    }
  }, [incomingBrokerKeys]);

  // Load server-vault broker tokens & keys to ensure fresh state upon opening wizard
  useEffect(() => {
    if (userId) {
      botApiService.getBrokerTokens(userId).then((serverTokens) => {
        if (serverTokens && Object.keys(serverTokens).length > 0) {
          setBrokerTokens((prev) => ({ ...prev, ...serverTokens }));
        }
      });

      botApiService.getBrokerKeys(userId).then((keys) => {
        if (Array.isArray(keys) && keys.length > 0) {
          setKeysList(keys);
          if (!selectedKeyId) {
            const def = keys.find(k => k.broker === broker && k.isDefault) || keys.find(k => k.broker === broker);
            if (def) {
              setSelectedKeyId(def.id);
              if (!brokerAccountId && def.accountId) {
                setBrokerAccountId(def.accountId);
              }
            }
          }
        }
      });
    }
  }, [userId]);

  // Helper to get saved token strictly for a specific broker
  const getSavedTokenForBroker = (b: BrokerType): string => {
    if (b === 'paper') return '';
    const matchingNamedKey =
      keysList.find(k => k.broker === b && k.id === selectedKeyId && k.token) ||
      keysList.find(k => k.broker === b && k.isDefault && k.token) ||
      keysList.find(k => k.broker === b && k.token);
    if (matchingNamedKey?.token) {
      return matchingNamedKey.token.trim();
    }
    if (b === 'bcs') {
      return (
        brokerTokens.bcs ||
        globalRefreshToken ||
        (initialConfig?.broker === 'bcs' || !initialConfig?.broker ? initialConfig?.refreshToken : '') ||
        ''
      ).trim();
    }
    // For other brokers (tinkoff, finam, alor):
    // They MUST ONLY come from brokerTokens[b] or initialConfig if initialConfig was explicitly for this broker!
    return (
      brokerTokens[b] ||
      (initialConfig?.broker === b ? initialConfig?.refreshToken : '') ||
      ''
    ).trim();
  };

  const initialBroker = (initialConfig?.broker && initialConfig.broker !== 'paper') ? initialConfig.broker : 'bcs';
  const initialSavedToken = getSavedTokenForBroker(initialBroker);

  const [inlineTokenInput, setInlineTokenInput] = useState<string>(() => initialSavedToken);
  const [inlineTokenSaved, setInlineTokenSaved] = useState<boolean>(false);
  const [showInlineToken, setShowInlineToken] = useState<boolean>(false);
  const [tradingModeError, setTradingModeError] = useState<string | null>(null);

  // Update inlineTokenInput if brokerTokens or keysList load after initial render and input is empty
  useEffect(() => {
    const saved = getSavedTokenForBroker(broker);
    if (saved && !inlineTokenInput) {
      setInlineTokenInput(saved);
    }
  }, [brokerTokens, keysList, broker, selectedKeyId]);

  // Check if current selected broker has a valid token in persistent storage
  const currentBrokerSavedToken = getSavedTokenForBroker(broker);
  const isBrokerTokenInStorage = Boolean(
    currentBrokerSavedToken && (currentBrokerSavedToken.length > 15 || currentBrokerSavedToken.includes('••••') || currentBrokerSavedToken.includes('***'))
  );
  // Whether the user has typed or pasted a valid token in the input field
  const isUserTypedValidToken = Boolean(
    inlineTokenInput.trim().length > 15 || inlineTokenInput.includes('••••') || inlineTokenInput.includes('***')
  );
  const isUserTypedNewToken = Boolean(inlineTokenInput.trim()) && inlineTokenInput.trim() !== currentBrokerSavedToken && !inlineTokenInput.includes('••••');

  // The bot has a configured token for this broker
  const hasTokenForCurrentBroker = isBrokerTokenInStorage || isUserTypedValidToken || inlineTokenSaved;

  const [tradingMode, setTradingMode] = useState<'live' | 'simulation'>(() => {
    if (initialConfig?.broker === 'paper') return 'simulation';
    if (initialConfig?.broker && initialConfig.broker !== 'paper') return 'live';
    if (initialConfig?.keyId) return 'live';
    return isBrokerTokenInStorage ? 'live' : 'simulation';
  });

  const handleSelectBroker = (bKey: BrokerType) => {
    setBroker(bKey);
    setTradingModeError(null);
    setInlineTokenSaved(false);

    // Look for matching named key
    const matchingKey = keysList.find(k => k.broker === bKey && k.isDefault) || keysList.find(k => k.broker === bKey);
    if (matchingKey) {
      setSelectedKeyId(matchingKey.id);
      if (matchingKey.accountId) {
        setBrokerAccountId(matchingKey.accountId);
      }
      setInlineTokenInput(matchingKey.token);
    } else {
      setSelectedKeyId('');
      const saved = getSavedTokenForBroker(bKey);
      setInlineTokenInput(saved);
    }
  };

  const handleSelectNamedKey = (keyId: string) => {
    setSelectedKeyId(keyId);
    setTradingModeError(null);
    const key = keysList.find(k => k.id === keyId);
    if (key) {
      setBroker(key.broker);
      if (key.accountId) {
        setBrokerAccountId(key.accountId);
      }
      setInlineTokenInput(key.token);
      setInlineTokenSaved(false);
    }
  };

  const handleSaveInlineToken = () => {
    const trimmed = inlineTokenInput.trim();
    if (trimmed.length < 15 && !trimmed.includes('••••') && !trimmed.includes('***')) {
      setTradingModeError(`Токен слишком короткий. Проверьте правильность токена для брокера ${SUPPORTED_BROKERS[broker]?.shortName || broker}.`);
      return;
    }
    saveBrokerToken(broker, trimmed, userId);
    setBrokerTokens((prev) => ({ ...prev, [broker]: trimmed }));
    if (onSaveToken) {
      onSaveToken(trimmed, broker);
    }
    if (userId && !trimmed.includes('••••') && !trimmed.includes('***')) {
      botApiService.saveBrokerToken(broker, trimmed, userId);
    }
    setInlineTokenSaved(true);
    setTradingMode('live');
    setTradingModeError(null);
  };

  const updateE = (newE: number) => {
    setE(newE);
    setEInputValue(String(newE));
  };

  const handleEInputChange = (raw: string) => {
    const digitsOnly = raw.replace(/\D/g, '');
    setEInputValue(digitsOnly);
    const num = Number(digitsOnly);
    if (num > 0) {
      setE(num);
    }
  };

  const handleEInputBlur = () => {
    const num = Number(eInputValue);
    if (!num || num < 1000) {
      setE(1000);
      setEInputValue('1000');
    } else {
      const clamped = Math.min(50000000, Math.round(num));
      setE(clamped);
      setEInputValue(String(clamped));
    }
  };

  // Simulation result for live feedback
  const [simulation, setSimulation] = useState<SimulationResult>({
    maxSteps: 0,
    maxDropAllowedPct: 0,
    initialM: 0,
    firstQuantity: 0,
    firstCost: 0,
    steps: [],
    isViable: false
  });

  // Fetch security info when ticker changes
  useEffect(() => {
    let isMounted = true;
    const loadInfo = async () => {
      setIsLoadingTicker(true);
      setTickerError(null);
      const sec = await fetchMoexTickerInfo(ticker);
      if (!isMounted) return;
      setIsLoadingTicker(false);
      if (sec) {
        setSelectedSecurity(sec);
        // Default name update if default
        if (!initialConfig?.name || name.startsWith('Робот')) {
          setName(`Робот ${sec.ticker} (${sec.shortName})`);
        }
      } else {
        setTickerError(`Тикер "${ticker}" не найден на Мосбирже (TQBR)`);
      }
    };
    loadInfo();
    return () => { isMounted = false; };
  }, [ticker]);

  // Recalculate simulation whenever parameters change
  useEffect(() => {
    if (selectedSecurity) {
      const price = selectedSecurity.lastPrice || 100;
      const validE = Math.max(1000, E || 1000);
      const sim = simulateMartingaleGrid(
        ticker,
        validE,
        C,
        P,
        Z,
        price,
        selectedSecurity.lotSize || 1
      );
      setSimulation(sim);
    }
  }, [ticker, E, C, P, Z, selectedSecurity]);

  const handleSelectPopular = (sec: MoexSecurity) => {
    setTicker(sec.ticker);
    setSelectedSecurity(sec);
    setName(`Робот ${sec.ticker} (${sec.shortName})`);
    setTickerError(null);
  };

  const handleSelectSearchResult = (res: MoexSearchResult) => {
    setTicker(res.ticker);
    setCustomTickerInput(res.ticker);
    setShowDropdown(false);
    setTickerError(null);
  };

  const wizardTopRef = useRef<HTMLDivElement>(null);

  // Smoothly scroll to the beginning of the wizard whenever the step changes
  useEffect(() => {
    const scrollToTop = () => {
      if (wizardTopRef.current) {
        const navOffset = 76; // Account for sticky navbar (64px) + breathing room (12px)
        const currentScrollY = window.scrollY ?? window.pageYOffset ?? document.documentElement.scrollTop ?? 0;
        const rect = wizardTopRef.current.getBoundingClientRect();
        const targetY = Math.max(0, rect.top + currentScrollY - navOffset);

        // Only scroll if there is an actual difference from target
        if (Math.abs(currentScrollY - targetY) > 8) {
          window.scrollTo({
            top: targetY,
            behavior: 'smooth'
          });
        }
      }
    };

    // Use requestAnimationFrame to ensure new step's DOM layout is ready
    const frameId = requestAnimationFrame(() => {
      scrollToTop();
    });

    return () => cancelAnimationFrame(frameId);
  }, [currentStep]);

  const handleCustomTickerSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customTickerInput.trim()) return;
    const clean = customTickerInput.trim().toUpperCase();
    setTicker(clean);
    setShowDropdown(false);
  };

  const handleNextStep = () => {
    if (currentStep === 2) {
      handleEInputBlur();
    }
    if (botType === 'multik' && currentStep === 3 && strategies.length === 0) {
      return;
    }
    setCurrentStep((prev) => Math.min(5, prev + 1));
  };

  const handleFinish = (autoStart: boolean, restartImmediately: boolean = false) => {
    const effectiveBroker: BrokerType = tradingMode === 'simulation' ? 'paper' : broker;
    const typedToken = inlineTokenInput.trim();
    const savedToken = getSavedTokenForBroker(effectiveBroker);
    const currentEffectiveToken = (typedToken || savedToken || '').trim();
    const tokenIsValid = Boolean(currentEffectiveToken && (currentEffectiveToken.includes('••••') || currentEffectiveToken.length > 10));

    // If user chose Real Live trading and clicks Start Now, but no token is provided:
    if ((autoStart || restartImmediately) && tradingMode === 'live' && effectiveBroker !== 'paper' && !tokenIsValid) {
      const brokerName = SUPPORTED_BROKERS[effectiveBroker]?.shortName || 'брокера';
      setTradingModeError(`Для запуска на реальном счете сначала укажите API-токен для ${brokerName} или переключитесь на «Демо MOEX».`);
      return;
    }

    // Auto-save inline token if entered but user didn't click save button yet
    if (tradingMode === 'live' && effectiveBroker !== 'paper' && typedToken.length > 10 && !typedToken.includes('••••')) {
      saveBrokerToken(effectiveBroker, typedToken, userId);
      setBrokerTokens((prev) => ({ ...prev, [effectiveBroker]: typedToken }));
      if (onSaveToken) {
        onSaveToken(typedToken, effectiveBroker);
      }
    }

    confetti({
      particleCount: 80,
      spread: 70,
      origin: { y: 0.6 }
    });

    const newConfig: BotConfig = {
      id: initialConfig?.id || `bot-${Date.now()}`,
      name: name.trim() || `Робот ${ticker} ${botType === 'multik' ? '(Multik)' : ''}`,
      ticker,
      botType,
      broker: effectiveBroker,
      keyId: tradingMode === 'live' && effectiveBroker !== 'paper' && selectedKeyId ? selectedKeyId : undefined,
      brokerAccountId: brokerAccountId.trim() || undefined,
      E: botType === 'multik' ? 0 : E,
      C,
      P,
      Z,
      orderType,
      ...(initialConfig?.startAmountM !== undefined ? { startAmountM: initialConfig.startAmountM } : {}),
      ...(initialConfig?.startLots !== undefined ? { startLots: initialConfig.startLots } : {}),
      refreshToken: tradingMode === 'live' && effectiveBroker !== 'paper' && !currentEffectiveToken.includes('••••') ? currentEffectiveToken : '',
      color,
      notes: notes || (tradingMode === 'simulation' ? 'Режим: Демо-симуляция' : `Коннектор: ${SUPPORTED_BROKERS[effectiveBroker]?.name || 'Live'}`),
      createdAt: initialConfig?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      autoRestart: initialConfig?.autoRestart ?? true,
      ...(botType === 'multik' ? {
        tradeMode,
        timeframe: timeframe as any,
        strategies,
        strategyWeights,
        signalCombineMode,
        useMa,
        fastPeriod,
        slowPeriod,
        maStrategy,
        divergencePercent,
        divergenceEntryDistance,
        useMacd,
        macdFast,
        macdSlow,
        macdSignal,
        useMacdHist,
        histBarsThreshold,
        useRsi,
        rsiPeriod,
        rsiOverbought,
        rsiOversold,
        maxPositionPercent,
        dailyLossLimit,
        adverseExitPercent,
        useTrailingStop,
        useBreakeven,
        breakevenPercent,
        useBias,
        openTestPosition
      } : {})
    };

    if (restartImmediately && onSaveAndRestart) {
      onSaveAndRestart(newConfig);
    } else {
      onSave(newConfig, autoStart);
    }
  };

  const buildDraftConfigForBacktest = (): Partial<BotConfig> => ({
    name: name.trim() || `Бэктест ${ticker}`,
    ticker,
    botType,
    broker: tradingMode === 'simulation' ? 'paper' : broker,
    E,
    C,
    P,
    Z,
    orderType,
    ...(initialConfig?.startAmountM !== undefined ? { startAmountM: initialConfig.startAmountM } : {}),
    ...(initialConfig?.startLots !== undefined ? { startLots: initialConfig.startLots } : {}),
    ...(botType === 'multik'
      ? {
          tradeMode,
          timeframe: timeframe as any,
          strategies,
          strategyWeights,
          signalCombineMode,
          useMa,
          fastPeriod,
          slowPeriod,
          maStrategy,
          divergencePercent,
          divergenceEntryDistance,
          useMacd,
          macdFast,
          macdSlow,
          macdSignal,
          useMacdHist,
          histBarsThreshold,
          useRsi,
          rsiPeriod,
          rsiOverbought,
          rsiOversold,
          maxPositionPercent,
          dailyLossLimit,
          adverseExitPercent,
          useTrailingStop,
          useBreakeven,
          breakevenPercent,
          useBias,
        }
      : {}),
  });

  const stepTitles = botType === 'multik' ? [
    { num: 1, title: 'Акция', desc: 'Выбор тикера' },
    { num: 2, title: 'Режим & ТФ', desc: 'Long/Short/Both' },
    { num: 3, title: 'Индикаторы', desc: 'MA / MACD / RSI' },
    { num: 4, title: 'Сигналы & Риск', desc: 'Комбинация и лимиты' },
    { num: 5, title: 'Готово', desc: 'Запуск экземпляра' }
  ] : [
    { num: 1, title: 'Акция', desc: 'Выбор тикера' },
    { num: 2, title: 'Кошелек', desc: 'Бюджет E' },
    { num: 3, title: 'Лесенка', desc: 'Шаги P и C' },
    { num: 4, title: 'Тейк-профит', desc: 'Цель прибыли Z' },
    { num: 5, title: 'Готово', desc: 'Запуск экземпляра' }
  ];

  return (
    <div ref={wizardTopRef} className="max-w-4xl mx-auto py-6 px-4 sm:px-6 scroll-mt-20">
      
      {/* HEADER WIZARD PROGRESS */}
      <div className="mb-8">
        <div className="flex items-center justify-between mb-4">
          <div>
            <div className="flex items-center gap-2 mb-1">
              <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2.5">
                <Sparkles className="w-6 h-6 text-indigo-600 dark:text-indigo-400" />
                <span>Мастер настройки робота</span>
              </h1>
              {hasChosenBotType && (
                <span className={`px-2.5 py-0.5 rounded-full text-xs font-bold ${
                  botType === 'multik'
                    ? 'bg-purple-100 dark:bg-purple-950 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-800'
                    : 'bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800'
                }`}>
                  {botType === 'multik' ? 'Multik (MA/MACD/RSI)' : 'Antigeil (Мартингейл)'}
                </span>
              )}
            </div>
            <p className="text-sm text-gray-500 dark:text-slate-400">
              {currentStep === 0
                ? 'Выберите торговую архитектуру для создания нового робота'
                : botType === 'multik'
                ? 'Настройка мультистратегического алгоритма на базе MA, MACD и RSI'
                : 'Настройте параметры оригинального робота Антимартингейл без написания кода'}
              {!initialConfig && currentStep > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setHasChosenBotType(false);
                    setCurrentStep(0);
                  }}
                  className="ml-2 text-indigo-600 dark:text-indigo-400 hover:underline font-semibold"
                >
                  (Сменить тип)
                </button>
              )}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {currentStep > 0 && (
              <button
                type="button"
                onClick={() => setShowBacktestModal(true)}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-indigo-600 dark:text-indigo-300 hover:text-indigo-700 dark:hover:text-white px-3.5 py-1.5 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 border border-indigo-200 dark:border-indigo-800/70 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 transition-colors cursor-pointer whitespace-nowrap"
                title="Проверить текущие параметры стратегии на истории рынка"
              >
                <FlaskConical className="w-3.5 h-3.5" />
                <span>Бэктест</span>
              </button>
            )}
            <button
              onClick={onCancel}
              className="text-xs font-semibold text-gray-600 dark:text-slate-300 hover:text-gray-900 dark:hover:text-white px-3.5 py-1.5 rounded-xl bg-white dark:bg-slate-800 border border-gray-200 dark:border-transparent shadow-2xs hover:bg-gray-50 dark:hover:bg-slate-700 dark:active:bg-slate-700 dark:focus:bg-slate-800 transition-colors cursor-pointer"
            >
              Отмена
            </button>
          </div>
        </div>

        {/* STEPPER BAR (Only when robot type chosen) */}
        {currentStep > 0 && (
          <div className="grid grid-cols-5 gap-2 p-2 bg-white dark:bg-slate-900 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs transition-colors">
            {stepTitles.map((step) => {
              const isActive = currentStep === step.num;
              const isDone = currentStep > step.num;
              return (
                <button
                  key={step.num}
                  onClick={() => {
                    if (botType === 'multik' && currentStep === 3 && strategies.length === 0 && step.num > 3) {
                      return;
                    }
                    setCurrentStep(step.num);
                  }}
                  className={`flex flex-col items-center sm:items-start p-2.5 rounded-xl transition-all text-left cursor-pointer ${
                    isActive
                      ? botType === 'multik'
                        ? 'bg-purple-50 dark:bg-purple-950/70 border border-purple-200 dark:border-transparent text-purple-900 dark:text-purple-200'
                        : 'bg-indigo-50 dark:bg-indigo-950/70 border border-indigo-200 dark:border-transparent text-indigo-900 dark:text-indigo-200'
                      : isDone
                      ? 'bg-gray-50 dark:bg-slate-800/60 text-gray-700 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800'
                      : 'text-gray-400 dark:text-slate-500 hover:text-gray-600 dark:hover:text-slate-300'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <div
                      className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${
                        isActive
                          ? botType === 'multik' ? 'bg-purple-600 text-white shadow-xs' : 'bg-indigo-600 text-white shadow-xs'
                          : isDone
                          ? 'bg-indigo-100 dark:bg-indigo-900 text-indigo-700 dark:text-indigo-300 border border-indigo-300 dark:border-indigo-700'
                          : 'bg-gray-100 dark:bg-slate-800 text-gray-500 dark:text-slate-400'
                      }`}
                    >
                      {isDone ? <Check className="w-3.5 h-3.5 stroke-[3]" /> : step.num}
                    </div>
                    <span className="hidden sm:inline font-semibold text-xs truncate">
                      {step.title}
                    </span>
                  </div>
                  <span className="hidden sm:inline text-[11px] text-gray-500 dark:text-slate-400 mt-0.5 truncate pl-8">
                    {step.desc}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* NOTICE BANNER IF BOT IS ACTIVE */}
      {isBotRunning && (
        <div className="mb-6 p-4 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 flex items-start gap-3.5 shadow-2xs">
          <div className="w-9 h-9 rounded-xl bg-amber-500/20 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0 mt-0.5">
            <AlertTriangle className="w-5 h-5" />
          </div>
          <div className="text-xs sm:text-sm text-amber-900 dark:text-amber-200 space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-bold text-sm text-amber-900 dark:text-amber-100">
                Внимание: робот сейчас запущен и выполняет торговлю
              </span>
              {processInfo?.pid && (
                <span className="px-2 py-0.5 rounded-md text-xs font-mono font-bold bg-amber-200/60 dark:bg-amber-900/60 text-amber-800 dark:text-amber-200 border border-amber-300 dark:border-amber-700/60">
                  PID {processInfo.pid}
                </span>
              )}
            </div>
            <p className="text-amber-800 dark:text-amber-300 leading-relaxed">
              Изменения настроек сохранятся в базе данных, но <strong>вступят в силу в торговом процессе только после его перезапуска</strong>. На шаге «Готово» вы сможете сохранить и перезапустить робота в 1 клик либо сохранить для применения при следующем старте.
            </p>
          </div>
        </div>
      )}

      {/* STEP CONTAINER */}
      <div 
        aria-live="polite"
        className="bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-3xl p-6 sm:p-8 shadow-xs relative overflow-hidden transition-colors"
      >
        
        {/* STEP 0: CHOOSE ROBOT TYPE */}
        {currentStep === 0 && (
          <div className="py-1">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6 max-w-3xl mx-auto">
              {/* Option 1: Antigeil */}
              <div 
                onClick={() => {
                  setBotType('antigeil');
                  setHasChosenBotType(true);
                  setCurrentStep(1);
                }}
                className="p-6 rounded-3xl bg-white dark:bg-slate-800/80 border-2 border-indigo-200 dark:border-slate-700 hover:border-indigo-600 dark:hover:border-indigo-500 hover:shadow-lg transition-all cursor-pointer flex flex-col justify-between group"
              >
                <div>
                  <div className="flex items-center justify-between mb-4">
                    <div className="w-12 h-12 rounded-2xl bg-indigo-50 dark:bg-indigo-950 flex items-center justify-center text-indigo-600 dark:text-indigo-400 group-hover:scale-110 transition-transform">
                      <Layers className="w-6 h-6" />
                    </div>
                    <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-indigo-100 dark:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300">
                      Сетка & Мартингейл
                    </span>
                  </div>
                  <h3 className="text-xl font-bold text-gray-900 dark:text-white mb-2 group-hover:text-indigo-600 dark:group-hover:text-indigo-400 transition-colors">
                    Робот "Antigeil"
                  </h3>
                  <p className="text-xs text-gray-500 dark:text-slate-400 leading-relaxed mb-4">
                    Классический сеточный робот с усреднением цены при откатах (коэффициент C, шаг просадки P%) и гарантированной фиксацией прибыли Take-Profit (Z%).
                  </p>
                  <ul className="text-xs text-gray-600 dark:text-slate-300 space-y-2 mb-6">
                    <li className="flex items-center gap-2">
                      <Check className="w-4 h-4 text-emerald-500 shrink-0" />
                      <span>Пошаговый расчет сетки и безопасного бюджета E</span>
                    </li>
                    <li className="flex items-center gap-2">
                      <Check className="w-4 h-4 text-emerald-500 shrink-0" />
                      <span>Калькулятор максимальной просадки в реальном времени</span>
                    </li>
                    <li className="flex items-center gap-2">
                      <Check className="w-4 h-4 text-emerald-500 shrink-0" />
                      <span>Авто-докупка лотов и автоматический выход в плюс</span>
                    </li>
                  </ul>
                </div>
                <button 
                  type="button"
                  className="w-full py-3 px-4 rounded-xl font-bold text-sm bg-indigo-600 hover:bg-indigo-700 text-white shadow-sm flex items-center justify-center gap-2 group-hover:shadow-md transition-all cursor-pointer"
                >
                  <span>Настроить Antigeil</span>
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>

              {/* Option 2: Multik */}
              <div 
                onClick={() => {
                  setBotType('multik');
                  setHasChosenBotType(true);
                  setCurrentStep(1);
                }}
                className="p-6 rounded-3xl bg-white dark:bg-slate-800/80 border-2 border-purple-200 dark:border-slate-700 hover:border-purple-600 dark:hover:border-purple-500 hover:shadow-lg transition-all cursor-pointer flex flex-col justify-between group"
              >
                <div>
                  <div className="flex items-center justify-between mb-4">
                    <div className="w-12 h-12 rounded-2xl bg-purple-50 dark:bg-purple-950 flex items-center justify-center text-purple-600 dark:text-purple-400 group-hover:scale-110 transition-transform">
                      <Cpu className="w-6 h-6" />
                    </div>
                    <div className="flex items-center gap-1.5">
                      <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-purple-100 dark:bg-purple-900/60 text-purple-700 dark:text-purple-300">
                        Мультистратегия
                      </span>
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30">
                        <Crown className="w-3.5 h-3.5 text-amber-500" />
                        <span>PRO</span>
                      </span>
                    </div>
                  </div>
                  <h3 className="text-xl font-bold text-gray-900 dark:text-white mb-2 group-hover:text-purple-600 dark:group-hover:text-purple-400 transition-colors">
                    Робот "Multik"
                  </h3>
                  <p className="text-xs text-gray-500 dark:text-slate-400 leading-relaxed mb-4">
                    Индикаторный робот: скользящие средние (Cross и Divergence V2 по цене в рублях), индикаторы MACD и RSI с гибким объединением сигналов.
                  </p>
                  <ul className="text-xs text-gray-600 dark:text-slate-300 space-y-2 mb-4">
                    <li className="flex items-center gap-2">
                      <Check className="w-4 h-4 text-purple-500 shrink-0" />
                      <span>Режимы: только LONG, только SHORT или оба (BOTH)</span>
                    </li>
                    <li className="flex items-center gap-2">
                      <Check className="w-4 h-4 text-purple-500 shrink-0" />
                      <span>MA Cross, Divergence V2 (₽), MACD и RSI</span>
                    </li>
                    <li className="flex items-center gap-2">
                      <Check className="w-4 h-4 text-purple-500 shrink-0" />
                      <span>Комбинация сигналов (ANY, ALL, MAJORITY, WEIGHTED)</span>
                    </li>
                  </ul>
                  {!isProOrAdmin && (
                    <div className="mb-4 p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/50 flex items-center gap-2 text-[11px] text-amber-800 dark:text-amber-300">
                      <Lock className="w-3.5 h-3.5 shrink-0" />
                      <span>Запуск Multik доступен только на тарифах PRO и Администратор. Вы можете настроить и сохранить шаблон.</span>
                    </div>
                  )}
                </div>
                <button 
                  type="button"
                  className="w-full py-3 px-4 rounded-xl font-bold text-sm bg-purple-600 hover:bg-purple-700 text-white shadow-sm flex items-center justify-center gap-2 group-hover:shadow-md transition-all cursor-pointer"
                >
                  <span>Настроить Multik</span>
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>
        )}
        
        {/* STEP 1: SELECT TICKER */}
        {currentStep === 1 && (
          <div className="space-y-6">
            <div>
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 border border-indigo-100 dark:border-indigo-800/80 text-xs font-medium mb-2">
                Шаг 1 из 5
              </div>
              <h2 className="text-xl font-bold text-gray-900 dark:text-white">Выберите акцию для торговли</h2>
              <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
                Выберите одну из популярных ликвидных акций Мосбиржи или введите свой тикер (режим торгов TQBR).
              </p>
            </div>

            {/* Popular stocks grid */}
            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-3">
                Популярные акции Мосбиржи (рекомендуемые):
              </label>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                {POPULAR_MOEX_STOCKS.slice(0, 8).map((sec) => {
                  const isSelected = ticker === sec.ticker;
                  return (
                    <button
                      key={sec.ticker}
                      type="button"
                      onClick={() => handleSelectPopular(sec)}
                      className={`p-3.5 rounded-2xl border text-left transition-all relative overflow-hidden cursor-pointer ${
                        isSelected
                          ? 'bg-indigo-50/70 dark:bg-indigo-950/70 border-indigo-500 dark:border-indigo-500 shadow-2xs ring-1 ring-indigo-500/20'
                          : 'bg-gray-50/70 dark:bg-slate-800/60 border-gray-200 dark:border-slate-700 hover:bg-gray-100/70 dark:hover:bg-slate-800 hover:border-gray-300 dark:hover:border-slate-600'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-base text-gray-900 dark:text-white">{sec.ticker}</span>
                        {isSelected && (
                          <div className="w-5 h-5 rounded-full bg-indigo-600 text-white flex items-center justify-center">
                            <Check className="w-3 h-3 stroke-[3]" />
                          </div>
                        )}
                      </div>
                      <div className="text-xs text-gray-500 dark:text-slate-400 truncate mt-0.5">{sec.shortName}</div>
                      <div className="mt-2 flex items-baseline justify-between">
                        <span className="text-sm font-semibold text-gray-900 dark:text-white font-mono">
                          {formatMoexPrice(sec.lastPrice, sec.scale ?? sec.decimals)} ₽
                        </span>
                        <span className={`text-[11px] font-medium ${sec.changePct >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                          {sec.changePct >= 0 ? '+' : ''}{sec.changePct.toFixed(2)}%
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Custom ticker input with live MOEX autocomplete dropdown */}
            <div className="pt-2 relative" ref={searchContainerRef}>
              <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-2">
                Или введите другой тикер:
              </label>
              <form onSubmit={handleCustomTickerSubmit} className="flex gap-2 relative">
                <div className="relative flex-1">
                  <input
                    type="text"
                    placeholder="Например: OZON, TATN, AFLT или название..."
                    value={customTickerInput}
                    onChange={(e) => {
                      setCustomTickerInput(e.target.value.toUpperCase());
                      setShowDropdown(true);
                    }}
                    onFocus={() => {
                      if (customTickerInput.trim().length >= 1) {
                        setShowDropdown(true);
                      }
                    }}
                    className="w-full pl-10 pr-10 py-2.5 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white font-mono text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:bg-white dark:focus:bg-slate-800 focus:border-indigo-500 dark:focus:border-indigo-500 uppercase transition-all placeholder:text-gray-400 dark:placeholder:text-slate-500 placeholder:normal-case"
                  />
                  <div className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400 dark:text-slate-500 pointer-events-none">
                    <Search className="w-4 h-4" />
                  </div>
                  {isSearching && (
                    <div className="absolute right-3.5 top-1/2 -translate-y-1/2 text-indigo-500 pointer-events-none">
                      <Loader2 className="w-4 h-4 animate-spin" />
                    </div>
                  )}
                </div>
                <button
                  type="submit"
                  className="px-5 py-2.5 bg-white hover:bg-gray-50 active:bg-gray-100 dark:bg-slate-800 dark:hover:bg-slate-700 dark:active:bg-slate-700 dark:focus:bg-slate-800 text-gray-700 dark:text-slate-100 hover:text-gray-900 dark:hover:text-white text-sm font-semibold rounded-xl border border-gray-200 dark:border-slate-700 shadow-2xs transition-colors shrink-0 cursor-pointer focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  Проверить
                </button>
              </form>

              {/* Autocomplete Dropdown List */}
              {showDropdown && customTickerInput.trim().length >= 1 && (
                <div className="absolute left-0 right-0 z-30 mt-1.5 bg-white dark:bg-slate-900 border border-gray-200 dark:border-transparent rounded-2xl shadow-xl overflow-hidden max-h-64 overflow-y-auto">
                  {isSearching && searchResults.length === 0 ? (
                    <div className="p-4 text-xs text-gray-500 dark:text-slate-400 flex items-center justify-center gap-2">
                      <Loader2 className="w-4 h-4 animate-spin text-indigo-500" />
                      <span>Поиск на Мосбирже (MOEX ISS)...</span>
                    </div>
                  ) : searchResults.length > 0 ? (
                    <div className="divide-y divide-gray-100 dark:divide-slate-800/60">
                      {searchResults.map((item) => {
                        const isCurrent = ticker === item.ticker;
                        return (
                          <button
                            key={item.ticker}
                            type="button"
                            onClick={() => handleSelectSearchResult(item)}
                            className={`w-full p-3 text-left flex items-center justify-between transition-colors cursor-pointer ${
                              isCurrent
                                ? 'bg-indigo-50/80 dark:bg-indigo-950/70 text-indigo-900 dark:text-indigo-200'
                                : 'hover:bg-gray-50 dark:hover:bg-slate-800/80 text-gray-900 dark:text-slate-100'
                            }`}
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <span className="px-2 py-0.5 rounded-md bg-indigo-100 dark:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 font-bold font-mono text-xs shrink-0">
                                {item.ticker}
                              </span>
                              <div className="min-w-0">
                                <div className="font-semibold text-xs truncate text-gray-900 dark:text-white">
                                  {item.shortName || item.fullName}
                                </div>
                                {item.fullName && item.fullName !== item.shortName && (
                                  <div className="text-[11px] text-gray-400 dark:text-slate-500 truncate">
                                    {item.fullName}
                                  </div>
                                )}
                              </div>
                            </div>
                            <div className="flex items-center gap-2 shrink-0 ml-3">
                              <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded bg-gray-100 dark:bg-slate-800 text-gray-500 dark:text-slate-400">
                                {item.boardId || 'TQBR'}
                              </span>
                              {isCurrent && (
                                <Check className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400 stroke-[3]" />
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="p-4 text-xs text-gray-500 dark:text-slate-400 text-center">
                      Бумага с тикером &laquo;{customTickerInput}&raquo; не найдена на Мосбирже
                    </div>
                  )}
                </div>
              )}

              {tickerError && (
                <div className="mt-2 text-xs text-rose-600 dark:text-rose-400 flex items-center gap-1.5">
                  <ShieldAlert className="w-4 h-4 shrink-0" />
                  <span>{tickerError}</span>
                </div>
              )}
            </div>

            {/* Selected Security Card */}
            {selectedSecurity && (
              <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-indigo-200 dark:border-indigo-900/60 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="px-2.5 py-0.5 rounded-md bg-indigo-100 dark:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 font-bold text-sm font-mono">
                      {selectedSecurity.ticker}
                    </span>
                    <span className="text-gray-900 dark:text-white font-semibold text-base">
                      {selectedSecurity.fullName || selectedSecurity.shortName}
                    </span>
                  </div>
                  <div className="text-xs text-gray-500 dark:text-slate-400 mt-1 flex items-center gap-3">
                    <span>Сектор: <strong className="text-gray-700 dark:text-slate-200">{selectedSecurity.sector || 'Акции РФ'}</strong></span>
                    <span>•</span>
                    <span>1 лот = <strong className="text-gray-700 dark:text-slate-200">{selectedSecurity.lotSize} шт.</strong></span>
                    <span>•</span>
                    <span>Стоимость 1 лота: <strong className="text-emerald-700 dark:text-emerald-400">{(selectedSecurity.lotSize * selectedSecurity.lastPrice).toFixed(2)} ₽</strong></span>
                  </div>
                </div>

                <div className="text-right shrink-0">
                  <div className="text-xs text-gray-500 dark:text-slate-400">Текущая котировка:</div>
                  <div className="text-xl font-bold text-gray-900 dark:text-white font-mono">
                    {formatMoexPrice(selectedSecurity.lastPrice, selectedSecurity.scale ?? selectedSecurity.decimals)} ₽
                  </div>
                </div>
              </div>
            )}

            {/* Hint */}
            <div className="p-3.5 rounded-xl bg-blue-50/70 dark:bg-blue-950/40 border border-blue-100 dark:border-blue-900/50 text-xs text-blue-900 dark:text-blue-200 flex items-start gap-2.5">
              <Info className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5" />
              <div>
                <strong>Как робот выбирает акции?</strong> Лучше всего подходят надежные компании с большим объемом торгов (например, Сбербанк или Лукойл). Они не исчезнут, колеблются вверх-вниз и дают роботу регулярно зарабатывать на отскоках.
              </div>
            </div>
          </div>
        )}

        {/* STEP 2: MULTIK (MODE & TIMEFRAME) */}
        {currentStep === 2 && botType === 'multik' && (
          <MultikStep2ModeTimeframe
            tradeMode={tradeMode}
            setTradeMode={setTradeMode}
            timeframe={timeframe}
            setTimeframe={setTimeframe}
          />
        )}

        {/* STEP 2: ANTIGEIL (WALLET E) */}
        {currentStep === 2 && botType === 'antigeil' && (
          <div className="space-y-6">
            <div>
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 border border-indigo-100 dark:border-indigo-800/80 text-xs font-medium mb-2">
                Шаг 2 из 5
              </div>
              <h2 className="text-xl font-bold text-gray-900 dark:text-white">Кошелек робота (E)</h2>
              <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
                Укажите, какую максимальную сумму в рублях вы выделяете этому роботу. Робот никогда не потратит больше этой суммы!
              </p>
            </div>

            {/* Wallet Quick Select */}
            <div className="space-y-3">
              <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400">
                Быстрый выбор бюджета:
              </label>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                {[30000, 50000, 70000, 100000].map((val) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => updateE(val)}
                    className={`py-3 px-4 rounded-xl border text-center font-bold text-sm transition-all cursor-pointer ${
                      E === val
                        ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                        : 'bg-gray-50 dark:bg-slate-800 text-gray-700 dark:text-slate-200 border-gray-200 dark:border-slate-700 hover:bg-gray-100 dark:hover:bg-slate-700'
                    }`}
                  >
                    {val.toLocaleString('ru-RU')} ₽
                  </button>
                ))}
              </div>
            </div>

            {/* Custom E Slider & Input */}
            <div className="p-5 rounded-2xl bg-gray-50 dark:bg-slate-800/70 border border-gray-200 dark:border-slate-700 space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <span className="text-sm font-semibold text-gray-700 dark:text-slate-200">Точная сумма кошелька (E):</span>
                  <p className="text-xs text-gray-500 dark:text-slate-400">Свободный ввод любой суммы от 1 000 ₽</p>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    inputMode="numeric"
                    value={eInputValue}
                    onChange={(e) => handleEInputChange(e.target.value)}
                    onBlur={handleEInputBlur}
                    placeholder="50000"
                    className="w-36 px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-300 dark:border-slate-700 text-right text-indigo-700 dark:text-indigo-400 font-bold text-base focus:outline-none focus:ring-2 focus:ring-indigo-500 font-mono"
                  />
                  <span className="text-gray-500 dark:text-slate-400 font-bold text-sm">₽</span>
                </div>
              </div>

              <input
                type="range"
                min={10000}
                max={300000}
                step={5000}
                value={Math.min(300000, Math.max(10000, E))}
                onChange={(e) => updateE(Number(e.target.value))}
                className="w-full h-2 bg-gray-200 dark:bg-slate-700 rounded-lg appearance-none cursor-pointer accent-indigo-600"
              />
              <div className="flex justify-between text-[11px] text-gray-400 dark:text-slate-500 font-mono">
                <span>10 000 ₽</span>
                <span>100 000 ₽</span>
                <span>200 000 ₽</span>
                <span>300 000+ ₽</span>
              </div>
            </div>

            {/* Warning if budget is too small for selected stock */}
            {simulation.warning && (
              <div className="p-3.5 rounded-xl bg-amber-50/80 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/50 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2.5">
                <ShieldAlert className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div>{simulation.warning}</div>
              </div>
            )}

            {/* Dynamic initial calculation preview */}
            {selectedSecurity && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="p-4 rounded-xl bg-gray-50 dark:bg-slate-800/70 border border-gray-200 dark:border-slate-700">
                  <div className="text-xs text-gray-500 dark:text-slate-400">Стартовая сумма (M):</div>
                  <div className="text-lg font-bold text-gray-900 dark:text-white font-mono mt-1">
                    {simulation.initialM ? `${simulation.initialM.toFixed(2)} ₽` : 'Рассчитывается...'}
                  </div>
                  <div className="text-[11px] text-gray-500 dark:text-slate-400 mt-0.5">
                    {E >= 50000 ? '5% от кошелька E' : E >= 10000 ? '10% от кошелька E' : '20% от кошелька E'}
                  </div>
                </div>

                <div className="p-4 rounded-xl bg-gray-50 dark:bg-slate-800/70 border border-gray-200 dark:border-slate-700">
                  <div className="text-xs text-gray-500 dark:text-slate-400">Первая покупка:</div>
                  <div className="text-lg font-bold text-indigo-600 dark:text-indigo-400 font-mono mt-1">
                    {simulation.firstQuantity} шт. ({Math.floor(simulation.firstQuantity / (selectedSecurity.lotSize || 1))} лот)
                  </div>
                  <div className="text-[11px] text-gray-500 dark:text-slate-400 mt-0.5">
                    на сумму ~{simulation.firstCost.toFixed(2)} ₽
                  </div>
                </div>

                <div className="p-4 rounded-xl bg-gray-50 dark:bg-slate-800/70 border border-gray-200 dark:border-slate-700">
                  <div className="text-xs text-gray-500 dark:text-slate-400">Запас на усреднения:</div>
                  <div className="text-lg font-bold text-cyan-600 dark:text-cyan-400 font-mono mt-1">
                    {(E - simulation.firstCost).toLocaleString('ru-RU')} ₽
                  </div>
                  <div className="text-[11px] text-gray-500 dark:text-slate-400 mt-0.5">
                    {(((E - simulation.firstCost) / E) * 100).toFixed(0)}% бюджета в резерве
                  </div>
                </div>
              </div>
            )}

            {/* Hint */}
            <div className="p-3.5 rounded-xl bg-blue-50/70 dark:bg-blue-950/40 border border-blue-100 dark:border-blue-900/50 text-xs text-blue-900 dark:text-blue-200 flex items-start gap-2.5">
              <Wallet className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5" />
              <div>
                <strong>Зачем нужен параметр E?</strong> Это ваш щит. Робот не покупает сразу на все деньги. Он берет только маленькую часть (5%), а остальные 95% оставляет, чтобы докупать акцию, если она пойдет вниз.
              </div>
            </div>
          </div>
        )}

        {/* STEP 3: MULTIK (INDICATORS & STRATEGIES) */}
        {currentStep === 3 && botType === 'multik' && (
          <MultikStep3Indicators
            strategies={strategies}
            setStrategies={setStrategies}
            useMa={useMa}
            setUseMa={setUseMa}
            fastPeriod={fastPeriod}
            setFastPeriod={setFastPeriod}
            slowPeriod={slowPeriod}
            setSlowPeriod={setSlowPeriod}
            maStrategy={maStrategy}
            setMaStrategy={setMaStrategy}
            divergenceEntryDistance={divergenceEntryDistance}
            setDivergenceEntryDistance={setDivergenceEntryDistance}
            useMacd={useMacd}
            setUseMacd={setUseMacd}
            macdFast={macdFast}
            setMacdFast={setMacdFast}
            macdSlow={macdSlow}
            setMacdSlow={setMacdSlow}
            macdSignal={macdSignal}
            setMacdSignal={setMacdSignal}
            useMacdHist={useMacdHist}
            setUseMacdHist={setUseMacdHist}
            histBarsThreshold={histBarsThreshold}
            setHistBarsThreshold={setHistBarsThreshold}
            useRsi={useRsi}
            setUseRsi={setUseRsi}
            rsiPeriod={rsiPeriod}
            setRsiPeriod={setRsiPeriod}
            rsiOverbought={rsiOverbought}
            setRsiOverbought={setRsiOverbought}
            rsiOversold={rsiOversold}
            setRsiOversold={setRsiOversold}
          />
        )}

        {/* STEP 3: MARTINGALE LADDER (P & C) */}
        {currentStep === 3 && botType === 'antigeil' && (
          <div className="space-y-6">
            <div>
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 border border-indigo-100 dark:border-indigo-800/80 text-xs font-medium mb-2">
                Шаг 3 из 5
              </div>
              <h2 className="text-xl font-bold text-gray-900 dark:text-white">Шаг падения (P%) и Сила усреднения (C)</h2>
              <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
                Настройте, когда робот должен докупать акции при снижении цены и насколько увеличивать объем каждой докупки.
              </p>
            </div>

            {/* Slider P: Drop Percentage */}
            <div className="p-5 rounded-2xl bg-gray-50 dark:bg-slate-800/70 border border-gray-200 dark:border-slate-700 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <span className="text-sm font-semibold text-gray-800 dark:text-slate-200">Процент падения для докупки (P%):</span>
                  <p className="text-xs text-gray-500 dark:text-slate-400">На сколько процентов цена должна упасть от прошлой покупки</p>
                </div>
                <div className="text-xl font-bold text-rose-600 dark:text-rose-400 font-mono">
                  -{P.toFixed(1)}%
                </div>
              </div>

              <input
                type="range"
                min={0.5}
                max={5.0}
                step={0.1}
                value={P}
                onChange={(e) => setP(Number(e.target.value))}
                className="w-full h-2 bg-gray-200 dark:bg-slate-700 rounded-lg appearance-none cursor-pointer accent-rose-600"
              />

              <div className="flex justify-between text-[11px] text-gray-400 dark:text-slate-500">
                <span>0.5% (Очень частые докупки)</span>
                <span className="text-indigo-600 dark:text-indigo-400 font-semibold">1.5% (Стандарт)</span>
                <span>5.0% (Редкие глубокие входы)</span>
              </div>
            </div>

            {/* Slider C: Martingale Multiplier */}
            <div className="p-5 rounded-2xl bg-gray-50 dark:bg-slate-800/70 border border-gray-200 dark:border-slate-700 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <span className="text-sm font-semibold text-gray-800 dark:text-slate-200">Коэффициент Мартингейла (C):</span>
                  <p className="text-xs text-gray-500 dark:text-slate-400">Множитель капитала для каждого следующего шага</p>
                </div>
                <div className="text-xl font-bold text-amber-600 dark:text-amber-400 font-mono">
                  {C.toFixed(2)}x
                </div>
              </div>

              <input
                type="range"
                min={0.1}
                max={1.0}
                step={0.05}
                value={C}
                onChange={(e) => setC(Number(e.target.value))}
                className="w-full h-2 bg-gray-200 dark:bg-slate-700 rounded-lg appearance-none cursor-pointer accent-amber-600"
              />

              <div className="flex justify-between text-[11px] text-gray-400 dark:text-slate-500">
                <span>0.1 (Мягкое усреднение)</span>
                <span className="text-indigo-600 dark:text-indigo-400 font-semibold">0.8 (Рекомендуемый)</span>
                <span>1.0 (Равные доли)</span>
              </div>
            </div>

            {/* Visual Step Forecast */}
            <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/70 border border-gray-200 dark:border-slate-700">
              <div className="flex items-center justify-between mb-3">
                <span className="text-xs font-bold uppercase tracking-wider text-gray-600 dark:text-slate-300 flex items-center gap-1.5">
                  <BarChart3 className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                  <span>Прогноз лесенки усреднений:</span>
                </span>
                <span className="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 border border-indigo-100 dark:border-indigo-800/80">
                  Выдержит {simulation.maxSteps} усреднений (-{simulation.maxDropAllowedPct.toFixed(1)}% просадки)
                </span>
              </div>

              {/* Step pills */}
              <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                {simulation.steps.map((st) => (
                  <div
                    key={st.step}
                    className="flex items-center justify-between p-2.5 rounded-xl bg-white dark:bg-slate-800/90 text-xs border border-gray-200/80 dark:border-slate-700 shadow-2xs"
                  >
                    <div className="flex items-center gap-2">
                      <span className="w-5 h-5 rounded-full bg-gray-100 dark:bg-slate-700 text-gray-700 dark:text-slate-300 flex items-center justify-center font-mono font-bold text-[10px]">
                        {st.step}
                      </span>
                      <span className="font-medium text-gray-800 dark:text-slate-200">{st.label}</span>
                    </div>
                    <div className="flex items-center gap-4 text-right font-mono">
                      <span className="text-gray-500 dark:text-slate-400">
                        {formatMoexPrice(st.price, selectedSecurity?.scale ?? selectedSecurity?.decimals)} ₽
                      </span>
                      <span className="text-indigo-600 dark:text-indigo-400 font-semibold">+{st.buyQuantity} шт.</span>
                      <span className="text-gray-900 dark:text-white font-bold w-20">{st.buyCost.toFixed(0)} ₽</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Hint */}
            <div className="p-3.5 rounded-xl bg-amber-50/70 dark:bg-amber-950/40 border border-amber-100 dark:border-amber-900/50 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2.5">
              <TrendingDown className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div>
                <strong>Магия усреднения:</strong> Если вы купили по 100 ₽, а цена упала до 90 ₽ и вы докупили столько же, ваша средняя цена станет 95 ₽! Теперь, чтобы выйти в плюс, цене достаточно вырасти всего до 96 ₽, а не ждать возврата к 100 ₽.
              </div>
            </div>
          </div>
        )}

        {/* STEP 4: MULTIK (SIGNALS COMBINATION & RISK) */}
        {currentStep === 4 && botType === 'multik' && (
          <MultikStep4SignalsRisk
            strategies={strategies}
            strategyWeights={strategyWeights}
            setStrategyWeights={setStrategyWeights}
            signalCombineMode={signalCombineMode}
            setSignalCombineMode={setSignalCombineMode}
            maxPositionPercent={maxPositionPercent}
            setMaxPositionPercent={setMaxPositionPercent}
            dailyLossLimit={dailyLossLimit}
            setDailyLossLimit={setDailyLossLimit}
            adverseExitPercent={adverseExitPercent}
            setAdverseExitPercent={setAdverseExitPercent}
            useTrailingStop={useTrailingStop}
            setUseTrailingStop={setUseTrailingStop}
            useBreakeven={useBreakeven}
            setUseBreakeven={setUseBreakeven}
            breakevenPercent={breakevenPercent}
            setBreakevenPercent={setBreakevenPercent}
            useBias={useBias}
            setUseBias={setUseBias}
            openTestPosition={openTestPosition}
            setOpenTestPosition={setOpenTestPosition}
          />
        )}

        {/* STEP 4: TAKE PROFIT Z% */}
        {currentStep === 4 && botType === 'antigeil' && (
          <div className="space-y-6">
            <div>
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 border border-indigo-100 dark:border-indigo-800/80 text-xs font-medium mb-2">
                Шаг 4 из 5
              </div>
              <h2 className="text-xl font-bold text-gray-900 dark:text-white">Тейк-профит (Z%)</h2>
              <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
                Цель прибыли. Как только цена поднимается на Z% выше вашей средней цены покупки, робот фиксирует прибыль.
              </p>
            </div>

            {/* Slider Z: Take Profit */}
            <div className="p-5 rounded-2xl bg-gray-50 dark:bg-slate-800/70 border border-gray-200 dark:border-slate-700 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <span className="text-sm font-semibold text-gray-800 dark:text-slate-200">Процент прибыли для закрытия (Z%):</span>
                  <p className="text-xs text-gray-500 dark:text-slate-400">Профит от средней цены всех открытых лотов</p>
                </div>
                <div className="text-2xl font-bold text-emerald-600 dark:text-emerald-400 font-mono">
                  +{Z.toFixed(1)}%
                </div>
              </div>

              <input
                type="range"
                min={0.2}
                max={5.0}
                step={0.1}
                value={Z}
                onChange={(e) => setZ(Number(e.target.value))}
                className="w-full h-2 bg-gray-200 dark:bg-slate-700 rounded-lg appearance-none cursor-pointer accent-emerald-600"
              />

              <div className="flex justify-between text-[11px] text-gray-400 dark:text-slate-500">
                <span>0.2% (Сверхбыстрый скальпинг)</span>
                <span className="text-indigo-600 dark:text-indigo-400 font-semibold">0.8% (Стандарт v3)</span>
                <span>3.0%+ (Крупный замах)</span>
              </div>
            </div>

            {/* Profit Calculator Preview Card */}
            {selectedSecurity && (
              <div className="p-5 rounded-2xl bg-indigo-50/50 dark:bg-indigo-950/30 border border-indigo-100 dark:border-indigo-900/50 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-bold text-gray-900 dark:text-white flex items-center gap-2">
                    <Target className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                    <span>Пример прибыли при Z = +{Z}%:</span>
                  </span>
                  <span className="text-xs text-indigo-700 dark:text-indigo-300 font-semibold">За каждый полный цикл</span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                  <div className="p-3.5 rounded-xl bg-white dark:bg-slate-800/90 border border-gray-200 dark:border-slate-700 shadow-2xs">
                    <div className="text-xs text-gray-500 dark:text-slate-400">Если закрылся сразу на 1-м шаге:</div>
                    <div className="text-lg font-bold text-emerald-600 dark:text-emerald-400 font-mono mt-1">
                      +{(simulation.firstCost * (Z / 100)).toFixed(2)} ₽
                    </div>
                    <div className="text-[11px] text-gray-400 dark:text-slate-500 mt-0.5">
                      Продажа {simulation.firstQuantity} шт. по {formatMoexPrice(selectedSecurity.lastPrice * (1 + Z / 100), selectedSecurity.scale ?? selectedSecurity.decimals)} ₽
                    </div>
                  </div>

                  <div className="p-3.5 rounded-xl bg-white dark:bg-slate-800/90 border border-gray-200 dark:border-slate-700 shadow-2xs">
                    <div className="text-xs text-gray-500 dark:text-slate-400">Если закрылся после 3-х усреднений:</div>
                    <div className="text-lg font-bold text-emerald-600 dark:text-emerald-400 font-mono mt-1">
                      +{((simulation.steps[3]?.totalInvested || simulation.firstCost * 3) * (Z / 100)).toFixed(2)} ₽
                    </div>
                    <div className="text-[11px] text-gray-400 dark:text-slate-500 mt-0.5">
                      Прибыль от увеличенного объема позиции
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Hint */}
            <div className="p-3.5 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/40 border border-emerald-100 dark:border-emerald-900/50 text-xs text-emerald-900 dark:text-emerald-200 flex items-start gap-2.5">
              <DollarSign className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
              <div>
                <strong>Почему маленькие +0.8% лучше огромных +20%?</strong> Робот делает сделки автоматически круглые сутки во время торгов. Если брать по +0.8% много раз в неделю, суммарная прибыль накапливается быстрее, а риск застрять в позиции снижается в разы!
              </div>
            </div>
          </div>
        )}

        {/* STEP 5: ORDER TYPE & FINAL CONFIRMATION */}
        {currentStep === 5 && (
          <div className="space-y-6">
            <div>
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 border border-indigo-100 dark:border-indigo-800/80 text-xs font-medium mb-2">
                Шаг 5 из 5
              </div>
              <h2 className="text-xl font-bold text-gray-900 dark:text-white">Параметры запуска и тип заявок</h2>
              <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
                Дайте имя вашему роботу и выберите способ исполнения заявок на бирже.
              </p>
            </div>

            {/* Robot Name & Color */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-1.5">
                  Название экземпляра:
                </label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full px-4 py-2.5 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:bg-white dark:focus:bg-slate-800 focus:border-indigo-500 dark:focus:border-indigo-500 transition-all"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-1.5">
                  Цветовая метка:
                </label>
                <div className="flex items-center gap-2 pt-1">
                  {['#4f46e5', '#0ea5e9', '#10b981', '#f59e0b', '#ec4899'].map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setColor(c)}
                      style={{ backgroundColor: c }}
                      className={`w-8 h-8 rounded-full transition-transform cursor-pointer ${
                        color === c ? 'scale-115 ring-2 ring-indigo-600 ring-offset-2 dark:ring-offset-slate-900' : 'opacity-70 hover:opacity-100'
                      }`}
                    />
                  ))}
                </div>
              </div>
            </div>

            {/* Order Type Selection Cards */}
            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-2">
                Тип биржевых заявок (Order Type):
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => setOrderType('market')}
                  className={`p-4 rounded-2xl border text-left transition-all cursor-pointer ${
                    orderType === 'market'
                      ? 'bg-indigo-50/70 dark:bg-indigo-950/70 border-indigo-500 dark:border-indigo-500 shadow-2xs ring-1 ring-indigo-500/20'
                      : 'bg-gray-50 dark:bg-slate-800/70 border-gray-200 dark:border-slate-700 hover:bg-gray-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-gray-900 dark:text-white text-base flex items-center gap-2">
                      <Zap className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                      <span>Рыночные (Market)</span>
                    </span>
                    {orderType === 'market' && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-600 text-white">
                        Выбрано
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-gray-500 dark:text-slate-400 mt-2">
                    Мгновенное исполнение по рыночной цене в основную сессию. Внимание: в вечернюю сессию MOEX (19:05–23:50 МСК) и во внеторговые часы рыночные заявки блокируются биржей и брокерами.
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => setOrderType('limit')}
                  className={`p-4 rounded-2xl border text-left transition-all cursor-pointer ${
                    orderType === 'limit'
                      ? 'bg-indigo-50/70 dark:bg-indigo-950/70 border-indigo-500 dark:border-indigo-500 shadow-2xs ring-1 ring-indigo-500/20'
                      : 'bg-gray-50 dark:bg-slate-800/70 border-gray-200 dark:border-slate-700 hover:bg-gray-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-gray-900 dark:text-white text-base flex items-center gap-2">
                      <Target className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                      <span>Лимитные (Limit)</span>
                    </span>
                    {orderType === 'limit' && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-600 text-white">
                        Выбрано
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-gray-500 dark:text-slate-400 mt-2">
                    Заявка выставляется по лучшей цене в биржевой стакан с защитой от проскальзывания. Обязательна для торговли в вечернюю сессию Мосбиржи (19:05–23:50 МСК).
                  </p>
                </button>
              </div>
            </div>

            {/* TRADING MODE & BROKER SELECTION (UNIFIED CONNECTOR) */}
            <div className="space-y-4">
              <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400">
                Режим торговли и брокерский коннектор:
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {/* Real Broker Mode */}
                <button
                  type="button"
                  onClick={() => {
                    setTradingMode('live');
                    setTradingModeError(null);
                  }}
                  className={`p-4 rounded-2xl border text-left transition-all cursor-pointer ${
                    tradingMode === 'live'
                      ? 'bg-amber-50/80 dark:bg-amber-950/60 border-amber-500 dark:border-amber-500 shadow-2xs ring-1 ring-amber-500/30'
                      : 'bg-gray-50 dark:bg-slate-800/70 border-gray-200 dark:border-slate-700 hover:bg-gray-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-gray-900 dark:text-white text-base flex items-center gap-2">
                      <Zap className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                      <span>Реальный брокер (Live)</span>
                    </span>
                    {tradingMode === 'live' && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-600 text-white">
                        Выбрано
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-gray-500 dark:text-slate-400 mt-2">
                    Робот отправляет реальные биржевые заявки в стакан MOEX через единый шлюз адаптеров (БКС, Т-Банк, Финам, Алор).
                  </p>
                  <div className="mt-3 pt-2.5 border-t border-amber-200/60 dark:border-amber-900/40">
                    {hasTokenForCurrentBroker ? (
                      <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>Токен подключен ({SUPPORTED_BROKERS[broker]?.shortName || 'Брокер'})</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                        <AlertTriangle className="w-3.5 h-3.5" />
                        <span>Требуется токен ({SUPPORTED_BROKERS[broker]?.shortName || 'Брокер'})</span>
                      </span>
                    )}
                  </div>
                </button>

                {/* Simulation Mode */}
                <button
                  type="button"
                  onClick={() => {
                    setTradingMode('simulation');
                    setTradingModeError(null);
                  }}
                  className={`p-4 rounded-2xl border text-left transition-all cursor-pointer ${
                    tradingMode === 'simulation'
                      ? 'bg-sky-50/80 dark:bg-sky-950/60 border-sky-500 dark:border-sky-500 shadow-2xs ring-1 ring-sky-500/30'
                      : 'bg-gray-50 dark:bg-slate-800/70 border-gray-200 dark:border-slate-700 hover:bg-gray-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-gray-900 dark:text-white text-base flex items-center gap-2">
                      <Cpu className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                      <span>Демо MOEX (Paper Trading)</span>
                    </span>
                    {tradingMode === 'simulation' && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-sky-600 text-white">
                        Выбрано
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-gray-500 dark:text-slate-400 mt-2">
                    Безопасная проверка алгоритма на реальных онлайн-котировках MOEX без риска деньгами и без API-ключей.
                  </p>
                  <div className="mt-3 pt-2.5 border-t border-sky-200/60 dark:border-sky-900/40">
                    <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-sky-600 dark:text-sky-400">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Ключи не требуются (PaperAdapter)</span>
                    </span>
                  </div>
                </button>
              </div>

              {/* BROKER CONNECTOR SELECTION (When Live is selected) */}
              {tradingMode === 'live' && (
                <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-slate-700 space-y-4">
                  
                  {/* Named Keys Selector if user has saved keys */}
                  {keysList.length > 0 && (
                    <div className="space-y-2.5 pb-3 border-b border-gray-200 dark:border-slate-700">
                      <div className="flex items-center justify-between">
                        <div className="text-xs font-bold text-gray-900 dark:text-white uppercase tracking-wider flex items-center gap-1.5">
                          <KeyRound className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                          <span>Выберите профиль подключения / счёт:</span>
                        </div>
                        {onNavigateToToken && (
                          <button
                            type="button"
                            onClick={onNavigateToToken}
                            className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline flex items-center gap-1 cursor-pointer"
                          >
                            <span>Менеджер ключей</span>
                          </button>
                        )}
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {keysList.map((k) => {
                          const isCurrent = selectedKeyId === k.id;
                          const bInfo = SUPPORTED_BROKERS[k.broker];
                          return (
                            <button
                              key={k.id}
                              type="button"
                              onClick={() => handleSelectNamedKey(k.id)}
                              className={`p-3 rounded-xl border text-left transition-all cursor-pointer flex items-center justify-between ${
                                isCurrent
                                  ? 'bg-white dark:bg-slate-700 border-indigo-600 dark:border-indigo-400 ring-2 ring-indigo-500/20 shadow-xs'
                                  : 'bg-white/70 dark:bg-slate-800/70 border-gray-200 dark:border-slate-700 hover:bg-white dark:hover:bg-slate-700'
                              }`}
                            >
                              <div className="min-w-0 pr-2">
                                <div className="flex items-center gap-1.5">
                                  <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${bInfo?.badgeColor}`}>
                                    {bInfo?.shortName}
                                  </span>
                                  <span className="font-bold text-xs text-gray-900 dark:text-white truncate">
                                    {k.name}
                                  </span>
                                </div>
                                <div className="text-[11px] text-gray-500 dark:text-slate-400 mt-1 font-mono truncate">
                                  {k.accountId ? `Счёт: ${k.accountId} • ` : ''}{k.token}
                                </div>
                              </div>
                              {isCurrent && (
                                <Check className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0 stroke-[3]" />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div className="flex items-center justify-between">
                    <div>
                      <div className="text-xs font-bold text-gray-900 dark:text-white uppercase tracking-wider">
                        {keysList.length > 0 ? 'Или переключите брокера вручную:' : 'Выберите брокера (Адаптер единого коннектора):'}
                      </div>
                      <div className="text-[11px] text-gray-500 dark:text-slate-400 mt-0.5">
                        Ядро бота автоматически транслирует команды через соответствующий изолированный микромодуль
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                    {(['bcs', 'tinkoff', 'finam', 'alor'] as BrokerType[]).map((bKey) => {
                      const bInfo = SUPPORTED_BROKERS[bKey];
                      const isSelected = broker === bKey;
                      const bToken = getSavedTokenForBroker(bKey);
                      const bHasToken = Boolean(bToken && (bToken.length > 15 || bToken.includes('••••') || bToken.includes('***')));
                      return (
                        <button
                          key={bKey}
                          type="button"
                          onClick={() => handleSelectBroker(bKey)}
                          className={`p-3 rounded-xl border text-left transition-all cursor-pointer flex flex-col justify-between ${
                            isSelected
                              ? 'bg-white dark:bg-slate-700 border-indigo-600 dark:border-indigo-400 ring-2 ring-indigo-500/20 shadow-xs'
                              : 'bg-white/60 dark:bg-slate-800/60 border-gray-200 dark:border-slate-700 hover:bg-white dark:hover:bg-slate-700'
                          }`}
                        >
                          <div>
                            <div className="flex items-center justify-between">
                              <span className="font-bold text-xs text-gray-900 dark:text-white">
                                {bInfo.shortName}
                              </span>
                              {isSelected && (
                                <Check className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400 stroke-[3]" />
                              )}
                            </div>
                            <div className="text-[10px] text-gray-500 dark:text-slate-400 mt-1 line-clamp-2 leading-tight">
                              {bInfo.description}
                            </div>
                          </div>
                          <div className="mt-2 pt-1.5 border-t border-gray-100 dark:border-slate-600/60 flex items-center justify-between">
                            {bHasToken ? (
                              <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
                                <CheckCircle2 className="w-2.5 h-2.5" /> Токен настроен
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-[10px] text-amber-600 dark:text-amber-400/90 font-medium">
                                <AlertCircle className="w-2.5 h-2.5" /> Токен не задан
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {/* Broker Account ID (if applicable) */}
                  {SUPPORTED_BROKERS[broker]?.hasAccountId && (
                    <div>
                      <label className="block text-[11px] font-semibold text-gray-700 dark:text-slate-300 mb-1">
                        {SUPPORTED_BROKERS[broker].accountIdLabel}:
                      </label>
                      <input
                        type="text"
                        value={brokerAccountId}
                        onChange={(e) => setBrokerAccountId(e.target.value)}
                        placeholder="Например, номер счёта или клиентский код..."
                        className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 rounded-xl text-xs font-mono text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                    </div>
                  )}

                  {/* Token Input for the chosen broker */}
                  <div className="space-y-2 pt-2 border-t border-gray-200 dark:border-slate-700">
                    <div className="flex items-center justify-between">
                      <label className="text-[11px] font-semibold text-gray-700 dark:text-slate-300 flex items-center gap-1.5">
                        <KeyRound className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                        <span>API-токен ({SUPPORTED_BROKERS[broker].name}):</span>
                      </label>
                      {isBrokerTokenInStorage ? (
                        <span className="text-[10px] font-bold text-emerald-600 dark:text-emerald-400 flex items-center gap-1 bg-emerald-50 dark:bg-emerald-950/60 px-2.5 py-0.5 rounded-full border border-emerald-200 dark:border-emerald-800">
                          <CheckCircle2 className="w-3 h-3" /> Сохранён для {SUPPORTED_BROKERS[broker].shortName}
                        </span>
                      ) : isUserTypedNewToken ? (
                        <span className="text-[10px] font-semibold text-blue-600 dark:text-blue-400 flex items-center gap-1 bg-blue-50 dark:bg-blue-950/60 px-2.5 py-0.5 rounded-full border border-blue-200 dark:border-blue-800">
                          <AlertCircle className="w-3 h-3" /> Введён новый токен (нажмите «Сохранить»)
                        </span>
                      ) : (
                        <span className="text-[10px] font-semibold text-amber-600 dark:text-amber-400 flex items-center gap-1 bg-amber-50 dark:bg-amber-950/60 px-2.5 py-0.5 rounded-full border border-amber-200 dark:border-amber-800">
                          <AlertCircle className="w-3 h-3" /> Токен не настроен для {SUPPORTED_BROKERS[broker].shortName}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-col sm:flex-row gap-2">
                      <div className="relative flex-1">
                        <input
                          type={showInlineToken ? 'text' : 'password'}
                          placeholder={SUPPORTED_BROKERS[broker].tokenPlaceholder}
                          value={inlineTokenInput}
                          onChange={(e) => {
                            setInlineTokenInput(e.target.value);
                            setInlineTokenSaved(false);
                            setTradingModeError(null);
                          }}
                          className="w-full px-3 py-2 pr-9 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 rounded-xl text-xs font-mono text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                        />
                        <button
                          type="button"
                          onClick={() => setShowInlineToken(!showInlineToken)}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 dark:hover:text-slate-200 cursor-pointer"
                          title={showInlineToken ? 'Скрыть токен' : 'Показать токен'}
                        >
                          {showInlineToken ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                      <button
                        type="button"
                        onClick={handleSaveInlineToken}
                        disabled={!inlineTokenInput.trim() || (isBrokerTokenInStorage && inlineTokenInput.trim() === currentBrokerSavedToken)}
                        className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-medium text-xs flex items-center justify-center gap-1.5 shadow-2xs transition-colors cursor-pointer"
                      >
                        <Save className="w-3.5 h-3.5" />
                        <span>
                          {isBrokerTokenInStorage && inlineTokenInput.trim() === currentBrokerSavedToken
                            ? `Токен сохранён для ${SUPPORTED_BROKERS[broker].shortName}`
                            : `Сохранить для ${SUPPORTED_BROKERS[broker].shortName}`}
                        </span>
                      </button>
                    </div>

                    {inlineTokenSaved && (
                      <div className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400 flex items-center gap-1 pt-1">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>Токен для {SUPPORTED_BROKERS[broker].shortName} успешно сохранён! Теперь робот готов к реальной торговле.</span>
                      </div>
                    )}

                    {!isBrokerTokenInStorage && (
                      <div className="text-[11px] text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/40 p-2.5 rounded-xl border border-amber-200 dark:border-amber-900/50 flex items-start gap-2">
                        <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                        <div>
                          <span>Для торговли через <strong>{SUPPORTED_BROKERS[broker].name}</strong> требуется персональный API-токен этого брокера. Ранее сохранённый ключ другого брокера (например, БКС) <strong>не подходит</strong> для {SUPPORTED_BROKERS[broker].shortName}.</span>
                        </div>
                      </div>
                    )}

                    {onNavigateToToken && (
                      <div className="text-[11px] text-gray-500 dark:text-slate-400 pt-1">
                        Нет токена под рукой?{' '}
                        <button
                          type="button"
                          onClick={onNavigateToToken}
                          className="underline font-semibold text-indigo-600 dark:text-indigo-400 hover:text-indigo-800 dark:hover:text-indigo-300 cursor-pointer"
                        >
                          Перейти в раздел «Управление токенами»
                        </button>{' '}
                        или переключитесь на «Демо MOEX» выше.
                      </div>
                    )}
                  </div>
                </div>
              )}

              {tradingModeError && (
                <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900/60 text-xs font-semibold text-rose-700 dark:text-rose-300 flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{tradingModeError}</span>
                </div>
              )}
            </div>

            {/* Summary Box */}
            {botType === 'multik' ? (
              <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200 dark:border-slate-700 space-y-2 text-xs">
                <div className="font-bold text-sm text-gray-900 dark:text-white mb-2">Итоговая конфигурация для Multik:</div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-gray-800 dark:text-slate-200">
                  <div className="bg-white dark:bg-slate-800 p-2.5 rounded-xl border border-gray-200/80 dark:border-slate-700 shadow-2xs">
                    <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Тикер:</span>
                    <strong className="text-purple-600 dark:text-purple-400 text-sm">{ticker}</strong>
                  </div>
                  <div className="bg-white dark:bg-slate-800 p-2.5 rounded-xl border border-gray-200/80 dark:border-slate-700 shadow-2xs">
                    <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Брокер:</span>
                    <strong className="text-gray-900 dark:text-white text-sm">{tradingMode === 'simulation' ? 'Демо MOEX' : SUPPORTED_BROKERS[broker]?.shortName}</strong>
                  </div>
                  <div className="bg-white dark:bg-slate-800 p-2.5 rounded-xl border border-gray-200/80 dark:border-slate-700 shadow-2xs">
                    <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Стратегии:</span>
                    <strong className="text-gray-900 dark:text-white text-sm">{strategies.join(', ') || 'MA Cross'}</strong>
                  </div>
                  <div className="bg-white dark:bg-slate-800 p-2.5 rounded-xl border border-gray-200/80 dark:border-slate-700 shadow-2xs">
                    <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Макс. позиция:</span>
                    <strong className="text-emerald-600 dark:text-emerald-400 text-sm">{maxPositionPercent}%</strong>
                  </div>
                </div>
                <div className="mt-2 pt-2 border-t border-gray-200/60 dark:border-slate-700/60 flex items-center justify-between text-[11px] flex-wrap gap-2">
                  <span className="text-gray-500 dark:text-slate-400">
                    Режим объединения сигналов: <strong className="text-purple-700 dark:text-purple-300 uppercase">{signalCombineMode}</strong>
                    {signalCombineMode === 'weighted' && (
                      <span className="text-gray-400 dark:text-slate-400 ml-1.5 font-mono">
                        ({strategies.map(s => `${s}: ${strategyWeights[s] || 1}`).join(', ')})
                      </span>
                    )}
                    {useBias && (
                      <span className="ml-2 px-1.5 py-0.5 rounded bg-purple-100 dark:bg-purple-900/60 text-purple-700 dark:text-purple-300 font-semibold text-[10px]">
                        Bias (1-я сделка)
                      </span>
                    )}
                    {useTrailingStop && (
                      <span className="ml-2 px-1.5 py-0.5 rounded bg-indigo-100 dark:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 font-semibold text-[10px]">
                        Трейлинг ({adverseExitPercent}%)
                      </span>
                    )}
                    {useBreakeven && (
                      <span className="ml-2 px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300 font-semibold text-[10px]">
                        Breakeven (+{breakevenPercent}%)
                      </span>
                    )}
                  </span>
                  <span className="text-gray-400 dark:text-slate-500 font-mono">ТФ: {timeframe}</span>
                </div>
              </div>
            ) : (
              <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200 dark:border-slate-700 space-y-2 text-xs">
                <div className="font-bold text-sm text-gray-900 dark:text-white mb-2">Итоговая конфигурация для Антимартингейл:</div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-gray-800 dark:text-slate-200">
                  <div className="bg-white dark:bg-slate-800 p-2.5 rounded-xl border border-gray-200/80 dark:border-slate-700 shadow-2xs">
                    <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Тикер:</span>
                    <strong className="text-indigo-600 dark:text-indigo-400 text-sm">{ticker}</strong>
                  </div>
                  <div className="bg-white dark:bg-slate-800 p-2.5 rounded-xl border border-gray-200/80 dark:border-slate-700 shadow-2xs">
                    <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Брокер:</span>
                    <strong className="text-gray-900 dark:text-white text-sm">{tradingMode === 'simulation' ? 'Демо MOEX' : SUPPORTED_BROKERS[broker]?.shortName}</strong>
                  </div>
                  <div className="bg-white dark:bg-slate-800 p-2.5 rounded-xl border border-gray-200/80 dark:border-slate-700 shadow-2xs">
                    <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Шаг P / Множитель C:</span>
                    <strong className="text-gray-900 dark:text-white text-sm">-{P}% / {C}x</strong>
                  </div>
                  <div className="bg-white dark:bg-slate-800 p-2.5 rounded-xl border border-gray-200/80 dark:border-slate-700 shadow-2xs">
                    <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Тейк-профит Z:</span>
                    <strong className="text-emerald-600 dark:text-emerald-400 text-sm">+{Z}%</strong>
                  </div>
                </div>
              </div>
            )}

            {/* Pre-launch Historical Backtest Prompt */}
            <div className="p-3.5 rounded-2xl bg-indigo-50/60 dark:bg-indigo-950/30 border border-indigo-200/80 dark:border-indigo-800/50 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="text-xs text-gray-700 dark:text-slate-300">
                <strong className="text-gray-900 dark:text-white block">
                  Проверьте стратегию на истории до запуска
                </strong>
                <span>
                  Доступны 3 режима точности: по минутным свечам, с учётом спреда/ликвидности и по реальным биржевым сделкам.
                </span>
              </div>
              <button
                type="button"
                onClick={() => setShowBacktestModal(true)}
                className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-white dark:bg-slate-800 hover:bg-indigo-50 dark:hover:bg-slate-700 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-700/70 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <FlaskConical className="w-4 h-4" />
                <span>Запустить бэктест</span>
              </button>
            </div>

            {/* Actions: Start now, Save or Restart */}
            {isBotRunning ? (
              <div className="pt-2 space-y-3">
                <div className="p-4 rounded-2xl bg-amber-50/90 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-3">
                  <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <strong className="block font-semibold text-amber-900 dark:text-amber-100 text-sm">
                      Робот сейчас активен {processInfo?.pid ? `(PID ${processInfo.pid})` : ''}
                    </strong>
                    <p className="text-amber-800 dark:text-amber-300 leading-relaxed">
                      Чтобы новые параметры начали действовать в реальной торговле, фоновый процесс должен быть перезапущен. Выберите подходящее действие:
                    </p>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row gap-3">
                  <button
                    type="button"
                    id="btn-save-and-restart"
                    onClick={() => handleFinish(false, true)}
                    className="flex-1 py-3 px-6 rounded-xl bg-indigo-600 hover:bg-indigo-700 active:scale-[0.98] text-white font-medium text-sm flex items-center justify-center gap-2 shadow-sm transition-all cursor-pointer"
                    title="Сохранит изменения и перезапустит торговый процесс с новыми параметрами"
                  >
                    <RefreshCw className="w-4 h-4" />
                    <span>Сохранить и перезапустить сейчас</span>
                  </button>

                  <button
                    type="button"
                    id="btn-save-only"
                    onClick={() => handleFinish(false, false)}
                    className="py-3 px-6 rounded-xl bg-white hover:bg-gray-50 active:bg-gray-100 dark:bg-slate-800 dark:hover:bg-slate-700 dark:active:bg-slate-700 dark:focus:bg-slate-800 text-gray-700 dark:text-slate-100 hover:text-gray-900 dark:hover:text-white font-semibold text-sm flex items-center justify-center gap-2 border border-gray-200 dark:border-slate-700 shadow-2xs transition-all cursor-pointer"
                    title="Сохранит настройки в базе данных. Текущий процесс продолжит работу по старым параметрам до ручного перезапуска."
                  >
                    <Save className="w-4 h-4" />
                    <span>Только сохранить</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="pt-2 flex flex-col sm:flex-row gap-3">
                {botType === 'multik' && !isProOrAdmin ? (
                  <button
                    type="button"
                    onClick={() => {
                      if (onRequireProModal) {
                        onRequireProModal(name.trim() || `Робот ${ticker} (Multik)`);
                      }
                      handleFinish(false);
                    }}
                    className="flex-1 py-3 px-6 rounded-xl text-white font-medium text-sm flex items-center justify-center gap-2 shadow-sm bg-gradient-to-r from-purple-600 via-indigo-600 to-amber-600 hover:from-purple-700 hover:via-indigo-700 hover:to-amber-700 active:scale-[0.98] transition-all cursor-pointer"
                    title="Запуск Multik требует тариф PRO или Администратор. Настройки будут сохранены в список."
                  >
                    <Lock className="w-4 h-4 text-amber-300" />
                    <span>Запуск (Тариф PRO) • Сохранить в список</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => handleFinish(true)}
                    className={`flex-1 py-3 px-6 rounded-xl text-white font-medium text-sm flex items-center justify-center gap-2 shadow-sm active:scale-[0.98] transition-all cursor-pointer ${
                      tradingMode === 'live'
                        ? 'bg-amber-600 hover:bg-amber-700'
                        : 'bg-indigo-600 hover:bg-indigo-700'
                    }`}
                  >
                    {tradingMode === 'live' ? (
                      <>
                        <Zap className="w-4 h-4 fill-current" />
                        <span>Запустить на счёте {SUPPORTED_BROKERS[broker]?.shortName || 'брокера'}</span>
                      </>
                    ) : (
                      <>
                        <Play className="w-4 h-4 fill-current" />
                        <span>Запустить в режиме симуляции</span>
                      </>
                    )}
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => handleFinish(false)}
                  className="py-3 px-6 rounded-xl bg-white hover:bg-gray-50 active:bg-gray-100 dark:bg-slate-800 dark:hover:bg-slate-700 dark:active:bg-slate-700 dark:focus:bg-slate-800 text-gray-700 dark:text-slate-100 hover:text-gray-900 dark:hover:text-white font-semibold text-sm flex items-center justify-center gap-2 border border-gray-200 dark:border-slate-700 shadow-2xs transition-all cursor-pointer"
                >
                  <Save className="w-4 h-4" />
                  <span>Сохранить в список</span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* BOTTOM NAVIGATION BUTTONS */}
        {currentStep > 0 && (
          <div className="mt-8 pt-4 border-t border-gray-100 dark:border-slate-800 flex items-center justify-between">
            {currentStep > 1 ? (
              <button
                type="button"
                onClick={() => setCurrentStep((prev) => Math.max(1, prev - 1))}
                className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold text-gray-700 dark:text-slate-100 hover:text-gray-900 dark:hover:text-white bg-white hover:bg-gray-50 active:bg-gray-100 dark:bg-slate-800 dark:hover:bg-slate-700 dark:active:bg-slate-700 dark:focus:bg-slate-800 border border-gray-200 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
              >
                <ChevronLeft className="w-4 h-4" />
                <span>Назад</span>
              </button>
            ) : !initialConfig ? (
              <button
                type="button"
                onClick={() => {
                  setHasChosenBotType(false);
                  setCurrentStep(0);
                }}
                className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold text-gray-700 dark:text-slate-100 hover:text-gray-900 dark:hover:text-white bg-white hover:bg-gray-50 active:bg-gray-100 dark:bg-slate-800 dark:hover:bg-slate-700 dark:active:bg-slate-700 dark:focus:bg-slate-800 border border-gray-200 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
              >
                <ChevronLeft className="w-4 h-4" />
                <span>Выбор робота</span>
              </button>
            ) : (
              <div />
            )}

            {currentStep < 5 && (
              <button
                type="button"
                onClick={handleNextStep}
                disabled={botType === 'multik' && currentStep === 3 && strategies.length === 0}
                className={`flex items-center gap-2 px-5 py-2.5 rounded-xl text-sm font-medium transition-all ${
                  botType === 'multik' && currentStep === 3 && strategies.length === 0
                    ? 'bg-gray-300 dark:bg-slate-700 text-gray-500 dark:text-slate-400 cursor-not-allowed'
                    : botType === 'multik'
                    ? 'bg-purple-600 hover:bg-purple-700 text-white shadow-sm cursor-pointer'
                    : 'bg-indigo-600 hover:bg-indigo-700 text-white shadow-sm cursor-pointer'
                }`}
                title={botType === 'multik' && currentStep === 3 && strategies.length === 0 ? 'Включите хотя бы один индикатор для продолжения' : undefined}
              >
                <span>Далее</span>
                <ChevronRight className="w-4 h-4" />
              </button>
            )}
          </div>
        )}

      </div>

      <BacktestModal
        isOpen={showBacktestModal}
        onClose={() => setShowBacktestModal(false)}
        config={buildDraftConfigForBacktest()}
      />
    </div>
  );
};
