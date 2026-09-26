import React, { useEffect, useState } from 'react';
import { AlertTriangle, AlertOctagon, X, ShieldAlert, Terminal, Users, Cpu, Loader2 } from 'lucide-react';

interface EmergencyStopModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void> | void;
  activeProcessesCount: number;
  activeUsersCount: number;
  activeTickers?: string[];
  loading?: boolean;
}

export const EmergencyStopModal: React.FC<EmergencyStopModalProps> = ({
  isOpen,
  onClose,
  onConfirm,
  activeProcessesCount,
  activeUsersCount,
  activeTickers = [],
  loading = false,
}) => {
  const [confirmInput, setConfirmInput] = useState('');

  useEffect(() => {
    if (isOpen) {
      setConfirmInput('');
    }
  }, [isOpen]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isOpen && !loading) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose, loading]);

  if (!isOpen) return null;

  const normalized = confirmInput.trim().toUpperCase();
  const isCodeValid = normalized === 'СТОП' || normalized === 'KILL' || normalized === 'STOP';

  const handleExecute = async () => {
    if (!isCodeValid || loading) return;
    await onConfirm();
  };

  return (
    <div
      id="emergency-stop-modal-backdrop"
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto animate-fadeIn"
      onClick={(e) => {
        if (e.target === e.currentTarget && !loading) onClose();
      }}
    >
      <div
        id="emergency-stop-modal-container"
        className="bg-white dark:bg-slate-900 border border-rose-300 dark:border-rose-900/60 w-full max-w-lg rounded-3xl shadow-2xl overflow-hidden text-gray-900 dark:text-white transition-all transform scale-100 ring-1 ring-rose-500/20"
      >
        {/* Header with Danger Banner */}
        <div className="bg-rose-500/10 dark:bg-rose-950/40 px-6 pt-6 pb-4 flex items-start justify-between gap-4 border-b border-rose-200/80 dark:border-rose-900/40">
          <div className="flex items-center gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-rose-600 text-white flex items-center justify-center shadow-md shadow-rose-600/30 shrink-0">
              <AlertOctagon className="w-6 h-6 animate-pulse" />
            </div>
            <div>
              <span className="text-[11px] font-bold uppercase tracking-wider text-rose-700 dark:text-rose-400 flex items-center gap-1.5">
                <ShieldAlert className="w-3.5 h-3.5" />
                Административное действие: Kill All
              </span>
              <h3 className="text-lg font-bold text-gray-900 dark:text-white leading-snug">
                Экстренная остановка всей платформы
              </h3>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={loading}
            className="p-1.5 rounded-xl text-gray-400 hover:text-gray-700 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50"
            aria-label="Закрыть"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-6 space-y-5 text-xs sm:text-sm">
          {/* Impact Stats */}
          <div className="grid grid-cols-2 gap-3">
            <div className="p-3.5 rounded-2xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-900/40">
              <div className="flex items-center gap-2 text-rose-700 dark:text-rose-300 text-xs font-semibold">
                <Cpu className="w-4 h-4" />
                <span>Активных процессов:</span>
              </div>
              <div className="text-2xl font-bold font-mono text-rose-900 dark:text-rose-100 mt-1">
                {activeProcessesCount}
              </div>
              <div className="text-[11px] text-rose-700/80 dark:text-rose-400/80 mt-0.5">
                будут немедленно завершены
              </div>
            </div>

            <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-slate-700">
              <div className="flex items-center gap-2 text-gray-700 dark:text-slate-300 text-xs font-semibold">
                <Users className="w-4 h-4 text-indigo-500" />
                <span>Затронуто аккаунтов:</span>
              </div>
              <div className="text-2xl font-bold font-mono text-gray-900 dark:text-white mt-1">
                {activeUsersCount}
              </div>
              <div className="text-[11px] text-gray-500 dark:text-slate-400 mt-0.5">
                пользователей платформы
              </div>
            </div>
          </div>

          {/* Active Tickers Preview (if any) */}
          {activeTickers.length > 0 && (
            <div className="space-y-1.5">
              <span className="text-[11px] font-semibold text-gray-500 dark:text-slate-400 block">
                Активные биржевые тикеры в пуле:
              </span>
              <div className="flex flex-wrap gap-1.5 max-h-20 overflow-y-auto pr-1">
                {activeTickers.map((t, idx) => (
                  <span
                    key={idx}
                    className="px-2 py-0.5 rounded-lg bg-gray-100 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 font-mono text-xs font-bold text-gray-800 dark:text-slate-200"
                  >
                    {t}
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Warning Message Box */}
          <div className="p-3.5 rounded-2xl bg-amber-500/10 dark:bg-amber-500/15 border border-amber-300/80 dark:border-amber-700/60 text-amber-950 dark:text-amber-200 space-y-1.5">
            <div className="flex items-center gap-2 font-bold text-xs text-amber-900 dark:text-amber-300">
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span>Последствия аварийной остановки:</span>
            </div>
            <ul className="list-disc list-inside text-[11px] sm:text-xs space-y-1 text-amber-800 dark:text-amber-200/90 leading-relaxed pl-1">
              <li>Всем процессам Python на сервере будет немедленно отправлен сигнал остановки.</li>
              <li>Биржевые заявки в стакане брокера останутся без автоматического контроля алгоритмов.</li>
              <li>Все пользователи увидят статус «Остановлен» в своих личных кабинетах.</li>
            </ul>
          </div>

          {/* Safety Confirm Input */}
          <div className="space-y-2 pt-1">
            <label className="block text-xs font-medium text-gray-700 dark:text-slate-300">
              Для защиты от случайного нажатия введите слово <strong className="text-rose-600 font-bold">СТОП</strong> или <strong className="text-rose-600 font-bold">KILL</strong>:
            </label>
            <div className="relative">
              <Terminal className="w-4 h-4 text-gray-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={confirmInput}
                onChange={(e) => setConfirmInput(e.target.value)}
                placeholder="Введите СТОП или KILL"
                disabled={loading}
                className="w-full pl-10 pr-4 py-2.5 bg-gray-50 dark:bg-slate-800/90 border border-gray-300 dark:border-slate-700 rounded-xl text-xs sm:text-sm font-mono text-gray-900 dark:text-white placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-rose-500 focus:border-rose-500 transition-all uppercase"
                autoFocus
              />
            </div>
            {confirmInput.length > 0 && !isCodeValid && (
              <span className="text-[11px] text-rose-500 font-medium block">
                Введите в точности слово «СТОП» или «KILL»
              </span>
            )}
          </div>
        </div>

        {/* Actions Footer */}
        <div className="px-6 py-4 bg-gray-50/80 dark:bg-slate-800/50 border-t border-gray-100 dark:border-slate-800 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            disabled={loading}
            className="px-4 py-2.5 rounded-xl border border-gray-200 dark:border-slate-700 hover:bg-gray-100 dark:hover:bg-slate-800 text-gray-700 dark:text-slate-300 font-medium text-xs transition-colors cursor-pointer disabled:opacity-50"
          >
            Отмена
          </button>

          <button
            type="button"
            onClick={handleExecute}
            disabled={!isCodeValid || loading}
            className={`px-4 py-2.5 rounded-xl text-white font-semibold text-xs flex items-center gap-2 shadow-sm transition-all cursor-pointer ${
              isCodeValid && !loading
                ? 'bg-rose-600 hover:bg-rose-700 active:scale-95 shadow-rose-600/30 ring-2 ring-rose-500/50'
                : 'bg-rose-400 dark:bg-rose-900/60 opacity-50 cursor-not-allowed'
            }`}
          >
            {loading ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Остановка процессов...</span>
              </>
            ) : (
              <>
                <AlertOctagon className="w-3.5 h-3.5 shrink-0" />
                <span>Остановить все ({activeProcessesCount})</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
