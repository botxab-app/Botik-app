import React, { useEffect } from 'react';
import { 
  X, 
  KeyRound, 
  Cpu, 
  ArrowRight, 
  Play, 
  CheckCircle2, 
  Info 
} from 'lucide-react';
import { BrokerType, SUPPORTED_BROKERS } from '../../types/bot';

interface SimulationWarningModalProps {
  isOpen: boolean;
  onClose: () => void;
  botName?: string;
  broker?: BrokerType;
  isAll?: boolean;
  onConfirmSimulation: () => void;
  onNavigateToToken: () => void;
}

export const SimulationWarningModal: React.FC<SimulationWarningModalProps> = ({
  isOpen,
  onClose,
  botName,
  broker,
  isAll,
  onConfirmSimulation,
  onNavigateToToken,
}) => {
  const brokerKey = (broker || 'bcs') as BrokerType;
  const brokerMeta = SUPPORTED_BROKERS[brokerKey] || SUPPORTED_BROKERS.bcs;
  const brokerName = brokerMeta.name;
  const brokerShortName = brokerMeta.shortName;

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

  return (
    <div 
      id="simulation-warning-modal-backdrop"
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div 
        id="simulation-warning-modal-container"
        className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 w-full max-w-lg rounded-3xl shadow-2xl overflow-hidden text-gray-900 dark:text-white transition-all"
      >
        {/* Header */}
        <div className="px-6 pt-6 pb-4 flex items-start justify-between gap-4">
          <div className="flex items-center gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-amber-500/15 dark:bg-amber-500/20 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
              <KeyRound className="w-6 h-6" />
            </div>
            <div>
              <span className="text-[11px] font-bold uppercase tracking-wider text-amber-700 dark:text-amber-400 block">
                {isAll ? 'Токен брокера не подключен' : `Токен ${brokerShortName} не подключен`}
              </span>
              <h3 className="text-lg font-bold text-gray-900 dark:text-white leading-snug">
                Запуск в режиме «Демо-симуляция»?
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
        <div className="px-6 py-2 space-y-4 text-sm text-gray-600 dark:text-slate-300">
          <p>
            {isAll ? (
              <>
                Вы запускаете <strong className="text-gray-900 dark:text-white">всех роботов</strong>, но в приложении еще не сохранены API-токены для подключения к брокерам.
              </>
            ) : (
              <>
                Вы запускаете робота <strong className="text-gray-900 dark:text-white">«{botName || 'Без названия'}»</strong> без привязанного API-токена брокера <strong className="text-gray-900 dark:text-white">{brokerName}</strong>.
              </>
            )}
          </p>

          <div className="p-4 rounded-2xl bg-sky-50/80 dark:bg-sky-950/40 border border-sky-200/80 dark:border-sky-900/60 space-y-2 text-xs">
            <div className="font-semibold text-sky-900 dark:text-sky-200 flex items-center gap-1.5">
              <Cpu className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
              <span>Что произойдет в режиме симуляции:</span>
            </div>
            <ul className="space-y-1.5 text-sky-800 dark:text-sky-300 pl-5 list-disc">
              <li>Робот подключится к Московской бирже (MOEX) и будет получать живые котировки.</li>
              <li>Сетка Антимартингейл и тейк-профит будут рассчитываться в реальном времени.</li>
              <li><strong>Реальные деньги на счете задействованы не будут</strong> (все сделки виртуальные).</li>
            </ul>
          </div>

          <div className="p-3 rounded-xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200 dark:border-slate-800 text-xs text-gray-500 dark:text-slate-400 flex items-center gap-2">
            <Info className="w-4 h-4 text-gray-400 dark:text-slate-400 shrink-0" />
            <span>
              Если вы хотите торговать на реальные деньги, добавьте токен {brokerShortName} перед запуском.
            </span>
          </div>
        </div>

        {/* Actions */}
        <div className="p-6 pt-4 flex flex-col sm:flex-row gap-3">
          <button
            type="button"
            id="btn-modal-connect-token"
            onClick={onNavigateToToken}
            className="flex-1 py-3 px-5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-medium text-sm flex items-center justify-center gap-2 shadow-sm transition-all cursor-pointer"
          >
            <span>{isAll ? 'Подключить токен брокера' : `Подключить токен ${brokerShortName}`}</span>
            <ArrowRight className="w-4 h-4" />
          </button>

          <button
            type="button"
            id="btn-modal-confirm-simulation"
            onClick={onConfirmSimulation}
            className="py-3 px-5 rounded-xl bg-sky-600 hover:bg-sky-700 text-white font-medium text-sm flex items-center justify-center gap-2 shadow-2xs transition-all cursor-pointer"
          >
            <Play className="w-4 h-4 fill-current" />
            <span>Запустить в симуляции</span>
          </button>
        </div>
      </div>
    </div>
  );
};
