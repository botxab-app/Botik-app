import React, { useState, useRef, useEffect } from 'react';
import { 
  Play, 
  Square, 
  Pause, 
  Terminal, 
  Edit3, 
  Trash2, 
  BookmarkPlus,
  Lock,
  Share2,
  MoreHorizontal,
  Info,
  BarChart3,
  FlaskConical
} from 'lucide-react';
import { BotConfig, BotState, SUPPORTED_BROKERS, BrokerType } from '../../types/bot';
import { UserRole } from '../../types/auth';
import { BotProcessStatus } from '../../services/botApiService';
import { AntigeilCardBody } from './AntigeilCardBody';
import { MultikCardBody } from './MultikCardBody';
import { loadBrokerKeysCache } from '../../services/botStorage';
import { formatMoexPrice } from '../../utils/formatPrice';
import { formatStrategyList } from '../../utils/elliottDisplay';

interface BotCardProps {
  config: BotConfig;
  state?: BotState;
  processInfo?: BotProcessStatus;
  template?: 'modern' | 'classic';
  hasValidToken?: boolean;
  isAdmin?: boolean;
  userRole?: UserRole;
  onStart: (id: string) => void;
  onStop: (id: string) => void;
  onPause: (id: string) => void;
  onOpenEdit: (config: BotConfig) => void;
  onOpenLogs: (config: BotConfig) => void;
  onDelete: (id: string) => void;
  onExport?: (config: BotConfig) => void;
  onSaveAsPreset?: (config: BotConfig) => void;
  onSimulatePriceChange?: (configId: string, changePct: number) => void;
  onRequireProModal?: (botName: string) => void;
  onShare?: (config: BotConfig, state?: BotState, processInfo?: BotProcessStatus) => void;
  onOpenStatistics?: (botId: string) => void;
  onOpenBacktest?: (config: BotConfig) => void;
}

export const BotCard: React.FC<BotCardProps> = ({
  config,
  state,
  processInfo,
  template = 'modern',
  hasValidToken,
  isAdmin,
  userRole,
  onStart,
  onStop,
  onPause,
  onOpenEdit,
  onOpenLogs,
  onDelete,
  onExport,
  onSaveAsPreset,
  onRequireProModal,
  onShare,
  onOpenStatistics,
  onOpenBacktest,
}) => {
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [showPnlPercent, setShowPnlPercent] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const isServerProcessRunning = processInfo?.status === 'running';
  const isRunning = isServerProcessRunning || state?.status === 'running' || state?.status === 'take_profit';
  const isPaused = state?.status === 'paused';
  const currentQuantity = processInfo?.state?.current_quantity ?? state?.currentQuantity ?? 0;
  const isMultik = config.botType === 'multik';
  const isFutures = config.botType === 'futures';
  const isTrendBot = isMultik || isFutures;
  const qtyUnit = isFutures ? 'контр.' : 'шт.';
  const quoteUnit = isFutures ? 'пт.' : '₽';
  const isProOrAdmin = userRole === 'pro' || userRole === 'admin' || Boolean(isAdmin);

  const totalPnlRub = processInfo?.state?.total_realized_profit ?? state?.totalPnlRub ?? 0;
  const currentInvested = processInfo?.state?.current_invested ?? state?.currentInvested ?? 0;
  const effectiveCap = processInfo?.state?.effective_capital ?? state?.lastTradeCapital ?? 0;
  const directPnlPct = processInfo?.state?.total_pnl_pct ?? state?.totalPnlPct;

  const baseDeposit = config.E && config.E > 0
    ? config.E
    : (effectiveCap > 0 ? effectiveCap : (currentInvested > 0 ? currentInvested : 0));

  const totalPnlPct = isTrendBot && typeof directPnlPct === 'number' && directPnlPct !== 0
    ? directPnlPct
    : baseDeposit > 0
      ? (totalPnlRub / baseDeposit) * 100
      : (typeof directPnlPct === 'number' ? directPnlPct : 0);

  const price = processInfo?.state?.last_price || state?.currentPrice || 100;
  const scale = processInfo?.state?.scale ?? state?.scale;
  const avg = processInfo?.state?.average_price || state?.averagePrice || 0;
  const multikState = processInfo?.state?.multik_state || state?.multikState;
  const futuresState = processInfo?.state?.futures_state || state?.futuresState;
  const positionSide: 'long' | 'short' | 'flat' = multikState?.position_side || (currentQuantity > 0 ? 'long' : 'flat');

  // Broker connector info
  const brokerId = (processInfo?.state?.broker || config.broker || (processInfo?.state?.is_live_broker ? 'bcs' : 'paper')) as BrokerType;
  const brokerInfo = SUPPORTED_BROKERS[brokerId] || SUPPORTED_BROKERS.bcs;
  const cachedKeys = loadBrokerKeysCache();
  const assignedKey = config.keyId ? cachedKeys.find(k => k.id === config.keyId) : undefined;

  // Close context menu on click outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setIsMenuOpen(false);
      }
    };
    if (isMenuOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isMenuOpen]);

  // ==========================================
  // 1. CLASSIC TEMPLATE
  // ==========================================
  if (template === 'classic') {
    return (
      <div className="bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-2xl overflow-hidden shadow-xs hover:shadow-md transition-all flex flex-col justify-between">
        
        {/* CARD TOP HEADER (CLASSIC) */}
        <div className="p-4 sm:p-5 border-b border-gray-100 dark:border-slate-800/80">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0 flex-1">
              <span
                className="w-2.5 h-2.5 rounded-full shrink-0 ring-4 ring-gray-100 dark:ring-slate-800/60"
                style={{ backgroundColor: config.color || (isFutures ? '#0891b2' : isMultik ? '#9333ea' : '#4f46e5') }}
                title="Цветовой маркер бота"
              />
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-bold text-base text-gray-900 dark:text-white tracking-tight truncate" title={config.name}>
                  {config.name || config.ticker}
                </span>
                <span className="px-2 py-0.5 rounded-md bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300 text-xs font-mono font-bold shrink-0 border border-gray-200/60 dark:border-slate-700/60">
                  {config.ticker}
                </span>
              </div>
            </div>

            <div className="shrink-0 flex items-center">
              {isRunning ? (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/50">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  <span>{processInfo?.pid ? `PID ${processInfo.pid}` : currentQuantity > 0 ? 'В позиции' : 'Активен'}</span>
                </span>
              ) : isPaused ? (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/50">
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                  <span>Пауза</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 border border-gray-200 dark:border-slate-700/60">
                  <span className="w-1.5 h-1.5 rounded-full bg-gray-400 dark:text-slate-500" />
                  <span>Остановлен</span>
                </span>
              )}
            </div>
          </div>

          <div className="mt-3 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 shrink-0">
              {isFutures ? (
                <div className="flex items-center gap-1">
                  <span className="px-2 py-0.5 rounded-md text-[10px] font-bold tracking-wide uppercase bg-cyan-500/10 text-cyan-700 dark:text-cyan-300 border border-cyan-500/20">
                    FUTURES
                  </span>
                  {!isProOrAdmin && (
                    <span 
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[9px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30"
                      title="Запуск Futures (FORTS) доступен только для пользователей тарифа PRO и Администратор"
                    >
                      <Lock className="w-2.5 h-2.5" />
                      <span>PRO</span>
                    </span>
                  )}
                </div>
              ) : isMultik ? (
                <div className="flex items-center gap-1">
                  <span className="px-2 py-0.5 rounded-md text-[10px] font-bold tracking-wide uppercase bg-purple-500/10 text-purple-600 dark:text-purple-300 border border-purple-500/20">
                    MULTIK
                  </span>
                  {!isProOrAdmin && (
                    <span 
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[9px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30"
                      title="Запуск Multik доступен только для пользователей тарифа PRO и Администратор"
                    >
                      <Lock className="w-2.5 h-2.5" />
                      <span>PRO</span>
                    </span>
                  )}
                </div>
              ) : (
                <span className="px-2 py-0.5 rounded-md text-[10px] font-bold tracking-wide uppercase bg-indigo-500/10 text-indigo-600 dark:text-indigo-300 border border-indigo-500/20">
                  ANTIGEIL
                </span>
              )}

              <span
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-semibold border ${brokerInfo.badgeColor}`}
                title={`Коннектор адаптера: ${brokerInfo.name}`}
              >
                <span className="text-[11px] leading-none">{brokerId === 'paper' ? '🎮' : '⚡'}</span>
                <span>{brokerInfo.shortName}</span>
              </span>
              {assignedKey && (
                <span
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-medium bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300 border border-gray-200 dark:border-slate-700 max-w-[120px] truncate"
                  title={`Привязан ключ: «${assignedKey.name}»`}
                >
                  <span className="truncate">🔑 {assignedKey.name}</span>
                </span>
              )}
            </div>

            <div className="min-w-0 text-right truncate">
              {isTrendBot ? (
                <span className="text-[11px] text-gray-500 dark:text-slate-400 truncate block">
                  <span className={`${isFutures ? 'text-cyan-600 dark:text-cyan-400' : 'text-purple-600 dark:text-purple-400'} font-semibold`}>{config.tradeMode?.toUpperCase() || 'BOTH'}</span>
                  <span className="text-gray-400 dark:text-slate-500 mx-1">({config.timeframe || 'M5'})</span>
                  <span className="text-gray-700 dark:text-slate-300 font-medium truncate">• {config.strategies?.join(' + ') || 'MA Cross'}</span>
                </span>
              ) : (
                <span className="text-[11px] text-gray-500 dark:text-slate-400 truncate block">
                  <span className="text-gray-700 dark:text-slate-300 font-medium font-mono">{(config.E || 50000).toLocaleString('ru-RU')} ₽</span>
                  <span className="text-gray-400 dark:text-slate-500 mx-1">•</span>
                  <span className="text-indigo-600 dark:text-indigo-400 font-medium">-{config.P}% / {config.C}x</span>
                </span>
              )}
            </div>
          </div>
        </div>

        {/* CARD BODY (CLASSIC) */}
        {isTrendBot ? (
          <MultikCardBody
            config={config}
            state={state}
            processInfo={processInfo}
            template="classic"
            onShare={onShare}
          />
        ) : (
          <AntigeilCardBody
            config={config}
            state={state}
            processInfo={processInfo}
            template="classic"
            onShare={onShare}
          />
        )}

        {/* CARD FOOTER CONTROLS (CLASSIC) */}
        <div className="p-3.5 bg-gray-50/80 dark:bg-slate-800/60 border-t border-gray-100 dark:border-slate-800 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            {isRunning ? (
              <>
                <button
                  type="button"
                  onClick={() => onPause(config.id)}
                  title="Пауза"
                  className="p-2 rounded-xl bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/60 border border-amber-200 dark:border-amber-800/60 transition-colors cursor-pointer"
                >
                  <Pause className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => onStop(config.id)}
                  title="Остановить Python процесс"
                  className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/60 border border-rose-200 dark:border-rose-800/60 font-semibold text-xs transition-colors cursor-pointer"
                >
                  <Square className="w-3.5 h-3.5" />
                  <span>Остановить</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => {
                  if (isTrendBot && !isProOrAdmin) {
                    onRequireProModal?.(config.name || config.ticker);
                    return;
                  }
                  onStart(config.id);
                }}
                className={`flex items-center gap-1.5 px-4 py-2 rounded-xl text-white font-medium text-xs shadow-sm transition-all cursor-pointer ${
                  isFutures
                    ? !isProOrAdmin
                      ? 'bg-gradient-to-r from-cyan-600 via-indigo-600 to-amber-600 hover:from-cyan-700 hover:via-indigo-700 hover:to-amber-700'
                      : 'bg-cyan-600 hover:bg-cyan-700 dark:bg-cyan-600 dark:hover:bg-cyan-500'
                    : isMultik
                      ? !isProOrAdmin
                        ? 'bg-gradient-to-r from-purple-600 via-indigo-600 to-amber-600 hover:from-purple-700 hover:via-indigo-700 hover:to-amber-700'
                        : 'bg-purple-600 hover:bg-purple-700 dark:bg-purple-600 dark:hover:bg-purple-500'
                      : 'bg-indigo-600 hover:bg-indigo-700 dark:bg-indigo-600 dark:hover:bg-indigo-500'
                }`}
                title={isTrendBot && !isProOrAdmin ? 'Запуск доступен только для пользователей тарифа PRO и Администратор' : 'Запустить робота'}
              >
                {isTrendBot && !isProOrAdmin ? (
                  <>
                    <Lock className="w-3.5 h-3.5 text-amber-300" />
                    <span>Запуск (Тариф PRO)</span>
                  </>
                ) : (
                  <>
                    <Play className="w-3.5 h-3.5 fill-current" />
                    <span>Запустить робота</span>
                  </>
                )}
              </button>
            )}

            {isAdmin && (
              <button
                type="button"
                onClick={() => onOpenLogs(config)}
                title="Открыть логи терминала"
                className="p-2 rounded-xl text-gray-600 dark:text-slate-300 hover:text-gray-900 dark:hover:text-white bg-white dark:bg-slate-800 hover:bg-gray-100 dark:hover:bg-slate-700 border border-gray-200 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
              >
                <Terminal className="w-4 h-4" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {onOpenBacktest && (
              <button
                type="button"
                onClick={() => onOpenBacktest(config)}
                title="Исторический бэктест стратегии"
                className="p-2 rounded-xl text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300 bg-white dark:bg-slate-800 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 border border-gray-200 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
              >
                <FlaskConical className="w-4 h-4" />
              </button>
            )}

            {onOpenStatistics && (
              <button
                type="button"
                onClick={() => onOpenStatistics(config.id)}
                title="Статистика и сделки робота"
                className="p-2 rounded-xl text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 dark:hover:text-emerald-300 bg-white dark:bg-slate-800 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 border border-gray-200 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
              >
                <BarChart3 className="w-4 h-4" />
              </button>
            )}

            {onSaveAsPreset && (
              <button
                type="button"
                onClick={() => onSaveAsPreset(config)}
                title="Сохранить настройки как шаблон"
                className="p-2 rounded-xl text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300 bg-white dark:bg-slate-800 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 border border-gray-200 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
              >
                <BookmarkPlus className="w-4 h-4" />
              </button>
            )}

            <button
              type="button"
              onClick={() => onOpenEdit(config)}
              title="Редактировать параметры"
              className="p-2 rounded-xl text-gray-600 dark:text-slate-300 hover:text-gray-900 dark:hover:text-white bg-white dark:bg-slate-800 hover:bg-gray-100 dark:hover:bg-slate-700 border border-gray-200 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
            >
              <Edit3 className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => onDelete(config.id)}
              title="Удалить робота"
              className="p-2 rounded-xl text-gray-400 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 bg-white dark:bg-slate-800 hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-gray-200 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        </div>

      </div>
    );
  }

  // ==========================================
  // 2. MODERN NEXT-GEN TEMPLATE
  // ==========================================
  return (
    <div className="bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-slate-800/80 rounded-3xl overflow-hidden shadow-xs hover:shadow-lg transition-all flex flex-col h-full group">
      
      {/* 1. TOP HEADER: IDENTITY, TICKER PRICE & FULL-WIDTH HERO P&L */}
      <div className="border-b border-gray-100 dark:border-slate-800/80">
        
        {/* ROW 1: BOT IDENTITY + ROBOT TYPE + OPERATIONAL STATUS */}
        <div className="px-4 sm:px-5 pt-4 pb-2 flex items-center justify-between gap-2">
          
          {/* Left: Indicator dot + Name */}
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <span
              className="w-2.5 h-2.5 rounded-full shrink-0 ring-4 ring-gray-100 dark:ring-slate-800"
              style={{ backgroundColor: config.color || (isFutures ? '#06b6d4' : isMultik ? '#a855f7' : '#6366f1') }}
            />
            <span className="font-bold text-sm sm:text-base text-gray-900 dark:text-white tracking-tight truncate" title={config.name}>
              {config.name || config.ticker}
            </span>
          </div>

          {/* Right: Robot Type (FUTURES / MULTIK / ANTIGEIL) + Operational Status */}
          <div className="flex items-center gap-1.5 shrink-0">
            <span className={`px-2 py-0.5 rounded-md text-[10px] font-bold tracking-wider uppercase border ${
              isFutures
                ? 'bg-cyan-500/10 text-cyan-700 dark:text-cyan-300 border-cyan-500/20'
                : isMultik 
                  ? 'bg-purple-500/10 text-purple-600 dark:text-purple-300 border-purple-500/20' 
                  : 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-300 border-indigo-500/20'
            }`}>
              {isFutures ? 'FUTURES' : isMultik ? 'MULTIK' : 'ANTIGEIL'}
            </span>

            {isTrendBot && !isProOrAdmin && (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[9px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30" title="Доступен на тарифе PRO">
                <Lock className="w-2.5 h-2.5" />
                <span>PRO</span>
              </span>
            )}

            {isRunning ? (
              <span 
                className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/50"
                title={processInfo?.pid ? `Процесс активен (PID: ${processInfo.pid})` : 'Бот активен'}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                <span>Активен</span>
              </span>
            ) : isPaused ? (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/50">
                <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                <span>Пауза</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-semibold bg-gray-100 dark:bg-slate-800 text-gray-500 dark:text-slate-400 border border-gray-200 dark:border-slate-700/60">
                <span className="w-1.5 h-1.5 rounded-full bg-gray-400 dark:bg-slate-500" />
                <span>Остановлен</span>
              </span>
            )}
          </div>
        </div>

        {/* ROW 2: TICKER + LIVE PRICE + BROKER CONNECTOR + INFO HOVER POPOVER */}
        <div className="px-4 sm:px-5 pb-3 flex items-center justify-between gap-2">
          
          {/* Left: Ticker + Live price + Broker */}
          <div className="flex items-center gap-2 min-w-0">
            <span className="px-1.5 py-0.5 rounded-md bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300 text-[10px] font-mono font-bold shrink-0 border border-gray-200/60 dark:border-slate-700/60">
              {config.ticker}
            </span>

            {/* Live Ticker Price */}
            <span className="inline-flex items-center gap-1 font-mono font-bold text-xs text-gray-800 dark:text-slate-200 shrink-0">
              <span>{formatMoexPrice(price, scale)} {quoteUnit}</span>
              <span 
                className={`w-1.5 h-1.5 rounded-full ${isServerProcessRunning ? 'bg-emerald-500 animate-pulse' : 'bg-blue-500'}`} 
                title={isServerProcessRunning ? 'WebSocket онлайн' : 'MOEX ISS'} 
              />
            </span>

            {/* Broker connector */}
            <span
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[9px] font-medium border ${brokerInfo.badgeColor} shrink-0`}
              title={`Коннектор адаптера: ${brokerInfo.name}`}
            >
              <span>{brokerId === 'paper' ? '🎮' : '⚡'}</span>
              <span>{brokerInfo.shortName}</span>
            </span>
          </div>

          {/* Right: Info button with floating configuration tooltip */}
          <div className="relative group/info shrink-0">
            <div 
              tabIndex={0}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-medium bg-gray-100 hover:bg-gray-200/80 dark:bg-slate-800 dark:hover:bg-slate-700/80 text-gray-600 dark:text-slate-300 border border-gray-200/70 dark:border-slate-700/70 cursor-help transition-colors select-none"
              title="Наведите для просмотра рабочей конфигурации"
            >
              <Info className="w-3 h-3 text-indigo-500 dark:text-indigo-400" />
              <span>Инфо</span>
            </div>

            {/* Tooltip Card */}
            <div className="absolute right-0 top-full mt-1.5 hidden group-hover/info:block z-40 w-64 p-3 rounded-2xl bg-white/95 dark:bg-slate-900/95 text-gray-800 dark:text-slate-100 text-xs shadow-xl dark:shadow-2xl backdrop-blur-md border border-gray-200/90 dark:border-slate-700 pointer-events-none animate-in fade-in zoom-in-95 duration-150">
              <div className="text-[11px] font-bold text-gray-900 dark:text-white border-b border-gray-100 dark:border-slate-800 pb-1.5 mb-2 flex items-center justify-between">
                <span>Рабочая конфигурация</span>
                <span className="text-[9px] px-1.5 py-0.5 rounded font-mono uppercase bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300 border border-gray-200/60 dark:border-slate-700/60">
                  {isFutures ? 'FUTURES' : isMultik ? 'MULTIK' : 'ANTIGEIL'}
                </span>
              </div>

              {isTrendBot ? (
                <div className="space-y-1.5 text-[11px]">
                  <div className="flex justify-between items-center">
                    <span className="text-gray-500 dark:text-slate-400">Режим торговли:</span>
                    <span className={`font-semibold ${isFutures ? 'text-cyan-600 dark:text-cyan-300' : 'text-purple-600 dark:text-purple-300'}`}>{config.tradeMode?.toUpperCase() || 'BOTH'}</span>
                  </div>
                  <div className="flex justify-between items-center">
                    <span className="text-gray-500 dark:text-slate-400">Таймфрейм:</span>
                    <span className="font-mono text-gray-800 dark:text-slate-200">{config.timeframe || 'M5'}</span>
                  </div>
                  <div className="flex justify-between items-center gap-2">
                    <span className="text-gray-500 dark:text-slate-400 shrink-0">Стратегии:</span>
                    <span className="font-medium text-emerald-600 dark:text-emerald-400 text-right truncate">
                      {formatStrategyList(config.strategies)}
                    </span>
                  </div>
                  {(config.useElliott || multikState?.use_elliott || config.strategies?.some(s => String(s).toLowerCase().includes('elliott'))) && (
                    <div className="flex justify-between items-center gap-2">
                      <span className="text-gray-500 dark:text-slate-400 shrink-0">Волны Эллиотта:</span>
                      <span className="font-mono text-amber-600 dark:text-amber-300 text-right">
                        ZZ {multikState?.elliott_zigzag_pct ?? config.elliottZigzagPct ?? 1.5}% · ±{multikState?.elliott_cluster_tolerance_pct ?? config.elliottClusterTolerancePct ?? 0.6}%
                      </span>
                    </div>
                  )}
                  {(config.useTema || multikState?.use_tema || config.strategies?.some(s => String(s).toLowerCase() === 'tema')) && (
                    <div className="flex justify-between items-center gap-2">
                      <span className="text-gray-500 dark:text-slate-400 shrink-0">TEMA ({multikState?.tema_period ?? config.temaPeriod ?? 9}):</span>
                      <span className="font-mono tabular-nums text-fuchsia-600 dark:text-fuchsia-300 text-right">
                        L {multikState?.tema_long_bars ?? config.temaLongBars ?? 3} / S {multikState?.tema_short_bars ?? config.temaShortBars ?? 1}
                        {Number(multikState?.tema_flat_exit_bars ?? config.temaFlatExitBars ?? 0) > 0
                          ? ` · Флэт ${multikState?.tema_flat_exit_bars ?? config.temaFlatExitBars}`
                          : ''}
                      </span>
                    </div>
                  )}
                  <div className="flex justify-between items-center">
                    <span className="text-gray-500 dark:text-slate-400">{isFutures ? 'Лимит ГО:' : 'Лимит объема:'}</span>
                    <span className="font-mono text-gray-800 dark:text-slate-200">{config.maxPositionPercent || 50}% {isFutures ? 'депо (ГО)' : 'депо'}</span>
                  </div>
                  {isFutures && (
                    <>
                      <div className="flex justify-between items-center">
                        <span className="text-gray-500 dark:text-slate-400">Площадка / Макс. контр.:</span>
                        <span className="font-mono text-cyan-700 dark:text-cyan-300">
                          {futuresState?.class_code || config.classCode || 'SPBFUT'} • {(futuresState?.max_contracts ?? config.maxContracts ?? 0) > 0 ? `${futuresState?.max_contracts ?? config.maxContracts} контр.` : 'Авто'}
                        </span>
                      </div>
                      <div className="flex justify-between items-center">
                        <span className="text-gray-500 dark:text-slate-400">Клиринг / Экспирация:</span>
                        <span className="font-mono text-gray-800 dark:text-slate-200">
                          ±{config.avoidClearingMinutes ?? 2}м • за {config.closeBeforeExpirationDays ?? 1}д
                        </span>
                      </div>
                    </>
                  )}
                  <div className="flex justify-between items-center">
                    <span className="text-gray-500 dark:text-slate-400">Защита позиции:</span>
                    <span className="font-mono text-rose-600 dark:text-rose-300">
                      {multikState?.adverse_exit_percent ?? config.adverseExitPercent ?? 0.7}%{isFutures ? ' ГО' : ''}
                      {(multikState?.use_trailing_stop ?? config.useTrailingStop) ? ' (Трейлинг)' : ''}
                    </span>
                  </div>
                  {(multikState?.use_breakeven ?? config.useBreakeven) ? (
                    <div className="flex justify-between items-center">
                      <span className="text-gray-500 dark:text-slate-400">Защита прибыли (BE):</span>
                      <span className="font-mono text-emerald-600 dark:text-emerald-400">
                        +{multikState?.breakeven_percent ?? config.breakevenPercent ?? 1.5}%{isFutures ? ' ГО' : ''}
                      </span>
                    </div>
                  ) : null}
                  {(multikState?.daily_loss_limit || (config as any).dailyLossLimitRub || config.dailyLossLimit) ? (
                    <div className="flex justify-between items-center">
                      <span className="text-gray-500 dark:text-slate-400">Лимит потерь дня:</span>
                      <span className="font-mono text-rose-600 dark:text-rose-300">
                        -{multikState?.daily_loss_limit ?? (config as any).dailyLossLimitRub ?? config.dailyLossLimit} ₽
                      </span>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="space-y-1.5 text-[11px]">
                  <div className="flex justify-between items-center">
                    <span className="text-gray-500 dark:text-slate-400">Выделенный бюджет (E):</span>
                    <span className="font-mono font-semibold text-gray-900 dark:text-slate-200">{(config.E || 50000).toLocaleString('ru-RU')} ₽</span>
                  </div>
                  <div className="flex justify-between items-center">
                    <span className="text-gray-500 dark:text-slate-400">Шаг докупки (P):</span>
                    <span className="font-mono font-semibold text-rose-600 dark:text-rose-300">-{config.P}%</span>
                  </div>
                  <div className="flex justify-between items-center">
                    <span className="text-gray-500 dark:text-slate-400">Множитель объема (C):</span>
                    <span className="font-mono font-semibold text-amber-600 dark:text-amber-300">{config.C}x</span>
                  </div>
                  <div className="flex justify-between items-center">
                    <span className="text-gray-500 dark:text-slate-400">Тейк-профит (Z):</span>
                    <span className="font-mono font-semibold text-emerald-600 dark:text-emerald-400">+{config.Z}%</span>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* ROW 2: FULL-WIDTH EXPANSIVE HERO P&L BANNER (NO OVERFLOW AT >1000 ₽) */}
        <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-2.5 bg-gray-50/70 dark:bg-slate-800/40 border-t border-gray-100 dark:border-slate-800/60">
          
          {/* Left: Large P&L Amount & Profit Badge */}
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-[10px] text-gray-400 dark:text-slate-400 font-medium uppercase tracking-wider block">
              P&L:
            </span>
            <button
              type="button"
              onClick={() => setShowPnlPercent((prev) => !prev)}
              title={showPnlPercent ? 'Нажмите, чтобы показать P&L в рублях (₽)' : 'Нажмите, чтобы показать P&L в процентах (%)'}
              className={`text-xl sm:text-2xl font-black font-mono tracking-tight cursor-pointer select-none transition-opacity hover:opacity-80 active:scale-[0.98] ${
                totalPnlRub >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
              }`}
            >
              {showPnlPercent
                ? `${totalPnlRub >= 0 ? '+' : ''}${totalPnlPct.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} %`
                : `${totalPnlRub >= 0 ? '+' : ''}${totalPnlRub.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₽`}
            </button>
            {onShare && (
              <button
                type="button"
                onClick={() => onShare(config, state, processInfo)}
                className="p-1 rounded-md text-gray-400 hover:text-emerald-600 dark:hover:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/60 transition-all cursor-pointer active:scale-90 shrink-0"
                title="Поделиться результатом P&L"
              >
                <Share2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Right: Proof-of-work (Trades / Cycles) & Position State */}
          <div className="text-right shrink-0">
            <div className="text-xs font-bold font-mono">
              {isTrendBot ? (
                <span className={isFutures ? 'text-cyan-600 dark:text-cyan-400' : 'text-purple-600 dark:text-purple-400'}>
                  {processInfo?.state?.cycles_completed ?? state?.tradesCount ?? state?.cyclesCompleted ?? 0} сделок
                </span>
              ) : (
                <span className="text-indigo-600 dark:text-indigo-400">
                  {processInfo?.state?.cycles_completed ?? state?.cyclesCompleted ?? 0} циклов
                </span>
              )}
            </div>

            {/* Position summary in the banner */}
            <div className="text-[10px] text-gray-500 dark:text-slate-400 font-medium mt-0.5">
              {isTrendBot ? (
                positionSide === 'long' ? (
                  <span className="text-emerald-600 dark:text-emerald-400 font-semibold">LONG ({currentQuantity} {qtyUnit})</span>
                ) : positionSide === 'short' ? (
                  <span className="text-rose-600 dark:text-rose-400 font-semibold">SHORT ({currentQuantity} {qtyUnit})</span>
                ) : (
                  <span>Вне рынка (FLAT)</span>
                )
              ) : (
                currentQuantity > 0 ? (
                  <span className="text-indigo-600 dark:text-indigo-400 font-semibold">В позиции: {currentQuantity} шт.</span>
                ) : (
                  <span>Вне рынка (ожидание)</span>
                )
              )}
            </div>
          </div>
        </div>

      </div>

      {/* 2. CARD BODY: TIGHTLY ATTACHED IN FLEX-1 (ZERO ARTIFICIAL GAP) */}
      <div className="flex-1 flex flex-col justify-start">
        {isTrendBot ? (
          <MultikCardBody
            config={config}
            state={state}
            processInfo={processInfo}
            template="modern"
            onShare={onShare}
          />
        ) : (
          <AntigeilCardBody
            config={config}
            state={state}
            processInfo={processInfo}
            template="modern"
            onShare={onShare}
          />
        )}
      </div>

      {/* 3. CARD FOOTER: PINNED AT BOTTOM WITH MT-AUTO */}
      <div className="mt-auto p-3.5 bg-gray-50/80 dark:bg-slate-800/40 border-t border-gray-100 dark:border-slate-800/80 flex items-center justify-between gap-2">
        
        {/* Left: Primary Operation Controls */}
        <div className="flex items-center gap-2">
          {isRunning ? (
            <>
              <button
                type="button"
                onClick={() => onPause(config.id)}
                title="Приостановить торговлю"
                className="p-2 rounded-xl bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/60 border border-amber-200 dark:border-amber-800/60 transition-colors cursor-pointer"
              >
                <Pause className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => onStop(config.id)}
                title="Остановить Python процесс со снятием заявок"
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/60 border border-rose-200 dark:border-rose-800/60 font-semibold text-xs transition-colors cursor-pointer"
              >
                <Square className="w-3.5 h-3.5" />
                <span>Остановить</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => {
                if (isTrendBot && !isProOrAdmin) {
                  onRequireProModal?.(config.name || config.ticker);
                  return;
                }
                onStart(config.id);
              }}
              className={`flex items-center gap-1.5 px-4 py-2 rounded-xl text-white font-semibold text-xs shadow-sm transition-all cursor-pointer ${
                isFutures
                  ? !isProOrAdmin
                    ? 'bg-gradient-to-r from-cyan-600 via-indigo-600 to-amber-600 hover:from-cyan-700'
                    : 'bg-cyan-600 hover:bg-cyan-700 shadow-cyan-500/20'
                  : isMultik
                    ? !isProOrAdmin
                      ? 'bg-gradient-to-r from-purple-600 via-indigo-600 to-amber-600 hover:from-purple-700'
                      : 'bg-purple-600 hover:bg-purple-700 shadow-purple-500/20'
                    : 'bg-indigo-600 hover:bg-indigo-700 shadow-indigo-500/20'
              }`}
            >
              {isTrendBot && !isProOrAdmin ? (
                <>
                  <Lock className="w-3.5 h-3.5 text-amber-300" />
                  <span>Запуск (PRO)</span>
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>Запустить робота</span>
                </>
              )}
            </button>
          )}
        </div>

        {/* Right: Quick Edit & Streamlined Dropdown Menu */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => onOpenEdit(config)}
            title="Редактировать параметры робота"
            className="flex items-center gap-1 px-3 py-2 rounded-xl text-xs font-medium text-gray-700 dark:text-slate-300 hover:text-gray-900 dark:hover:text-white bg-white dark:bg-slate-800 hover:bg-gray-100 dark:hover:bg-slate-700 border border-gray-200 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
          >
            <Edit3 className="w-3.5 h-3.5" />
            <span>Настроить</span>
          </button>

          {/* Context Actions Dropdown ••• */}
          <div className="relative" ref={menuRef}>
            <button
              type="button"
              onClick={() => setIsMenuOpen(!isMenuOpen)}
              title="Дополнительные действия"
              className={`p-2 rounded-xl border transition-colors cursor-pointer ${
                isMenuOpen
                  ? 'bg-gray-200/80 dark:bg-slate-700 text-gray-900 dark:text-white border-gray-300 dark:border-slate-600'
                  : 'bg-white dark:bg-slate-800 text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-700 border-gray-200 dark:border-slate-700 shadow-2xs'
              }`}
            >
              <MoreHorizontal className="w-4 h-4" />
            </button>

            {isMenuOpen && (
              <div className="absolute right-0 bottom-full mb-1.5 w-52 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-2xl shadow-xl py-1.5 z-30 animate-in fade-in zoom-in-95 duration-100">
                {onOpenBacktest && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsMenuOpen(false);
                      onOpenBacktest(config);
                    }}
                    className="w-full px-3 py-2 text-left text-xs text-gray-700 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-800 flex items-center gap-2.5 cursor-pointer"
                  >
                    <FlaskConical className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                    <div>
                      <div className="font-medium">Бэктест на истории</div>
                      <div className="text-[10px] text-gray-400 dark:text-slate-400">Проверка на свечах и тиках</div>
                    </div>
                  </button>
                )}

                {onOpenStatistics && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsMenuOpen(false);
                      onOpenStatistics(config.id);
                    }}
                    className="w-full px-3 py-2 text-left text-xs text-gray-700 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-800 flex items-center gap-2.5 cursor-pointer"
                  >
                    <BarChart3 className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                    <div>
                      <div className="font-medium">Статистика</div>
                      <div className="text-[10px] text-gray-400 dark:text-slate-400">Аналитика и сделки бота</div>
                    </div>
                  </button>
                )}

                {isAdmin && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsMenuOpen(false);
                      onOpenLogs(config);
                    }}
                    className="w-full px-3 py-2 text-left text-xs text-gray-700 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-800 flex items-center gap-2.5 cursor-pointer"
                  >
                    <Terminal className="w-3.5 h-3.5 text-gray-400 shrink-0" />
                    <div>
                      <div className="font-medium">Логи процесса</div>
                      <div className="text-[10px] text-gray-400 dark:text-slate-400">Консоль Python демона</div>
                    </div>
                  </button>
                )}

                {onSaveAsPreset && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsMenuOpen(false);
                      onSaveAsPreset(config);
                    }}
                    className="w-full px-3 py-2 text-left text-xs text-gray-700 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-800 flex items-center gap-2.5 cursor-pointer"
                  >
                    <BookmarkPlus className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                    <div>
                      <div className="font-medium">Сохранить как шаблон</div>
                      <div className="text-[10px] text-gray-400 dark:text-slate-400">Создать пресет из настроек</div>
                    </div>
                  </button>
                )}

                <div className="my-1 border-t border-gray-100 dark:border-slate-800" />

                <button
                  type="button"
                  onClick={() => {
                    setIsMenuOpen(false);
                    onDelete(config.id);
                  }}
                  className="w-full px-3 py-2 text-left text-xs text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 flex items-center gap-2.5 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5 shrink-0" />
                  <div>
                    <div className="font-medium">Удалить робота</div>
                    <div className="text-[10px] text-rose-500/80">Удалить экземпляр бота</div>
                  </div>
                </button>
              </div>
            )}
          </div>
        </div>

      </div>

    </div>
  );
};
