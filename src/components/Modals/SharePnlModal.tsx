import React, { useState, useRef, useEffect } from 'react';
import { 
  X, 
  Download, 
  Copy, 
  Check, 
  Send, 
  Share2, 
  TrendingUp, 
  Bot, 
  Layers, 
  Sparkles, 
  Calendar, 
  User as UserIcon,
  CheckCircle2,
  Sliders,
  Palette
} from 'lucide-react';
import { BotConfig } from '../../types/bot';
import { User } from '../../types/auth';

interface SharePnlModalProps {
  isOpen: boolean;
  onClose: () => void;
  totalPnlRub: number;
  totalInvested: number;
  totalCycles: number;
  activeBots: number;
  configs: BotConfig[];
  currentUser?: User | null;
}

type CardTheme = 'cyber' | 'sapphire' | 'obsidian' | 'light';
type AspectRatio = '16:9' | '1:1';

export const SharePnlModal: React.FC<SharePnlModalProps> = ({
  isOpen,
  onClose,
  totalPnlRub,
  totalInvested,
  totalCycles,
  activeBots,
  configs,
  currentUser,
}) => {
  const [selectedTheme, setSelectedTheme] = useState<CardTheme>('cyber');
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>('16:9');
  const [traderName, setTraderName] = useState('');
  const [showTickers, setShowTickers] = useState(true);
  const [showCycles, setShowCycles] = useState(true);
  const [copiedImage, setCopiedImage] = useState(false);
  const [copiedText, setCopiedText] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cardPreviewRef = useRef<HTMLDivElement>(null);

  // Initialize trader name from currentUser
  useEffect(() => {
    if (currentUser?.username) {
      setTraderName(currentUser.username);
    } else if (currentUser?.email) {
      setTraderName(currentUser.email.split('@')[0]);
    } else {
      setTraderName('Трейдер BOTIK');
    }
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

  // Extract unique tickers
  const uniqueTickers = Array.from(
    new Set(configs.map((c) => c?.ticker || (c?.name ? c.name.split(' ')[0] : 'MOEX')).filter(Boolean))
  ).slice(0, 5);

  const isProfit = totalPnlRub >= 0;
  const formattedPnl = `${isProfit ? '+' : ''}${totalPnlRub.toLocaleString('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ₽`;

  const currentDateStr = new Date().toLocaleDateString('ru-RU', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });

  // Render to Canvas for high-resolution PNG export (2x scale)
  const drawCanvas = (): HTMLCanvasElement | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;

    const width = aspectRatio === '16:9' ? 1200 : 1080;
    const height = aspectRatio === '16:9' ? 675 : 1080;

    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.clearRect(0, 0, width, height);

    // 1. Background
    if (selectedTheme === 'cyber') {
      const grad = ctx.createLinearGradient(0, 0, width, height);
      grad.addColorStop(0, '#060D17');
      grad.addColorStop(0.5, '#0B1528');
      grad.addColorStop(1, '#051A1E');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);

      // Subtle glow
      const radial = ctx.createRadialGradient(width * 0.7, height * 0.3, 20, width * 0.7, height * 0.3, width * 0.6);
      radial.addColorStop(0, 'rgba(16, 185, 129, 0.12)');
      radial.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = radial;
      ctx.fillRect(0, 0, width, height);

      const radial2 = ctx.createRadialGradient(width * 0.2, height * 0.8, 10, width * 0.2, height * 0.8, width * 0.5);
      radial2.addColorStop(0, 'rgba(6, 182, 212, 0.08)');
      radial2.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = radial2;
      ctx.fillRect(0, 0, width, height);

    } else if (selectedTheme === 'sapphire') {
      const grad = ctx.createLinearGradient(0, 0, width, height);
      grad.addColorStop(0, '#090D1A');
      grad.addColorStop(0.5, '#121B35');
      grad.addColorStop(1, '#1A1838');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);

      const radial = ctx.createRadialGradient(width * 0.5, height * 0.2, 30, width * 0.5, height * 0.2, width * 0.7);
      radial.addColorStop(0, 'rgba(99, 102, 241, 0.18)');
      radial.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = radial;
      ctx.fillRect(0, 0, width, height);

    } else if (selectedTheme === 'obsidian') {
      const grad = ctx.createLinearGradient(0, 0, width, height);
      grad.addColorStop(0, '#111317');
      grad.addColorStop(0.5, '#181B22');
      grad.addColorStop(1, '#0F1115');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);

      const radial = ctx.createRadialGradient(width * 0.8, height * 0.4, 20, width * 0.8, height * 0.4, width * 0.5);
      radial.addColorStop(0, 'rgba(234, 179, 8, 0.08)');
      radial.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = radial;
      ctx.fillRect(0, 0, width, height);

    } else {
      // Light theme
      const grad = ctx.createLinearGradient(0, 0, width, height);
      grad.addColorStop(0, '#F8FAFC');
      grad.addColorStop(0.5, '#F1F5F9');
      grad.addColorStop(1, '#E2E8F0');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);

      const radial = ctx.createRadialGradient(width * 0.6, height * 0.3, 20, width * 0.6, height * 0.3, width * 0.6);
      radial.addColorStop(0, 'rgba(16, 185, 129, 0.12)');
      radial.addColorStop(1, 'rgba(255, 255, 255, 0)');
      ctx.fillStyle = radial;
      ctx.fillRect(0, 0, width, height);
    }

    const isLight = selectedTheme === 'light';

    // 2. Subtle background grid / decorative lines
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

    // 3. Card Outer Border Frame
    ctx.strokeStyle = isLight ? 'rgba(0, 0, 0, 0.08)' : 'rgba(255, 255, 255, 0.1)';
    ctx.lineWidth = 2;
    ctx.strokeRect(32, 32, width - 64, height - 64);

    // Decorative corner notches
    const notchSize = 16;
    ctx.fillStyle = selectedTheme === 'cyber' ? '#10B981' : selectedTheme === 'sapphire' ? '#6366F1' : selectedTheme === 'obsidian' ? '#F59E0B' : '#059669';
    ctx.fillRect(30, 30, notchSize, 3);
    ctx.fillRect(30, 30, 3, notchSize);
    ctx.fillRect(width - 30 - notchSize, 30, notchSize, 3);
    ctx.fillRect(width - 33, 30, 3, notchSize);
    ctx.fillRect(30, height - 33, notchSize, 3);
    ctx.fillRect(30, height - 30 - notchSize, 3, notchSize);
    ctx.fillRect(width - 30 - notchSize, height - 33, notchSize, 3);
    ctx.fillRect(width - 33, height - 30 - notchSize, 3, notchSize);

    // 4. Header: Brand Logo & Tag
    // Brand Text
    ctx.font = '900 38px "Plus Jakarta Sans", system-ui, sans-serif';
    ctx.fillStyle = isLight ? '#0F172A' : '#FFFFFF';
    ctx.fillText('BOTIK', 70, 95);

    // Subtitle
    ctx.font = '600 14px system-ui, sans-serif';
    ctx.fillStyle = isLight ? '#64748B' : '#94A3B8';
    ctx.fillText('АЛГОТРЕЙДИНГ MOEX', 205, 95);

    // Badge top right
    const badgeText = isProfit ? 'PROFIT VERIFIED' : 'ALGO TRADING REPORT';
    ctx.font = '700 13px system-ui, sans-serif';
    const badgeWidth = ctx.measureText(badgeText).width + 28;
    const badgeX = width - 70 - badgeWidth;
    const badgeY = 70;

    ctx.fillStyle = isProfit 
      ? (isLight ? '#DCFCE7' : 'rgba(16, 185, 129, 0.15)') 
      : (isLight ? '#FEE2E2' : 'rgba(244, 63, 94, 0.15)');
    ctx.strokeStyle = isProfit 
      ? (isLight ? '#86EFAC' : 'rgba(16, 185, 129, 0.4)') 
      : (isLight ? '#FCA5A5' : 'rgba(244, 63, 94, 0.4)');
    ctx.lineWidth = 1.5;
    
    // Rounded rect badge
    roundRect(ctx, badgeX, badgeY, badgeWidth, 34, 17);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = isProfit 
      ? (isLight ? '#15803D' : '#34D399') 
      : (isLight ? '#B91C1C' : '#FB7185');
    ctx.fillText(badgeText, badgeX + 14, badgeY + 22);

    // 5. Main Hero: Total P&L
    const contentStartY = aspectRatio === '16:9' ? 180 : 220;

    ctx.font = '600 16px system-ui, sans-serif';
    ctx.fillStyle = isLight ? '#64748B' : '#94A3B8';
    ctx.fillText('ОБЩИЙ ПРОФИТ (P&L)', 70, contentStartY);

    // Main Big Amount
    ctx.font = '900 68px "JetBrains Mono", monospace, system-ui';
    const pnlGrad = ctx.createLinearGradient(70, contentStartY + 20, 70, contentStartY + 80);
    if (isProfit) {
      pnlGrad.addColorStop(0, isLight ? '#059669' : '#34D399');
      pnlGrad.addColorStop(1, isLight ? '#10B981' : '#10B981');
    } else {
      pnlGrad.addColorStop(0, isLight ? '#E11D48' : '#FB7185');
      pnlGrad.addColorStop(1, isLight ? '#BE123C' : '#F43F5E');
    }
    ctx.fillStyle = pnlGrad;
    ctx.fillText(formattedPnl, 70, contentStartY + 72);

    // Trend line graphic behind/adjacent to P&L
    const chartX = width - 420;
    const chartY = contentStartY - 30;
    const chartW = 350;
    const chartH = 120;

    // Draw smooth stylized trend curve
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(chartX, chartY + chartH * 0.85);
    ctx.bezierCurveTo(
      chartX + chartW * 0.3, chartY + chartH * 0.9,
      chartX + chartW * 0.4, chartY + chartH * 0.4,
      chartX + chartW * 0.7, chartY + chartH * 0.5
    );
    ctx.bezierCurveTo(
      chartX + chartW * 0.85, chartY + chartH * 0.55,
      chartX + chartW * 0.92, chartY + chartH * 0.15,
      chartX + chartW, chartY + chartH * 0.1
    );

    // Fill underneath
    const chartFill = ctx.createLinearGradient(chartX, chartY, chartX, chartY + chartH);
    chartFill.addColorStop(0, isProfit ? 'rgba(16, 185, 129, 0.25)' : 'rgba(244, 63, 94, 0.25)');
    chartFill.addColorStop(1, 'rgba(0, 0, 0, 0)');
    
    ctx.lineTo(chartX + chartW, chartY + chartH);
    ctx.lineTo(chartX, chartY + chartH);
    ctx.closePath();
    ctx.fillStyle = chartFill;
    ctx.fill();

    // Curve stroke
    ctx.beginPath();
    ctx.moveTo(chartX, chartY + chartH * 0.85);
    ctx.bezierCurveTo(
      chartX + chartW * 0.3, chartY + chartH * 0.9,
      chartX + chartW * 0.4, chartY + chartH * 0.4,
      chartX + chartW * 0.7, chartY + chartH * 0.5
    );
    ctx.bezierCurveTo(
      chartX + chartW * 0.85, chartY + chartH * 0.55,
      chartX + chartW * 0.92, chartY + chartH * 0.15,
      chartX + chartW, chartY + chartH * 0.1
    );
    ctx.strokeStyle = isProfit ? '#10B981' : '#F43F5E';
    ctx.lineWidth = 3.5;
    ctx.stroke();

    // End point glow circle
    ctx.fillStyle = isProfit ? '#34D399' : '#FB7185';
    ctx.beginPath();
    ctx.arc(chartX + chartW, chartY + chartH * 0.1, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // 6. Stats Grid Cards
    const statsY = aspectRatio === '16:9' ? 320 : 400;
    const statCardW = (width - 140 - 36) / 3;
    const statCardH = 110;

    const statsData = [
      {
        label: 'ТЕЙК-ПРОФИТОВ',
        val: `${totalCycles} тейков`,
        sub: 'завершенных циклов',
      },
      {
        label: 'АКТИВНЫХ РОБОТОВ',
        val: `${activeBots} из ${configs.length}`,
        sub: 'работают на бирже',
      },
      {
        label: 'В ПОЗИЦИЯХ СЕЙЧАС',
        val: `${totalInvested.toLocaleString('ru-RU')} ₽`,
        sub: 'рабочий капитал',
      },
    ];

    statsData.forEach((stat, i) => {
      const cardX = 70 + i * (statCardW + 18);
      
      // Card bg
      ctx.fillStyle = isLight ? '#FFFFFF' : 'rgba(255, 255, 255, 0.04)';
      ctx.strokeStyle = isLight ? 'rgba(0, 0, 0, 0.08)' : 'rgba(255, 255, 255, 0.07)';
      ctx.lineWidth = 1.5;
      roundRect(ctx, cardX, statsY, statCardW, statCardH, 16);
      ctx.fill();
      ctx.stroke();

      // Label
      ctx.font = '700 12px system-ui, sans-serif';
      ctx.fillStyle = isLight ? '#64748B' : '#94A3B8';
      ctx.fillText(stat.label, cardX + 20, statsY + 34);

      // Value
      ctx.font = '800 24px "JetBrains Mono", monospace, system-ui';
      ctx.fillStyle = isLight ? '#0F172A' : '#FFFFFF';
      ctx.fillText(stat.val, cardX + 20, statsY + 68);

      // Subtitle
      ctx.font = '500 12px system-ui, sans-serif';
      ctx.fillStyle = isLight ? '#94A3B8' : '#64748B';
      ctx.fillText(stat.sub, cardX + 20, statsY + 92);
    });

    // 7. Middle / Secondary Info: Tickers
    if (showTickers && uniqueTickers.length > 0) {
      const tickerY = aspectRatio === '16:9' ? 470 : 560;
      ctx.font = '600 13px system-ui, sans-serif';
      ctx.fillStyle = isLight ? '#64748B' : '#94A3B8';
      ctx.fillText('ИНСТРУМЕНТЫ В ПОРТФЕЛЕ:', 70, tickerY);

      let curX = 265;
      uniqueTickers.forEach((t) => {
        ctx.font = '800 13px "JetBrains Mono", monospace';
        const tWidth = ctx.measureText(t).width + 24;
        
        ctx.fillStyle = isLight ? '#E2E8F0' : 'rgba(255, 255, 255, 0.08)';
        roundRect(ctx, curX, tickerY - 18, tWidth, 26, 8);
        ctx.fill();

        ctx.fillStyle = isLight ? '#1E293B' : '#E2E8F0';
        ctx.fillText(t, curX + 12, tickerY);
        curX += tWidth + 10;
      });
    }

    // 8. Footer
    const footerY = height - 60;
    
    // Left: Trader Name & Date
    ctx.font = '600 14px system-ui, sans-serif';
    ctx.fillStyle = isLight ? '#334155' : '#CBD5E1';
    ctx.fillText(`Трейдер: ${traderName || 'BOTIK Trader'}`, 70, footerY);

    ctx.font = '500 13px system-ui, sans-serif';
    ctx.fillStyle = isLight ? '#94A3B8' : '#64748B';
    ctx.fillText(`·  ${currentDateStr}`, 70 + ctx.measureText(`Трейдер: ${traderName || 'BOTIK Trader'}`).width + 12, footerY);

    // Right: Watermark & URL
    ctx.font = '800 14px system-ui, sans-serif';
    ctx.fillStyle = selectedTheme === 'cyber' ? '#10B981' : selectedTheme === 'sapphire' ? '#818CF8' : selectedTheme === 'obsidian' ? '#F59E0B' : '#059669';
    const siteText = 'botik.app';
    const siteW = ctx.measureText(siteText).width;
    ctx.fillText(siteText, width - 70 - siteW, footerY);

    return canvas;
  };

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

  // Download high-resolution PNG
  const handleDownload = () => {
    setIsGenerating(true);
    setTimeout(() => {
      try {
        const canvas = drawCanvas();
        if (!canvas) return;
        const link = document.createElement('a');
        link.download = `botik-pnl-${new Date().toISOString().split('T')[0]}.png`;
        link.href = canvas.toDataURL('image/png');
        link.click();
      } catch (err) {
        console.error('Download error:', err);
      } finally {
        setIsGenerating(false);
      }
    }, 50);
  };

  // Copy PNG image to clipboard
  const handleCopyImage = () => {
    setIsGenerating(true);
    setTimeout(() => {
      try {
        const canvas = drawCanvas();
        if (!canvas) return;
        canvas.toBlob(async (blob) => {
          if (!blob) return;
          try {
            await navigator.clipboard.write([
              new ClipboardItem({ 'image/png': blob })
            ]);
            setCopiedImage(true);
            setTimeout(() => setCopiedImage(false), 2500);
          } catch (clipErr) {
            console.warn('Clipboard write image not supported, fallback to download:', clipErr);
            handleDownload();
          }
        }, 'image/png');
      } catch (err) {
        console.error('Copy image error:', err);
      } finally {
        setIsGenerating(false);
      }
    }, 50);
  };

  // Copy formatted text
  const handleCopyText = () => {
    const text = `🚀 Мой результат на BOTIK: ${formattedPnl}!\n🤖 Роботов в работе: ${activeBots} из ${configs.length}\n🎯 Закрыто тейков: ${totalCycles}\n📈 Автоматическая торговля на Мосбирже (MOEX)\n👉 https://botik.app`;
    navigator.clipboard.writeText(text);
    setCopiedText(true);
    setTimeout(() => setCopiedText(false), 2500);
  };

  // Share via Web Share API or Telegram
  const handleNativeShare = async () => {
    const text = `🚀 Мой P&L на BOTIK: ${formattedPnl}!\n🎯 Закрыто тейков: ${totalCycles}\n🤖 Активных роботов: ${activeBots}\n#алготрейдинг #moex #botik`;
    const shareUrl = window.location.origin;

    const canvas = drawCanvas();
    if (canvas && navigator.canShare) {
      canvas.toBlob(async (blob) => {
        if (blob) {
          const file = new File([blob], `botik-pnl-${Date.now()}.png`, { type: 'image/png' });
          if (navigator.canShare({ files: [file] })) {
            try {
              await navigator.share({
                title: 'Мой профит на BOTIK',
                text,
                files: [file],
              });
              return;
            } catch {
              // cancelled or fallback
            }
          }
        }
        // Fallback to text share
        if (navigator.share) {
          try {
            await navigator.share({
              title: 'Мой профит на BOTIK',
              text,
              url: shareUrl,
            });
          } catch {
            // cancelled
          }
        }
      }, 'image/png');
    } else if (navigator.share) {
      try {
        await navigator.share({
          title: 'Мой профит на BOTIK',
          text,
          url: shareUrl,
        });
      } catch {
        // cancelled
      }
    } else {
      // Fallback: Telegram share URL
      handleTelegramShare();
    }
  };

  const handleTelegramShare = () => {
    const text = encodeURIComponent(
      `🚀 Мой результат на платформе BOTIK: ${formattedPnl}!\n🎯 Закрыто ${totalCycles} тейков.\n🤖 Работает ${activeBots} алго-роботов на MOEX.`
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
        className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 w-full max-w-4xl rounded-3xl shadow-2xl overflow-hidden text-gray-900 dark:text-white transition-all my-auto max-h-[95vh] flex flex-col"
      >
        {/* MODAL HEADER */}
        <div className="px-5 sm:px-7 py-4 flex items-center justify-between border-b border-gray-100 dark:border-slate-800/80 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-50 dark:bg-emerald-950/80 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
              <Share2 className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base sm:text-lg font-bold text-gray-900 dark:text-white leading-tight">
                Поделиться результатом P&L
              </h3>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                Создайте фирменный баннер доходности для Telegram, соцсетей или сохранения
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
        <div className="p-4 sm:p-6 overflow-y-auto space-y-6">
          {/* CONTROLS BAR: THEME & FORMAT */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 bg-gray-50 dark:bg-slate-950/60 p-3.5 rounded-2xl border border-gray-100 dark:border-slate-800">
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
                  🟢 Cyber Неон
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
                      ? 'bg-amber-950/40 border-amber-500/80 text-amber-300 font-bold'
                      : 'bg-white dark:bg-slate-900 border-gray-200 dark:border-slate-800 text-gray-600 dark:text-slate-400 hover:border-gray-300'
                  }`}
                >
                  🟡 Карбон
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
                  onClick={() => setAspectRatio('16:9')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-all text-center ${
                    aspectRatio === '16:9'
                      ? 'bg-emerald-600 text-white border-emerald-600 font-bold shadow-xs'
                      : 'bg-white dark:bg-slate-900 border-gray-200 dark:border-slate-800 text-gray-600 dark:text-slate-400'
                  }`}
                >
                  16:9 Широкий
                </button>
                <button
                  type="button"
                  onClick={() => setAspectRatio('1:1')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-all text-center ${
                    aspectRatio === '1:1'
                      ? 'bg-emerald-600 text-white border-emerald-600 font-bold shadow-xs'
                      : 'bg-white dark:bg-slate-900 border-gray-200 dark:border-slate-800 text-gray-600 dark:text-slate-400'
                  }`}
                >
                  1:1 Квадрат
                </button>
              </div>
            </div>

            {/* Custom Trader Name */}
            <div>
              <label className="text-[11px] font-semibold text-gray-500 dark:text-slate-400 block mb-1.5 flex items-center gap-1.5">
                <UserIcon className="w-3.5 h-3.5" />
                <span>Имя на баннере</span>
              </label>
              <input
                type="text"
                value={traderName}
                onChange={(e) => setTraderName(e.target.value)}
                placeholder="Имя или никнейм"
                maxLength={25}
                className="w-full px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 text-xs text-gray-900 dark:text-white focus:outline-none focus:border-emerald-500"
              />
            </div>

            {/* Toggle Tickers */}
            <div>
              <label className="text-[11px] font-semibold text-gray-500 dark:text-slate-400 block mb-1.5 flex items-center gap-1.5">
                <Layers className="w-3.5 h-3.5" />
                <span>Опции показа</span>
              </label>
              <div className="flex items-center gap-2 pt-1">
                <label className="flex items-center gap-2 cursor-pointer text-xs text-gray-700 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={showTickers}
                    onChange={(e) => setShowTickers(e.target.checked)}
                    className="w-4 h-4 rounded text-emerald-600 focus:ring-emerald-500 border-gray-300"
                  />
                  <span>Тикеры MOEX</span>
                </label>
              </div>
            </div>
          </div>

          {/* BANNER PREVIEW CONTAINER */}
          <div className="flex justify-center items-center py-2">
            <div
              ref={cardPreviewRef}
              className={`w-full transition-all duration-300 overflow-hidden rounded-2xl relative shadow-xl border ${
                aspectRatio === '16:9' ? 'aspect-[16/9] max-w-2xl' : 'aspect-square max-w-md'
              } ${
                selectedTheme === 'cyber'
                  ? 'bg-gradient-to-br from-[#060D17] via-[#0B1528] to-[#051A1E] text-white border-emerald-500/30'
                  : selectedTheme === 'sapphire'
                  ? 'bg-gradient-to-br from-[#090D1A] via-[#121B35] to-[#1A1838] text-white border-indigo-500/30'
                  : selectedTheme === 'obsidian'
                  ? 'bg-gradient-to-br from-[#111317] via-[#181B22] to-[#0F1115] text-white border-amber-500/30'
                  : 'bg-gradient-to-br from-[#F8FAFC] via-[#F1F5F9] to-[#E2E8F0] text-gray-900 border-emerald-600/30'
              } p-6 sm:p-8 flex flex-col justify-between`}
            >
              {/* Subtle Background Glow Elements */}
              <div 
                className={`absolute -top-20 -right-20 w-56 h-56 rounded-full blur-3xl pointer-events-none opacity-40 ${
                  selectedTheme === 'cyber' ? 'bg-emerald-500' : selectedTheme === 'sapphire' ? 'bg-indigo-500' : selectedTheme === 'obsidian' ? 'bg-amber-500' : 'bg-emerald-300'
                }`} 
              />
              <div 
                className={`absolute -bottom-20 -left-20 w-56 h-56 rounded-full blur-3xl pointer-events-none opacity-30 ${
                  selectedTheme === 'cyber' ? 'bg-cyan-500' : selectedTheme === 'sapphire' ? 'bg-purple-500' : selectedTheme === 'obsidian' ? 'bg-yellow-500' : 'bg-teal-300'
                }`} 
              />

              {/* CARD TOP BAR */}
              <div className="relative z-10 flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <div className="w-8 h-8 rounded-lg bg-emerald-500/20 text-emerald-400 flex items-center justify-center font-black text-sm border border-emerald-500/40">
                    B
                  </div>
                  <div>
                    <span className="font-extrabold tracking-wider text-base sm:text-lg block leading-none">
                      BOTIK
                    </span>
                    <span className="text-[10px] tracking-widest uppercase opacity-60 font-semibold block mt-0.5">
                      АЛГОТРЕЙДИНГ MOEX
                    </span>
                  </div>
                </div>

                <div className={`px-2.5 py-1 rounded-full text-[10px] font-bold tracking-wider uppercase border flex items-center gap-1.5 ${
                  isProfit
                    ? selectedTheme === 'light'
                      ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                      : 'bg-emerald-950/60 text-emerald-400 border-emerald-500/40'
                    : selectedTheme === 'light'
                    ? 'bg-rose-100 text-rose-800 border-rose-300'
                    : 'bg-rose-950/60 text-rose-400 border-rose-500/40'
                }`}>
                  <Sparkles className="w-3 h-3" />
                  <span>{isProfit ? 'PROFIT VERIFIED' : 'ALGO REPORT'}</span>
                </div>
              </div>

              {/* CARD CENTER: BIG P&L & WAVE */}
              <div className="relative z-10 my-auto py-2">
                <span className="text-[11px] sm:text-xs font-semibold tracking-wider uppercase opacity-70 block mb-1">
                  Общий профит (P&L):
                </span>
                <div className="flex items-baseline justify-between gap-4">
                  <div className={`text-3xl sm:text-5xl font-black font-mono tracking-tight ${
                    isProfit 
                      ? selectedTheme === 'light' ? 'text-emerald-600' : 'text-emerald-400 drop-shadow-[0_2px_12px_rgba(16,185,129,0.3)]' 
                      : selectedTheme === 'light' ? 'text-rose-600' : 'text-rose-400 drop-shadow-[0_2px_12px_rgba(244,63,94,0.3)]'
                  }`}>
                    {formattedPnl}
                  </div>

                  {/* Stylized trend icon / curve */}
                  <div className="hidden sm:flex items-center gap-1 text-emerald-400 font-mono text-sm">
                    <TrendingUp className="w-5 h-5" />
                    <span>+{totalCycles} тейков</span>
                  </div>
                </div>

                {/* Grid metrics */}
                <div className="grid grid-cols-3 gap-2 sm:gap-3 mt-4">
                  <div className={`p-2 sm:p-2.5 rounded-xl border backdrop-blur-xs ${
                    selectedTheme === 'light' ? 'bg-white/80 border-gray-200' : 'bg-white/5 border-white/10'
                  }`}>
                    <span className="text-[10px] block opacity-60 uppercase font-semibold">Тейк-профитов</span>
                    <span className="text-xs sm:text-sm font-bold font-mono">{totalCycles}</span>
                  </div>
                  <div className={`p-2 sm:p-2.5 rounded-xl border backdrop-blur-xs ${
                    selectedTheme === 'light' ? 'bg-white/80 border-gray-200' : 'bg-white/5 border-white/10'
                  }`}>
                    <span className="text-[10px] block opacity-60 uppercase font-semibold">Роботов</span>
                    <span className="text-xs sm:text-sm font-bold font-mono">{activeBots} из {configs.length}</span>
                  </div>
                  <div className={`p-2 sm:p-2.5 rounded-xl border backdrop-blur-xs ${
                    selectedTheme === 'light' ? 'bg-white/80 border-gray-200' : 'bg-white/5 border-white/10'
                  }`}>
                    <span className="text-[10px] block opacity-60 uppercase font-semibold">В позициях</span>
                    <span className="text-xs sm:text-sm font-bold font-mono">{totalInvested.toLocaleString('ru-RU')} ₽</span>
                  </div>
                </div>

                {/* Tickers */}
                {showTickers && uniqueTickers.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 mt-3">
                    <span className="text-[10px] opacity-60 mr-1">Пары:</span>
                    {uniqueTickers.map((t) => (
                      <span
                        key={t}
                        className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded-md ${
                          selectedTheme === 'light' ? 'bg-gray-200/80 text-gray-800' : 'bg-white/10 text-white/90'
                        }`}
                      >
                        {t}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* CARD FOOTER */}
              <div className="relative z-10 flex items-center justify-between pt-3 border-t border-current/10 text-xs">
                <div className="flex items-center gap-2 opacity-75">
                  <span className="font-semibold">{traderName || 'BOTIK Trader'}</span>
                  <span>·</span>
                  <span className="opacity-80 text-[11px]">{currentDateStr}</span>
                </div>
                <div className="font-bold tracking-wider text-emerald-500 opacity-90 text-[11px]">
                  botik.app
                </div>
              </div>
            </div>
          </div>

          {/* Hidden Canvas used for high-res generation */}
          <canvas ref={canvasRef} className="hidden" />

          {/* ACTION BUTTONS */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleCopyText}
                className="px-3.5 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-300 text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                {copiedText ? <Check className="w-4 h-4 text-emerald-500" /> : <Copy className="w-4 h-4" />}
                <span>{copiedText ? 'Текст скопирован' : 'Скопировать текст'}</span>
              </button>

              <button
                type="button"
                onClick={handleCopyImage}
                disabled={isGenerating}
                className="px-3.5 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-300 text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
              >
                {copiedImage ? <Check className="w-4 h-4 text-emerald-500" /> : <Copy className="w-4 h-4" />}
                <span>{copiedImage ? 'Картинка в буфере!' : 'Скопировать картинку'}</span>
              </button>
            </div>

            <div className="flex items-center gap-2 w-full sm:w-auto">
              <button
                type="button"
                onClick={handleTelegramShare}
                className="flex-1 sm:flex-initial px-4 py-2 rounded-xl bg-[#229ED9]/15 hover:bg-[#229ED9]/25 text-[#229ED9] border border-[#229ED9]/30 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                <Send className="w-4 h-4" />
                <span>В Telegram</span>
              </button>

              {typeof navigator !== 'undefined' && 'share' in navigator && (
                <button
                  type="button"
                  onClick={handleNativeShare}
                  className="flex-1 sm:flex-initial px-4 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-800 dark:text-slate-200 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                >
                  <Share2 className="w-4 h-4" />
                  <span>Поделиться...</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleDownload}
                disabled={isGenerating}
                className="flex-1 sm:flex-initial px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center justify-center gap-2 shadow-xs transition-colors cursor-pointer disabled:opacity-50"
              >
                <Download className="w-4 h-4" />
                <span>Скачать PNG</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
