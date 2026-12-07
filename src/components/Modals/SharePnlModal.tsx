import React, { useState, useRef, useEffect } from 'react';
import { 
  X, 
  Download, 
  Copy, 
  Check, 
  Send, 
  Share2, 
  TrendingUp, 
  Layers, 
  Sparkles, 
  User as UserIcon,
  Sliders,
  Palette,
  ShieldCheck,
  ChevronDown,
  SlidersHorizontal,
  Percent
} from 'lucide-react';
import { toPng, toBlob } from 'html-to-image';
import { BotConfig, BotState } from '../../types/bot';
import { User } from '../../types/auth';
import { BotProcessStatus } from '../../services/botApiService';

export interface ShareBotTarget {
  config: BotConfig;
  state?: BotState;
  processInfo?: BotProcessStatus;
}

interface SharePnlModalProps {
  isOpen: boolean;
  onClose: () => void;
  targetBot?: ShareBotTarget | null;
  totalPnlRub?: number;
  totalInvested?: number;
  totalCycles?: number;
  activeBots?: number;
  configs?: BotConfig[];
  currentUser?: User | null;
}

type CardTheme = 'cyber' | 'sapphire' | 'obsidian' | 'light';
type AspectRatio = '16:9' | '1:1';
type PnlUnit = 'rub' | 'percent';

export const SharePnlModal: React.FC<SharePnlModalProps> = ({
  isOpen,
  onClose,
  targetBot,
  totalPnlRub = 0,
  totalInvested = 0,
  totalCycles = 0,
  activeBots = 0,
  configs = [],
  currentUser,
}) => {
  const [selectedTheme, setSelectedTheme] = useState<CardTheme>('cyber');
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>('1:1');
  const [pnlUnit, setPnlUnit] = useState<PnlUnit>('rub');
  const [showInPositions, setShowInPositions] = useState<boolean>(true);
  const [traderName, setTraderName] = useState('');
  const [showTickers, setShowTickers] = useState(true);
  const [copiedImage, setCopiedImage] = useState(false);
  const [copiedText, setCopiedText] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cardPreviewRef = useRef<HTMLDivElement>(null);
  const logoImageRef = useRef<HTMLImageElement | null>(null);

  // Preload brand logo for high-res canvas exports
  useEffect(() => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = '/assets/aistudio/botik_white_28c929b8.png';
    img.onload = () => {
      logoImageRef.current = img;
    };
  }, []);

  // Initialize trader name from currentUser: prioritize real name/nickname (e.g. "Nastya")
  useEffect(() => {
    const userNick = (currentUser?.name && currentUser.name.trim())
      || (currentUser as any)?.username?.trim()
      || (currentUser?.email ? currentUser.email.split('@')[0] : '')
      || 'Nastya';
    setTraderName(userNick);
  }, [currentUser]);

  // Handle ESC key
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isOpen) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const isSingleBot = Boolean(targetBot);
  const targetConfig = targetBot?.config;
  const targetState = targetBot?.state;
  const targetProc = targetBot?.processInfo;
  const isMultik = targetConfig?.botType === 'multik';
  const isFutures = targetConfig?.botType === 'futures';
  const isTrendBot = isMultik || isFutures;
  const strategyUpperLabel = isFutures ? 'FUTURES' : isMultik ? 'MULTIK' : 'ANTIGEIL';

  const botPnl = targetProc?.state?.total_realized_profit ?? targetState?.totalPnlRub ?? 0;
  const botInvested = targetProc?.state?.current_invested ?? targetState?.currentInvested ?? 0;
  const botCycles = isTrendBot
    ? (targetProc?.state?.multik_state?.trades_count ??
       targetProc?.state?.trades_count ??
       targetProc?.state?.cycles_completed ??
       targetState?.tradesCount ??
       targetState?.cyclesCompleted ??
       0)
    : (targetProc?.state?.cycles_completed ?? targetState?.cyclesCompleted ?? 0);
  const botName = targetConfig?.name || targetConfig?.ticker || 'Робот';
  const botTicker = targetConfig?.ticker || 'MOEX';

  const effectivePnlRub = isSingleBot ? botPnl : totalPnlRub;
  const effectiveInvested = isSingleBot ? botInvested : totalInvested;
  const effectiveCycles = isSingleBot ? botCycles : totalCycles;
  const effectiveActiveBots = isSingleBot ? 1 : activeBots;
  const effectiveConfigs = isSingleBot ? (targetConfig ? [targetConfig] : []) : configs;

  // Extract unique tickers
  const uniqueTickers = isSingleBot
    ? [botTicker]
    : Array.from(
        new Set(effectiveConfigs.map((c) => c?.ticker || (c?.name ? c.name.split(' ')[0] : 'MOEX')).filter(Boolean))
      ).slice(0, 5);

  const botEffectiveCap = targetProc?.state?.effective_capital ?? targetState?.lastTradeCapital ?? 0;
  const botDirectPnlPct = targetProc?.state?.total_pnl_pct ?? targetState?.totalPnlPct;

  const baseDeposit = isSingleBot
    ? (
        targetConfig?.E && targetConfig.E > 0
          ? targetConfig.E
          : (botEffectiveCap > 0 ? botEffectiveCap : (effectiveInvested > 0 ? effectiveInvested : 0))
      )
    : (
        effectiveConfigs.reduce((acc, c) => acc + (c?.E || 0), 0) > 0
          ? effectiveConfigs.reduce((acc, c) => acc + (c?.E || 0), 0)
          : (effectiveInvested > 0 ? effectiveInvested : 0)
      );

  const effectivePnlPercent =
    isSingleBot && isTrendBot && typeof botDirectPnlPct === 'number' && botDirectPnlPct !== 0
      ? botDirectPnlPct
      : baseDeposit > 0
        ? (effectivePnlRub / baseDeposit) * 100
        : (isSingleBot && typeof botDirectPnlPct === 'number' ? botDirectPnlPct : 0);

  const isProfit = effectivePnlRub >= 0;
  const formattedPnl = pnlUnit === 'percent'
    ? `${isProfit ? '+' : ''}${effectivePnlPercent.toLocaleString('ru-RU', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}%`
    : `${isProfit ? '+' : ''}${effectivePnlRub.toLocaleString('ru-RU', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })} ₽`;

  const currentDateStr = new Date().toLocaleDateString('ru-RU', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });

  const cleanNickname = (traderName || currentUser?.name || 'BOTIK').trim();
  const displayTraderLabel = cleanNickname.toLowerCase().startsWith('трейдер')
    ? cleanNickname
    : `Трейдер ${cleanNickname}`;

  // Helper for rounded rectangle in canvas
  const roundRect = (
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number
  ) => {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.arcTo(x + w, y, x + w, y + r, r);
    ctx.lineTo(x + w, y + h - r);
    ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
    ctx.lineTo(x + r, y + h);
    ctx.arcTo(x, y + h, x, y + h - r, r);
    ctx.lineTo(x, y + r);
    ctx.arcTo(x, y, x + r, y, r);
    ctx.closePath();
  };

  // Render to Canvas for high-resolution PNG export (balanced, no dead space)
  const drawCanvas = (): HTMLCanvasElement | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;

    const isSquare = aspectRatio === '1:1';
    const width = isSquare ? 1080 : 1200;
    const height = isSquare ? 1080 : 675;

    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.clearRect(0, 0, width, height);

    const isLight = selectedTheme === 'light';

    // 1. Rich Deep Background & Luminous Ambiance
    if (selectedTheme === 'cyber') {
      const grad = ctx.createLinearGradient(0, 0, width, height);
      grad.addColorStop(0, '#060D17');
      grad.addColorStop(0.4, '#0A1526');
      grad.addColorStop(1, '#051A1E');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);

      // Top-right emerald ambient orb
      const g1 = ctx.createRadialGradient(width * 0.85, height * 0.15, 20, width * 0.85, height * 0.15, width * 0.6);
      g1.addColorStop(0, 'rgba(16, 185, 129, 0.28)');
      g1.addColorStop(0.5, 'rgba(16, 185, 129, 0.12)');
      g1.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = g1;
      ctx.fillRect(0, 0, width, height);

      // Bottom-left cyan ambient orb
      const g2 = ctx.createRadialGradient(width * 0.15, height * 0.85, 20, width * 0.15, height * 0.85, width * 0.6);
      g2.addColorStop(0, 'rgba(6, 182, 212, 0.22)');
      g2.addColorStop(0.5, 'rgba(6, 182, 212, 0.08)');
      g2.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = g2;
      ctx.fillRect(0, 0, width, height);

      // Center subtle glow
      const g3 = ctx.createRadialGradient(width * 0.5, height * 0.45, 30, width * 0.5, height * 0.45, width * 0.45);
      g3.addColorStop(0, 'rgba(16, 185, 129, 0.08)');
      g3.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = g3;
      ctx.fillRect(0, 0, width, height);

    } else if (selectedTheme === 'sapphire') {
      const grad = ctx.createLinearGradient(0, 0, width, height);
      grad.addColorStop(0, '#090D1A');
      grad.addColorStop(0.4, '#101B36');
      grad.addColorStop(1, '#1A173A');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);

      const g1 = ctx.createRadialGradient(width * 0.85, height * 0.15, 20, width * 0.85, height * 0.15, width * 0.6);
      g1.addColorStop(0, 'rgba(99, 102, 241, 0.32)');
      g1.addColorStop(0.5, 'rgba(99, 102, 241, 0.12)');
      g1.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = g1;
      ctx.fillRect(0, 0, width, height);

      const g2 = ctx.createRadialGradient(width * 0.15, height * 0.85, 20, width * 0.15, height * 0.85, width * 0.6);
      g2.addColorStop(0, 'rgba(168, 85, 247, 0.22)');
      g2.addColorStop(0.5, 'rgba(168, 85, 247, 0.08)');
      g2.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = g2;
      ctx.fillRect(0, 0, width, height);

    } else if (selectedTheme === 'obsidian') {
      const grad = ctx.createLinearGradient(0, 0, width, height);
      grad.addColorStop(0, '#09090B');
      grad.addColorStop(0.4, '#121215');
      grad.addColorStop(1, '#18181C');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);

      const g1 = ctx.createRadialGradient(width * 0.85, height * 0.15, 20, width * 0.85, height * 0.15, width * 0.55);
      g1.addColorStop(0, 'rgba(255, 255, 255, 0.08)');
      g1.addColorStop(0.5, 'rgba(160, 160, 180, 0.03)');
      g1.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = g1;
      ctx.fillRect(0, 0, width, height);

    } else {
      // Light theme
      const grad = ctx.createLinearGradient(0, 0, width, height);
      grad.addColorStop(0, '#F8FAFC');
      grad.addColorStop(0.4, '#F1F5F9');
      grad.addColorStop(1, '#E2E8F0');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);

      const g1 = ctx.createRadialGradient(width * 0.8, height * 0.2, 20, width * 0.8, height * 0.2, width * 0.6);
      g1.addColorStop(0, 'rgba(16, 185, 129, 0.18)');
      g1.addColorStop(1, 'rgba(255, 255, 255, 0)');
      ctx.fillStyle = g1;
      ctx.fillRect(0, 0, width, height);
    }

    // 2. Subtle Micro-Grid
    ctx.strokeStyle = isLight ? 'rgba(0, 0, 0, 0.03)' : 'rgba(255, 255, 255, 0.03)';
    ctx.lineWidth = 1;
    const gridSize = 48;
    for (let x = 0; x < width; x += gridSize) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
    }
    for (let y = 0; y < height; y += gridSize) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
    }

    // 3. Elegant Outer Rounded Border (No harsh corner notches, sleek modern card)
    ctx.strokeStyle = isLight ? 'rgba(0, 0, 0, 0.08)' : 'rgba(255, 255, 255, 0.12)';
    ctx.lineWidth = 2;
    roundRect(ctx, 36, 36, width - 72, height - 72, 32);
    ctx.stroke();

    const padX = isSquare ? 75 : 70;

    // 4. Header: Brand Logo & Verified Badge
    const headerY = isSquare ? 110 : 90;
    
    // Logo Icon Box [ B ]
    const iconSize = 46;
    const iconX = padX;
    const iconY = headerY - 32;
    ctx.fillStyle = isLight ? '#DCFCE7' : 'rgba(16, 185, 129, 0.2)';
    ctx.strokeStyle = isLight ? '#86EFAC' : 'rgba(16, 185, 129, 0.5)';
    ctx.lineWidth = 1.5;
    roundRect(ctx, iconX, iconY, iconSize, iconSize, 14);
    ctx.fill();
    ctx.stroke();

    ctx.font = '900 24px system-ui, sans-serif';
    ctx.fillStyle = '#10B981';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('B', iconX + iconSize / 2, iconY + iconSize / 2);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';

    // Brand Logo Image or Typography Fallback
    const cachedLogo = logoImageRef.current;
    if (cachedLogo && cachedLogo.naturalWidth > 0) {
      const logoH = 26;
      const logoW = (cachedLogo.naturalWidth / cachedLogo.naturalHeight) * logoH;
      ctx.drawImage(cachedLogo, iconX + iconSize + 16, headerY - 24, logoW, logoH);
    } else {
      ctx.font = '900 32px "Plus Jakarta Sans", system-ui, sans-serif';
      ctx.fillStyle = isLight ? '#0F172A' : '#FFFFFF';
      ctx.fillText('BOTIK', iconX + iconSize + 16, headerY);
    }

    ctx.font = '700 13px system-ui, sans-serif';
    ctx.fillStyle = isLight ? '#059669' : '#34D399';
    ctx.fillText(displayTraderLabel, iconX + iconSize + 16, headerY + 18);

    // Verified Badge top right
    const badgeText = isSingleBot
      ? (isProfit ? `VERIFIED • ${botTicker}` : `${botTicker} • ${strategyUpperLabel}`)
      : (isProfit ? 'PROFIT VERIFIED' : 'ALGO TRADING REPORT');
    ctx.font = '800 13px system-ui, sans-serif';
    const badgeWidth = ctx.measureText(badgeText).width + 36;
    const badgeX = width - padX - badgeWidth;
    const badgeY = headerY - 26;

    ctx.fillStyle = isProfit 
      ? (isLight ? '#DCFCE7' : 'rgba(16, 185, 129, 0.18)') 
      : (isLight ? '#FEE2E2' : 'rgba(244, 63, 94, 0.18)');
    ctx.strokeStyle = isProfit 
      ? (isLight ? '#86EFAC' : 'rgba(16, 185, 129, 0.5)') 
      : (isLight ? '#FCA5A5' : 'rgba(244, 63, 94, 0.5)');
    ctx.lineWidth = 1.5;
    roundRect(ctx, badgeX, badgeY, badgeWidth, 38, 19);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = isProfit 
      ? (isLight ? '#15803D' : '#34D399') 
      : (isLight ? '#B91C1C' : '#FB7185');
    ctx.fillText(`✦  ${badgeText}`, badgeX + 16, badgeY + 24);

    // ==========================================
    // DYNAMIC LAYOUT: SQUARE (1:1) vs WIDE (16:9)
    // ==========================================
    if (isSquare) {
      // ------------------------------------------
      // 1:1 SQUARE FORMAT (1080x1080) - DENSE & RICH
      // ------------------------------------------
      const pnlLabelY = 220;
      ctx.font = '700 15px system-ui, sans-serif';
      ctx.fillStyle = isLight ? '#64748B' : '#94A3B8';
      ctx.fillText(isSingleBot ? `ПРОФИТ РОБОТА (${botTicker}):` : 'ОБЩИЙ ПРОФИТ (P&L):', padX, pnlLabelY);

      // Main Huge P&L
      const pnlValueY = 310;
      ctx.font = '900 82px "JetBrains Mono", monospace, system-ui';
      const pnlGrad = ctx.createLinearGradient(padX, pnlValueY - 70, padX, pnlValueY);
      if (isProfit) {
        pnlGrad.addColorStop(0, isLight ? '#059669' : '#34D399');
        pnlGrad.addColorStop(1, isLight ? '#10B981' : '#10B981');
      } else {
        pnlGrad.addColorStop(0, isLight ? '#E11D48' : '#FB7185');
        pnlGrad.addColorStop(1, isLight ? '#BE123C' : '#F43F5E');
      }
      ctx.fillStyle = pnlGrad;
      ctx.fillText(formattedPnl, padX, pnlValueY);

      // Quick Cycle counter next to P&L
      const pnlWidth = ctx.measureText(formattedPnl).width;
      const tagX = padX + pnlWidth + 24;
      if (tagX + 180 < width - padX) {
        ctx.font = '700 16px "JetBrains Mono", monospace';
        ctx.fillStyle = isProfit ? '#34D399' : '#FB7185';
        ctx.fillText(`+${effectiveCycles} ${isTrendBot ? 'сделок' : 'тейков'}`, tagX, pnlValueY - 14);
      }

      // CENTERPIECE: PROMINENT GLOWING FINANCIAL AREA CHART
      const chartX = padX;
      const chartY = 360;
      const chartW = width - padX * 2;
      const chartH = 160;

      // Draw area curve
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(chartX, chartY + chartH * 0.85);
      ctx.bezierCurveTo(
        chartX + chartW * 0.25, chartY + chartH * 0.9,
        chartX + chartW * 0.4, chartY + chartH * 0.5,
        chartX + chartW * 0.65, chartY + chartH * 0.55
      );
      ctx.bezierCurveTo(
        chartX + chartW * 0.8, chartY + chartH * 0.6,
        chartX + chartW * 0.9, chartY + chartH * 0.2,
        chartX + chartW, chartY + chartH * 0.08
      );

      // Fill underneath
      const chartFill = ctx.createLinearGradient(chartX, chartY, chartX, chartY + chartH);
      chartFill.addColorStop(0, isProfit ? 'rgba(16, 185, 129, 0.28)' : 'rgba(244, 63, 94, 0.28)');
      chartFill.addColorStop(0.7, isProfit ? 'rgba(16, 185, 129, 0.06)' : 'rgba(244, 63, 94, 0.06)');
      chartFill.addColorStop(1, 'rgba(0, 0, 0, 0)');

      ctx.lineTo(chartX + chartW, chartY + chartH);
      ctx.lineTo(chartX, chartY + chartH);
      ctx.closePath();
      ctx.fillStyle = chartFill;
      ctx.fill();

      // Stroke line
      ctx.beginPath();
      ctx.moveTo(chartX, chartY + chartH * 0.85);
      ctx.bezierCurveTo(
        chartX + chartW * 0.25, chartY + chartH * 0.9,
        chartX + chartW * 0.4, chartY + chartH * 0.5,
        chartX + chartW * 0.65, chartY + chartH * 0.55
      );
      ctx.bezierCurveTo(
        chartX + chartW * 0.8, chartY + chartH * 0.6,
        chartX + chartW * 0.9, chartY + chartH * 0.2,
        chartX + chartW, chartY + chartH * 0.08
      );
      ctx.strokeStyle = isProfit ? '#10B981' : '#F43F5E';
      ctx.lineWidth = 4;
      ctx.stroke();

      // End point glowing dot
      ctx.fillStyle = isProfit ? '#34D399' : '#FB7185';
      ctx.beginPath();
      ctx.arc(chartX + chartW, chartY + chartH * 0.08, 7, 0, Math.PI * 2);
      ctx.fill();

      // Subtle pulse ring around end dot
      ctx.strokeStyle = isProfit ? 'rgba(52, 211, 153, 0.5)' : 'rgba(251, 113, 133, 0.5)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(chartX + chartW, chartY + chartH * 0.08, 14, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();

      // Stat Cards (Prominent & Balanced)
      const statsY = 570;
      const statCardH = 140;

      const rawStatsData = isSingleBot
        ? [
            {
              id: 'cycles',
              label: isTrendBot ? 'ИСПОЛНЕНО СДЕЛОК' : 'ТЕЙК-ПРОФИТОВ',
              val: `${effectiveCycles}`,
              unit: 'сделок',
              sub: isFutures ? 'FORTS (Long/Short)' : isMultik ? 'по тренду (Long/Short)' : 'завершенных циклов',
            },
            {
              id: 'strategy',
              label: 'СТРАТЕГИЯ',
              val: strategyUpperLabel,
              unit: isTrendBot ? (targetConfig?.timeframe || 'M5') : `-${targetConfig?.P || 0}%`,
              sub: isFutures
                ? (targetConfig?.classCode || 'SPBFUT')
                : isMultik
                ? (targetConfig?.strategies?.slice(0, 2).join('+') || 'Мульти-индикатор')
                : 'Сетка мартингейла',
            },
            {
              id: 'in_positions',
              label: 'В ПОЗИЦИИ',
              val: `${effectiveInvested.toLocaleString('ru-RU')}`,
              unit: !isTrendBot && targetConfig?.E ? `из ${targetConfig.E.toLocaleString('ru-RU')} ₽` : '₽',
              sub: isFutures ? 'гарантийное обеспечение' : isMultik ? 'рабочий объем' : 'занятый капитал',
            },
          ]
        : [
            {
              id: 'cycles',
              label: 'ТЕЙК-ПРОФИТОВ',
              val: `${effectiveCycles}`,
              unit: 'сделок',
              sub: 'завершенных циклов',
            },
            {
              id: 'strategy',
              label: 'АКТИВНЫХ РОБОТОВ',
              val: `${effectiveActiveBots}`,
              unit: `из ${effectiveConfigs.length}`,
              sub: 'на Мосбирже',
            },
            {
              id: 'in_positions',
              label: 'В ПОЗИЦИЯХ СЕЙЧАС',
              val: `${effectiveInvested.toLocaleString('ru-RU')}`,
              unit: '₽',
              sub: 'рабочий капитал',
            },
          ];

      const statsData = showInPositions
        ? rawStatsData
        : rawStatsData.filter((s) => s.id !== 'in_positions');

      const cardCount = statsData.length;
      const statCardGap = 16;
      const statCardW = (width - padX * 2 - (cardCount - 1) * statCardGap) / cardCount;

      statsData.forEach((stat, i) => {
        const cardX = padX + i * (statCardW + statCardGap);

        // Card background with rich surface contrast
        ctx.fillStyle = isLight ? '#FFFFFF' : 'rgba(255, 255, 255, 0.05)';
        ctx.strokeStyle = isLight ? 'rgba(0, 0, 0, 0.08)' : 'rgba(255, 255, 255, 0.1)';
        ctx.lineWidth = 1.5;
        roundRect(ctx, cardX, statsY, statCardW, statCardH, 20);
        ctx.fill();
        ctx.stroke();

        // Label
        ctx.font = '700 13px system-ui, sans-serif';
        ctx.fillStyle = isLight ? '#64748B' : '#94A3B8';
        ctx.fillText(stat.label, cardX + 24, statsY + 38);

        // Value
        ctx.font = '900 32px "JetBrains Mono", monospace, system-ui';
        ctx.fillStyle = isLight ? '#0F172A' : '#FFFFFF';
        ctx.fillText(stat.val, cardX + 24, statsY + 84);

        const vW = ctx.measureText(stat.val).width;
        ctx.font = '600 15px system-ui, sans-serif';
        ctx.fillStyle = isLight ? '#64748B' : '#94A3B8';
        ctx.fillText(stat.unit, cardX + 24 + vW + 8, statsY + 84);

        // Subtitle
        ctx.font = '500 13px system-ui, sans-serif';
        ctx.fillStyle = isLight ? '#94A3B8' : '#64748B';
        ctx.fillText(stat.sub, cardX + 24, statsY + 116);
      });

      // Tickers Section
      const tickerY = 770;
      if (showTickers && uniqueTickers.length > 0) {
        ctx.font = '700 14px system-ui, sans-serif';
        ctx.fillStyle = isLight ? '#64748B' : '#94A3B8';
        ctx.fillText(isSingleBot ? 'ИНСТРУМЕНТ НА MOEX:' : 'ИНСТРУМЕНТЫ В ПОРТФЕЛЕ:', padX, tickerY);

        let curX = padX + 235;
        uniqueTickers.forEach((t) => {
          ctx.font = '800 14px "JetBrains Mono", monospace';
          const tWidth = ctx.measureText(t).width + 26;

          ctx.fillStyle = isLight ? '#E2E8F0' : 'rgba(255, 255, 255, 0.09)';
          ctx.strokeStyle = isLight ? 'rgba(0,0,0,0.06)' : 'rgba(255,255,255,0.12)';
          ctx.lineWidth = 1;
          roundRect(ctx, curX, tickerY - 20, tWidth, 30, 8);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = isLight ? '#1E293B' : '#F1F5F9';
          ctx.fillText(t, curX + 13, tickerY + 1);
          curX += tWidth + 12;
        });
      }

      // Separator Line
      ctx.strokeStyle = isLight ? 'rgba(0, 0, 0, 0.08)' : 'rgba(255, 255, 255, 0.1)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padX, 955);
      ctx.lineTo(width - padX, 955);
      ctx.stroke();

      // Footer
      const footerY = 1005;
      ctx.font = '500 14px system-ui, sans-serif';
      ctx.fillStyle = isLight ? '#64748B' : '#94A3B8';
      ctx.fillText(currentDateStr, padX, footerY);

      // Right: URL
      ctx.font = '900 16px system-ui, sans-serif';
      ctx.fillStyle = '#10B981';
      const siteText = 'botik.online';
      const siteW = ctx.measureText(siteText).width;
      ctx.fillText(siteText, width - padX - siteW, footerY);

    } else {
      // ------------------------------------------
      // 16:9 WIDE FORMAT (1200x675) - STREAMLINED
      // ------------------------------------------
      const pnlLabelY = 180;
      ctx.font = '700 14px system-ui, sans-serif';
      ctx.fillStyle = isLight ? '#64748B' : '#94A3B8';
      ctx.fillText(isSingleBot ? `ПРОФИТ РОБОТА (${botTicker}):` : 'ОБЩИЙ ПРОФИТ (P&L):', padX, pnlLabelY);

      // Main Amount
      const pnlValueY = 255;
      ctx.font = '900 64px "JetBrains Mono", monospace, system-ui';
      const pnlGrad = ctx.createLinearGradient(padX, pnlValueY - 55, padX, pnlValueY);
      if (isProfit) {
        pnlGrad.addColorStop(0, isLight ? '#059669' : '#34D399');
        pnlGrad.addColorStop(1, isLight ? '#10B981' : '#10B981');
      } else {
        pnlGrad.addColorStop(0, isLight ? '#E11D48' : '#FB7185');
        pnlGrad.addColorStop(1, isLight ? '#BE123C' : '#F43F5E');
      }
      ctx.fillStyle = pnlGrad;
      ctx.fillText(formattedPnl, padX, pnlValueY);

      // Trend Chart adjacent to P&L
      const chartX = width - padX - 440;
      const chartY = 150;
      const chartW = 440;
      const chartH = 120;

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(chartX, chartY + chartH * 0.85);
      ctx.bezierCurveTo(
        chartX + chartW * 0.3, chartY + chartH * 0.9,
        chartX + chartW * 0.45, chartY + chartH * 0.4,
        chartX + chartW * 0.7, chartY + chartH * 0.5
      );
      ctx.bezierCurveTo(
        chartX + chartW * 0.85, chartY + chartH * 0.55,
        chartX + chartW * 0.92, chartY + chartH * 0.15,
        chartX + chartW, chartY + chartH * 0.08
      );

      const chartFill = ctx.createLinearGradient(chartX, chartY, chartX, chartY + chartH);
      chartFill.addColorStop(0, isProfit ? 'rgba(16, 185, 129, 0.28)' : 'rgba(244, 63, 94, 0.28)');
      chartFill.addColorStop(1, 'rgba(0, 0, 0, 0)');

      ctx.lineTo(chartX + chartW, chartY + chartH);
      ctx.lineTo(chartX, chartY + chartH);
      ctx.closePath();
      ctx.fillStyle = chartFill;
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(chartX, chartY + chartH * 0.85);
      ctx.bezierCurveTo(
        chartX + chartW * 0.3, chartY + chartH * 0.9,
        chartX + chartW * 0.45, chartY + chartH * 0.4,
        chartX + chartW * 0.7, chartY + chartH * 0.5
      );
      ctx.bezierCurveTo(
        chartX + chartW * 0.85, chartY + chartH * 0.55,
        chartX + chartW * 0.92, chartY + chartH * 0.15,
        chartX + chartW, chartY + chartH * 0.08
      );
      ctx.strokeStyle = isProfit ? '#10B981' : '#F43F5E';
      ctx.lineWidth = 3.5;
      ctx.stroke();

      ctx.fillStyle = isProfit ? '#34D399' : '#FB7185';
      ctx.beginPath();
      ctx.arc(chartX + chartW, chartY + chartH * 0.08, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // Stat Cards
      const statsY = 325;
      const statCardH = 110;

      const rawStatsDataWide = isSingleBot
        ? [
            {
              id: 'cycles',
              label: isTrendBot ? 'ИСПОЛНЕНО СДЕЛОК' : 'ТЕЙК-ПРОФИТОВ',
              val: `${effectiveCycles} сделок`,
              sub: isFutures ? 'FORTS (Long/Short)' : isMultik ? 'по тренду (Long/Short)' : 'завершенных циклов',
            },
            {
              id: 'strategy',
              label: 'СТРАТЕГИЯ',
              val: isTrendBot ? `${strategyUpperLabel} (${targetConfig?.timeframe || 'M5'})` : `ANTIGEIL (-${targetConfig?.P || 0}%)`,
              sub: isFutures ? `FORTS ${targetConfig?.classCode || 'SPBFUT'}` : isMultik ? 'мульти-индикаторный' : 'сетка мартингейла',
            },
            {
              id: 'in_positions',
              label: 'В ПОЗИЦИИ',
              val: `${effectiveInvested.toLocaleString('ru-RU')} ₽`,
              sub: !isTrendBot && targetConfig?.E ? `из ${targetConfig.E.toLocaleString('ru-RU')} ₽` : 'рабочий капитал',
            },
          ]
        : [
            {
              id: 'cycles',
              label: 'ТЕЙК-ПРОФИТОВ',
              val: `${effectiveCycles} тейков`,
              sub: 'завершенных циклов',
            },
            {
              id: 'strategy',
              label: 'АКТИВНЫХ РОБОТОВ',
              val: `${effectiveActiveBots} из ${effectiveConfigs.length}`,
              sub: 'работают на бирже',
            },
            {
              id: 'in_positions',
              label: 'В ПОЗИЦИЯХ СЕЙЧАС',
              val: `${effectiveInvested.toLocaleString('ru-RU')} ₽`,
              sub: 'рабочий капитал',
            },
          ];

      const statsData = showInPositions
        ? rawStatsDataWide
        : rawStatsDataWide.filter((s) => s.id !== 'in_positions');

      const cardCountWide = statsData.length;
      const statCardGapWide = 16;
      const statCardW = (width - padX * 2 - (cardCountWide - 1) * statCardGapWide) / cardCountWide;

      statsData.forEach((stat, i) => {
        const cardX = padX + i * (statCardW + statCardGapWide);
        ctx.fillStyle = isLight ? '#FFFFFF' : 'rgba(255, 255, 255, 0.05)';
        ctx.strokeStyle = isLight ? 'rgba(0, 0, 0, 0.08)' : 'rgba(255, 255, 255, 0.1)';
        ctx.lineWidth = 1.5;
        roundRect(ctx, cardX, statsY, statCardW, statCardH, 16);
        ctx.fill();
        ctx.stroke();

        ctx.font = '700 12px system-ui, sans-serif';
        ctx.fillStyle = isLight ? '#64748B' : '#94A3B8';
        ctx.fillText(stat.label, cardX + 20, statsY + 34);

        ctx.font = '800 24px "JetBrains Mono", monospace, system-ui';
        ctx.fillStyle = isLight ? '#0F172A' : '#FFFFFF';
        ctx.fillText(stat.val, cardX + 20, statsY + 68);

        ctx.font = '500 12px system-ui, sans-serif';
        ctx.fillStyle = isLight ? '#94A3B8' : '#64748B';
        ctx.fillText(stat.sub, cardX + 20, statsY + 92);
      });

      // Tickers Section
      if (showTickers && uniqueTickers.length > 0) {
        const tickerY = 475;
        ctx.font = '600 13px system-ui, sans-serif';
        ctx.fillStyle = isLight ? '#64748B' : '#94A3B8';
        ctx.fillText(isSingleBot ? 'ИНСТРУМЕНТ НА MOEX:' : 'ИНСТРУМЕНТЫ В ПОРТФЕЛЕ:', padX, tickerY);

        let curX = padX + 225;
        uniqueTickers.forEach((t) => {
          ctx.font = '800 13px "JetBrains Mono", monospace';
          const tWidth = ctx.measureText(t).width + 24;

          ctx.fillStyle = isLight ? '#E2E8F0' : 'rgba(255, 255, 255, 0.08)';
          ctx.strokeStyle = isLight ? 'rgba(0,0,0,0.06)' : 'rgba(255,255,255,0.1)';
          ctx.lineWidth = 1;
          roundRect(ctx, curX, tickerY - 18, tWidth, 26, 8);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = isLight ? '#1E293B' : '#E2E8F0';
          ctx.fillText(t, curX + 12, tickerY);
          curX += tWidth + 10;
        });
      }

      // Separator Line
      ctx.strokeStyle = isLight ? 'rgba(0, 0, 0, 0.08)' : 'rgba(255, 255, 255, 0.1)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padX, 550);
      ctx.lineTo(width - padX, 550);
      ctx.stroke();

      // Footer
      const footerY = 605;
      ctx.font = '500 13px system-ui, sans-serif';
      ctx.fillStyle = isLight ? '#64748B' : '#94A3B8';
      ctx.fillText(currentDateStr, padX, footerY);

      ctx.font = '800 14px system-ui, sans-serif';
      ctx.fillStyle = '#10B981';
    }

    return canvas;
  };

  const filePrefix = isSingleBot 
    ? `botik-${botTicker.toLowerCase().replace(/[^a-z0-9_-]/gi, '')}-pnl` 
    : 'botik-pnl';

  // Download high-resolution PNG directly from visual card preview (1-to-1 match)
  const handleDownload = async () => {
    setIsGenerating(true);
    try {
      if (cardPreviewRef.current) {
        const dataUrl = await toPng(cardPreviewRef.current, {
          cacheBust: true,
          pixelRatio: 2.5,
        });
        const link = document.createElement('a');
        link.download = `${filePrefix}-${new Date().toISOString().split('T')[0]}.png`;
        link.href = dataUrl;
        link.click();
        return;
      }
    } catch (err) {
      console.warn('html-to-image direct capture failed, fallback to canvas:', err);
      const canvas = drawCanvas();
      if (canvas) {
        const link = document.createElement('a');
        link.download = `${filePrefix}-${new Date().toISOString().split('T')[0]}.png`;
        link.href = canvas.toDataURL('image/png');
        link.click();
      }
    } finally {
      setIsGenerating(false);
    }
  };

  // Copy PNG image directly from visual card preview to clipboard
  const handleCopyImage = async () => {
    setIsGenerating(true);
    try {
      if (cardPreviewRef.current) {
        const blob = await toBlob(cardPreviewRef.current, {
          cacheBust: true,
          pixelRatio: 2.5,
        });
        if (blob) {
          await navigator.clipboard.write([
            new ClipboardItem({ 'image/png': blob })
          ]);
          setCopiedImage(true);
          setTimeout(() => setCopiedImage(false), 2500);
          return;
        }
      }
    } catch (err) {
      console.warn('Direct image copy failed, trying fallback:', err);
      const canvas = drawCanvas();
      if (canvas) {
        canvas.toBlob(async (blob) => {
          if (blob) {
            try {
              await navigator.clipboard.write([
                new ClipboardItem({ 'image/png': blob })
              ]);
              setCopiedImage(true);
              setTimeout(() => setCopiedImage(false), 2500);
            } catch {
              handleDownload();
            }
          }
        }, 'image/png');
      }
    } finally {
      setIsGenerating(false);
    }
  };

  // Copy formatted text
  const handleCopyText = () => {
    const stratDesc = isFutures
      ? `Futures FORTS (${targetConfig?.timeframe || 'M5'})`
      : isMultik
      ? `Multik Trend (${targetConfig?.timeframe || 'M5'})`
      : `Antigeil Grid (Тейк +${targetConfig?.Z || 0}%)`;
    const text = isSingleBot
      ? `🚀 Мой робот «${botName}» (${botTicker}) на BOTIK показал результат: ${formattedPnl}!\n⚙️ Стратегия: ${stratDesc}\n🎯 Закрыто: ${effectiveCycles} ${isTrendBot ? 'сделок' : 'тейков'}\n📈 Торговля на Московской бирже (MOEX)\n👉 https://botik.online`
      : `🚀 Мой результат на BOTIK: ${formattedPnl}!\n🤖 Роботов в работе: ${effectiveActiveBots} из ${effectiveConfigs.length}\n🎯 Закрыто тейков: ${effectiveCycles}\n📈 Автоматическая торговля на Мосбирже (MOEX)\n👉 https://botik.online`;
    navigator.clipboard.writeText(text);
    setCopiedText(true);
    setTimeout(() => setCopiedText(false), 2500);
  };

  // Share via Web Share API or Telegram
  const handleNativeShare = async () => {
    const text = isSingleBot
      ? `🚀 Результат робота «${botName}» (${botTicker}) на BOTIK: ${formattedPnl}!\n🎯 Закрыто: ${effectiveCycles} ${isTrendBot ? 'сделок' : 'тейков'}\n#алготрейдинг #moex #botik #${botTicker}`
      : `🚀 Мой P&L на BOTIK: ${formattedPnl}!\n🎯 Закрыто тейков: ${effectiveCycles}\n🤖 Активных роботов: ${effectiveActiveBots}\n#алготрейдинг #moex #botik`;
    const shareUrl = window.location.origin;

    if (cardPreviewRef.current && navigator.canShare) {
      try {
        const blob = await toBlob(cardPreviewRef.current, {
          cacheBust: true,
          pixelRatio: 2.5,
        });
        if (blob) {
          const file = new File([blob], `${filePrefix}-${Date.now()}.png`, { type: 'image/png' });
          if (navigator.canShare({ files: [file] })) {
            await navigator.share({
              title: isSingleBot ? `Профит робота ${botTicker}` : 'Мой профит на BOTIK',
              text,
              files: [file],
            });
            return;
          }
        }
      } catch (err) {
        console.warn('Native share error, falling back:', err);
      }
    }

    if (navigator.share) {
      try {
        await navigator.share({
          title: isSingleBot ? `Профит робота ${botTicker}` : 'Мой профит на BOTIK',
          text,
          url: shareUrl,
        });
      } catch {
        // cancelled
      }
    } else {
      handleTelegramShare();
    }
  };

  const handleTelegramShare = () => {
    const text = encodeURIComponent(
      isSingleBot
        ? `🚀 Мой робот «${botName}» (${botTicker}) заработал ${formattedPnl} на платформе BOTIK!\n🎯 Закрыто: ${effectiveCycles} ${isTrendBot ? 'сделок' : 'тейк-профитов'}.\n⚙️ Алгоритм: ${isFutures ? 'Futures FORTS' : isMultik ? 'Multik Trend' : 'Antigeil Grid'} на MOEX.`
        : `🚀 Мой результат на платформе BOTIK: ${formattedPnl}!\n🎯 Закрыто ${effectiveCycles} тейков.\n🤖 Работает ${effectiveActiveBots} алго-роботов на MOEX.`
    );
    const url = encodeURIComponent(window.location.origin);
    window.open(`https://t.me/share/url?url=${url}&text=${text}`, '_blank');
  };

  return (
    <div
      id="share-pnl-modal-backdrop"
      className="fixed inset-0 z-50 bg-black/80 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5 overflow-y-auto animate-fadeIn"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        id="share-pnl-modal-container"
        className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 w-full max-w-2xl rounded-3xl shadow-2xl overflow-hidden text-gray-900 dark:text-white transition-all my-auto max-h-[95vh] flex flex-col"
      >
        {/* MODAL HEADER */}
        <div className="px-5 sm:px-7 py-4 flex items-center justify-between border-b border-gray-100 dark:border-slate-800/80 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-50 dark:bg-emerald-950/80 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
              <Share2 className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base sm:text-lg font-bold text-gray-900 dark:text-white leading-tight">
                {isSingleBot ? `Поделиться результатом робота ${botTicker}` : 'Поделиться результатом P&L'}
              </h3>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                {isSingleBot 
                  ? `Создайте фирменный баннер доходности для алгоритма «${botName}»`
                  : 'Создайте фирменный баннер доходности для Telegram, соцсетей или сохранения'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl text-gray-400 hover:text-gray-600 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* MODAL BODY */}
        <div className="p-4 sm:p-6 overflow-y-auto space-y-4 sm:space-y-5">
          {/* TOGGLE SETTINGS BUTTON ROW */}
          <div className="flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => setIsSettingsOpen(!isSettingsOpen)}
              className={`px-3 py-1.5 rounded-xl text-xs font-semibold flex items-center gap-2 transition-all cursor-pointer border ${
                isSettingsOpen
                  ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800 shadow-2xs'
                  : 'bg-gray-100 hover:bg-gray-200 dark:bg-slate-800/80 dark:hover:bg-slate-700/80 text-gray-700 dark:text-slate-300 border-gray-200 dark:border-slate-700/60'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>{isSettingsOpen ? 'Скрыть параметры' : 'Настроить баннер'}</span>
              <ChevronDown className={`w-3.5 h-3.5 transition-transform duration-200 ${isSettingsOpen ? 'rotate-180' : ''}`} />
            </button>

            {!isSettingsOpen && (
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-gray-500 dark:text-slate-400">
                <span>Тема: <strong className="text-gray-700 dark:text-slate-300">{selectedTheme === 'cyber' ? 'Неон' : selectedTheme === 'sapphire' ? 'Сапфир' : selectedTheme === 'obsidian' ? 'Карбон' : 'Светлый'}</strong></span>
                <span>·</span>
                <span>Формат: <strong className="text-gray-700 dark:text-slate-300">{aspectRatio === '1:1' ? '1:1 Квадрат' : '16:9 Широкий'}</strong></span>
                <span>·</span>
                <span>P&L: <strong className="text-emerald-600 dark:text-emerald-400 font-bold">{pnlUnit === 'percent' ? '%' : '₽'}</strong></span>
                {!showInPositions && (
                  <>
                    <span>·</span>
                    <span className="text-amber-600 dark:text-amber-400 font-medium">«В позициях» скрыто</span>
                  </>
                )}
              </div>
            )}
          </div>

          {/* COLLAPSIBLE CONTROLS BAR: THEME, FORMAT, P&L UNIT & DISPLAY OPTIONS */}
          {isSettingsOpen && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-gray-50 dark:bg-slate-950/60 p-3.5 rounded-2xl border border-gray-100 dark:border-slate-800 animate-fadeIn">
            {/* Theme Picker */}
            <div>
              <label className="text-[11px] font-semibold text-gray-500 dark:text-slate-400 block mb-1.5 flex items-center gap-1.5">
                <Palette className="w-3.5 h-3.5" />
                <span>Стиль баннера</span>
              </label>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setSelectedTheme('cyber')}
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-medium border text-left transition-all ${
                    selectedTheme === 'cyber'
                      ? 'bg-emerald-950/40 border-emerald-500/80 text-emerald-300 font-bold'
                      : 'bg-white dark:bg-slate-900 border-gray-200 dark:border-slate-800 text-gray-600 dark:text-slate-400 hover:border-gray-300'
                  }`}
                >
                  🟢 Неон
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedTheme('sapphire')}
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-medium border text-left transition-all ${
                    selectedTheme === 'sapphire'
                      ? 'bg-indigo-950/40 border-indigo-500/80 text-indigo-300 font-bold'
                      : 'bg-white dark:bg-slate-900 border-gray-200 dark:border-slate-800 text-gray-600 dark:text-slate-400 hover:border-gray-300'
                  }`}
                >
                  🔵 Сапфир
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedTheme('obsidian')}
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-medium border text-left transition-all ${
                    selectedTheme === 'obsidian'
                      ? 'bg-zinc-800 border-zinc-500 text-zinc-100 font-bold shadow-xs'
                      : 'bg-white dark:bg-slate-900 border-gray-200 dark:border-slate-800 text-gray-600 dark:text-slate-400 hover:border-gray-300'
                  }`}
                >
                  ⚫ Карбон
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedTheme('light')}
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-medium border text-left transition-all ${
                    selectedTheme === 'light'
                      ? 'bg-emerald-50 border-emerald-500/80 text-emerald-700 font-bold'
                      : 'bg-white dark:bg-slate-900 border-gray-200 dark:border-slate-800 text-gray-600 dark:text-slate-400 hover:border-gray-300'
                  }`}
                >
                  ⚪ Светлый
                </button>
              </div>
            </div>

            {/* Aspect Ratio Picker */}
            <div>
              <label className="text-[11px] font-semibold text-gray-500 dark:text-slate-400 block mb-1.5 flex items-center gap-1.5">
                <Sliders className="w-3.5 h-3.5" />
                <span>Формат</span>
              </label>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setAspectRatio('1:1')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-all text-center ${
                    aspectRatio === '1:1'
                      ? 'bg-emerald-600 text-white border-emerald-600 font-bold shadow-xs'
                      : 'bg-white dark:bg-slate-900 border-gray-200 dark:border-slate-800 text-gray-600 dark:text-slate-400 hover:border-gray-300'
                  }`}
                >
                  1:1 Квадрат
                </button>
                <button
                  type="button"
                  onClick={() => setAspectRatio('16:9')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-all text-center ${
                    aspectRatio === '16:9'
                      ? 'bg-emerald-600 text-white border-emerald-600 font-bold shadow-xs'
                      : 'bg-white dark:bg-slate-900 border-gray-200 dark:border-slate-800 text-gray-600 dark:text-slate-400 hover:border-gray-300'
                  }`}
                >
                  16:9 Широкий
                </button>
              </div>
            </div>

            {/* P&L Unit Selector */}
            <div>
              <label className="text-[11px] font-semibold text-gray-500 dark:text-slate-400 block mb-1.5 flex items-center gap-1.5">
                <Percent className="w-3.5 h-3.5" />
                <span>Отображение P&L</span>
              </label>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setPnlUnit('rub')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-all text-center ${
                    pnlUnit === 'rub'
                      ? 'bg-emerald-600 text-white border-emerald-600 font-bold shadow-xs'
                      : 'bg-white dark:bg-slate-900 border-gray-200 dark:border-slate-800 text-gray-600 dark:text-slate-400 hover:border-gray-300'
                  }`}
                >
                  ₽ В деньгах
                </button>
                <button
                  type="button"
                  onClick={() => setPnlUnit('percent')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-all text-center ${
                    pnlUnit === 'percent'
                      ? 'bg-emerald-600 text-white border-emerald-600 font-bold shadow-xs'
                      : 'bg-white dark:bg-slate-900 border-gray-200 dark:border-slate-800 text-gray-600 dark:text-slate-400 hover:border-gray-300'
                  }`}
                >
                  % В процентах
                </button>
              </div>
            </div>

            {/* Custom Trader Name */}
            <div>
              <label className="text-[11px] font-semibold text-gray-500 dark:text-slate-400 block mb-1.5 flex items-center gap-1.5">
                <UserIcon className="w-3.5 h-3.5" />
                <span>Никнейм трейдера</span>
              </label>
              <input
                type="text"
                value={traderName}
                onChange={(e) => setTraderName(e.target.value)}
                placeholder="Например: Nastya"
                maxLength={25}
                className="w-full px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 text-xs text-gray-900 dark:text-white focus:outline-none focus:border-emerald-500"
              />
            </div>

            {/* Display Toggles */}
            <div className="col-span-1 sm:col-span-2 pt-1 border-t border-gray-200/60 dark:border-slate-800/80">
              <label className="text-[11px] font-semibold text-gray-500 dark:text-slate-400 block mb-1.5 flex items-center gap-1.5">
                <Layers className="w-3.5 h-3.5" />
                <span>Опции показа элементов</span>
              </label>
              <div className="flex flex-wrap items-center gap-4 pt-0.5">
                <label className="flex items-center gap-2 cursor-pointer text-xs text-gray-700 dark:text-slate-300 select-none">
                  <input
                    type="checkbox"
                    checked={showInPositions}
                    onChange={(e) => setShowInPositions(e.target.checked)}
                    className="w-4 h-4 rounded text-emerald-600 focus:ring-emerald-500 border-gray-300 cursor-pointer"
                  />
                  <span>Окно «В позициях»</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer text-xs text-gray-700 dark:text-slate-300 select-none">
                  <input
                    type="checkbox"
                    checked={showTickers}
                    onChange={(e) => setShowTickers(e.target.checked)}
                    className="w-4 h-4 rounded text-emerald-600 focus:ring-emerald-500 border-gray-300 cursor-pointer"
                  />
                  <span>Тикеры MOEX</span>
                </label>
              </div>
            </div>
          </div>
          )}

          {/* BANNER PREVIEW CONTAINER */}
          <div className="flex justify-center items-center py-2">
            <div
              ref={cardPreviewRef}
              className={`w-full transition-all duration-300 overflow-hidden rounded-3xl relative shadow-2xl border ${
                aspectRatio === '16:9' ? 'aspect-[16/9] max-w-[590px]' : 'aspect-square max-w-lg'
              } ${
                selectedTheme === 'cyber'
                  ? 'bg-gradient-to-br from-[#060D17] via-[#0A1526] to-[#051A1E] text-white border-emerald-500/30'
                  : selectedTheme === 'sapphire'
                  ? 'bg-gradient-to-br from-[#090D1A] via-[#101B36] to-[#1A173A] text-white border-indigo-500/30'
                  : selectedTheme === 'obsidian'
                  ? 'bg-gradient-to-br from-[#09090B] via-[#121215] to-[#18181C] text-white border-zinc-700/60'
                  : 'bg-gradient-to-br from-[#F8FAFC] via-[#F1F5F9] to-[#E2E8F0] text-gray-900 border-emerald-600/30'
              } ${aspectRatio === '16:9' ? 'p-4 sm:p-5' : 'p-6 sm:p-8'} flex flex-col justify-between`}
            >
              {/* Luminous Ambient Glow Orbs */}
              <div 
                className={`absolute -top-16 -right-16 w-64 h-64 rounded-full blur-3xl pointer-events-none opacity-45 ${
                  selectedTheme === 'cyber' ? 'bg-emerald-500' : selectedTheme === 'sapphire' ? 'bg-indigo-500' : selectedTheme === 'obsidian' ? 'bg-zinc-400' : 'bg-emerald-300'
                }`} 
              />
              <div 
                className={`absolute -bottom-16 -left-16 w-64 h-64 rounded-full blur-3xl pointer-events-none opacity-35 ${
                  selectedTheme === 'cyber' ? 'bg-cyan-500' : selectedTheme === 'sapphire' ? 'bg-purple-500' : selectedTheme === 'obsidian' ? 'bg-zinc-600' : 'bg-teal-300'
                }`} 
              />

              {/* CARD TOP BAR */}
              <div className="relative z-10 flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className={`${aspectRatio === '16:9' ? 'w-8 h-8 sm:w-9 sm:h-9 text-sm' : 'w-10 h-10 text-base'} rounded-xl bg-gradient-to-tr from-cyan-500 to-blue-600 text-white font-bold flex items-center justify-center shadow-xs ring-1 ring-emerald-500/40 shrink-0 overflow-hidden`}>
                    {currentUser?.avatar ? (
                      <img 
                        src={currentUser.avatar} 
                        alt={traderName || 'Трейдер'} 
                        crossOrigin="anonymous"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <span className="font-extrabold text-sm">
                        {(traderName || currentUser?.name || currentUser?.email || 'B').charAt(0).toUpperCase()}
                      </span>
                    )}
                  </div>
                  <div>
                    <img
                      src="/assets/aistudio/botik_white_28c929b8.png"
                      alt="BOTIK"
                      className={`${
                        aspectRatio === '16:9' ? 'h-4 sm:h-[18px]' : 'h-5 sm:h-6'
                      } w-auto object-contain select-none block ${
                        selectedTheme === 'light'
                          ? 'filter brightness-0'
                          : 'drop-shadow-[0_0_12px_rgba(99,102,241,0.35)] brightness-105'
                      }`}
                      crossOrigin="anonymous"
                      draggable={false}
                    />
                    <span className="text-[11px] font-semibold text-emerald-400 dark:text-emerald-400 block mt-1 tracking-normal">
                      {displayTraderLabel}
                    </span>
                  </div>
                </div>

                <div className={`px-2.5 py-0.5 sm:px-3 sm:py-1 rounded-full text-[10px] font-bold tracking-wider uppercase border flex items-center gap-1.5 ${
                  isProfit
                    ? selectedTheme === 'light'
                      ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                      : 'bg-emerald-950/60 text-emerald-400 border-emerald-500/40'
                    : selectedTheme === 'light'
                      ? 'bg-rose-100 text-rose-800 border-rose-300'
                      : 'bg-rose-950/60 text-rose-400 border-rose-500/40'
                }`}>
                  <Sparkles className="w-3 h-3" />
                  <span>
                    {isSingleBot 
                      ? (isProfit ? `VERIFIED • ${botTicker}` : `${botTicker} • ${strategyUpperLabel}`) 
                      : (isProfit ? 'PROFIT VERIFIED' : 'ALGO REPORT')}
                  </span>
                </div>
              </div>

              {/* CARD CENTER: BIG P&L & VISUAL WAVE */}
              <div className={`relative z-10 ${aspectRatio === '16:9' ? 'my-auto py-1 space-y-1.5' : 'my-auto py-2 space-y-3'}`}>
                <div>
                  <span className="text-[10px] sm:text-xs font-semibold tracking-wider uppercase opacity-70 block mb-0.5">
                    {isSingleBot ? `Профит робота (${botTicker}):` : 'Общий профит (P&L):'}
                  </span>
                  <div className="flex items-baseline justify-between gap-3">
                    <div className={`${aspectRatio === '16:9' ? 'text-2xl sm:text-4xl' : 'text-3xl sm:text-5xl'} font-black font-mono tracking-tight ${
                      isProfit 
                        ? selectedTheme === 'light' ? 'text-emerald-600' : 'text-emerald-400 drop-shadow-[0_2px_14px_rgba(16,185,129,0.35)]' 
                        : selectedTheme === 'light' ? 'text-rose-600' : 'text-rose-400 drop-shadow-[0_2px_14px_rgba(244,63,94,0.35)]'
                    }`}>
                      {formattedPnl}
                    </div>

                    <div className="flex items-center gap-1 text-emerald-400 font-mono text-xs sm:text-sm font-bold shrink-0">
                      <TrendingUp className="w-4 h-4 sm:w-5 sm:h-5" />
                      <span>+{effectiveCycles} {isTrendBot ? 'сделок' : 'тейков'}</span>
                    </div>
                  </div>
                </div>

                {/* SVG Illuminated Trend Wave */}
                <div className={`w-full ${aspectRatio === '16:9' ? 'h-8 sm:h-10' : 'h-12 sm:h-16'} relative overflow-hidden rounded-xl`}>
                  <svg className="w-full h-full" viewBox="0 0 400 60" preserveAspectRatio="none">
                    <defs>
                      <linearGradient id="preview-chart-grad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#10B981" stopOpacity="0.35" />
                        <stop offset="100%" stopColor="#10B981" stopOpacity="0.0" />
                      </linearGradient>
                    </defs>
                    <path
                      d="M 0 50 Q 80 55, 160 30 T 320 25 T 400 8 L 400 60 L 0 60 Z"
                      fill="url(#preview-chart-grad)"
                    />
                    <path
                      d="M 0 50 Q 80 55, 160 30 T 320 25 T 400 8"
                      fill="none"
                      stroke="#10B981"
                      strokeWidth="2.5"
                    />
                    <circle cx="400" cy="8" r="4" fill="#34D399" />
                  </svg>
                </div>

                {/* Grid metrics */}
                <div className={`grid ${showInPositions ? 'grid-cols-3' : 'grid-cols-2'} gap-2 sm:gap-3`}>
                  <div className={`${aspectRatio === '16:9' ? 'p-1.5 sm:p-2 rounded-xl' : 'p-2.5 sm:p-3 rounded-2xl'} border backdrop-blur-xs ${
                    selectedTheme === 'light' ? 'bg-white/80 border-gray-200' : 'bg-white/5 border-white/10'
                  }`}>
                    <span className="text-[9px] sm:text-[10px] block opacity-60 uppercase font-semibold">
                      {isTrendBot ? 'Сделок' : 'Тейков'}
                    </span>
                    <span className={`${aspectRatio === '16:9' ? 'text-xs sm:text-sm' : 'text-xs sm:text-base'} font-bold font-mono`}>
                      {effectiveCycles}
                    </span>
                  </div>
                  <div className={`${aspectRatio === '16:9' ? 'p-1.5 sm:p-2 rounded-xl' : 'p-2.5 sm:p-3 rounded-2xl'} border backdrop-blur-xs ${
                    selectedTheme === 'light' ? 'bg-white/80 border-gray-200' : 'bg-white/5 border-white/10'
                  }`}>
                    <span className="text-[9px] sm:text-[10px] block opacity-60 uppercase font-semibold">
                      {isSingleBot ? 'Стратегия' : 'Роботов'}
                    </span>
                    <span className={`${aspectRatio === '16:9' ? 'text-xs sm:text-sm' : 'text-xs sm:text-base'} font-bold font-mono truncate block`}>
                      {isSingleBot ? strategyUpperLabel : `${effectiveActiveBots} из ${effectiveConfigs.length}`}
                    </span>
                  </div>
                  {showInPositions && (
                    <div className={`${aspectRatio === '16:9' ? 'p-1.5 sm:p-2 rounded-xl' : 'p-2.5 sm:p-3 rounded-2xl'} border backdrop-blur-xs ${
                      selectedTheme === 'light' ? 'bg-white/80 border-gray-200' : 'bg-white/5 border-white/10'
                    }`}>
                      <span className="text-[9px] sm:text-[10px] block opacity-60 uppercase font-semibold">В позициях</span>
                      <span className={`${aspectRatio === '16:9' ? 'text-xs sm:text-sm' : 'text-xs sm:text-base'} font-bold font-mono`}>
                        {effectiveInvested.toLocaleString('ru-RU')} ₽
                      </span>
                    </div>
                  )}
                </div>

                {/* Tickers */}
                {showTickers && uniqueTickers.length > 0 && (
                  <div className={`flex flex-wrap items-center gap-1.5 ${aspectRatio === '16:9' ? 'pt-0.5' : 'pt-1'}`}>
                    <span className="text-[10px] opacity-60 mr-1 font-medium">
                      {isSingleBot ? 'Инструмент:' : 'Пары:'}
                    </span>
                    {uniqueTickers.map((t) => (
                      <span
                        key={t}
                        className={`text-[9px] sm:text-[10px] font-mono font-bold px-2 py-0.5 rounded-md ${
                          selectedTheme === 'light' ? 'bg-gray-200/80 text-gray-800' : 'bg-white/10 text-white/90 border border-white/10'
                        }`}
                      >
                        {t}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* CARD FOOTER */}
              <div className={`relative z-10 flex items-center justify-between ${aspectRatio === '16:9' ? 'pt-2' : 'pt-3'} border-t border-current/10 text-xs`}>
                <div className="flex items-center gap-2 opacity-80">
                  <span className="opacity-80 text-[11px]">{currentDateStr}</span>
                </div>
                <div className="font-extrabold tracking-wider text-emerald-500 opacity-95 text-[11px]">
                  botik.online
                </div>
              </div>
            </div>
          </div>

          {/* Hidden Canvas used for high-res generation */}
          <canvas ref={canvasRef} className="hidden" />

          {/* ACTION BUTTONS */}
          <div className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 pt-2 border-t border-gray-100 dark:border-slate-800/80">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleCopyText}
                title="Скопировать текст отчёта в буфер"
                className="px-3 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-300 text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer shrink-0"
              >
                {copiedText ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedText ? 'Скопирован' : 'Текст'}</span>
              </button>

              <button
                type="button"
                onClick={handleCopyImage}
                disabled={isGenerating}
                title="Скопировать изображение в буфер"
                className="px-3 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-300 text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
              >
                {copiedImage ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedImage ? 'В буфере!' : 'Картинка'}</span>
              </button>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleTelegramShare}
                className="px-3.5 py-2 rounded-xl bg-[#229ED9]/15 hover:bg-[#229ED9]/25 text-[#229ED9] border border-[#229ED9]/30 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer shrink-0"
              >
                <Send className="w-3.5 h-3.5" />
                <span>В Telegram</span>
              </button>

              {typeof navigator !== 'undefined' && 'share' in navigator && (
                <button
                  type="button"
                  onClick={handleNativeShare}
                  className="px-3.5 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-800 dark:text-slate-200 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer shrink-0"
                >
                  <Share2 className="w-3.5 h-3.5" />
                  <span>Поделиться</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleDownload}
                disabled={isGenerating}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5 shadow-xs transition-colors cursor-pointer disabled:opacity-50 shrink-0"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Скачать PNG</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
