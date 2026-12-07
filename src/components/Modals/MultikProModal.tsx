import React, { useEffect } from 'react';
import { 
  X, 
  Sparkles, 
  Lock, 
  Crown, 
  ArrowRight, 
  Check, 
  Layers, 
  Activity, 
  TrendingUp, 
  ShieldCheck 
} from 'lucide-react';
import { User, UserRole } from '../../types/auth';
import { getTariffByRole } from '../../types/tariff';

interface MultikProModalProps {
  isOpen: boolean;
  onClose: () => void;
  onUpgradeToPro: () => void;
  botName?: string;
  currentUser?: User | null;
}

export const MultikProModal: React.FC<MultikProModalProps> = ({
  isOpen,
  onClose,
  onUpgradeToPro,
  botName,
  currentUser
}) => {
  const currentTariff = getTariffByRole(currentUser?.role);

  // Close on ESC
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
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs animate-in fade-in duration-200">
      <div 
        className="relative w-full max-w-lg bg-white dark:bg-slate-900 border border-purple-200 dark:border-purple-900/50 rounded-3xl shadow-2xl overflow-hidden flex flex-col transition-all"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Gradient Banner */}
        <div className="bg-gradient-to-r from-purple-600 via-indigo-600 to-amber-500 p-6 text-white relative">
          <button
            type="button"
            onClick={onClose}
            className="absolute top-4 right-4 p-2 rounded-xl bg-black/20 hover:bg-black/30 text-white/90 hover:text-white transition-colors cursor-pointer"
            title="Закрыть"
          >
            <X className="w-4 h-4" />
          </button>

          <div className="flex items-center gap-3 mb-2">
            <div className="w-10 h-10 rounded-2xl bg-white/20 backdrop-blur-md flex items-center justify-center text-amber-300 ring-2 ring-white/30">
              <Crown className="w-5 h-5 fill-current" />
            </div>
            <div>
              <span className="text-[11px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-white/20 text-white/90">
                Эксклюзив для PRO & Admin
              </span>
              <h2 className="text-xl font-bold text-white mt-0.5">
                Запуск роботов «Multik / Futures»
              </h2>
            </div>
          </div>
          <p className="text-xs text-white/80 leading-relaxed max-w-sm">
            Продвинутые трендовые алгоритмы для акций (Multik) и фьючерсов FORTS (Futures) доступны пользователям с тарифом <strong>PRO</strong> или правами <strong>Администратора</strong>.
          </p>
        </div>

        {/* Body Details */}
        <div className="p-6 space-y-4 text-xs text-gray-700 dark:text-slate-300">
          {botName && (
            <div className="p-3 rounded-2xl bg-purple-50 dark:bg-purple-950/40 border border-purple-200 dark:border-purple-900/60 flex items-center gap-2.5">
              <Lock className="w-4 h-4 text-purple-600 dark:text-purple-400 shrink-0" />
              <div className="min-w-0">
                <span className="text-gray-500 dark:text-slate-400 block text-[11px]">Выбранный экземпляр:</span>
                <span className="font-bold text-gray-900 dark:text-white truncate block">{botName}</span>
              </div>
            </div>
          )}

          <div className="space-y-2.5">
            <div className="font-bold text-sm text-gray-900 dark:text-white">
              Что входит в PRO (Multik и Futures FORTS):
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200/80 dark:border-slate-800 flex items-start gap-2">
                <Check className="w-4 h-4 text-purple-600 dark:text-purple-400 shrink-0 mt-0.5" />
                <span>Двусторонняя торговля (LONG, SHORT и BOTH)</span>
              </div>
              <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200/80 dark:border-slate-800 flex items-start gap-2">
                <Check className="w-4 h-4 text-purple-600 dark:text-purple-400 shrink-0 mt-0.5" />
                <span>MA Cross, Divergence V2, MACD и RSI</span>
              </div>
              <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200/80 dark:border-slate-800 flex items-start gap-2">
                <Check className="w-4 h-4 text-cyan-600 dark:text-cyan-400 shrink-0 mt-0.5" />
                <span>Торговля фьючерсами FORTS (ГО, клиринг, экспирация)</span>
              </div>
              <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200/80 dark:border-slate-800 flex items-start gap-2">
                <Check className="w-4 h-4 text-purple-600 dark:text-purple-400 shrink-0 mt-0.5" />
                <span>Безлимитный запуск фоновых демонов 24/7</span>
              </div>
            </div>
          </div>

          <div className="p-3.5 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/50 flex items-center justify-between gap-3">
            <div>
              <span className="text-gray-500 dark:text-slate-400 block text-[11px]">Ваш текущий тариф:</span>
              <strong className="text-gray-900 dark:text-white text-xs">{currentTariff.name} ({currentTariff.priceLabel})</strong>
            </div>
            <span className="px-2 py-1 rounded-lg bg-amber-100 dark:bg-amber-900/60 text-amber-800 dark:text-amber-300 font-bold text-[10px]">
              {currentTariff.maxBotsLabel} (только Antigeil)
            </span>
          </div>
        </div>

        {/* Footer Actions */}
        <div className="p-4 bg-gray-50 dark:bg-slate-800/80 border-t border-gray-100 dark:border-slate-800 flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2.5 rounded-xl font-semibold text-xs text-gray-600 dark:text-slate-300 hover:text-gray-900 dark:hover:text-white bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 hover:bg-gray-100 dark:hover:bg-slate-700 transition-colors cursor-pointer"
          >
            Закрыть
          </button>
          <button
            type="button"
            onClick={() => {
              onClose();
              onUpgradeToPro();
            }}
            className="flex items-center gap-2 px-5 py-2.5 rounded-xl font-bold text-xs text-white bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-700 hover:to-indigo-700 shadow-md shadow-purple-600/20 active:scale-[0.98] transition-all cursor-pointer"
          >
            <span>Перейти на тариф PRO</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};
