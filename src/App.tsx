/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef } from 'react';
import confetti from 'canvas-confetti';
import { 
  BotConfig, 
  BotState, 
  PresetConfig, 
  LogMessage,
  BrokerType,
  BrokerApiKeyProfile
} from './types/bot';
import { 
  loadSavedConfigs, 
  saveConfigs, 
  normalizeBotConfigs,
  loadGlobalRefreshToken, 
  saveGlobalRefreshToken, 
  createInitialBotState,
  loadCustomPresets,
  saveCustomPresets,
  loadBrokerToken,
  saveBrokerToken,
  loadBrokerTokens,
  setBrokerTokensMap,
  BrokerTokensMap,
  loadBrokerKeysCache,
  setBrokerKeysCache
} from './services/botStorage';
import { POPULAR_MOEX_STOCKS, POPULAR_MOEX_FUTURES, fetchBatchMoexQuotes } from './services/moexApi';
import { calculateInitialCapital } from './services/martingaleCalculator';
import { Navbar } from './components/Navbar';
import { Dashboard } from './components/Dashboard/Dashboard';
import { 
  botApiService, 
  ServerSystemInfo, 
  BotProcessStatus 
} from './services/botApiService';
import { adminApiService } from './services/adminApiService';
import { User } from './types/auth';
import { authService } from './services/authService';
import { BrandLogo } from './components/BrandLogo';
import { SupportWidget } from './components/Support/SupportWidget';
import { LiveBotCounter } from './components/Footer/LiveBotCounter';
import { Heart } from 'lucide-react';

import { StepWizard } from './components/Wizard/StepWizard';
import { BacktestView, BacktestPageTab } from './components/Backtest/BacktestView';
import { PresetsView } from './components/Presets/PresetsView';
import { SavePresetModal } from './components/Presets/SavePresetModal';
import { KnowledgeView } from './components/KnowledgeBase/KnowledgeView';
import { TokenView } from './components/TokenManager/TokenView';
import { LogsDrawer } from './components/Dashboard/LogsDrawer';
import { ExportModal } from './components/ExportModal/ExportModal';
import { isMaskedOrEmptyToken, maskBrokerTokenForClient, stripRawSecretsFromBotConfig } from './utils/tokenSecurity';
import { AuthLandingPage, SessionNotice } from './components/Auth/AuthLandingPage';
import { SessionIdleGuard } from './components/Auth/SessionIdleGuard';
import { computeIdleState, readLastActivityAt, recordUserActivity } from './utils/idleSession';
import { LegalModal } from './components/Legal/LegalModal';
import { DonationModal } from './components/Support/DonationModal';
import { SimulationWarningModal } from './components/Modals/SimulationWarningModal';
import { MultikProModal } from './components/Modals/MultikProModal';
import { ChangePlanModal } from './components/UserProfile/ChangePlanModal';
import { UserProfilePage } from './components/UserProfile/UserProfilePage';
import { AdminControlPanel } from './components/Admin/AdminControlPanel';
import { StatisticsView } from './components/Statistics/StatisticsView';
import { SharedBacktestModal } from './components/Modals/SharedBacktestModal';
import { BannerInternalTarget } from './types/banner';
import { buildPresetsUrlWithAuthor, parseAuthorIdFromSearch } from './utils/marketplaceAuthor';

type AppTab = 'dashboard' | 'statistics' | 'wizard' | 'backtest' | 'presets' | 'knowledge' | 'token' | 'profile' | 'cp';

const VALID_APP_TABS: Set<AppTab> = new Set([
  'dashboard',
  'statistics',
  'wizard',
  'backtest',
  'presets',
  'knowledge',
  'token',
  'profile',
  'cp',
]);

function isLegacyCalculatorEntry(): boolean {
  if (typeof window === 'undefined') return false;
  const pathSeg = window.location.pathname.replace(/^\/+|\/+$/g, '').split('/')[0];
  if (pathSeg === 'calculator') return true;
  if (!pathSeg) {
    try {
      return sessionStorage.getItem('botik_active_tab') === 'calculator';
    } catch (_) {}
  }
  return false;
}

function resolveInitialAppTab(): AppTab {
  if (typeof window === 'undefined') return 'dashboard';
  const searchParams = new URLSearchParams(window.location.search);
  if (searchParams.get('tab') === 'bonuses' || searchParams.get('payment')) {
    return 'profile';
  }
  const pathSeg = window.location.pathname.replace(/^\/+|\/+$/g, '').split('/')[0];
  if (pathSeg === 'calculator') {
    return 'backtest';
  }
  if (pathSeg && VALID_APP_TABS.has(pathSeg as AppTab)) {
    return pathSeg as AppTab;
  }
  if (parseAuthorIdFromSearch(window.location.search)) {
    return 'presets';
  }
  try {
    const savedTab = sessionStorage.getItem('botik_active_tab');
    if (savedTab === 'calculator') {
      return 'backtest';
    }
    if (savedTab && VALID_APP_TABS.has(savedTab as AppTab)) {
      return savedTab as AppTab;
    }
  } catch (_) {}
  return 'dashboard';
}

export default function App() {
  const [currentUser, setCurrentUser] = useState<User | null>(() => authService.getCurrentUser());
  const hadInitialCachedUserRef = useRef<boolean>(Boolean(currentUser));
  const [sessionNotice, setSessionNotice] = useState<SessionNotice | null>(null);
  const [activeTab, setActiveTab] = useState<AppTab>(() => resolveInitialAppTab());
  const [statsFocusBotId, setStatsFocusBotId] = useState<string | null>(null);
  const [backtestFocusConfig, setBacktestFocusConfig] = useState<BotConfig | null>(null);
  const [backtestInitialSubTab, setBacktestInitialSubTab] = useState<BacktestPageTab | undefined>(() =>
    isLegacyCalculatorEntry() ? 'calculator' : undefined
  );
  const [profileSubTab, setProfileSubTab] = useState<'general' | 'bonuses' | 'notifications' | 'security' | 'bcs_api' | 'subscription'>(() => {
    if (typeof window !== 'undefined') {
      const sp = new URLSearchParams(window.location.search);
      if (sp.get('tab') === 'bonuses' || sp.get('payment')) {
        return 'bonuses';
      }
    }
    return 'general';
  });

  const handleOpenProfileGeneral = () => {
    setProfileSubTab('general');
    setActiveTab('profile');
  };

  const handleOpenBonusWallet = () => {
    setProfileSubTab('bonuses');
    setActiveTab('profile');
  };

  const handleManualLogout = () => {
    authService.logout({ reason: 'manual' });
    setSessionNotice(null);
    setCurrentUser(null);
    setIsLoadedFromServer(false);
    setConfigs([]);
    setBrokerTokens({});
  };

  const handleIdleLogout = () => {
    authService.logout({ reason: 'idle_timeout' });
    setCurrentUser(null);
    setIsLoadedFromServer(false);
    setConfigs([]);
    setBrokerTokens({});
    setSessionNotice({
      reason: 'idle',
      message: 'Сессия завершена после 60 минут бездействия. Войдите снова, чтобы продолжить работу.',
    });
  };

  const handleBannerInternalNavigate = (target: BannerInternalTarget) => {
    switch (target) {
      case 'presets':
        setActiveTab('presets');
        break;
      case 'wizard':
        setEditingConfig(null);
        setActiveTab('wizard');
        break;
      case 'bonuses':
        handleOpenBonusWallet();
        break;
      case 'pro_modal':
        setIsChangePlanModalOpen(true);
        break;
      case 'token':
        setActiveTab('token');
        break;
      case 'statistics':
        setActiveTab('statistics');
        break;
      case 'knowledge':
        setActiveTab('knowledge');
        break;
      case 'donate':
        setShowDonateModal(true);
        break;
      default:
        setActiveTab('presets');
        break;
    }
  };

  const [isLoadedFromServer, setIsLoadedFromServer] = useState<boolean>(false);
  const [configs, setConfigs] = useState<BotConfig[]>(() => {
    const user = authService.getCurrentUser();
    return loadSavedConfigs(user?.id);
  });
  const [globalRefreshToken, setGlobalRefreshToken] = useState<string>(() => {
    const user = authService.getCurrentUser();
    return loadGlobalRefreshToken(user?.id);
  });
  const [brokerTokens, setBrokerTokens] = useState<BrokerTokensMap>(() => {
    const user = authService.getCurrentUser();
    return loadBrokerTokens(user?.id);
  });
  const [brokerKeys, setBrokerKeys] = useState<BrokerApiKeyProfile[]>(() => {
    const user = authService.getCurrentUser();
    return loadBrokerKeysCache(user?.id);
  });
  
  // Bot execution states & Server background processes
  const [states, setStates] = useState<Record<string, BotState>>(() => {
    const user = authService.getCurrentUser();
    const initialConfigs = loadSavedConfigs(user?.id);
    const initStates: Record<string, BotState> = {};
    initialConfigs.forEach((cfg) => {
      const popStock = (cfg.botType === 'futures' ? POPULAR_MOEX_FUTURES : POPULAR_MOEX_STOCKS).find(
        (s) => s.ticker === cfg.ticker
      );
      const initPrice = popStock ? popStock.lastPrice : 200;
      initStates[cfg.id] = createInitialBotState(cfg, initPrice);
    });
    return initStates;
  });
  const [serverInfo, setServerInfo] = useState<ServerSystemInfo | null>(null);
  const [processStatuses, setProcessStatuses] = useState<Record<string, BotProcessStatus>>({});

  // Modals & Drawers
  const [editingConfig, setEditingConfig] = useState<BotConfig | null>(null);
  const [logsBotConfig, setLogsBotConfig] = useState<BotConfig | null>(null);
  const [exportModalConfig, setExportModalConfig] = useState<BotConfig | null>(null);
  const [showExportModal, setShowExportModal] = useState<boolean>(false);
  const [showLegalModal, setShowLegalModal] = useState<boolean>(false);
  const [showDonateModal, setShowDonateModal] = useState<boolean>(false);
  const [simulationWarningTarget, setSimulationWarningTarget] = useState<{
    config?: BotConfig;
    isAll?: boolean;
  } | null>(null);
  const [multikProModalTarget, setMultikProModalTarget] = useState<{
    isOpen: boolean;
    botName?: string;
  } | null>(null);
  const [isChangePlanModalOpen, setIsChangePlanModalOpen] = useState<boolean>(false);
  const [customPresets, setCustomPresets] = useState<PresetConfig[]>(() => {
    const user = authService.getCurrentUser();
    return loadCustomPresets(user?.id);
  });
  const [savePresetModalBot, setSavePresetModalBot] = useState<BotConfig | null>(null);
  const [showSavePresetModal, setShowSavePresetModal] = useState<boolean>(false);
  const [marketplaceRefreshKey, setMarketplaceRefreshKey] = useState<number>(0);
  const [marketplaceAuthorId, setMarketplaceAuthorId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    return parseAuthorIdFromSearch(window.location.search);
  });

  const handleSelectMarketplaceAuthor = (authorId: string | null) => {
    setMarketplaceAuthorId(authorId);
    if (typeof window !== 'undefined') {
      const nextUrl = buildPresetsUrlWithAuthor('/presets', window.location.search, authorId);
      const currentUrl = `${window.location.pathname}${window.location.search}`;
      if (currentUrl !== nextUrl) {
        window.history.pushState(null, '', nextUrl);
      }
    }
  };

  // Stage 3: Public shared backtest URL parameter (?backtest=<shareToken>)
  const [sharedBacktestToken, setSharedBacktestToken] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const sp = new URLSearchParams(window.location.search);
    const bt = sp.get('backtest');
    return bt && bt.trim() ? bt.trim() : null;
  });
  const [pendingSharedBotConfig, setPendingSharedBotConfig] = useState<Partial<BotConfig> | null>(null);

  const handleCloseSharedBacktest = () => {
    setSharedBacktestToken(null);
    if (typeof window !== 'undefined') {
      const sp = new URLSearchParams(window.location.search);
      if (sp.has('backtest')) {
        sp.delete('backtest');
        const nextSearch = sp.toString();
        const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}`;
        window.history.replaceState(null, '', nextUrl);
      }
    }
  };

  const buildFullBotConfigFromPartial = (partial: Partial<BotConfig>): BotConfig => {
    const isFutures = partial.botType === 'futures';
    const isMultik = partial.botType === 'multik';
    return {
      id: partial.id || `bot-${Date.now()}`,
      name: partial.name || `Робот ${partial.ticker || 'SBER'}`,
      ticker: partial.ticker || (isFutures ? 'CNYRUBF' : 'SBER'),
      broker: partial.broker || 'bcs',
      botType: partial.botType || 'antigeil',
      ...(!isFutures && !isMultik ? { riskMode: partial.riskMode === 'high' ? 'high' : 'low' } : {}),
      classCode: partial.classCode || (isFutures ? 'SPBFUT' : 'TQBR'),
      E: partial.E ?? (isFutures || isMultik ? 0 : 50000),
      C: !isFutures && !isMultik && partial.riskMode === 'high' ? 1.0 : (partial.C ?? 0.8),
      P: partial.P ?? 1.5,
      Z: partial.Z ?? 0.8,
      orderType: partial.orderType || 'market',
      startAmountM: partial.startAmountM,
      startLots: partial.startLots,
      color: partial.color || (isFutures ? '#0891b2' : isMultik ? '#9333ea' : '#10b981'),
      tradeMode: partial.tradeMode || 'both',
      timeframe: partial.timeframe || 'M5',
      maxPositionPercent: partial.maxPositionPercent ?? 50,
      dailyLossLimit: partial.dailyLossLimit ?? 0,
      adverseExitPercent: partial.adverseExitPercent ?? 0.7,
      useTrailingStop: partial.useTrailingStop ?? false,
      useBreakeven: partial.useBreakeven ?? false,
      breakevenPercent: partial.breakevenPercent ?? 1.5,
      strategies: partial.strategies || ['ma_cross'],
      signalCombineMode: partial.signalCombineMode || 'any',
      strategyWeights: partial.strategyWeights,
      useMa: partial.useMa ?? true,
      fastPeriod: partial.fastPeriod ?? 9,
      slowPeriod: partial.slowPeriod ?? 21,
      maStrategy: partial.maStrategy || 'cross',
      divergencePercent: partial.divergencePercent ?? 0.5,
      divergenceEntryDistance: partial.divergenceEntryDistance ?? 0.01,
      maHysteresis: partial.maHysteresis ?? 0,
      useMacd: partial.useMacd ?? false,
      macdFast: partial.macdFast ?? 12,
      macdSlow: partial.macdSlow ?? 26,
      macdSignal: partial.macdSignal ?? 9,
      macdHysteresis: partial.macdHysteresis ?? 0,
      useMacdHist: partial.useMacdHist ?? false,
      histBarsThreshold: partial.histBarsThreshold ?? 3,
      useBias: partial.useBias ?? false,
      useRsi: partial.useRsi ?? false,
      rsiPeriod: partial.rsiPeriod ?? 14,
      rsiOverbought: partial.rsiOverbought ?? 70,
      rsiOversold: partial.rsiOversold ?? 30,
      useElliott: Boolean(
        partial.useElliott || partial.strategies?.some((s) => String(s).toLowerCase().includes('elliott'))
      ),
      elliottZigzagPct: partial.elliottZigzagPct ?? 1.5,
      elliottPivotBars: partial.elliottPivotBars ?? 3,
      elliottClusterTolerancePct: partial.elliottClusterTolerancePct ?? 0.6,
      elliottRequireConfirmation: partial.elliottRequireConfirmation ?? true,
      useTema: Boolean(
        partial.useTema || partial.strategies?.some((s) => String(s).toLowerCase() === 'tema')
      ),
      temaPeriod: partial.temaPeriod ?? 9,
      temaLongBars: partial.temaLongBars ?? 3,
      temaShortBars: partial.temaShortBars ?? 1,
      temaFlatExitBars: partial.temaFlatExitBars ?? 0,
      ...(isFutures
        ? {
            maxContracts: partial.maxContracts ?? 5,
            closeBeforeExpirationDays: partial.closeBeforeExpirationDays ?? 1,
            autoCloseOnExpiration: partial.autoCloseOnExpiration ?? true,
            avoidClearingMinutes: partial.avoidClearingMinutes ?? 2,
            allowMinOneContract: partial.allowMinOneContract ?? false,
            fallbackStepPrice: partial.fallbackStepPrice,
            fallbackInitialMargin: partial.fallbackInitialMargin,
            stepPrice: partial.stepPrice,
            initialMargin: partial.initialMargin,
            expirationDate: partial.expirationDate,
            basicAsset: partial.basicAsset,
          }
        : {}),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  };

  // URL route & sessionStorage synchronization across all tabs (persists active section across F5 reloads)
  useEffect(() => {
    if (typeof window === 'undefined') return;

    try {
      sessionStorage.setItem('botik_active_tab', activeTab);
    } catch (_) {}

    const targetPath = activeTab === 'dashboard' ? '/' : `/${activeTab}`;
    const nextSearchParams = new URLSearchParams();
    if (sharedBacktestToken) {
      nextSearchParams.set('backtest', sharedBacktestToken);
    }
    if (activeTab === 'presets' && marketplaceAuthorId) {
      nextSearchParams.set('author', marketplaceAuthorId);
    }
    const nextSearch = nextSearchParams.toString();
    const targetUrl = `${targetPath}${nextSearch ? `?${nextSearch}` : ''}`;
    const currentUrl = `${window.location.pathname}${window.location.search}`;

    if (activeTab !== 'presets' && marketplaceAuthorId) {
      setMarketplaceAuthorId(null);
    }

    if (window.location.pathname !== targetPath || (activeTab !== 'presets' && new URLSearchParams(window.location.search).has('author'))) {
      if (currentUrl !== targetUrl) {
        window.history.pushState(null, '', targetUrl);
      }
    }

    const handlePopState = () => {
      const pathSeg = window.location.pathname.replace(/^\/+|\/+$/g, '').split('/')[0];
      if (pathSeg === 'calculator') {
        setBacktestInitialSubTab('calculator');
        setActiveTab('backtest');
      } else if (pathSeg && VALID_APP_TABS.has(pathSeg as AppTab)) {
        setActiveTab(pathSeg as AppTab);
      } else {
        setActiveTab('dashboard');
      }
      const sp = new URLSearchParams(window.location.search);
      const bt = sp.get('backtest');
      setSharedBacktestToken(bt && bt.trim() ? bt.trim() : null);
      setMarketplaceAuthorId(parseAuthorIdFromSearch(window.location.search));
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [activeTab, sharedBacktestToken, marketplaceAuthorId]);

  // Non-blocking visitor analytics beacon on tab or page change
  useEffect(() => {
    const currentPath = activeTab === 'dashboard' ? '/' : `/${activeTab}`;
    adminApiService.trackPageView(currentPath, document.referrer);
  }, [activeTab]);

  // Verify active server session via HttpOnly cookie on application mount
  useEffect(() => {
    const hadCachedUser = hadInitialCachedUserRef.current;
    if (hadCachedUser) {
      const storedLastActivity = readLastActivityAt();
      if (storedLastActivity !== null && computeIdleState(storedLastActivity, Date.now()).status === 'expired') {
        handleIdleLogout();
        return;
      }
    }

    let cancelled = false;
    authService.verifySession().then((verifiedUser) => {
      if (cancelled) return;
      if (verifiedUser) {
        setCurrentUser(verifiedUser);
      } else if (hadCachedUser) {
        setCurrentUser(null);
        setIsLoadedFromServer(false);
        setConfigs([]);
        setBrokerTokens({});
        setSessionNotice({
          reason: 'expired',
          message: 'Срок действия сессии истёк. Войдите снова, чтобы продолжить работу.',
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // 1. Cross-Device Synchronization: Fetch user-specific robots & token from database
  useEffect(() => {
    if (!currentUser?.id) {
      setIsLoadedFromServer(false);
      return;
    }
    let isCancelled = false;

    botApiService.getUserData(currentUser.id).then((data) => {
      if (isCancelled || !data) {
        setIsLoadedFromServer(true);
        return;
      }
      if (Array.isArray(data.bots)) {
        const localBots = loadSavedConfigs(currentUser.id);

        // Reconciliation: Если сервер вернул пустой список (например, после аварии БД),
        // но у пользователя в localStorage есть небольшое число сохраненных ботов (не аномальный балласт > 10)
        if (data.bots.length === 0 && localBots.length > 0 && localBots.length <= 10) {
          const normalizedLocal = normalizeBotConfigs(localBots);
          setConfigs(normalizedLocal);
          botApiService.saveUserData(currentUser.id, { bots: normalizedLocal });
        } else {
          const normalizedBots = normalizeBotConfigs(data.bots);
          setConfigs(normalizedBots);
          saveConfigs(normalizedBots, currentUser.id);
        }
      }
      if (typeof data.globalRefreshToken === 'string' || data.hasToken) {
        setGlobalRefreshToken(data.globalRefreshToken || data.maskedToken || '');
      }
      if (data.maskedBrokerTokens && typeof data.maskedBrokerTokens === 'object') {
        setBrokerTokensMap(data.maskedBrokerTokens, currentUser.id);
        setBrokerTokens((prev) => ({ ...prev, ...data.maskedBrokerTokens }));
      }
      if (Array.isArray(data.brokerKeys)) {
        setBrokerKeys(data.brokerKeys);
        setBrokerKeysCache(data.brokerKeys, currentUser.id);
      }
      if (data.user) {
        setCurrentUser(prev => prev ? { ...prev, ...data.user, hasToken: data.hasToken, maskedToken: data.maskedToken } : data.user);
      }
      if (Array.isArray(data.customPresets)) {
        setCustomPresets(data.customPresets);
        saveCustomPresets(data.customPresets, currentUser.id);
      }
      setIsLoadedFromServer(true);
    });

    // Also fetch fresh masked broker tokens & keys directly from vault
    botApiService.getBrokerTokens(currentUser.id).then((bTokens) => {
      if (!isCancelled && bTokens && Object.keys(bTokens).length > 0) {
        setBrokerTokensMap(bTokens, currentUser.id);
        setBrokerTokens((prev) => ({ ...prev, ...bTokens }));
      }
    });

    botApiService.getBrokerKeys(currentUser.id).then((bKeys) => {
      if (!isCancelled && Array.isArray(bKeys) && bKeys.length > 0) {
        setBrokerKeys(bKeys);
        setBrokerKeysCache(bKeys, currentUser.id);
      }
    });

    return () => {
      isCancelled = true;
    };
  }, [currentUser?.id]);

  // Initialize bot states on mount or when configs change
  useEffect(() => {
    setStates((prevStates) => {
      const nextStates: Record<string, BotState> = { ...prevStates };
      configs.forEach((cfg) => {
        if (!nextStates[cfg.id]) {
          const popStock = (cfg.botType === 'futures' ? POPULAR_MOEX_FUTURES : POPULAR_MOEX_STOCKS).find(
            (s) => s.ticker === cfg.ticker
          );
          const initPrice = popStock ? popStock.lastPrice : 200;
          nextStates[cfg.id] = createInitialBotState(cfg, initPrice);
        }
      });
      return nextStates;
    });
  }, [configs]);

  // Sync configs to local storage and server database (guarded against overwriting on startup)
  useEffect(() => {
    const userId = currentUser?.id;
    if (!userId || !isLoadedFromServer) {
      return;
    }

    // 1. Save locally for instant offline cache (strictly stripped of raw secrets)
    const sanitizedConfigs = (configs || []).map((c) => stripRawSecretsFromBotConfig(c));
    saveConfigs(sanitizedConfigs, userId);
    saveCustomPresets(customPresets, userId);

    // 2. Persist to server user database (never resend masked placeholder as a token update)
    const tokenForSync = !isMaskedOrEmptyToken(globalRefreshToken) ? globalRefreshToken : undefined;
    botApiService.saveUserData(userId, {
      bots: sanitizedConfigs,
      ...(tokenForSync ? { globalRefreshToken: tokenForSync } : {}),
      customPresets: customPresets
    });

    // 3. Sync to server user record (server resolves encrypted tokens from vault)
    const payload = {
      userId: userId,
      userEmail: currentUser?.email,
      ...(tokenForSync ? { refresh_token: tokenForSync } : {}),
      bots: sanitizedConfigs.map(c => ({
        ...c,
        id: c.id,
        name: c.name,
        ticker: c.ticker,
        botType: c.botType || 'antigeil',
        broker: c.broker,
        classCode: c.classCode || (c.botType === 'futures' ? 'SPBFUT' : 'TQBR'),
      }))
    };
    botApiService.syncConfig(payload);
  }, [configs, globalRefreshToken, customPresets, currentUser?.id, isLoadedFromServer]);

  // Polling for Python process statuses & live bot state (2000ms, paused in hidden tabs)
  // Low-frequency background polling for server system info & MOEX fallback quotes (5000ms)
  useEffect(() => {
    if (!currentUser?.id) return;
    let isMounted = true;
    let isPolling = false;
    let lastSlowPoll = 0;
    let cachedSys: ServerSystemInfo | null = null;
    let cachedQuotes: Record<string, any> = {};

    const pollServer = async () => {
      if (isPolling || (typeof document !== 'undefined' && document.hidden)) return;
      isPolling = true;

      try {
        const now = Date.now();
        const shouldSlowPoll = now - lastSlowPoll >= 5000;
        const tickers: string[] = Array.from(new Set(configs.map((c) => c.ticker)));
        const classCodesMap: Record<string, string> = {};
        configs.forEach((c) => {
          if (c.ticker) {
            const tk = c.ticker.trim().toUpperCase();
            classCodesMap[tk] = c.classCode || (c.botType === 'futures' ? 'SPBFUT' : 'TQBR');
          }
        });

        // Fast query: local bot process statuses and state (<10ms)
        // Slow query: remote /api/system and external iss.moex.com
        const [botList, sys, quotes] = await Promise.all([
          botApiService.getAllBotStatuses(),
          shouldSlowPoll ? botApiService.getSystemInfo() : Promise.resolve(cachedSys),
          shouldSlowPoll && tickers.length > 0 ? fetchBatchMoexQuotes(tickers, classCodesMap) : Promise.resolve(cachedQuotes)
        ]);

        if (!isMounted) return;

        if (shouldSlowPoll) {
          lastSlowPoll = now;
          if (sys) {
            cachedSys = sys;
            setServerInfo(sys);
          }
          if (quotes) {
            cachedQuotes = quotes;
          }
        }

        const statusMap: Record<string, BotProcessStatus> = {};
        if (botList && Array.isArray(botList)) {
          botList.forEach(b => {
            if (b && b.botId) {
              statusMap[b.botId] = b;
            }
          });
          setProcessStatuses(statusMap);
        }

        // Merge server process state AND live market quotes into bot state
        setStates((prev) => {
          let updated = false;
          const next = { ...prev };

          // 1. Process server background daemon state updates (fast 1s refresh)
          if (botList && Array.isArray(botList)) {
            botList.forEach((proc) => {
              if (!proc || !proc.botId) return;
              const cur = next[proc.botId];
              if (cur && proc.state) {
                updated = true;
                const procCycles = proc.state.cycles_completed ?? cur.cyclesCompleted ?? 0;
                const hasOpenPos = Boolean(proc.state.position_open && Number(proc.state.current_quantity) > 0);
                const explicitTrades =
                  proc.state.multik_state?.trades_count ??
                  (proc.state as any).trades_count;
                const procTrades =
                  explicitTrades !== undefined && Number(explicitTrades) > procCycles
                    ? Number(explicitTrades)
                    : procCycles * 2 + (hasOpenPos ? 1 : 0);
                next[proc.botId] = {
                  ...cur,
                  status: proc.status === 'running' ? 'running' : cur.status === 'running' ? 'stopped' : cur.status,
                  currentQuantity: proc.state.current_quantity,
                  averagePrice: proc.state.average_price,
                  currentInvested: proc.state.current_invested,
                  lastTradePrice: proc.state.last_trade_price,
                  targetTakeProfitPrice: proc.state.take_profit_price,
                  dropThreshold: proc.state.next_drop_price,
                  totalPnlRub: proc.state.total_realized_profit,
                  cyclesCompleted: procCycles,
                  tradesCount: procTrades,
                  multikState: proc.state.multik_state ?? cur.multikState,
                  futuresState: proc.state.futures_state ?? cur.futuresState,
                  currentPrice:
                    proc.state.last_price && proc.state.last_price > 0
                      ? proc.state.last_price
                      : cur.currentPrice,
                  currentAction: proc.lastLog || cur.currentAction,
                  lastUpdate: proc.state.updated_at || new Date().toISOString()
                };
              } else if (cur && proc.status === 'running' && cur.status !== 'running') {
                updated = true;
                next[proc.botId] = {
                  ...cur,
                  status: 'running',
                  currentAction: proc.lastLog || 'Торговый робот активен на сервере'
                };
              }
            });
          }

          // 2. Update real-time quotes for bots
          configs.forEach((cfg) => {
            const cur = next[cfg.id];
            const live = (quotes && quotes[cfg.ticker]) || cachedQuotes[cfg.ticker];
            if (cur && live && live.lastPrice && live.lastPrice > 0) {
              const proc = statusMap[cfg.id];
              const isServerRunning = proc?.status === 'running';
              const hasValidDaemonPrice = Boolean(proc?.state?.last_price && proc.state.last_price > 0);
              // If server daemon is not actively executing trades, position is closed, or daemon last_price is 0 (off-hours), sync live market price
              if (!isServerRunning || cur.currentQuantity === 0 || !hasValidDaemonPrice) {
                if (Math.abs(cur.currentPrice - live.lastPrice) > 0.001) {
                  updated = true;
                  const newPrice = live.lastPrice;
                  const isAntigeil = (cfg.botType || 'antigeil') === 'antigeil';
                  next[cfg.id] = {
                    ...cur,
                    currentPrice: newPrice,
                    targetTakeProfitPrice: !isAntigeil || cur.currentQuantity > 0 ? cur.targetTakeProfitPrice : newPrice * (1 + cfg.Z / 100),
                    dropThreshold: !isAntigeil || cur.currentQuantity > 0 ? cur.dropThreshold : newPrice * (1 - cfg.P / 100),
                  };
                }
              }
            }
          });

          return updated ? next : prev;
        });
      } catch (e) {
        // ignore polling errors
      } finally {
        isPolling = false;
      }
    };

    pollServer();
    // 2-second interval reduces Node CPU load across open tabs; pauses in hidden tabs
    const interval = setInterval(pollServer, 2000);
    const onVisibilityChange = () => {
      if (!document.hidden) {
        pollServer();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      isMounted = false;
      clearInterval(interval);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [configs, currentUser?.id]);

  // Add Log helper
  const addLog = (
    configId: string,
    level: 'info' | 'warn' | 'error' | 'action' | 'trade',
    message: string
  ) => {
    const timestamp = new Date().toLocaleTimeString('ru-RU', { hour12: false });
    setStates((prev) => {
      const bState = prev[configId];
      if (!bState) return prev;
      const newLog: LogMessage = {
        id: `log-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
        timestamp,
        level,
        message,
      };
      return {
        ...prev,
        [configId]: {
          ...bState,
          logs: [...bState.logs, newLog].slice(-300),
          lastUpdate: new Date().toISOString(),
        },
      };
    });
  };

  // Check if a specific robot configuration has an active token/key
  const checkConfigHasToken = (cfg: BotConfig): boolean => {
    const bKey = (cfg.broker || 'bcs') as BrokerType;
    if (bKey === 'paper') return true;

    // 1. Direct unmasked token on robot
    if (cfg.refreshToken && cfg.refreshToken.trim().length > 5 && !cfg.refreshToken.includes('••••')) {
      return true;
    }

    // 2. Attached named broker key profile (keyId)
    if (cfg.keyId) {
      const matchingKey = (brokerKeys || []).find((k) => k.id === cfg.keyId) || loadBrokerKeysCache(currentUser?.id).find((k) => k.id === cfg.keyId);
      if (matchingKey && matchingKey.token && (matchingKey.token.length > 5 || matchingKey.token.includes('••••'))) {
        return true;
      }
    }

    // 3. Any saved broker key profile for this broker
    const anyKeyForBroker = (brokerKeys || []).find((k) => k.broker === bKey) || loadBrokerKeysCache(currentUser?.id).find((k) => k.broker === bKey);
    if (anyKeyForBroker && anyKeyForBroker.token && (anyKeyForBroker.token.length > 5 || anyKeyForBroker.token.includes('••••'))) {
      return true;
    }

    // 4. Broker token in brokerTokens map or storage
    const bToken = brokerTokens[bKey] || loadBrokerToken(bKey, currentUser?.id);
    if (bToken && (bToken.trim().length > 5 || bToken.includes('••••'))) {
      return true;
    }

    // 5. BCS fallback
    if (bKey === 'bcs') {
      if (globalRefreshToken && (globalRefreshToken.trim().length > 5 || globalRefreshToken.includes('••••'))) return true;
      if (currentUser?.hasToken || currentUser?.bcsConnected) return true;
    }

    return false;
  };

  // Bot Lifecycle: START (Initiates Python process on server)
  const executeStartBot = async (cfg: BotConfig) => {
    const configId = cfg.id;

    // Ensure initial state exists before logging
    setStates((prev) => {
      if (prev[configId]) return prev;
      const popStock = (cfg.botType === 'futures' ? POPULAR_MOEX_FUTURES : POPULAR_MOEX_STOCKS).find(
        (s) => s.ticker === cfg.ticker
      );
      return {
        ...prev,
        [configId]: createInitialBotState(cfg, popStock?.lastPrice || 100),
      };
    });

    addLog(configId, 'action', `Отправка команды запуска Python процесса для ${cfg.name}...`);

    // Zero-plaintext client pattern: backend resolves encrypted broker credentials strictly from the server vault
    const cleanCfg = stripRawSecretsFromBotConfig(cfg);
    const res = await botApiService.startBot(cleanCfg, undefined, currentUser?.id);
    if (res.success) {
      addLog(configId, 'info', '🚀 Торговый робот успешно запущен на сервере');
    } else {
      addLog(configId, 'error', `Ошибка запуска Python: ${res.message}`);
      alert(res.message || 'Не удалось запустить робота');
      return;
    }

    setStates((prev) => {
      const bState = prev[configId] || createInitialBotState(cfg);
      const isTrendBot = cfg.botType === 'multik' || cfg.botType === 'futures';

      if (isTrendBot) {
        return {
          ...prev,
          [configId]: {
            ...bState,
            status: 'running',
            currentQuantity: bState.currentQuantity || 0,
            currentInvested: bState.currentInvested || 0,
            currentAction: 'Торговый робот активен на сервере. Ожидание сигналов и рыночных данных...',
            wsConnected: true,
            startedAt: new Date().toISOString(),
          },
        };
      }

      const popStock = POPULAR_MOEX_STOCKS.find((s) => s.ticker === cfg.ticker);
      const price = bState.currentPrice || popStock?.lastPrice || 100;
      const lotSize = popStock?.lotSize || 1;
      const lotCost = lotSize * price;

      const initialCap = calculateInitialCapital(cfg.E, price, lotSize, cfg.riskMode || 'low') ?? lotCost;
      const initialLots = Math.max(1, Math.round(initialCap / lotCost));
      const firstQty = initialLots * lotSize;
      const firstCost = firstQty * price;
      const dropThresh = price * (1 - cfg.P / 100);
      const targetTp = price * (1 + cfg.Z / 100);

      return {
        ...prev,
        [configId]: {
          ...bState,
          status: 'running',
          currentQuantity: firstQty,
          currentInvested: firstCost,
          averagePrice: price,
          lastTradeCapital: firstCost,
          lastTradePrice: price,
          dropThreshold: dropThresh,
          targetTakeProfitPrice: targetTp,
          freeCash: cfg.E - firstCost,
          currentAction: 'Торговый робот активен на сервере. Ожидание рыночных тиков...',
          wsConnected: true,
          startedAt: new Date().toISOString(),
        },
      };
    });
  };

  const handleStartBot = async (configOrId: string | BotConfig, skipTokenCheck = false) => {
    const cfg = typeof configOrId === 'string'
      ? configs.find((c) => c.id === configOrId)
      : configOrId;
    if (!cfg) return;

    // Multik & Futures robot restriction: Only PRO and Admin users can run Multik/Futures
    const isProOrAdmin = currentUser?.role === 'pro' || currentUser?.role === 'admin';
    if ((cfg.botType === 'multik' || cfg.botType === 'futures') && !isProOrAdmin) {
      setMultikProModalTarget({ isOpen: true, botName: cfg.name || cfg.ticker });
      return;
    }

    const botBroker = (cfg.broker || 'bcs') as BrokerType;
    const hasToken = checkConfigHasToken(cfg);

    if (!hasToken && !skipTokenCheck) {
      setSimulationWarningTarget({ config: cfg });
      return;
    }

    await executeStartBot(cfg);
  };

  // Bot Lifecycle: STOP (Sends SIGTERM to Python process)
  const handleStopBot = async (configId: string) => {
    const cfg = configs.find((c) => c.id === configId);
    await botApiService.stopBot(configId);

    setStates((prev) => {
      const bState = prev[configId];
      if (!bState) return prev;
      return {
        ...prev,
        [configId]: {
          ...bState,
          status: 'stopped',
          currentAction: 'Остановлен пользователем',
          wsConnected: false,
        },
      };
    });
    addLog(configId, 'warn', `🛑 Робот ${cfg?.name || configId} остановлен (сигнал SIGTERM)`);
  };

  // Bot Lifecycle: PAUSE
  const handlePauseBot = (configId: string) => {
    setStates((prev) => {
      const bState = prev[configId];
      if (!bState) return prev;
      return {
        ...prev,
        [configId]: {
          ...bState,
          status: 'paused',
          currentAction: 'Приостановлен (пауза)',
        },
      };
    });
    addLog(configId, 'info', '⏸ Робот переведен на паузу');
  };

  // Batch START ALL on server (server resolves encrypted credentials from vault)
  const executeStartAll = async () => {
    const cleanConfigs = configs.map((c) => stripRawSecretsFromBotConfig(c));
    const res = await botApiService.startAllBots(cleanConfigs, undefined, currentUser?.id);
    if (!res.success) {
      alert(res.message || 'Не удалось запустить всех роботов');
    } else if (res.message) {
      alert(res.message);
    }

    if (res.results && Array.isArray(res.results)) {
      const startedIds = new Set(res.results.filter((r: any) => r.success).map((r: any) => r.id));
      setStates((prev) => {
        const next = { ...prev };
        configs.forEach((c) => {
          if (startedIds.has(c.id)) {
            const bState = next[c.id] || createInitialBotState(c);
            next[c.id] = {
              ...bState,
              status: 'running',
              currentAction: 'Фоновый процесс Python запущен',
              startedAt: bState.startedAt || new Date().toISOString(),
            };
          }
        });
        return next;
      });
    }
  };

  const handleStartAll = async (skipTokenCheck = false) => {
    const isProOrAdmin = currentUser?.role === 'pro' || currentUser?.role === 'admin';
    const proOnlyBots = configs.filter(c => c.botType === 'multik' || c.botType === 'futures');
    if (!isProOrAdmin && proOnlyBots.length > 0 && configs.length === proOnlyBots.length) {
      setMultikProModalTarget({ isOpen: true, botName: 'Все роботы Multik / Futures' });
      return;
    }

    const hasAnyMissingToken = configs.some((c) => !checkConfigHasToken(c));

    if (hasAnyMissingToken && !skipTokenCheck && configs.length > 0) {
      setSimulationWarningTarget({ isAll: true });
      return;
    }
    await executeStartAll();
  };

  // Batch STOP ALL on server
  const handleStopAll = async () => {
    await botApiService.stopAllBots();
    configs.forEach((c) => handleStopBot(c.id));
  };

  // Sync config manually (never transmit raw/masked secrets unnecessarily)
  const handleSyncConfigFile = () => {
    const payload = {
      userId: currentUser?.id,
      userEmail: currentUser?.email,
      bots: configs.map(c => ({
        ...stripRawSecretsFromBotConfig(c),
        id: c.id,
        name: c.name,
        ticker: c.ticker,
        botType: c.botType || 'antigeil',
        classCode: c.classCode || (c.botType === 'futures' ? 'SPBFUT' : 'TQBR'),
      }))
    };
    botApiService.syncConfig(payload);
  };

  // Price Simulation trigger for live testing
  const handleSimulatePriceChange = (configId: string, changePct: number) => {
    const cfg = configs.find((c) => c.id === configId);
    const bState = states[configId];
    if (!cfg || !bState) return;

    const oldPrice = bState.currentPrice;
    const newPrice = Math.max(0.01, oldPrice * (1 + changePct / 100));

    setStates((prev) => {
      const cur = prev[configId];
      if (!cur) return prev;

      let nextQuantity = cur.currentQuantity;
      let nextInvested = cur.currentInvested;
      let nextAvgPrice = cur.averagePrice;
      let nextLastTradeCapital = cur.lastTradeCapital;
      let nextLastTradePrice = cur.lastTradePrice;
      let nextCycles = cur.cyclesCompleted;
      let nextTrades = cur.tradesCount;
      let nextTotalPnlRub = cur.totalPnlRub;
      let nextAction = cur.currentAction;
      let nextDropThresh = cur.dropThreshold;
      let nextTargetTp = cur.targetTakeProfitPrice;

      // Check Take-Profit Trigger
      if (cur.currentQuantity > 0 && newPrice >= cur.targetTakeProfitPrice) {
        const profit = (newPrice - cur.averagePrice) * cur.currentQuantity;
        nextTotalPnlRub += profit;
        nextCycles += 1;
        nextTrades += 1;
        nextAction = `🎯 Тейк-профит закрыт! Прибыль +${profit.toFixed(2)} ₽. Перезапуск цикла...`;
        
        // Reset position and re-enter initial
        const popStock = POPULAR_MOEX_STOCKS.find((s) => s.ticker === cfg.ticker);
        const lotSize = popStock?.lotSize || 1;
        const lotCost = lotSize * newPrice;
        const initialCap = calculateInitialCapital(cfg.E, newPrice, lotSize, cfg.riskMode || 'low') ?? lotCost;
        const initialLots = Math.max(1, Math.round(initialCap / lotCost));
        nextQuantity = initialLots * lotSize;
        nextInvested = nextQuantity * newPrice;
        nextAvgPrice = newPrice;
        nextLastTradeCapital = nextInvested;
        nextLastTradePrice = newPrice;
        nextDropThresh = newPrice * (1 - cfg.P / 100);
        nextTargetTp = newPrice * (1 + cfg.Z / 100);

        confetti({ particleCount: 70, spread: 60, origin: { y: 0.7 } });
        addLog(configId, 'trade', `🎯 ТЕЙК-ПРОФИТ: продано всё по ${newPrice.toFixed(2)} ₽! Профит: +${profit.toFixed(2)} ₽`);
      }
      // Check Martingale Add Position Trigger
      else if (cur.currentQuantity > 0 && newPrice <= cur.dropThreshold) {
        const popStock = POPULAR_MOEX_STOCKS.find((s) => s.ticker === cfg.ticker);
        const lotSize = popStock?.lotSize || 1;
        const lotCost = lotSize * newPrice;

        const effective_C = Math.max(0.1, cfg.C);
        const targetAddCapital = cur.lastTradeCapital * effective_C;
        const addLots = Math.max(1, Math.floor(targetAddCapital / lotCost));
        const addQty = addLots * lotSize;
        const actualAddCost = addQty * newPrice;

        if (cur.currentInvested + actualAddCost <= cfg.E) {
          nextQuantity += addQty;
          nextInvested += actualAddCost;
          nextAvgPrice = nextInvested / nextQuantity;
          nextLastTradeCapital = actualAddCost;
          nextLastTradePrice = newPrice;
          nextTrades += 1;
          nextDropThresh = newPrice * (1 - cfg.P / 100);
          nextTargetTp = nextAvgPrice * (1 + cfg.Z / 100);
          nextAction = `⚡ Усреднение: докуплено +${addQty} шт. Новая средняя: ${nextAvgPrice.toFixed(2)} ₽`;

          addLog(configId, 'trade', `⚡ Усреднение #${nextTrades}: +${addQty} шт. по ${newPrice.toFixed(2)} ₽. Средняя цена: ${nextAvgPrice.toFixed(2)} ₽`);
        } else {
          nextAction = `⚠️ Бюджет E исчерпан. Ожидание тейк-профита по средней ${cur.averagePrice.toFixed(2)} ₽`;
          addLog(configId, 'warn', `⚠️ Лимит кошелька E (${cfg.E} ₽) исчерпан!`);
        }
      } else {
        nextAction = `Цена: ${newPrice.toFixed(2)} ₽ (${changePct >= 0 ? '+' : ''}${changePct.toFixed(1)}%). До тейка: ${((nextTargetTp - newPrice) / newPrice * 100).toFixed(1)}%`;
      }

      const totalPnlPct = cfg.E > 0 ? (nextTotalPnlRub / cfg.E) * 100 : 0;

      return {
        ...prev,
        [configId]: {
          ...cur,
          currentPrice: newPrice,
          currentQuantity: nextQuantity,
          currentInvested: nextInvested,
          averagePrice: nextAvgPrice,
          lastTradeCapital: nextLastTradeCapital,
          lastTradePrice: nextLastTradePrice,
          dropThreshold: nextDropThresh,
          targetTakeProfitPrice: nextTargetTp,
          totalPnlRub: nextTotalPnlRub,
          totalPnlPct,
          cyclesCompleted: nextCycles,
          tradesCount: nextTrades,
          currentAction: nextAction,
          lastUpdate: new Date().toISOString(),
        },
      };
    });
  };

  // Save new or updated bot config from wizard (Registered users only)
  const handleSaveConfig = async (savedConfig: BotConfig, autoStart: boolean) => {
    if (!currentUser?.id) {
      alert('Только зарегистрированный пользователь может создавать и изменять настройки роботов');
      return;
    }

    // Direct persistence to server database
    const res = await botApiService.addOrUpdateBot(currentUser.id, savedConfig);
    if (res.success && res.bots) {
      setConfigs(res.bots);
      saveConfigs(res.bots, currentUser.id);
    } else {
      setConfigs((prev) => {
        const idx = prev.findIndex((c) => c.id === savedConfig.id);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = savedConfig;
          return next;
        }
        return [savedConfig, ...prev];
      });
    }

    const isCurrentlyRunning = processStatuses[savedConfig.id]?.status === 'running' || states[savedConfig.id]?.status === 'running';
    if (isCurrentlyRunning && !autoStart) {
      addLog(savedConfig.id, 'warn', `⚠️ Параметры робота обновлены в базе. Новый профиль настроек применится при следующем перезапуске.`);
    }

    setEditingConfig(null);
    setActiveTab('dashboard');

    if (autoStart) {
      handleStartBot(savedConfig);
    }
  };

  // Save and immediately restart running bot with updated parameters
  const handleSaveAndRestartBot = async (savedConfig: BotConfig) => {
    if (!currentUser?.id) {
      alert('Только зарегистрированный пользователь может создавать и изменять настройки роботов');
      return;
    }

    // 1. Direct persistence to server database
    const res = await botApiService.addOrUpdateBot(currentUser.id, savedConfig);
    if (res.success && res.bots) {
      setConfigs(res.bots);
      saveConfigs(res.bots, currentUser.id);
    } else {
      setConfigs((prev) => {
        const idx = prev.findIndex((c) => c.id === savedConfig.id);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = savedConfig;
          return next;
        }
        return [savedConfig, ...prev];
      });
    }

    addLog(savedConfig.id, 'action', `🔄 Остановка старого процесса перед перезапуском с новыми параметрами...`);

    // 2. Stop running process
    await botApiService.stopBot(savedConfig.id);
    setStates((prev) => {
      const cur = prev[savedConfig.id];
      if (!cur) return prev;
      return {
        ...prev,
        [savedConfig.id]: {
          ...cur,
          status: 'stopped',
          currentAction: 'Перезапуск процесса с новыми параметрами...',
        },
      };
    });

    // 3. Pause for OS process cleanup
    await new Promise((resolve) => setTimeout(resolve, 600));

    // 4. Start fresh process with updated config
    addLog(savedConfig.id, 'action', `🚀 Запуск робота ${savedConfig.name || savedConfig.ticker} с обновленными параметрами...`);
    await executeStartBot(savedConfig);

    setEditingConfig(null);
    setActiveTab('dashboard');
  };

  // Delete config (Registered users only)
  const handleDeleteConfig = async (configId: string) => {
    if (!currentUser?.id) {
      alert('Только зарегистрированный пользователь может удалять настройки роботов');
      return;
    }

    await botApiService.stopBot(configId);
    const res = await botApiService.deleteBot(currentUser.id, configId);
    if (res.success && res.bots) {
      setConfigs(res.bots);
      saveConfigs(res.bots, currentUser.id);
    } else {
      setConfigs((prev) => prev.filter((c) => c.id !== configId));
    }

    setStates((prev) => {
      const next = { ...prev };
      delete next[configId];
      return next;
    });
  };

  // Apply Preset
  const handleApplyPreset = (preset: PresetConfig) => {
    const isFutures = preset.botType === 'futures';
    const isMultik = preset.botType === 'multik';
    setEditingConfig({
      id: `bot-${Date.now()}`,
      name: `${preset.name} (Экземпляр)`,
      ticker: preset.ticker || (isFutures ? 'CNYRUBF' : 'SBER'),
      botType: isFutures ? 'futures' : isMultik ? 'multik' : 'antigeil',
      classCode: preset.classCode || (isFutures ? 'SPBFUT' : 'TQBR'),
      E: isFutures || isMultik ? (preset.recommendedWallet || 0) : preset.recommendedWallet,
      riskMode: !isFutures && !isMultik ? (preset.riskMode === 'high' ? 'high' : 'low') : undefined,
      C: !isFutures && !isMultik && preset.riskMode === 'high' ? 1.0 : (preset.C ?? 0.8),
      P: preset.P ?? (preset.riskMode === 'high' ? 5.0 : 1.5),
      Z: preset.Z ?? (preset.riskMode === 'high' ? 5.0 : 0.8),
      orderType: preset.orderType || 'market',
      color: isFutures ? '#0891b2' : isMultik ? '#9333ea' : '#10b981',
      // Multik & Futures strategy configuration:
      tradeMode: preset.tradeMode || 'both',
      timeframe: preset.timeframe || 'M5',
      maxPositionPercent: preset.maxPositionPercent ?? 50,
      dailyLossLimit: preset.dailyLossLimit ?? 0,
      adverseExitPercent: preset.adverseExitPercent ?? 0.7,
      useTrailingStop: preset.useTrailingStop ?? false,
      useBreakeven: preset.useBreakeven ?? false,
      breakevenPercent: preset.breakevenPercent ?? 1.5,
      strategies: preset.strategies || ['ma_cross'],
      signalCombineMode: preset.signalCombineMode || 'any',
      strategyWeights: preset.strategyWeights,
      useMa: preset.useMa ?? true,
      fastPeriod: preset.fastPeriod ?? 9,
      slowPeriod: preset.slowPeriod ?? 21,
      maStrategy: preset.maStrategy || 'cross',
      divergencePercent: preset.divergencePercent ?? 0.5,
      divergenceEntryDistance: preset.divergenceEntryDistance ?? 0.01,
      maHysteresis: preset.maHysteresis ?? 0,
      useMacd: preset.useMacd ?? false,
      macdFast: preset.macdFast ?? 12,
      macdSlow: preset.macdSlow ?? 26,
      macdSignal: preset.macdSignal ?? 9,
      macdHysteresis: preset.macdHysteresis ?? 0,
      useMacdHist: preset.useMacdHist ?? false,
      histBarsThreshold: preset.histBarsThreshold ?? 3,
      useRsi: preset.useRsi ?? false,
      rsiPeriod: preset.rsiPeriod ?? 14,
      rsiOverbought: preset.rsiOverbought ?? 70,
      rsiOversold: preset.rsiOversold ?? 30,
      useBias: preset.useBias ?? false,
      useElliott: Boolean(
        preset.useElliott || preset.strategies?.some((s) => String(s).toLowerCase().includes('elliott'))
      ),
      elliottZigzagPct: preset.elliottZigzagPct ?? 1.5,
      elliottPivotBars: preset.elliottPivotBars ?? 3,
      elliottClusterTolerancePct: preset.elliottClusterTolerancePct ?? 0.6,
      elliottRequireConfirmation: preset.elliottRequireConfirmation ?? true,
      useTema: Boolean(
        preset.useTema || preset.strategies?.some((s) => String(s).toLowerCase() === 'tema')
      ),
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
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    setActiveTab('wizard');
  };

  // Open Save Preset Modal
  const handleOpenSavePresetModal = (bot?: BotConfig) => {
    setSavePresetModalBot(bot || null);
    setShowSavePresetModal(true);
  };

  // Save Custom Preset (and optionally publish to Marketplace)
  const handleSaveCustomPreset = async (
    newPreset: PresetConfig,
    publishToMarketplace = false,
    priceBonus = 0,
    liveMetrics?: { pnlPct?: number; tradesCount?: number; cyclesCompleted?: number }
  ) => {
    setCustomPresets((prev) => {
      const existingIdx = prev.findIndex((p) => p.id === newPreset.id);
      let next: PresetConfig[];
      if (existingIdx !== -1) {
        next = [...prev];
        next[existingIdx] = newPreset;
      } else {
        next = [newPreset, ...prev];
      }
      saveCustomPresets(next, currentUser?.id);
      if (currentUser?.id && !publishToMarketplace) {
        botApiService.saveUserData(currentUser.id, {
          bots: configs,
          globalRefreshToken,
          customPresets: next
        });
      }
      return next;
    });

    if (publishToMarketplace && currentUser?.id) {
      const pubRes = await botApiService.publishPresetToMarketplace(
        newPreset,
        priceBonus,
        liveMetrics,
        currentUser.id
      );
      if (pubRes.success && Array.isArray(pubRes.customPresets)) {
        setCustomPresets(pubRes.customPresets);
        saveCustomPresets(pubRes.customPresets, currentUser.id);
      } else if (!pubRes.success) {
        // Revert isMarketplace flag locally if server validation rejected publication
        setCustomPresets((prev) => {
          const reverted = prev.map((p) =>
            p.id === newPreset.id ? { ...p, isMarketplace: false, marketplaceId: undefined, priceBonus: 0 } : p
          );
          saveCustomPresets(reverted, currentUser.id);
          botApiService.saveUserData(currentUser.id, {
            bots: configs,
            globalRefreshToken,
            customPresets: reverted
          });
          return reverted;
        });
      }
      setMarketplaceRefreshKey((k) => k + 1);
    }

    try {
      confetti({ particleCount: 40, spread: 60, origin: { y: 0.6 } });
    } catch (e) {
      // ignore confetti errors
    }
  };

  // Delete Custom Preset
  const handleDeleteCustomPreset = (presetId: string) => {
    setCustomPresets((prev) => {
      const next = prev.filter((p) => p.id !== presetId);
      saveCustomPresets(next, currentUser?.id);
      if (currentUser?.id) {
        botApiService.saveUserData(currentUser.id, {
          bots: configs,
          globalRefreshToken,
          customPresets: next
        });
      }
      return next;
    });
  };

  // Save Broker Token (Zero-Plaintext Client Pattern: send once to server vault, keep only mask in React state)
  const handleSaveBrokerToken = (token: string, broker: BrokerType = 'bcs') => {
    const trimmed = (token || '').trim();
    const masked = maskBrokerTokenForClient(trimmed);
    const isRawToken = !isMaskedOrEmptyToken(trimmed);

    saveBrokerToken(broker, masked, currentUser?.id);
    setBrokerTokens((prev) => ({ ...prev, [broker]: masked }));

    if (currentUser?.id && isRawToken) {
      botApiService.saveBrokerToken(broker, trimmed, currentUser.id);
    }
    if (broker === 'bcs') {
      setGlobalRefreshToken(masked);
      saveGlobalRefreshToken('', currentUser?.id);
      if (currentUser?.id && isRawToken) {
        botApiService.saveUserData(currentUser.id, {
          bots: configs.map((c) => stripRawSecretsFromBotConfig(c)),
          globalRefreshToken: trimmed
        });
      }
      if (isRawToken) {
        botApiService.verifyToken(trimmed);
      }
    }
  };

  const handleSaveGlobalToken = (token: string) => {
    handleSaveBrokerToken(token, 'bcs');
  };

  // Clear logs for a bot
  const handleClearLogs = (configId: string) => {
    setStates((prev) => {
      const cur = prev[configId];
      if (!cur) return prev;
      return {
        ...prev,
        [configId]: {
          ...cur,
          logs: [],
        },
      };
    });
  };

  const activeBotsCount = (configs || []).filter((c) => {
    if (!c) return false;
    const s = states?.[c.id];
    const proc = processStatuses?.[c.id];
    return (s?.status === 'running' || s?.status === 'take_profit' || proc?.status === 'running');
  }).length;

  const hasAnyBrokerToken = Boolean(
    (brokerKeys && brokerKeys.length > 0 && brokerKeys.some((k) => k.token && (k.token.length > 5 || k.token.includes('••••')))) ||
    (Object.values(brokerTokens || {}) as (string | undefined)[]).some(
      (t) => typeof t === 'string' && (t.trim().length > 5 || t.includes('••••'))
    ) ||
    (globalRefreshToken && globalRefreshToken.trim().length > 5) ||
    currentUser?.hasToken ||
    currentUser?.bcsConnected
  );

  const allConfigsHaveTokens = configs.length === 0 || configs.every((c) => checkConfigHasToken(c));

  const hasValidGlobalToken = hasAnyBrokerToken && allConfigsHaveTokens;

  // Render Colorful Auth Landing Page if not authenticated
  if (!currentUser) {
    return (
      <>
        <AuthLandingPage
          sessionNotice={sessionNotice}
          onClearSessionNotice={() => setSessionNotice(null)}
          onLoginSuccess={(user) => {
            recordUserActivity();
            setSessionNotice(null);
            setCurrentUser(user);
            setIsLoadedFromServer(false);
            const userConfigs = loadSavedConfigs(user.id);
            const userToken = loadGlobalRefreshToken(user.id);
            setConfigs(userConfigs);
            setGlobalRefreshToken(userToken);

            if (pendingSharedBotConfig) {
              setEditingConfig(buildFullBotConfigFromPartial(pendingSharedBotConfig));
              setPendingSharedBotConfig(null);
              setActiveTab('wizard');
            }

            // Immediately pull fresh cloud copy from database
            botApiService.getUserData(user.id).then((data) => {
              if (data && Array.isArray(data.bots)) {
                setConfigs(data.bots);
                saveConfigs(data.bots, user.id);
              }
              if (data && (typeof data.globalRefreshToken === 'string' || data.hasToken)) {
                setGlobalRefreshToken(data.globalRefreshToken || data.maskedToken || '');
              }
              if (data?.maskedBrokerTokens && typeof data.maskedBrokerTokens === 'object') {
                setBrokerTokensMap(data.maskedBrokerTokens, user.id);
                setBrokerTokens((prev) => ({ ...prev, ...data.maskedBrokerTokens }));
              }
              if (data?.user) {
                setCurrentUser(prev => prev ? { ...prev, ...data.user, hasToken: data.hasToken, maskedToken: data.maskedToken } : data.user);
              }
              botApiService.getBrokerTokens(user.id).then((bTokens) => {
                if (bTokens && Object.keys(bTokens).length > 0) {
                  setBrokerTokensMap(bTokens, user.id);
                  setBrokerTokens((prev) => ({ ...prev, ...bTokens }));
                }
              });
              setIsLoadedFromServer(true);
            });
          }}
        />

        <SharedBacktestModal
          shareToken={sharedBacktestToken}
          onClose={handleCloseSharedBacktest}
          isAuthenticated={false}
          onApplyStrategy={(partialCfg) => {
            setPendingSharedBotConfig(partialCfg);
            handleCloseSharedBacktest();
          }}
        />
      </>
    );
  }

  return (
    <div className="min-h-screen bg-[#F3F4F6] dark:bg-[#0B0E14] text-gray-900 dark:text-slate-100 flex flex-col font-sans selection:bg-indigo-500 selection:text-white transition-colors duration-200">
      
      {/* 3-ZONE TOP NAVIGATION BAR */}
      <Navbar
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        activeBotsCount={activeBotsCount}
        totalBotsCount={configs.length}
        hasValidToken={hasAnyBrokerToken}
        currentUser={currentUser}
        onOpenBonusWallet={handleOpenBonusWallet}
        onOpenProfileGeneral={handleOpenProfileGeneral}
        onLogout={handleManualLogout}
        onOpenCreateModal={() => {
          setEditingConfig(null);
          setActiveTab('wizard');
        }}
      />

      {/* MAIN VIEW CONTENT */}
      <main className="flex-1">
        {activeTab === 'dashboard' && (
          <Dashboard
            configs={configs}
            states={states}
            serverInfo={serverInfo}
            processStatuses={processStatuses}
            currentUser={currentUser}
            hasValidToken={hasValidGlobalToken}
            onNavigateToToken={() => setActiveTab('token')}
            onNavigateToPresets={() => setActiveTab('presets')}
            onStart={handleStartBot}
            onStop={handleStopBot}
            onPause={handlePauseBot}
            onStartAll={handleStartAll}
            onStopAll={handleStopAll}
            onOpenCreate={() => {
              setEditingConfig(null);
              setActiveTab('wizard');
            }}
            onOpenEdit={(cfg) => {
              setEditingConfig(cfg);
              setActiveTab('wizard');
            }}
            onOpenLogs={(cfg) => {
              if (currentUser?.role === 'admin') {
                setLogsBotConfig(cfg);
              }
            }}
            onDelete={handleDeleteConfig}
            onExport={(cfg) => {
              if (currentUser?.role === 'admin') {
                setExportModalConfig(cfg);
                setShowExportModal(true);
              }
            }}
            onSaveAsPreset={handleOpenSavePresetModal}
            onSimulatePriceChange={handleSimulatePriceChange}
            onSyncConfigFile={handleSyncConfigFile}
            onRequireProModal={(botName) => setMultikProModalTarget({ isOpen: true, botName })}
            onOpenStatistics={(botId) => {
              setStatsFocusBotId(botId);
              setActiveTab('statistics');
            }}
            onOpenBacktest={(cfg) => {
              setBacktestFocusConfig(cfg);
              setBacktestInitialSubTab('runner');
              setActiveTab('backtest');
            }}
            onBannerNavigate={handleBannerInternalNavigate}
          />
        )}

        {activeTab !== 'dashboard' && (
          <>
            {activeTab === 'statistics' && (
              <StatisticsView
                configs={configs}
                states={states}
                processStatuses={processStatuses}
                userId={currentUser?.id}
                initialBotId={statsFocusBotId}
                onConsumeInitialBotId={() => setStatsFocusBotId(null)}
                onOpenCreateBot={() => {
                  setEditingConfig(null);
                  setActiveTab('wizard');
                }}
                onOpenEditBot={(cfg) => {
                  setEditingConfig(cfg);
                  setActiveTab('wizard');
                }}
                onNavigateToDashboard={() => setActiveTab('dashboard')}
              />
            )}

            {activeTab === 'wizard' && (
              <StepWizard
                key={editingConfig?.id || 'new-wizard'}
                initialConfig={editingConfig || undefined}
                onSave={handleSaveConfig}
                onCancel={() => {
                  setEditingConfig(null);
                  setActiveTab('dashboard');
                }}
                globalRefreshToken={globalRefreshToken}
                brokerTokens={brokerTokens}
                brokerKeys={brokerKeys}
                onSaveToken={handleSaveBrokerToken}
                onNavigateToToken={() => setActiveTab('token')}
                userId={currentUser?.id}
                currentUser={currentUser}
                onRequireProModal={(botName) => setMultikProModalTarget({ isOpen: true, botName })}
                isBotRunning={editingConfig ? Boolean(processStatuses[editingConfig.id]?.status === 'running' || states[editingConfig.id]?.status === 'running' || states[editingConfig.id]?.status === 'take_profit') : false}
                processInfo={editingConfig ? processStatuses[editingConfig.id] : undefined}
                onSaveAndRestart={handleSaveAndRestartBot}
              />
            )}

            {activeTab === 'backtest' && (
              <BacktestView
                configs={configs}
                customPresets={customPresets}
                initialBotConfig={backtestFocusConfig}
                onConsumeInitialBotConfig={() => setBacktestFocusConfig(null)}
                initialSubTab={backtestInitialSubTab}
                onConsumeInitialSubTab={() => setBacktestInitialSubTab(undefined)}
                onCreateBotFromConfig={(partialCfg) => {
                  setEditingConfig(
                    buildFullBotConfigFromPartial({
                      ...partialCfg,
                      id: `bot-${Date.now()}`,
                    })
                  );
                  setActiveTab('wizard');
                }}
              />
            )}

            {activeTab === 'presets' && (
              <PresetsView 
                onApplyPreset={handleApplyPreset}
                customPresets={customPresets}
                onDeleteCustomPreset={handleDeleteCustomPreset}
                onOpenCreatePreset={() => handleOpenSavePresetModal()}
                availableBotsCount={configs.length}
                currentUser={currentUser}
                onUserUpdate={(updated) => setCurrentUser(updated)}
                onCustomPresetsUpdate={(updatedPresets) => {
                  setCustomPresets(updatedPresets);
                  saveCustomPresets(updatedPresets, currentUser?.id);
                  if (currentUser?.id) {
                    botApiService.saveUserData(currentUser.id, {
                      bots: configs,
                      globalRefreshToken,
                      customPresets: updatedPresets
                    });
                  }
                }}
                onOpenBonusWallet={handleOpenBonusWallet}
                marketplaceRefreshKey={marketplaceRefreshKey}
                onBannerNavigate={handleBannerInternalNavigate}
                selectedAuthorId={marketplaceAuthorId}
                onSelectAuthor={handleSelectMarketplaceAuthor}
              />
            )}

            {activeTab === 'knowledge' && (
              <KnowledgeView
                currentUser={currentUser}
                onUserUpdate={(updated) => setCurrentUser(updated)}
                onNavigateToWallet={handleOpenBonusWallet}
              />
            )}

            {activeTab === 'token' && (
              <TokenView
                token={globalRefreshToken}
                brokerTokens={brokerTokens}
                brokerKeys={brokerKeys}
                onSaveToken={handleSaveGlobalToken}
                onSaveBrokerToken={handleSaveBrokerToken}
                onBrokerKeysUpdate={(keys) => {
                  setBrokerKeys(keys);
                  setBrokerKeysCache(keys, currentUser?.id);
                  const updatedMap: BrokerTokensMap = { ...brokerTokens };
                  keys.forEach((k) => {
                    if (k.isDefault || !updatedMap[k.broker]) {
                      updatedMap[k.broker] = k.token;
                    }
                  });
                  setBrokerTokens(updatedMap);
                  setBrokerTokensMap(updatedMap, currentUser?.id);
                }}
                userId={currentUser?.id}
                bots={configs}
                twoFactorEnabled={Boolean(currentUser?.twoFactorEnabled)}
                twoFactorMethod={currentUser?.twoFactorMethod ?? null}
              />
            )}

            {activeTab === 'profile' && (
              <UserProfilePage
                currentUser={currentUser}
                initialTab={profileSubTab}
                onUserUpdate={(updated) => setCurrentUser(updated)}
                onLogout={handleManualLogout}
                bots={configs}
                globalRefreshToken={globalRefreshToken}
                onNavigateToToken={() => setActiveTab('token')}
                onNavigateToCp={() => setActiveTab('cp')}
                onNavigateToPresets={() => setActiveTab('presets')}
                onNavigateToDashboard={() => setActiveTab('dashboard')}
              />
            )}

            {activeTab === 'cp' && (
              <AdminControlPanel
                currentUser={currentUser}
                onNavigateToDashboard={() => setActiveTab('dashboard')}
                onOpenLogsForBot={(botId) => {
                  const cfg = configs.find(c => c.id === botId);
                  if (cfg) {
                    setLogsBotConfig(cfg);
                  }
                }}
              />
            )}
          </>
        )}
      </main>

      {/* LOGS TERMINAL DRAWER */}
      {logsBotConfig && currentUser?.role === 'admin' && (
        <LogsDrawer
          config={logsBotConfig}
          logs={states[logsBotConfig.id]?.logs || []}
          onClose={() => setLogsBotConfig(null)}
          onClearLogs={handleClearLogs}
        />
      )}

      {/* EXPORT PYTHON / CONFIG MODAL (Admin-only) */}
      {showExportModal && currentUser?.role === 'admin' && (
        <ExportModal
          configs={configs}
          selectedConfig={exportModalConfig}
          onClose={() => {
            setShowExportModal(false);
            setExportModalConfig(null);
          }}
        />
      )}

      {/* SAVE CUSTOM PRESET MODAL */}
      <SavePresetModal
        isOpen={showSavePresetModal}
        onClose={() => {
          setShowSavePresetModal(false);
          setSavePresetModalBot(null);
        }}
        botConfig={savePresetModalBot}
        availableBots={configs}
        botStates={states}
        processStatuses={processStatuses}
        currentUser={currentUser}
        onSavePreset={handleSaveCustomPreset}
      />

      {/* FOOTER */}
      <footer className="border-t border-gray-200 dark:border-slate-800 bg-white dark:bg-[#0E121A] py-6 px-4 text-center text-xs text-gray-500 dark:text-slate-400 mt-8 transition-colors duration-200">
        <div className="max-w-7xl mx-auto flex flex-col md:flex-row items-center justify-between gap-4">
          <div className="flex flex-col sm:flex-row items-center justify-center md:justify-start gap-2 sm:gap-3 text-center sm:text-left">
            <BrandLogo size="sm" variant="auto" />
            <span className="text-gray-500 dark:text-slate-400">Платформа умной автоматизации и алготрейдинга</span>
          </div>

          <div className="flex items-center justify-center">
            <LiveBotCounter minBots={100} maxBots={500} />
          </div>

          <div className="text-gray-400 dark:text-slate-400 flex flex-wrap items-center justify-center md:justify-end gap-2.5">
            <span>© 2026 BOTIK Inc.</span>
            <span>•</span>
            <button
              id="btn-footer-donate"
              onClick={() => setShowDonateModal(true)}
              className="inline-flex items-center gap-1.5 text-rose-600 dark:text-rose-400 hover:text-rose-700 dark:hover:text-rose-300 font-medium transition-colors cursor-pointer group"
            >
              <Heart className="w-3.5 h-3.5 fill-rose-500/20 group-hover:scale-110 transition-transform text-rose-500" />
              <span>Поддержать</span>
            </button>
            <span>•</span>
            <button
              id="btn-footer-legal"
              onClick={() => setShowLegalModal(true)}
              className="text-cyan-600 dark:text-cyan-400 hover:text-cyan-700 dark:hover:text-cyan-300 underline underline-offset-4 font-medium transition-colors cursor-pointer"
            >
              Правовая информация
            </button>
          </div>
        </div>
      </footer>

      {/* FLOATING SUPPORT WIDGET */}
      <SupportWidget
        currentUser={currentUser}
        serverInfo={serverInfo}
        activeBotsCount={Object.values(processStatuses).filter((p: any) => p?.status === 'running').length}
      />

      {/* LEGAL & REGULATORY MODAL */}
      {showLegalModal && (
        <LegalModal
          isOpen={showLegalModal}
          onClose={() => setShowLegalModal(false)}
        />
      )}

      {/* DONATION MODAL */}
      {showDonateModal && (
        <DonationModal
          isOpen={showDonateModal}
          onClose={() => setShowDonateModal(false)}
        />
      )}

      {/* SIMULATION MODE WARNING MODAL */}
      {Boolean(simulationWarningTarget) && (
        <SimulationWarningModal
          isOpen={Boolean(simulationWarningTarget)}
          onClose={() => setSimulationWarningTarget(null)}
          botName={simulationWarningTarget?.config?.name}
          broker={simulationWarningTarget?.config?.broker}
          isAll={simulationWarningTarget?.isAll}
          onConfirmSimulation={() => {
            const target = simulationWarningTarget;
            setSimulationWarningTarget(null);
            if (target?.isAll) {
              handleStartAll(true);
            } else if (target?.config) {
              handleStartBot(target.config, true);
            }
          }}
          onNavigateToToken={() => {
            setSimulationWarningTarget(null);
            setActiveTab('token');
          }}
        />
      )}

      {/* MULTIK PRO ONLY ACCESS MODAL */}
      {Boolean(multikProModalTarget?.isOpen) && (
        <MultikProModal
          isOpen={Boolean(multikProModalTarget?.isOpen)}
          onClose={() => setMultikProModalTarget(null)}
          botName={multikProModalTarget?.botName}
          currentUser={currentUser}
          onUpgradeToPro={() => {
            setMultikProModalTarget(null);
            setIsChangePlanModalOpen(true);
          }}
        />
      )}

      {/* CHANGE TARIFF PLAN MODAL */}
      {isChangePlanModalOpen && (
        <ChangePlanModal
          isOpen={isChangePlanModalOpen}
          onClose={() => setIsChangePlanModalOpen(false)}
          currentUser={currentUser}
          defaultPlanId="pro"
          onPlanUpdated={(updated) => setCurrentUser(updated)}
          onNavigateToBonusWallet={() => {
            setIsChangePlanModalOpen(false);
            handleOpenBonusWallet();
          }}
        />
      )}

      {/* SHARED PUBLIC BACKTEST MODAL (?backtest=...) */}
      <SharedBacktestModal
        shareToken={sharedBacktestToken}
        onClose={handleCloseSharedBacktest}
        isAuthenticated={true}
        onApplyStrategy={(partialCfg) => {
          setEditingConfig(buildFullBotConfigFromPartial(partialCfg));
          handleCloseSharedBacktest();
          setActiveTab('wizard');
        }}
      />

      {/* FIXED 60-MINUTE INACTIVITY AUTO-LOGOUT GUARD */}
      <SessionIdleGuard
        onIdleLogout={handleIdleLogout}
        onManualLogout={handleManualLogout}
      />

    </div>
  );
}
