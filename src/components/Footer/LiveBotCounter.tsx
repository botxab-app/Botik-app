import React, { useState, useEffect, useRef } from 'react';
import { Bot, TrendingUp, TrendingDown, Activity } from 'lucide-react';

interface LiveBotCounterProps {
  minBots?: number;
  maxBots?: number;
  className?: string;
}

export const LiveBotCounter: React.FC<LiveBotCounterProps> = ({
  minBots = 100,
  maxBots = 500,
  className = '',
}) => {
  // Initial realistic base count based on current hour (higher during trading hours)
  const getInitialCount = () => {
    const hour = new Date().getHours();
    // MOEX trading hours roughly 9:00 - 23:50
    const isTradingHours = hour >= 9 && hour <= 23;
    const base = isTradingHours ? 280 + Math.floor(Math.random() * 110) : 150 + Math.floor(Math.random() * 80);
    return Math.min(Math.max(base, minBots), maxBots);
  };

  const [count, setCount] = useState<number>(getInitialCount);
  const [delta, setDelta] = useState<number>(0);
  const [isHighlighting, setIsHighlighting] = useState<boolean>(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    // Random walk simulation
    const scheduleNextUpdate = () => {
      // Intervals between 3.5 and 7 seconds
      const delay = Math.floor(Math.random() * 3500) + 3500;

      timeoutRef.current = setTimeout(() => {
        // Skip update if tab is inactive
        if (typeof document !== 'undefined' && document.hidden) {
          scheduleNextUpdate();
          return;
        }

        setCount((prev) => {
          // Drift tendency: if close to upper limit, bias negative; if close to lower limit, bias positive
          let diff: number;
          const ratio = (prev - minBots) / (maxBots - minBots); // 0..1

          if (ratio > 0.85) {
            // High: more likely to decrease
            diff = Math.random() < 0.7 ? -(Math.floor(Math.random() * 4) + 1) : Math.floor(Math.random() * 2);
          } else if (ratio < 0.15) {
            // Low: more likely to increase
            diff = Math.random() < 0.7 ? Math.floor(Math.random() * 4) + 1 : -Math.floor(Math.random() * 2);
          } else {
            // Normal fluctuation (-3 to +4)
            const change = Math.floor(Math.random() * 8) - 3;
            diff = change === 0 ? (Math.random() > 0.5 ? 1 : -1) : change;
          }

          const next = Math.min(Math.max(prev + diff, minBots), maxBots);
          const actualDelta = next - prev;

          if (actualDelta !== 0) {
            setDelta(actualDelta);
            setIsHighlighting(true);
            setTimeout(() => {
              setIsHighlighting(false);
            }, 1200);
          }

          return next;
        });

        scheduleNextUpdate();
      }, delay);
    };

    scheduleNextUpdate();

    return () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
    };
  }, [minBots, maxBots]);

  return (
    <div
      id="footer-live-bot-counter"
      className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-emerald-50/80 dark:bg-emerald-950/40 border border-emerald-200/80 dark:border-emerald-800/50 shadow-xs backdrop-blur-xs select-none transition-all duration-300 ${className}`}
      title="Количество активных алгоритмических роботов и сеток в сети прямо сейчас (симуляция активности экосистемы)"
    >
      {/* Live pulse indicator */}
      <span className="relative flex h-2 w-2" aria-hidden="true">
        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
        <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
      </span>

      {/* Bot Icon */}
      <Bot className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />

      {/* Text label */}
      <span className="text-xs text-gray-600 dark:text-slate-300 flex items-center gap-1">
        <span>Активно в сети:</span>
        <span
          className={`font-mono font-bold transition-colors duration-300 ${
            isHighlighting
              ? delta > 0
                ? 'text-emerald-600 dark:text-emerald-300 scale-105'
                : 'text-amber-600 dark:text-amber-300 scale-105'
              : 'text-emerald-700 dark:text-emerald-400'
          }`}
        >
          {count}
        </span>
        <span className="text-gray-500 dark:text-slate-400">роботов</span>
      </span>

      {/* Delta badge when changing */}
      {delta !== 0 && isHighlighting && (
        <span
          className={`inline-flex items-center text-[10px] font-semibold font-mono px-1 rounded animate-in fade-in zoom-in duration-200 ${
            delta > 0
              ? 'text-emerald-700 dark:text-emerald-300 bg-emerald-100 dark:bg-emerald-900/60'
              : 'text-amber-700 dark:text-amber-300 bg-amber-100 dark:bg-amber-900/60'
          }`}
        >
          {delta > 0 ? `+${delta}` : delta}
        </span>
      )}
    </div>
  );
};
