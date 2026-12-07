import React, { useEffect } from 'react';
import { 
  X, 
  AlertTriangle, 
  ArrowRight, 
  Square, 
  Info,
  RefreshCw,
  Cpu,
  Edit3
} from 'lucide-react';
import { BotConfig, SUPPORTED_BROKERS, BrokerType } from '../../types/bot';
import { BotProcessStatus } from '../../services/botApiService';

interface EditActiveBotModalProps {
  isOpen: boolean;
  onClose: () => void;
  config: BotConfig | null;
  processInfo?: BotProcessStatus;
  onProceedEdit: (config: BotConfig) => void;
  onStopAndEdit: (config: BotConfig) => void;
}

export const EditActiveBotModal: React.FC<EditActiveBotModalProps> = ({
  isOpen,
  onClose,
  config,
  processInfo,
  onProceedEdit,
  onStopAndEdit,
}) => {
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isOpen) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen || !config) return null;

  const brokerId = (config.broker || 'bcs') as BrokerType;
  const brokerInfo = SUPPORTED_BROKERS[brokerId] || SUPPORTED_BROKERS.bcs;
  const isMultik = config.botType === 'multik';
  const isFutures = config.botType === 'futures';
  const pid = processInfo?.pid;

  return (
    <div 
      id="edit-active-bot-modal-backdrop"
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div 
        id="edit-active-bot-modal-container"
        className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 w-full max-w-lg rounded-3xl shadow-2xl overflow-hidden text-gray-900 dark:text-white transition-all"
      >
        {/* Header */}
        <div className="px-6 pt-6 pb-4 flex items-start justify-between gap-4 border-b border-gray-100 dark:border-slate-800/80">
          <div className="flex items-center gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-amber-500/15 dark:bg-amber-500/20 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-bold uppercase tracking-wider text-amber-700 dark:text-amber-400 block">
                  Робот сейчас запущен
                </span>
                {pid && (
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-mono font-bold bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300 border border-gray-200 dark:border-slate-700">
                    PID {pid}
                  </span>
                )}
              </div>
              <h3 className="text-lg font-bold text-gray-900 dark:text-white leading-snug">
                Изменение параметров активного робота
              </h3>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-slate-300 p-1 rounded-xl transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content */}
        <div className="px-6 py-5 space-y-4 text-sm text-gray-600 dark:text-slate-300">
          <div className="flex items-center justify-between p-3 rounded-xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200/80 dark:border-slate-700/60">
            <div className="flex items-center gap-2.5 min-w-0">
              <span
                className="w-3 h-3 rounded-full shrink-0 ring-4 ring-gray-100 dark:ring-slate-800/60"
                style={{ backgroundColor: config.color || (isFutures ? '#0891b2' : isMultik ? '#9333ea' : '#4f46e5') }}
              />
              <div className="truncate">
                <span className="font-bold text-gray-900 dark:text-white block truncate">
                  {config.name || config.ticker}
                </span>
                <span className="text-xs text-gray-500 dark:text-slate-400 font-mono">
                  {config.ticker} • {isFutures ? 'Futures' : isMultik ? 'Multik' : 'Antigeil'} • {brokerInfo.shortName}
                </span>
              </div>
            </div>
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/50 shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
              <span>Торгует</span>
            </span>
          </div>

          <p className="leading-relaxed">
            Фоновый процесс Python сейчас непрерывно отслеживает стакан и котировки. 
            Если вы измените параметры стратегии, они <strong className="text-gray-900 dark:text-white">вступят в силу только после перезапуска робота</strong>.
          </p>

          <div className="p-4 rounded-2xl bg-amber-50/80 dark:bg-amber-950/40 border border-amber-200/80 dark:border-amber-900/60 space-y-2 text-xs">
            <div className="font-semibold text-amber-900 dark:text-amber-200 flex items-center gap-1.5">
              <Info className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span>Как применить новые параметры:</span>
            </div>
            <ul className="space-y-1.5 text-amber-800 dark:text-amber-300 pl-5 list-disc">
              <li>
                <strong>Вариант 1 (Рекомендуется):</strong> Нажать <em>«Продолжить редактирование»</em>, изменить параметры, а на финальном шаге нажать <em>«Сохранить и перезапустить»</em>.
              </li>
              <li>
                <strong>Вариант 2:</strong> Нажать <em>«Остановить и редактировать»</em> прямо сейчас, спокойно внести изменения и затем запустить робота заново.
              </li>
              <li>
                Пока процесс не перезапущен, робот продолжает торговать строго по предыдущим настройкам.
              </li>
            </ul>
          </div>
        </div>

        {/* Actions */}
        <div className="p-6 pt-2 bg-gray-50/60 dark:bg-slate-800/40 border-t border-gray-100 dark:border-slate-800 flex flex-col sm:flex-row-reverse gap-2.5">
          <button
            type="button"
            id="btn-proceed-edit"
            onClick={() => onProceedEdit(config)}
            className="py-2.5 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-medium text-sm flex items-center justify-center gap-2 shadow-sm transition-all cursor-pointer"
          >
            <Edit3 className="w-4 h-4" />
            <span>Продолжить редактирование</span>
          </button>

          <button
            type="button"
            id="btn-stop-and-edit"
            onClick={() => onStopAndEdit(config)}
            className="py-2.5 px-4 rounded-xl bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/60 border border-rose-200 dark:border-rose-800/60 font-medium text-sm flex items-center justify-center gap-2 transition-all cursor-pointer"
          >
            <Square className="w-3.5 h-3.5" />
            <span>Остановить и редактировать</span>
          </button>

          <button
            type="button"
            onClick={onClose}
            className="py-2.5 px-3.5 rounded-xl text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-800 font-medium text-sm transition-all cursor-pointer"
          >
            Отмена
          </button>
        </div>
      </div>
    </div>
  );
};
