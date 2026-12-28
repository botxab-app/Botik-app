import React, { useState, useEffect, useRef } from 'react';
import { 
  X, 
  Terminal, 
  Trash2, 
  Download, 
  Search, 
  ArrowDown,
  RefreshCw,
  Cpu
} from 'lucide-react';
import { BotConfig, LogMessage } from '../../types/bot';
import { botApiService, ServerLogEntry } from '../../services/botApiService';

interface LogsDrawerProps {
  config: BotConfig | null;
  logs: LogMessage[];
  onClose: () => void;
  onClearLogs: (configId: string) => void;
}

export const LogsDrawer: React.FC<LogsDrawerProps> = ({
  config,
  logs: initialLogs,
  onClose,
  onClearLogs,
}) => {
  const [filterLevel, setFilterLevel] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [isAutoScroll, setIsAutoScroll] = useState<boolean>(true);
  const [serverLogs, setServerLogs] = useState<LogMessage[]>([]);
  const logsEndRef = useRef<HTMLDivElement>(null);

  // Poll server for Python process logs
  useEffect(() => {
    if (!config) return;

    let isMounted = true;
    const fetchServerLogs = async () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      try {
        const fetched = await botApiService.getLogs(config.id, 200);
        if (isMounted && fetched && fetched.length > 0) {
          const mapped: LogMessage[] = fetched.map(f => ({
            id: f.id,
            timestamp: f.timestamp,
            level: f.level,
            message: f.message
          }));
          setServerLogs(mapped);
        }
      } catch (e) {
        // ignore
      }
    };

    fetchServerLogs();
    const interval = setInterval(fetchServerLogs, 2000);
    const onVisibilityChange = () => {
      if (!document.hidden) {
        fetchServerLogs();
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
  }, [config?.id]);

  // Combine initial logs with server logs without duplicate ids
  const combinedLogs = React.useMemo(() => {
    if (serverLogs.length > 0) {
      return serverLogs;
    }
    return initialLogs;
  }, [serverLogs, initialLogs]);

  useEffect(() => {
    if (isAutoScroll && logsEndRef.current) {
      logsEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [combinedLogs, isAutoScroll]);

  if (!config) return null;

  const filteredLogs = combinedLogs.filter((log) => {
    if (filterLevel !== 'all' && log.level !== filterLevel) return false;
    if (searchQuery.trim()) {
      return log.message.toLowerCase().includes(searchQuery.toLowerCase());
    }
    return true;
  });

  const handleDownloadLogFile = async () => {
    if (!config) return;
    const downloaded = await botApiService.downloadFullLogs(config.id, config.ticker);
    if (!downloaded) {
      // Резервный вариант из памяти браузера
      const content = combinedLogs
        .map((l) => `${l.timestamp} - LongBot - ${l.level.toUpperCase()} - ${l.message}`)
        .join('\n');
      const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `long_bot_${config.ticker.toLowerCase()}.log`;
      link.click();
      URL.revokeObjectURL(url);
    }
  };

  const handleClear = async () => {
    await botApiService.clearLogs(config.id);
    setServerLogs([]);
    onClearLogs(config.id);
  };

  return (
    <div className="fixed inset-0 z-50 bg-gray-900/60 backdrop-blur-xs flex justify-end">
      <div className="w-full max-w-2xl bg-white dark:bg-slate-900 border-l border-gray-200 dark:border-slate-800 h-full flex flex-col shadow-2xl animate-in slide-in-from-right duration-200">
        
        {/* DRAWER HEADER */}
        <div className="p-4 border-b border-gray-200 dark:border-slate-800 bg-gray-50/70 dark:bg-slate-900/90 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-950/80 border border-indigo-100 dark:border-indigo-800/60 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
              <Terminal className="w-4 h-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="font-bold text-gray-900 dark:text-white text-sm">{config.name}</span>
                <span className="px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/80 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60 font-mono text-xs font-bold">
                  {config.ticker}
                </span>
                <span className="flex items-center gap-1 text-[11px] text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/60 px-2 py-0.5 rounded-md border border-emerald-200 dark:border-emerald-800/60 font-medium">
                  <Cpu className="w-3 h-3" />
                  <span>Live</span>
                </span>
                <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 border border-gray-200 dark:border-slate-700 font-semibold" title="Все события логируются в стандарте UTC">
                  UTC
                </span>
              </div>
              <span className="text-[11px] text-gray-500 dark:text-slate-400">
                Журнал консоли фонового процесса
              </span>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleDownloadLogFile}
              title="Скачать long_bot.log"
              className="p-1.5 text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white rounded-lg hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <Download className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={handleClear}
              title="Очистить лог"
              className="p-1.5 text-gray-500 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 rounded-lg hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <Trash2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white rounded-lg hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* SEARCH & FILTERS BAR */}
        <div className="p-3 border-b border-gray-200 dark:border-slate-800 bg-gray-50/40 dark:bg-slate-900/60 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-1.5 flex-1 min-w-[200px]">
            <div className="relative w-full">
              <Search className="w-3.5 h-3.5 text-gray-400 dark:text-slate-400 absolute left-2.5 top-2.5" />
              <input
                type="text"
                placeholder="Поиск по сообщениям лога..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-gray-900 dark:text-slate-100 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500 placeholder-gray-400 dark:placeholder-slate-400"
              />
            </div>
          </div>

          <div className="flex items-center gap-1">
            {['all', 'trade', 'action', 'warn', 'error'].map((lvl) => (
              <button
                key={lvl}
                onClick={() => setFilterLevel(lvl)}
                className={`px-2.5 py-1 rounded-md text-[11px] font-semibold uppercase transition-colors cursor-pointer ${
                  filterLevel === lvl
                    ? 'bg-white dark:bg-slate-800 text-indigo-600 dark:text-indigo-400 border border-gray-200 dark:border-slate-700 shadow-2xs'
                    : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
                }`}
              >
                {lvl === 'all' ? 'Все' : lvl}
              </button>
            ))}
          </div>

          <button
            onClick={() => setIsAutoScroll(!isAutoScroll)}
            className={`flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold border transition-colors cursor-pointer ${
              isAutoScroll
                ? 'bg-indigo-50 dark:bg-indigo-950/80 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800/60'
                : 'bg-white dark:bg-slate-800 text-gray-600 dark:text-slate-400 border-gray-200 dark:border-slate-700'
            }`}
          >
            <ArrowDown className="w-3 h-3" />
            <span>Автоскролл</span>
          </button>
        </div>

        {/* TERMINAL CONTENT */}
        <div className="flex-1 p-4 overflow-y-auto font-mono text-xs space-y-1.5 bg-gray-950">
          {filteredLogs.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-gray-500 text-center p-8">
              <Terminal className="w-8 h-8 mb-2 opacity-40" />
              <p>Логи пока пусты или процесс ожидает первых рыночных тиков.</p>
            </div>
          ) : (
            filteredLogs.map((log) => {
              let levelBadgeClass = 'text-gray-400';
              if (log.level === 'error') levelBadgeClass = 'text-rose-400 bg-rose-950/60 px-1 rounded';
              if (log.level === 'warn') levelBadgeClass = 'text-amber-400 bg-amber-950/60 px-1 rounded';
              if (log.level === 'trade') levelBadgeClass = 'text-emerald-300 bg-emerald-950/80 px-1 rounded font-bold';
              if (log.level === 'action') levelBadgeClass = 'text-indigo-300';

              return (
                <div
                  key={log.id}
                  className="flex items-start gap-2.5 py-0.5 hover:bg-gray-900/80 rounded px-1"
                >
                  <span className="text-gray-500 shrink-0 select-none">
                    {log.timestamp}
                  </span>
                  <span className={`shrink-0 uppercase text-[10px] ${levelBadgeClass}`}>
                    [{log.level}]
                  </span>
                  <span className="text-gray-200 break-words flex-1">
                    {log.message}
                  </span>
                  {log.dedupCount && log.dedupCount > 1 && (
                    <span className="px-1.5 py-0.2 rounded bg-gray-800 text-gray-300 text-[10px] shrink-0 border border-gray-700">
                      x{log.dedupCount}
                    </span>
                  )}
                </div>
              );
            })
          )}
          <div ref={logsEndRef} />
        </div>

        {/* DRAWER FOOTER */}
        <div className="p-3 border-t border-gray-200 dark:border-slate-800 bg-gray-50/70 dark:bg-slate-900/90 text-xs text-gray-500 dark:text-slate-400 flex items-center justify-between">
          <span>Всего записей: {combinedLogs.length}</span>
          <span className="font-mono text-[11px] text-gray-400 dark:text-slate-400">DedupFilter активен</span>
        </div>

      </div>
    </div>
  );
};
