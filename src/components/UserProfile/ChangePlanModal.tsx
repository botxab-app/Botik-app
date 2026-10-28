import React, { useState, useEffect } from 'react';
import { 
  X, 
  Check, 
  Zap, 
  Sparkles, 
  Send, 
  CheckCircle2, 
  AlertCircle, 
  Loader2, 
  ShieldCheck,
  Mail,
  User as UserIcon,
  Layers,
  ArrowRight,
  Clock
} from 'lucide-react';
import { User, UserRole } from '../../types/auth';
import { TariffPlan, SELECTABLE_TARIFFS, getTariffByRole } from '../../types/tariff';
import { botApiService } from '../../services/botApiService';
import { bonusApiService } from '../../services/bonusApiService';

interface ChangePlanModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentUser: User | null;
  defaultPlanId?: UserRole;
  onPlanUpdated?: (updatedUser: User) => void;
}

export const ChangePlanModal: React.FC<ChangePlanModalProps> = ({
  isOpen,
  onClose,
  currentUser,
  defaultPlanId,
  onPlanUpdated
}) => {
  const currentTariff = getTariffByRole(currentUser?.role);
  
  // Default selected plan: if user is on trader, suggest 'plus'; if on plus, suggest 'pro'; else keep current
  const initialSelectedRole: UserRole = defaultPlanId || (currentUser?.role === 'trader' ? 'plus' : 'pro');
  
  const [selectedPlanId, setSelectedPlanId] = useState<UserRole>(initialSelectedRole);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [comment, setComment] = useState('');
  const [applyBonusDiscount, setApplyBonusDiscount] = useState(true);
  const [isInstantRedeeming, setIsInstantRedeeming] = useState(false);
  
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isSuccess, setIsSuccess] = useState(false);

  // Sync initial user data
  useEffect(() => {
    if (currentUser) {
      setEmail(currentUser.email || '');
      setName(currentUser.name || '');
      if (defaultPlanId) {
        setSelectedPlanId(defaultPlanId);
      } else if (currentUser.role === 'trader') {
        setSelectedPlanId('plus');
      } else {
        setSelectedPlanId('pro');
      }
    }
    setErrorMsg(null);
    setIsSuccess(false);
  }, [currentUser, isOpen, defaultPlanId]);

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

  const selectedPlan = SELECTABLE_TARIFFS.find(p => p.id === selectedPlanId) || SELECTABLE_TARIFFS[1];

  const userBonusBalance = typeof currentUser?.bonusBalance === 'number' ? currentUser.bonusBalance : 0;
  const maxUsableBonus = Math.min(userBonusBalance, selectedPlan.priceRub);
  const finalPrice = applyBonusDiscount ? Math.max(0, selectedPlan.priceRub - maxUsableBonus) : selectedPlan.priceRub;
  const canInstantRedeemPlus = selectedPlanId === 'plus' && userBonusBalance >= 250;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !email.includes('@')) {
      setErrorMsg('Пожалуйста, укажите корректный email адрес');
      return;
    }

    setLoading(true);
    setErrorMsg(null);

    const messageText = [
      `Заявка на смену тарифного плана с сайта BOTIK:`,
      `----------------------------------------`,
      `Пользователь: ${name.trim() || 'Трейдер'} (${email.trim()})`,
      `ID аккаунта: ${currentUser?.id || 'не указан'}`,
      `Текущий тариф/роль: ${currentTariff.name} (${currentTariff.id}) — ${currentTariff.priceLabel}`,
      `Запрашиваемый тариф/роль: ${selectedPlan.name} (${selectedPlan.id}) — ${selectedPlan.priceLabel}`,
      `Лимит роботов в новом тарифе: ${selectedPlan.maxBotsLabel}`,
      `----------------------------------------`,
      `Комментарий пользователя:`,
      comment.trim() || 'Без комментария'
    ].join('\n');

    const result = await botApiService.sendFeedback({
      email: email.trim(),
      name: name.trim() || undefined,
      category: 'Смена тарифного плана',
      subject: `Запрос на смену тарифа: ${selectedPlan.name} (${selectedPlan.priceLabel}) от ${name.trim() || email.trim()}`,
      message: messageText,
      systemDiagnostics: {
        currentRole: currentUser?.role || 'trader',
        requestedRole: selectedPlan.id,
        currentPlanName: currentTariff.name,
        requestedPlanName: selectedPlan.name,
        requestedPrice: selectedPlan.priceLabel,
        userId: currentUser?.id,
        timestamp: new Date().toISOString()
      }
    });

    setLoading(false);

    if (result.success) {
      setIsSuccess(true);
    } else {
      setErrorMsg(result.message || 'Ошибка отправки запроса. Пожалуйста, напишите напрямую на info@ralys.ru');
    }
  };

  return (
    <div 
      id="change-plan-modal-backdrop"
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/75 backdrop-blur-xs animate-fadeIn overflow-y-auto"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div 
        id="change-plan-modal-container"
        className="w-full max-w-2xl bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-gray-200 dark:border-slate-800 my-auto overflow-hidden flex flex-col max-h-[92vh]"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 dark:border-slate-800 bg-gray-50/50 dark:bg-slate-800/40">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-cyan-500/10 text-cyan-600 dark:text-cyan-400 flex items-center justify-center">
              <Zap className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-base font-bold text-gray-900 dark:text-white">
                Смена тарифного плана
              </h2>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                Запрос на изменение тарифа отправляется на info@ralys.ru
              </p>
            </div>
          </div>

          <button
            id="change-plan-modal-close-btn"
            onClick={onClose}
            className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-5 sm:p-6 overflow-y-auto space-y-6">
          {isSuccess ? (
            <div className="py-6 text-center space-y-4">
              <div className="w-14 h-14 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-8 h-8" />
              </div>
              <div>
                <h3 className="text-lg font-bold text-gray-900 dark:text-white">
                  Запрос успешно отправлен!
                </h3>
                <p className="text-sm text-gray-500 dark:text-slate-400 mt-1 max-w-md mx-auto">
                  Заявка на подключение тарифа <strong className="text-gray-900 dark:text-white">«{selectedPlan.name}»</strong> ({selectedPlan.priceLabel}) направлена на <span className="text-cyan-600 dark:text-cyan-400 font-mono font-semibold">info@ralys.ru</span>.
                </p>
              </div>

              <div className="p-4 rounded-xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200 dark:border-transparent max-w-md mx-auto text-xs text-left space-y-2 text-gray-600 dark:text-slate-300">
                <div className="flex justify-between">
                  <span className="text-gray-400">Получатель заявки:</span>
                  <span className="font-semibold text-gray-900 dark:text-white">info@ralys.ru</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-400">Email для ответа:</span>
                  <span className="font-semibold text-gray-900 dark:text-white">{email}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-400">Выбранный тариф:</span>
                  <span className="font-semibold text-cyan-600 dark:text-cyan-400">{selectedPlan.name} ({selectedPlan.priceLabel})</span>
                </div>
                <div className="pt-2 border-t border-gray-200 dark:border-slate-700/60 text-[11px] text-gray-500">
                  Менеджер свяжется с вами в течение рабочего дня для активации и выставления счета.
                </div>
              </div>

              <div className="pt-2">
                <button
                  id="change-plan-success-ok-btn"
                  onClick={onClose}
                  className="px-6 py-2.5 bg-cyan-600 hover:bg-cyan-500 text-white font-semibold text-xs rounded-xl shadow-sm transition-all cursor-pointer"
                >
                  Понятно, закрыть
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-6">
              
              {/* Tariff cards selection */}
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-2.5">
                  Выберите желаемый тариф:
                </label>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  {SELECTABLE_TARIFFS.map((plan) => {
                    const isSelected = selectedPlanId === plan.id;
                    const isCurrent = (currentUser?.role || 'trader') === plan.id;

                    return (
                      <div
                        key={plan.id}
                        id={`plan-card-${plan.id}`}
                        onClick={() => setSelectedPlanId(plan.id)}
                        className={`relative p-4 rounded-xl border-2 transition-all cursor-pointer flex flex-col justify-between ${
                          isSelected
                            ? 'border-cyan-500 bg-cyan-50/40 dark:bg-cyan-950/30 shadow-xs'
                            : 'border-gray-200 dark:border-slate-800 bg-gray-50/50 dark:bg-slate-800/40 hover:border-gray-300 dark:hover:border-slate-700'
                        }`}
                      >
                        {/* Status badges */}
                        <div className="flex items-center justify-between gap-1 mb-2">
                          <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                            plan.id === 'pro'
                              ? 'bg-cyan-500/10 text-cyan-600 dark:text-cyan-400 border border-cyan-500/20'
                              : plan.id === 'plus'
                              ? 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border border-indigo-500/20'
                              : 'bg-gray-200 dark:bg-slate-700 text-gray-700 dark:text-slate-300'
                          }`}>
                            {plan.badge}
                          </span>

                          {isCurrent && (
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
                              Текущий
                            </span>
                          )}
                        </div>

                        <div>
                          <h4 className="text-sm font-bold text-gray-900 dark:text-white">
                            {plan.name}
                          </h4>
                          <div className="text-base font-extrabold text-gray-900 dark:text-white font-mono mt-0.5">
                            {plan.priceLabel}
                          </div>
                          <div className="text-xs text-gray-500 dark:text-slate-400 mt-1 flex items-center gap-1.5">
                            <Layers className="w-3.5 h-3.5 text-cyan-500 shrink-0" />
                            <span>{plan.maxBotsLabel}</span>
                          </div>
                        </div>

                        {/* Radio circle at bottom */}
                        <div className="mt-3 pt-2.5 border-t border-gray-200/60 dark:border-slate-700/60 flex items-center justify-between text-xs">
                          <span className="text-[11px] text-gray-400">
                            {isSelected ? 'Выбран' : 'Выбрать'}
                          </span>
                          <div className={`w-4 h-4 rounded-full border flex items-center justify-center transition-colors ${
                            isSelected 
                              ? 'border-cyan-500 bg-cyan-500 text-white' 
                              : 'border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800'
                          }`}>
                            {isSelected && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Selected Plan Details Banner */}
              <div className="p-3.5 rounded-xl bg-gray-50/80 dark:bg-slate-800/60 border border-gray-200 dark:border-transparent text-xs space-y-1.5">
                <div className="flex items-center justify-between text-gray-900 dark:text-white font-semibold">
                  <span>В тариф «{selectedPlan.name}» включено:</span>
                  <span className="font-mono text-cyan-600 dark:text-cyan-400">{selectedPlan.priceLabel}</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-1 text-gray-600 dark:text-slate-300">
                  {selectedPlan.features.map((feat, idx) => (
                    <div key={idx} className="flex items-center gap-2">
                      <Check className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                      <span>{feat}</span>
                    </div>
                  ))}
                </div>
              </div>

              {/* 30-Day Period Notice */}
              {selectedPlan.id !== 'trader' && (
                <div className="p-3.5 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/40 border border-indigo-100 dark:border-indigo-900/50 flex items-start gap-2.5 text-xs text-indigo-950 dark:text-indigo-200">
                  <Clock className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0 mt-0.5" />
                  <div className="leading-relaxed">
                    <strong>Период действия:</strong> Платный тариф действует <strong>1 месяц (30 дней)</strong>. При отсутствии продления доступ автоматически возвращается на Базовый тариф (1 робот). Все ваши настройки и пресеты сохраняются.
                  </div>
                </div>
              )}

              {/* Bonus points redemption banner */}
              {userBonusBalance > 0 && selectedPlan.priceRub > 0 && (
                <div className="p-3.5 rounded-xl bg-gradient-to-r from-amber-500/10 via-yellow-500/10 to-amber-500/10 border border-amber-300/40 dark:border-amber-500/30 text-xs space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Sparkles className="w-4 h-4 text-amber-500" />
                      <span className="font-bold text-gray-900 dark:text-white">
                        Использовать бонусы с баланса ({userBonusBalance} б.)
                      </span>
                    </div>
                    <label className="relative inline-flex items-center cursor-pointer">
                      <input
                        type="checkbox"
                        checked={applyBonusDiscount}
                        onChange={(e) => setApplyBonusDiscount(e.target.checked)}
                        className="sr-only peer"
                      />
                      <div className="w-9 h-5 bg-gray-200 peer-focus:outline-none rounded-full peer dark:bg-slate-700 peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-amber-500" />
                    </label>
                  </div>

                  {applyBonusDiscount && (
                    <div className="flex items-center justify-between pt-1 border-t border-amber-200/50 dark:border-amber-800/40 text-[11px]">
                      <span className="text-gray-600 dark:text-slate-300">
                        Списание бонусов: -{maxUsableBonus} ₽ (1 б. = 1 ₽)
                      </span>
                      <span className="font-bold text-amber-700 dark:text-amber-300">
                        Итого к оплате: {finalPrice} ₽
                      </span>
                    </div>
                  )}

                  {canInstantRedeemPlus && (
                    <div className="pt-1.5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 border-t border-amber-200/50 dark:border-amber-800/40">
                      <span className="text-[11px] text-amber-800 dark:text-amber-200 font-medium">
                        У вас достаточно баллов для активации Plus за 250 бонусов:
                      </span>
                      <button
                        type="button"
                        onClick={async () => {
                          setIsInstantRedeeming(true);
                          setErrorMsg(null);
                          try {
                            const res = await bonusApiService.redeemTariff('plus', 250);
                            if (res.success) {
                              if (res.user && onPlanUpdated) onPlanUpdated(res.user);
                              setIsSuccess(true);
                            } else {
                              setErrorMsg(res.error || 'Ошибка активации');
                            }
                          } catch (e: any) {
                            setErrorMsg(e.message || 'Ошибка сети');
                          } finally {
                            setIsInstantRedeeming(false);
                          }
                        }}
                        disabled={isInstantRedeeming}
                        className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-white font-bold text-xs flex items-center gap-1.5 shadow-2xs transition-colors cursor-pointer disabled:opacity-50"
                      >
                        {isInstantRedeeming ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Zap className="w-3.5 h-3.5 fill-current" />
                        )}
                        <span>Активировать за 250 б.</span>
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Contact Information Form Fields */}
              <div className="space-y-3.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300 mb-1">
                      Email для связи: <span className="text-rose-500">*</span>
                    </label>
                    <div className="relative">
                      <Mail className="w-4 h-4 text-gray-400 absolute left-3 top-2.5 pointer-events-none" />
                      <input
                        id="change-plan-email-input"
                        type="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="your@email.ru"
                        required
                        className="w-full pl-9 pr-3 py-2 bg-white dark:bg-slate-800 border border-gray-200 dark:border-transparent rounded-xl text-gray-900 dark:text-white text-xs focus:outline-none focus:ring-2 focus:ring-cyan-500"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300 mb-1">
                      Ваше имя:
                    </label>
                    <div className="relative">
                      <UserIcon className="w-4 h-4 text-gray-400 absolute left-3 top-2.5 pointer-events-none" />
                      <input
                        id="change-plan-name-input"
                        type="text"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="Имя или позывной"
                        className="w-full pl-9 pr-3 py-2 bg-white dark:bg-slate-800 border border-gray-200 dark:border-transparent rounded-xl text-gray-900 dark:text-white text-xs focus:outline-none focus:ring-2 focus:ring-cyan-500"
                      />
                    </div>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300 mb-1">
                    Комментарий / пожелания к оплате (опционально):
                  </label>
                  <textarea
                    id="change-plan-comment-input"
                    rows={2}
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                    placeholder="Например: удобна оплата через СБП, за 3 месяца или выставление счета на юридическое лицо..."
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-gray-200 dark:border-transparent rounded-xl text-gray-900 dark:text-white text-xs focus:outline-none focus:ring-2 focus:ring-cyan-500 placeholder:text-gray-400 resize-none"
                  />
                </div>
              </div>

              {/* Error display */}
              {errorMsg && (
                <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-transparent text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{errorMsg}</span>
                </div>
              )}

              {/* Submit Buttons */}
              <div className="flex items-center justify-end gap-3 pt-2 border-t border-gray-200 dark:border-slate-800">
                <button
                  type="button"
                  id="change-plan-cancel-btn"
                  onClick={onClose}
                  disabled={loading}
                  className="px-4 py-2 text-xs font-medium text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white transition-colors cursor-pointer"
                >
                  Отмена
                </button>

                <button
                  type="submit"
                  id="change-plan-submit-btn"
                  disabled={loading}
                  className="px-5 py-2.5 bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white font-semibold text-xs rounded-xl shadow-xs transition-all flex items-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  {loading ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Отправка запроса...</span>
                    </>
                  ) : (
                    <>
                      <Send className="w-3.5 h-3.5" />
                      <span>Отправить запрос на info@ralys.ru</span>
                    </>
                  )}
                </button>
              </div>

            </form>
          )}
        </div>
      </div>
    </div>
  );
};
