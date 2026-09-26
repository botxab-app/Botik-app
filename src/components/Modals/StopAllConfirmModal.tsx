import React, { useEffect } from 'react';
import { Square, X, AlertTriangle, ShieldAlert } from 'lucide-react';

interface StopAllConfirmModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  activeBotsCount: number;
  totalBotsCount: number;
  totalInvestedRub?: number;
}

export const StopAllConfirmModal: React.FC<StopAllConfirmModalProps> = ({
  isOpen,
  onClose,
  onConfirm,
  activeBotsCount,
  totalBotsCount,
  totalInvestedRub = 0,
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

  if (!isOpen) return null;

  const handleConfirmClick = () => {
    onConfirm();
    onClose();
  };

  return (
    <div
      id="stop-all-modal-backdrop"
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto animate-fadeIn"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        id="stop-all-modal-container"
        className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 w-full max-w-md rounded-3xl shadow-2xl overflow-hidden text-gray-900 dark:text-white transition-all transform scale-100"
      >
        {/* Header */}
        <div className="px-6 pt-6 pb-4 flex items-start justify-between gap-4 border-b border-gray-100 dark:border-slate-800/80">
          <div className="flex items-center gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-rose-500/15 dark:bg-rose-500/20 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0">
              <Square className="w-5 h-5 fill-current" />
            </div>
            <div>
              <span className="text-[11px] font-bold uppercase tracking-wider text-rose-700 dark:text-rose-400 block">
                Подтверждение действия
              </span>
              <h3 className="text-lg font-bold text-gray-900 dark:text-white leading-snug">
                Остановить всех роботов?
              </h3>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-xl text-gray-400 hover:text-gray-700 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            aria-label="Закрыть"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="p-6 space-y-4 text-xs sm:text-sm">
          {activeBotsCount > 0 ? (
            <>
              {/* Info Metrics */}
              <div className="grid grid-cols-2 gap-2.5">
                <div className="p-3 rounded-2xl bg-rose-50/70 dark:bg-rose-950/40 border border-rose-200/80 dark:border-rose-900/50">
                  <span className="text-[11px] text-rose-800 dark:text-rose-300 font-medium block">
                    Будет остановлено:
                  </span>
                  <span className="text-base sm:text-lg font-bold text-rose-900 dark:text-rose-100 font-mono">
                    {activeBotsCount} из {totalBotsCount} ботов
                  </span>
                </div>

                <div className="p-3 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200/80 dark:border-slate-700/80">
                  <span className="text-[11px] text-gray-500 dark:text-slate-400 font-medium block">
                    В позициях сейчас:
                  </span>
                  <span className="text-base sm:text-lg font-bold text-gray-900 dark:text-white font-mono">
                    {totalInvestedRub.toLocaleString('ru-RU')} ₽
                  </span>
                </div>
              </div>

              {/* Warning Notice */}
              <div className="p-3.5 rounded-2xl bg-amber-500/10 dark:bg-amber-500/15 border border-amber-300/80 dark:border-amber-700/60 text-amber-900 dark:text-amber-200 flex items-start gap-3">
                <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div className="space-y-1 text-xs">
                  <strong className="block font-semibold">Внимание:</strong>
                  <p className="text-[11px] sm:text-xs leading-relaxed text-amber-800 dark:text-amber-300">
                    Все фоновые процессы торговых алгоритмов будут завершены. Открытые на бирже позиции останутся без автоматического контроля, а ранее выставленные роботами лимитные заявки не будут отслеживаться алгоритмом.
                  </p>
                </div>
              </div>
            </>
          ) : (
            <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200/80 dark:border-slate-700/80 text-center space-y-2">
              <ShieldAlert className="w-8 h-8 text-gray-400 dark:text-slate-500 mx-auto" />
              <p className="text-gray-600 dark:text-slate-300 text-xs">
                В данный момент нет запущенных торговых алгоритмов. Все сконфигурированные боты уже находятся в режиме паузы или остановлены.
              </p>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-6 py-4 bg-gray-50/80 dark:bg-slate-800/50 border-t border-gray-100 dark:border-slate-800 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2.5 rounded-xl border border-gray-200 dark:border-slate-700 hover:bg-gray-100 dark:hover:bg-slate-800 text-gray-700 dark:text-slate-300 font-medium text-xs transition-colors cursor-pointer"
          >
            Отмена
          </button>

          {activeBotsCount > 0 ? (
            <button
              type="button"
              onClick={handleConfirmClick}
              className="px-4 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 active:scale-95 text-white font-semibold text-xs flex items-center gap-1.5 shadow-sm transition-all cursor-pointer"
            >
              <Square className="w-3.5 h-3.5 fill-current shrink-0" />
              <span>Остановить всех ({activeBotsCount})</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-medium text-xs transition-colors cursor-pointer"
            >
              Закрыть
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
