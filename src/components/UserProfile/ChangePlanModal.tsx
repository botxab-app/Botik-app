import React, { useState, useEffect } from 'react';
import { 
  X, 
  Check, 
  Zap, 
  Sparkles, 
  CheckCircle2, 
  AlertCircle, 
  Loader2, 
  ShieldCheck,
  Layers,
  Clock,
  CreditCard,
  ExternalLink,
  RefreshCw,
  Receipt
} from 'lucide-react';
import confetti from 'canvas-confetti';
import { User, UserRole } from '../../types/auth';
import { SELECTABLE_TARIFFS, getTariffByRole, formatPlanExpiresDate } from '../../types/tariff';
import { bonusApiService } from '../../services/bonusApiService';
import { RobokassaOrderItem } from '../../types/bonus';
import { playNotificationChime } from '../../utils/notificationSound';

interface ChangePlanModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentUser: User | null;
  defaultPlanId?: UserRole;
  onPlanUpdated?: (updatedUser: User) => void;
  onNavigateToBonusWallet?: () => void;
}

export const ChangePlanModal: React.FC<ChangePlanModalProps> = ({
  isOpen,
  onClose,
  currentUser,
  defaultPlanId,
  onPlanUpdated
}) => {
  const currentTariff = getTariffByRole(currentUser?.role);
  const initialSelectedRole: UserRole =
    defaultPlanId && defaultPlanId !== 'trader'
      ? defaultPlanId
      : currentUser?.role === 'trader'
      ? 'plus'
      : 'pro';

  const [selectedPlanId, setSelectedPlanId] = useState<UserRole>(initialSelectedRole);
  const [isRedeeming, setIsRedeeming] = useState(false);
  const [isCreatingOrder, setIsCreatingOrder] = useState(false);
  const [isVerifyingOrder, setIsVerifyingOrder] = useState(false);
  const [pendingOrder, setPendingOrder] = useState<RobokassaOrderItem | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successData, setSuccessData] = useState<{
    title: string;
    message: string;
    planName: string;
    balanceAfter: number;
    expiresAt?: string | null;
  } | null>(null);

  useEffect(() => {
    if (currentUser && isOpen) {
      if (defaultPlanId && defaultPlanId !== 'trader') {
        setSelectedPlanId(defaultPlanId);
      } else if (currentUser.role === 'trader') {
        setSelectedPlanId('plus');
      } else {
        setSelectedPlanId('pro');
      }
    }
    setErrorMsg(null);
    setPendingOrder(null);
    setSuccessData(null);
  }, [currentUser?.id, isOpen, defaultPlanId]);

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

  const selectedPlan = SELECTABLE_TARIFFS.find((p) => p.id === selectedPlanId) || SELECTABLE_TARIFFS[1];
  const userBonusBalance = typeof currentUser?.bonusBalance === 'number' ? currentUser.bonusBalance : 0;

  // Welcome discount rule: Trader -> Plus costs 250 bonus points (instead of 500).
  // Renewal of Plus costs 500 points. PRO costs 2490 points.
  const isWelcomeDiscountPlus =
    selectedPlan.id === 'plus' && (!currentUser?.role || currentUser.role === 'trader');

  const requiredPoints =
    selectedPlan.id === 'pro'
      ? 2490
      : selectedPlan.id === 'plus'
      ? isWelcomeDiscountPlus
        ? 250
        : 500
      : 0;

  const missingPoints = Math.max(0, Math.ceil(requiredPoints - userBonusBalance));
  const hasEnoughPoints = requiredPoints > 0 && userBonusBalance >= requiredPoints;

  const handleRedeemWithPoints = async () => {
    if (selectedPlan.id !== 'plus' && selectedPlan.id !== 'pro') return;
    setIsRedeeming(true);
    setErrorMsg(null);

    try {
      const res = await bonusApiService.redeemTariff(selectedPlan.id, requiredPoints);
      if (res.success) {
        confetti({ particleCount: 95, spread: 75, origin: { y: 0.55 } });
        playNotificationChime('success');
        if (res.user && onPlanUpdated) {
          onPlanUpdated(res.user);
        }
        setSuccessData({
          title: `Тариф «${selectedPlan.name}» подключен!`,
          message:
            res.message ||
            `Подписка «${selectedPlan.name}» успешно активирована на 30 дней за ${requiredPoints} баллов.`,
          planName: selectedPlan.name,
          balanceAfter: typeof res.user?.bonusBalance === 'number' ? res.user.bonusBalance : userBonusBalance - requiredPoints,
          expiresAt: res.user?.planExpiresAt
        });
      } else {
        setErrorMsg(res.error || 'Не удалось активировать тариф за баллы');
      }
    } catch (e: any) {
      setErrorMsg(e.message || 'Ошибка соединения с сервером');
    } finally {
      setIsRedeeming(false);
    }
  };

  const handleTopUpMissingViaRobokassa = async () => {
    if (missingPoints <= 0) return;
    if (selectedPlan.id !== 'plus' && selectedPlan.id !== 'pro') return;

    setIsCreatingOrder(true);
    setErrorMsg(null);

    try {
      const res = await bonusApiService.createTopUpOrder(missingPoints, selectedPlan.id);
      if (res.success && res.order && res.paymentUrl) {
        setPendingOrder({ ...res.order, paymentUrl: res.paymentUrl });
        // If running as top-level window outside iframe, can redirect immediately
        if (typeof window !== 'undefined' && window.self === window.top) {
          window.location.href = res.paymentUrl;
        }
      } else {
        setErrorMsg(res.error || 'Не удалось сформировать счёт в Робокассе');
      }
    } catch (e: any) {
      setErrorMsg(e.message || 'Ошибка при обращении к платёжному шлюзу');
    } finally {
      setIsCreatingOrder(false);
    }
  };

  const handleVerifyPendingOrder = async (simulateTest = false) => {
    if (!pendingOrder) return;
    setIsVerifyingOrder(true);
    setErrorMsg(null);

    try {
      const res = await bonusApiService.verifyOrder(pendingOrder.invId, simulateTest);
      if (res.success && res.paid) {
        confetti({ particleCount: 100, spread: 80, origin: { y: 0.55 } });
        playNotificationChime('success');
        if (res.user && onPlanUpdated) {
          onPlanUpdated(res.user);
        }
        setPendingOrder(null);
        setSuccessData({
          title: res.planActivated
            ? `Баланс пополнен и тариф «${selectedPlan.name}» подключен!`
            : `Баланс пополнен на +${pendingOrder.pointsToCredit} баллов!`,
          message:
            res.message ||
            `Оплата по счёту №${pendingOrder.invId} получена, подписка «${selectedPlan.name}» активирована на 30 дней.`,
          planName: selectedPlan.name,
          balanceAfter: typeof res.user?.bonusBalance === 'number' ? res.user.bonusBalance : userBonusBalance,
          expiresAt: res.user?.planExpiresAt
        });
      } else {
        setErrorMsg(
          res.message ||
            res.error ||
            'Оплата ещё не поступила. Завершите оплату в окне Робокассы и нажмите «Проверить оплату».'
        );
      }
    } catch (e: any) {
      setErrorMsg(e.message || 'Ошибка проверки статуса счёта');
    } finally {
      setIsVerifyingOrder(false);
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
            <div className="w-8 h-8 rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400 flex items-center justify-center">
              <Zap className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-base font-bold text-gray-900 dark:text-white">
                Подключение и продление подписки за баллы
              </h2>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                Оплата тарифов списывается с бонусного кошелька (пополнение через Робокассу, 1 балл = 1 ₽)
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
        <div className="p-5 sm:p-6 overflow-y-auto space-y-5">
          {successData ? (
            <div className="py-6 text-center space-y-4">
              <div className="w-14 h-14 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-8 h-8" />
              </div>
              <div>
                <h3 className="text-lg font-bold text-gray-900 dark:text-white">
                  {successData.title}
                </h3>
                <p className="text-sm text-gray-500 dark:text-slate-400 mt-1 max-w-md mx-auto">
                  {successData.message}
                </p>
              </div>

              <div className="p-4 rounded-xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200 dark:border-slate-700/60 max-w-md mx-auto text-xs text-left space-y-2 text-gray-600 dark:text-slate-300">
                <div className="flex justify-between">
                  <span className="text-gray-400">Активный тариф:</span>
                  <span className="font-bold text-cyan-600 dark:text-cyan-400">{successData.planName}</span>
                </div>
                {successData.expiresAt && (
                  <div className="flex justify-between">
                    <span className="text-gray-400">Действует до:</span>
                    <span className="font-semibold text-gray-900 dark:text-white">
                      {formatPlanExpiresDate(successData.expiresAt)}
                    </span>
                  </div>
                )}
                <div className="flex justify-between">
                  <span className="text-gray-400">Остаток на кошельке:</span>
                  <span className="font-bold text-amber-600 dark:text-amber-400">
                    {successData.balanceAfter.toLocaleString('ru-RU')} баллов
                  </span>
                </div>
              </div>

              <div className="pt-2">
                <button
                  id="change-plan-success-ok-btn"
                  onClick={onClose}
                  className="px-6 py-2.5 bg-cyan-600 hover:bg-cyan-500 text-white font-semibold text-xs rounded-xl shadow-xs transition-all cursor-pointer"
                >
                  Отлично, закрыть
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-5">
              {/* Tariff cards selection */}
              <div>
                <div className="flex items-center justify-between mb-2.5">
                  <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400">
                    Выберите тарифный план:
                  </label>
                  <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-50 dark:bg-amber-950/50 border border-amber-200/70 dark:border-amber-800/50 text-amber-700 dark:text-amber-300 text-xs font-bold">
                    <Sparkles className="w-3.5 h-3.5 text-amber-500" />
                    <span>Ваш баланс: {userBonusBalance.toLocaleString('ru-RU')} баллов</span>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  {SELECTABLE_TARIFFS.map((plan) => {
                    const isSelected = selectedPlanId === plan.id;
                    const isCurrent = (currentUser?.role || 'trader') === plan.id;
                    const showWelcomeDiscount =
                      plan.id === 'plus' && (!currentUser?.role || currentUser.role === 'trader');

                    return (
                      <div
                        key={plan.id}
                        id={`plan-card-${plan.id}`}
                        onClick={() => {
                          setSelectedPlanId(plan.id);
                          setPendingOrder(null);
                          setErrorMsg(null);
                        }}
                        className={`relative p-4 rounded-xl border-2 transition-all cursor-pointer flex flex-col justify-between ${
                          isSelected
                            ? 'border-cyan-500 bg-cyan-50/40 dark:bg-cyan-950/30 shadow-xs'
                            : 'border-gray-200 dark:border-slate-800 bg-gray-50/50 dark:bg-slate-800/40 hover:border-gray-300 dark:hover:border-slate-700'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1 mb-2">
                          <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                            plan.id === 'pro'
                              ? 'bg-cyan-500/10 text-cyan-600 dark:text-cyan-400 border border-cyan-500/20'
                              : plan.id === 'plus'
                              ? 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border border-indigo-500/20'
                              : 'bg-gray-200 dark:bg-slate-700 text-gray-700 dark:text-slate-300'
                          }`}>
                            {showWelcomeDiscount ? 'Скидка -50%' : plan.badge}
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
                          {showWelcomeDiscount ? (
                            <div className="mt-0.5 flex items-baseline gap-1.5">
                              <span className="text-xs line-through text-gray-400 font-mono">500</span>
                              <span className="text-base font-extrabold text-amber-600 dark:text-amber-400 font-mono">
                                250 баллов
                              </span>
                            </div>
                          ) : (
                            <div className="text-base font-extrabold text-gray-900 dark:text-white font-mono mt-0.5">
                              {plan.priceRub === 0 ? '0 баллов' : `${plan.priceRub} баллов`}
                            </div>
                          )}
                          <div className="text-xs text-gray-500 dark:text-slate-400 mt-1 flex items-center gap-1.5">
                            <Layers className="w-3.5 h-3.5 text-cyan-500 shrink-0" />
                            <span>{plan.maxBotsLabel}</span>
                          </div>
                        </div>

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
              <div className="p-3.5 rounded-xl bg-gray-50/80 dark:bg-slate-800/60 border border-gray-200 dark:border-slate-700/60 text-xs space-y-1.5">
                <div className="flex items-center justify-between text-gray-900 dark:text-white font-semibold">
                  <span>В тариф «{selectedPlan.name}» включено:</span>
                  <span className="font-mono text-cyan-600 dark:text-cyan-400">
                    {requiredPoints > 0 ? `${requiredPoints} баллов / 30 дней` : 'Бесплатно'}
                  </span>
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

              {/* Payment & Balance Calculation Box for Paid Plans */}
              {selectedPlan.id !== 'trader' ? (
                <div className="p-4 rounded-2xl bg-gradient-to-br from-amber-500/10 via-yellow-500/5 to-cyan-500/10 border border-amber-300/50 dark:border-amber-500/30 space-y-3">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-gray-600 dark:text-slate-300 font-medium">
                      Полная стоимость тарифа «{selectedPlan.name}» (30 дней):
                    </span>
                    <span className="font-bold text-gray-900 dark:text-white font-mono">
                      {selectedPlan.priceRub} баллов ({selectedPlan.priceRub} ₽)
                    </span>
                  </div>

                  {isWelcomeDiscountPlus && (
                    <div className="flex items-center justify-between text-xs text-emerald-700 dark:text-emerald-400 font-semibold">
                      <span className="flex items-center gap-1.5">
                        <Sparkles className="w-3.5 h-3.5" />
                        Приветственная скидка на первый месяц Plus:
                      </span>
                      <span className="font-mono">-250 баллов</span>
                    </div>
                  )}

                  <div className="flex items-center justify-between text-xs">
                    <span className="text-gray-600 dark:text-slate-300 font-medium">
                      Итого к списанию с кошелька:
                    </span>
                    <span className="font-extrabold text-amber-600 dark:text-amber-400 font-mono text-sm">
                      {requiredPoints} баллов
                    </span>
                  </div>

                  <div className="flex items-center justify-between text-xs pt-2 border-t border-amber-200/60 dark:border-slate-700/70">
                    <span className="text-gray-600 dark:text-slate-300 font-medium">
                      Доступно на вашем бонусном балансе:
                    </span>
                    <span className="font-bold text-gray-900 dark:text-white font-mono">
                      {userBonusBalance} баллов
                    </span>
                  </div>

                  {!hasEnoughPoints ? (
                    <div className="p-3 rounded-xl bg-white/80 dark:bg-slate-900/80 border border-amber-300 dark:border-amber-500/40 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div>
                        <div className="text-xs font-bold text-gray-900 dark:text-white">
                          Недостающая сумма для подключения: <span className="text-amber-600 dark:text-amber-400 font-mono">{missingPoints} баллов ({missingPoints} ₽)</span>
                        </div>
                        <div className="text-[11px] text-gray-500 dark:text-slate-400 mt-0.5">
                          Пополните баланс на {missingPoints} ₽ через Робокассу (с фискальным чеком 54-ФЗ). После оплаты тариф «{selectedPlan.name}» подключится автоматически.
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-center gap-2 text-xs text-emerald-800 dark:text-emerald-300 font-medium">
                      <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                      <span>
                        На вашем кошельке достаточно баллов! После подключения на балансе останется{' '}
                        <strong>{userBonusBalance - requiredPoints} баллов</strong>.
                      </span>
                    </div>
                  )}
                </div>
              ) : (
                <div className="p-3.5 rounded-xl bg-gray-50 dark:bg-slate-800/50 border border-gray-200 dark:border-slate-700 text-xs text-gray-600 dark:text-slate-300">
                  Базовый тариф является бесплатным и активируется автоматически при отсутствии платной подписки.
                </div>
              )}

              {/* Pending Robokassa Order Checkout Box */}
              {pendingOrder && pendingOrder.paymentUrl && (
                <div className="p-4 rounded-2xl bg-indigo-50/80 dark:bg-indigo-950/40 border-2 border-indigo-400/60 dark:border-indigo-500/50 space-y-3 animate-fadeIn">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <div className="w-9 h-9 rounded-xl bg-indigo-600 text-white flex items-center justify-center shrink-0">
                        <Receipt className="w-5 h-5" />
                      </div>
                      <div>
                        <div className="text-xs font-bold text-gray-900 dark:text-white flex items-center gap-2">
                          <span>Счёт Робокассы №{pendingOrder.invId} сформирован</span>
                          {pendingOrder.isTest && (
                            <span className="px-2 py-0.5 rounded-md bg-amber-500/20 text-amber-700 dark:text-amber-300 text-[10px] font-bold">
                              Тестовый режим (IsTest=1)
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-gray-600 dark:text-slate-300 mt-0.5">
                          Сумма к оплате: <strong>{pendingOrder.amountRub} ₽</strong> (+{pendingOrder.pointsToCredit} баллов + автоподключение тарифа «{selectedPlan.name}»)
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5 pt-1">
                    <a
                      href={pendingOrder.paymentUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs flex items-center gap-2 shadow-sm transition-all cursor-pointer"
                    >
                      <ExternalLink className="w-4 h-4" />
                      <span>Перейти к оплате в Робокассу ({pendingOrder.amountRub} ₽)</span>
                    </a>

                    <button
                      type="button"
                      onClick={() => handleVerifyPendingOrder(false)}
                      disabled={isVerifyingOrder}
                      className="px-3.5 py-2.5 rounded-xl bg-white dark:bg-slate-800 hover:bg-gray-100 dark:hover:bg-slate-700 text-gray-800 dark:text-slate-200 border border-gray-200 dark:border-slate-700 font-semibold text-xs flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${isVerifyingOrder ? 'animate-spin' : ''}`} />
                      <span>Проверить оплату</span>
                    </button>

                    {pendingOrder.isTest && (
                      <button
                        type="button"
                        onClick={() => handleVerifyPendingOrder(true)}
                        disabled={isVerifyingOrder}
                        className="px-3.5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
                        title="Мгновенное подтверждение тестового счёта (если ResultURL в ЛК Робокассы настроен на другой домен)"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>Подтвердить тест-оплату</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* 30-Day Period Notice */}
              {selectedPlan.id !== 'trader' && (
                <div className="p-3 rounded-xl bg-gray-50 dark:bg-slate-800/40 border border-gray-200/80 dark:border-slate-800 flex items-start gap-2.5 text-[11px] text-gray-500 dark:text-slate-400">
                  <Clock className="w-4 h-4 text-cyan-500 shrink-0 mt-0.5" />
                  <div>
                    Платный тариф действует <strong>30 дней</strong> (при продлении дни суммируются). Подпись платежей Робокассы защищена алгоритмом <strong>SHA512</strong> с передачей онлайн-чека <strong>54-ФЗ (Receipt)</strong>.
                  </div>
                </div>
              )}

              {/* Error display */}
              {errorMsg && (
                <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800/60 text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{errorMsg}</span>
                </div>
              )}

              {/* Footer Action Buttons */}
              <div className="flex items-center justify-end gap-3 pt-2 border-t border-gray-200 dark:border-slate-800">
                <button
                  type="button"
                  id="change-plan-cancel-btn"
                  onClick={onClose}
                  className="px-4 py-2 text-xs font-medium text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white transition-colors cursor-pointer"
                >
                  Закрыть
                </button>

                {selectedPlan.id !== 'trader' && (
                  hasEnoughPoints ? (
                    <button
                      type="button"
                      id="change-plan-redeem-btn"
                      onClick={handleRedeemWithPoints}
                      disabled={isRedeeming}
                      className="px-5 py-2.5 bg-gradient-to-r from-amber-500 to-yellow-500 hover:from-amber-600 hover:to-yellow-600 text-slate-950 font-extrabold text-xs rounded-xl shadow-sm transition-all flex items-center gap-2 cursor-pointer disabled:opacity-50"
                    >
                      {isRedeeming ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>Подключение тарифа...</span>
                        </>
                      ) : (
                        <>
                          <Zap className="w-4 h-4 fill-current" />
                          <span>Подключить «{selectedPlan.name}» за {requiredPoints} баллов</span>
                        </>
                      )}
                    </button>
                  ) : (
                    <button
                      type="button"
                      id="change-plan-topup-btn"
                      onClick={handleTopUpMissingViaRobokassa}
                      disabled={isCreatingOrder}
                      className="px-5 py-2.5 bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white font-bold text-xs rounded-xl shadow-sm transition-all flex items-center gap-2 cursor-pointer disabled:opacity-50"
                    >
                      {isCreatingOrder ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>Формирование счёта Робокассы...</span>
                        </>
                      ) : (
                        <>
                          <CreditCard className="w-4 h-4" />
                          <span>Пополнить недостающие {missingPoints} ₽ (Робокасса)</span>
                        </>
                      )}
                    </button>
                  )
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
