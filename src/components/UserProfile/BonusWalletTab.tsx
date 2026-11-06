import React, { useState, useEffect } from 'react';
import { 
  Sparkles, 
  CheckCircle2, 
  ArrowRight, 
  Clock, 
  Gift, 
  Zap, 
  ShoppingBag, 
  TrendingUp, 
  MailCheck, 
  UserCheck, 
  Send, 
  KeyRound, 
  Sliders, 
  Play, 
  BookOpen,
  Loader2,
  AlertCircle,
  CreditCard,
  PlusCircle,
  ExternalLink,
  RefreshCw,
  Receipt
} from 'lucide-react';
import confetti from 'canvas-confetti';
import { User } from '../../types/auth';
import { BonusWalletStatus, RobokassaOrderItem } from '../../types/bonus';
import { bonusApiService } from '../../services/bonusApiService';
import { playNotificationChime } from '../../utils/notificationSound';

interface BonusWalletTabProps {
  currentUser: User | null;
  onUserUpdate: (updatedUser: User) => void;
  onNavigateTab: (tab: 'general' | 'security' | 'bcs_api' | 'subscription' | 'notifications') => void;
  onNavigateToPresets?: () => void;
  onNavigateToDashboard?: () => void;
  onOpenChangePlanModal?: () => void;
}

const PRESET_TOPUP_AMOUNTS = [100, 250, 500, 1000, 2490];

export const BonusWalletTab: React.FC<BonusWalletTabProps> = ({
  currentUser,
  onUserUpdate,
  onNavigateTab,
  onNavigateToPresets,
  onNavigateToDashboard,
  onOpenChangePlanModal
}) => {
  const [walletStatus, setWalletStatus] = useState<BonusWalletStatus | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [claimingActivity, setClaimingActivity] = useState<string | null>(null);
  const [redeemingPlan, setRedeemingPlan] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Robokassa Top-Up State
  const [showTopUpPanel, setShowTopUpPanel] = useState(false);
  const [topUpAmount, setTopUpAmount] = useState<string>('250');
  const [topUpTargetPlan, setTopUpTargetPlan] = useState<'plus' | 'pro' | null>(null);
  const [isCreatingOrder, setIsCreatingOrder] = useState(false);
  const [activeOrder, setActiveOrder] = useState<RobokassaOrderItem | null>(null);
  const [verifyingInvId, setVerifyingInvId] = useState<number | null>(null);

  const fetchStatus = async () => {
    setIsLoading(true);
    try {
      const data = await bonusApiService.getStatus();
      if (data) {
        setWalletStatus(data);
        if (currentUser && currentUser.bonusBalance !== data.balance) {
          onUserUpdate({ ...currentUser, bonusBalance: data.balance });
        }
      }
    } catch (e) {
      console.warn('Failed to fetch bonus status', e);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchStatus();
  }, [currentUser?.id]);

  // Check if user returned from Robokassa SuccessURL / FailURL
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const paymentStatus = params.get('payment');
    const invIdParam = params.get('invId') || params.get('InvId');

    if (paymentStatus === 'success' || invIdParam) {
      const numInv = invIdParam ? parseInt(invIdParam, 10) : NaN;
      if (Number.isFinite(numInv) && numInv > 0) {
        bonusApiService.verifyOrder(numInv, false).then((res) => {
          if (res.paid) {
            confetti({ particleCount: 90, spread: 70, origin: { y: 0.6 } });
            playNotificationChime('success');
            setSuccessMessage(res.message || `Оплата по счёту №${numInv} успешно зачислена на ваш кошелек!`);
            if (res.user) onUserUpdate(res.user);
            if (res.walletStatus) setWalletStatus(res.walletStatus);
          } else {
            fetchStatus();
          }
        });
      } else {
        setSuccessMessage('Возврат со страницы оплаты Робокассы. Баланс кошелька обновлён.');
        fetchStatus();
      }
      // Clean URL query params
      const cleanUrl = window.location.pathname;
      window.history.replaceState({}, '', cleanUrl);
    } else if (paymentStatus === 'fail') {
      setErrorMessage(
        invIdParam
          ? `Оплата по счёту №${invIdParam} была отменена или не завершена.`
          : 'Оплата через Робокассу была отменена.'
      );
      const cleanUrl = window.location.pathname;
      window.history.replaceState({}, '', cleanUrl);
    }
  }, []);

  const currentBalance = typeof walletStatus?.balance === 'number' ? walletStatus.balance : (currentUser?.bonusBalance || 0);
  const earnedPoints = walletStatus?.earnedPoints || 0;
  const maxPoints = walletStatus?.maxPossiblePoints || 250;
  const progressPercent = Math.min(100, Math.round((earnedPoints / maxPoints) * 100));

  const isTrader = !currentUser?.role || currentUser.role === 'trader';
  const plusRequiredPoints = isTrader ? 250 : 500;
  const missingForPlus = Math.max(0, Math.ceil(plusRequiredPoints - currentBalance));
  const missingForPro = Math.max(0, Math.ceil(2490 - currentBalance));

  const handleOpenTopUpForMissing = (missingAmount: number, plan: 'plus' | 'pro' | null = null) => {
    setTopUpAmount(String(Math.max(10, missingAmount)));
    setTopUpTargetPlan(plan);
    setShowTopUpPanel(true);
    setErrorMessage(null);
  };

  const handleCreateTopUpOrder = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const numAmount = Math.round(Number(topUpAmount) * 100) / 100;
    if (!Number.isFinite(numAmount) || numAmount < 1) {
      setErrorMessage('Введите корректную сумму пополнения (минимум 1 ₽)');
      return;
    }

    setIsCreatingOrder(true);
    setErrorMessage(null);
    setSuccessMessage(null);

    try {
      const res = await bonusApiService.createTopUpOrder(numAmount, topUpTargetPlan);
      if (res.success && res.order && res.paymentUrl) {
        const createdOrder = { ...res.order, paymentUrl: res.paymentUrl };
        setActiveOrder(createdOrder);
        fetchStatus();
        // If running outside iframe, redirect immediately
        if (typeof window !== 'undefined' && window.self === window.top) {
          window.location.href = res.paymentUrl;
        }
      } else {
        setErrorMessage(res.error || 'Не удалось создать счёт на оплату в Робокассе');
      }
    } catch (err: any) {
      setErrorMessage(err.message || 'Ошибка соединения с сервером');
    } finally {
      setIsCreatingOrder(false);
    }
  };

  const handleVerifyOrder = async (invId: number, simulateTest = false) => {
    setVerifyingInvId(invId);
    setErrorMessage(null);
    try {
      const res = await bonusApiService.verifyOrder(invId, simulateTest);
      if (res.success && res.paid) {
        confetti({ particleCount: 95, spread: 75, origin: { y: 0.6 } });
        playNotificationChime('success');
        setSuccessMessage(
          res.message || `Счёт №${invId} успешно оплачен! Баллы зачислены на ваш бонусный кошелек.`
        );
        setActiveOrder(null);
        setShowTopUpPanel(false);
        if (res.user) {
          onUserUpdate(res.user);
        }
        if (res.walletStatus) {
          setWalletStatus(res.walletStatus);
        } else {
          fetchStatus();
        }
      } else {
        setErrorMessage(
          res.message ||
            res.error ||
            `Оплата по счёту №${invId} ещё не подтверждена Робокассой. Завершите оплату в платёжном окне.`
        );
      }
    } catch (err: any) {
      setErrorMessage(err.message || 'Ошибка проверки статуса платежа');
    } finally {
      setVerifyingInvId(null);
    }
  };

  const handleClaimGuide = async () => {
    setClaimingActivity('READ_GUIDE');
    setErrorMessage(null);
    try {
      const res = await bonusApiService.readGuide();
      if (res.success) {
        confetti({ particleCount: 75, spread: 70, origin: { y: 0.6 } });
        playNotificationChime('success');
        setSuccessMessage('Начислено +30 баллов за ознакомление с Базой знаний!');
        if (res.data) {
          setWalletStatus(res.data);
        }
        if (res.user) {
          onUserUpdate(res.user);
        }
      } else {
        setErrorMessage(res.message || 'Не удалось начислить баллы');
      }
    } catch (e: any) {
      setErrorMessage(e.message || 'Ошибка сети');
    } finally {
      setClaimingActivity(null);
      setTimeout(() => setSuccessMessage(null), 5000);
    }
  };

  const handleRedeemPlusWithBonus = async () => {
    if (currentBalance < plusRequiredPoints) {
      handleOpenTopUpForMissing(missingForPlus, 'plus');
      return;
    }

    setRedeemingPlan('plus');
    setErrorMessage(null);
    try {
      const res = await bonusApiService.redeemTariff('plus', plusRequiredPoints);
      if (res.success) {
        confetti({ particleCount: 100, spread: 80, origin: { y: 0.5 } });
        playNotificationChime('success');
        setSuccessMessage(res.message || 'Тариф «Plus» успешно активирован за баллы!');
        if (res.user) {
          onUserUpdate(res.user);
        }
        if (res.walletStatus) {
          setWalletStatus(res.walletStatus);
        } else {
          fetchStatus();
        }
      } else {
        setErrorMessage(res.error || 'Ошибка при активации тарифа');
      }
    } catch (e: any) {
      setErrorMessage(e.message || 'Ошибка сети при активации');
    } finally {
      setRedeemingPlan(null);
      setTimeout(() => setSuccessMessage(null), 7000);
    }
  };

  const getIconComponent = (iconName: string) => {
    switch (iconName) {
      case 'MailCheck': return MailCheck;
      case 'UserCheck': return UserCheck;
      case 'Send': return Send;
      case 'KeyRound': return KeyRound;
      case 'Sliders': return Sliders;
      case 'Play': return Play;
      case 'BookOpen': return BookOpen;
      default: return Gift;
    }
  };

  return (
    <div className="space-y-6 animate-fadeIn">
      {/* Top Banner Alert Notifications */}
      {successMessage && (
        <div className="p-4 rounded-2xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 text-sm font-medium flex items-center gap-3 shadow-xs">
          <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
          <span>{successMessage}</span>
        </div>
      )}

      {errorMessage && (
        <div className="p-4 rounded-2xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200 text-sm font-medium flex items-center gap-3 shadow-xs">
          <AlertCircle className="w-5 h-5 text-rose-600 dark:text-rose-400 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* 1. WALLET BALANCE HERO CARD */}
      <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-amber-500 via-amber-600 to-yellow-600 p-6 sm:p-8 text-white shadow-lg">
        {/* Decorative background glow */}
        <div className="absolute -right-12 -top-12 w-64 h-64 bg-yellow-300/20 rounded-full blur-2xl pointer-events-none" />
        <div className="absolute -left-12 -bottom-12 w-64 h-64 bg-amber-700/30 rounded-full blur-2xl pointer-events-none" />

        <div className="relative z-10 flex flex-col lg:flex-row lg:items-center justify-between gap-6">
          <div>
            <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/20 backdrop-blur-md text-white text-xs font-semibold mb-3 border border-white/20">
              <Sparkles className="w-3.5 h-3.5 text-yellow-200" />
              Внутренний кошелек BOTIK • Робокасса (1 балл = 1 ₽)
            </div>
            <div className="flex items-baseline gap-2">
              <span className="text-4xl sm:text-5xl font-black tracking-tight drop-shadow-xs">
                {currentBalance.toLocaleString('ru-RU')}
              </span>
              <span className="text-2xl sm:text-3xl font-bold opacity-90">баллов</span>
            </div>
            <p className="text-amber-100 text-xs sm:text-sm mt-1 font-medium max-w-xl">
              Баллами оплачиваются подписки (Plus / PRO) и авторские настройки в маркетплейсе. Пополнить недостающие баллы можно в любой момент через Робокассу.
            </p>
          </div>

          {/* Quick CTA Actions */}
          <div className="flex flex-col sm:flex-row flex-wrap items-stretch sm:items-center gap-2.5 shrink-0">
            <button
              type="button"
              id="open-robokassa-topup-btn"
              onClick={() => {
                setTopUpTargetPlan(null);
                setShowTopUpPanel((prev) => !prev);
              }}
              className="px-4 py-3 rounded-2xl bg-slate-950 hover:bg-slate-900 text-white font-bold text-xs sm:text-sm shadow-md transition-all flex items-center justify-center gap-2 cursor-pointer"
            >
              <PlusCircle className="w-4 h-4 text-amber-400" />
              <span>Пополнить баланс</span>
            </button>

            {isTrader ? (
              <button
                type="button"
                onClick={handleRedeemPlusWithBonus}
                disabled={redeemingPlan === 'plus'}
                className="px-4 py-3 rounded-2xl bg-white text-amber-900 hover:bg-amber-50 font-bold text-xs sm:text-sm shadow-md transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                title={
                  currentBalance < 250
                    ? `Приветственная цена Plus — 250 баллов. Не хватает ${missingForPlus} баллов (нажмите для пополнения)`
                    : 'Оплатить тариф Plus приветственными бонусами (250 баллов)'
                }
              >
                {redeemingPlan === 'plus' ? (
                  <Loader2 className="w-4 h-4 animate-spin text-amber-700" />
                ) : (
                  <Zap className="w-4 h-4 text-amber-600 fill-amber-500" />
                )}
                <span>
                  {currentBalance >= 250
                    ? 'Оплатить Plus (250)'
                    : `Plus за 250 (доплатить ${missingForPlus} ₽)`}
                </span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onOpenChangePlanModal}
                className="px-4 py-3 rounded-2xl bg-white text-amber-900 hover:bg-amber-50 font-bold text-xs sm:text-sm shadow-md transition-all flex items-center justify-center gap-2 cursor-pointer"
              >
                <Zap className="w-4 h-4 text-amber-600" />
                <span>Подписка за баллы</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => onNavigateToPresets?.()}
              title="Перейти в маркетплейс стратегий и настроек"
              className="px-4 py-3 rounded-2xl bg-black/20 hover:bg-black/30 backdrop-blur-md border border-white/25 hover:border-white/40 text-white font-bold text-xs sm:text-sm flex items-center justify-center gap-2 transition-all cursor-pointer shadow-xs"
            >
              <ShoppingBag className="w-4 h-4 text-yellow-200" />
              <span>В маркетплейс</span>
              <ArrowRight className="w-3.5 h-3.5 text-yellow-200/90" />
            </button>
          </div>
        </div>

        {/* 2. PROGRESS BAR & FUNNEL STATUS */}
        <div className="mt-6 pt-5 border-t border-white/20">
          <div className="flex items-center justify-between text-xs font-semibold mb-2 text-amber-100">
            <span className="flex items-center gap-1.5">
              <TrendingUp className="w-3.5 h-3.5" />
              Прогресс стартовой программы (приветственная скидка): {earnedPoints} из {maxPoints} баллов
            </span>
            <span>{progressPercent}%</span>
          </div>

          <div className="w-full h-3 bg-black/25 rounded-full overflow-hidden p-0.5">
            <div 
              className="h-full bg-gradient-to-r from-yellow-300 to-white rounded-full transition-all duration-700 ease-out shadow-xs"
              style={{ width: `${progressPercent}%` }}
            />
          </div>

          <div className="flex items-center justify-between text-[11px] text-amber-100/90 mt-2">
            <span>
              {earnedPoints >= 250 
                ? 'Вы собрали все 250 приветственных баллов онбординга!' 
                : `Осталось собрать ${250 - earnedPoints} бесплатных баллов из 250!`}
            </span>
            <span>Выполнено: {walletStatus?.completedCount || 0} из {walletStatus?.totalActivitiesCount || 7}</span>
          </div>
        </div>
      </div>

      {/* 1.5 ROBOKASSA TOP-UP PANEL */}
      {showTopUpPanel && (
        <div className="bg-white dark:bg-slate-900 rounded-2xl border-2 border-amber-400/70 dark:border-amber-500/50 p-5 sm:p-6 shadow-md space-y-5 animate-fadeIn">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-gray-100 dark:border-slate-800 pb-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
                <CreditCard className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="text-base font-bold text-gray-900 dark:text-white">
                    Пополнение бонусного кошелька через Робокассу
                  </h3>
                  {walletStatus?.robokassaConfig?.isTest !== false && (
                    <span className="px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px] font-bold border border-amber-500/30">
                      Тестовый режим (IsTest=1)
                    </span>
                  )}
                </div>
                <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5">
                  Курс: 1 ₽ = 1 балл • Магазин: <span className="font-mono font-semibold">{walletStatus?.robokassaConfig?.merchantLogin || 'botikonline'}</span> • Подпись: <span className="font-mono uppercase">{walletStatus?.robokassaConfig?.hashAlgo || 'SHA512'}</span> • Фискализация 54-ФЗ (Receipt)
                </p>
              </div>
            </div>
          </div>

          {/* Quick Subscription Missing Amount Shortcuts */}
          {(missingForPlus > 0 || missingForPro > 0) && (
            <div className="space-y-2">
              <div className="text-xs font-semibold text-gray-600 dark:text-slate-400">
                Быстрое пополнение недостающей суммы для подключения подписки:
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {missingForPlus > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setTopUpAmount(String(missingForPlus));
                      setTopUpTargetPlan('plus');
                    }}
                    className={`p-3 rounded-xl border text-left transition-all cursor-pointer flex items-center justify-between ${
                      topUpTargetPlan === 'plus' && Number(topUpAmount) === missingForPlus
                        ? 'border-amber-500 bg-amber-50/70 dark:bg-amber-950/30'
                        : 'border-gray-200 dark:border-slate-800 hover:border-amber-400/60 bg-gray-50/60 dark:bg-slate-800/40'
                    }`}
                  >
                    <div>
                      <div className="text-xs font-bold text-gray-900 dark:text-white">
                        До тарифа «Plus» ({plusRequiredPoints} баллов)
                      </div>
                      <div className="text-[11px] text-gray-500 dark:text-slate-400">
                        {isTrader ? 'С учётом приветственной скидки 250 баллов' : 'Продление на 30 дней'}
                      </div>
                    </div>
                    <span className="px-2.5 py-1 rounded-lg bg-amber-500 text-white font-extrabold text-xs font-mono shrink-0">
                      +{missingForPlus} ₽
                    </span>
                  </button>
                )}

                {missingForPro > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setTopUpAmount(String(missingForPro));
                      setTopUpTargetPlan('pro');
                    }}
                    className={`p-3 rounded-xl border text-left transition-all cursor-pointer flex items-center justify-between ${
                      topUpTargetPlan === 'pro' && Number(topUpAmount) === missingForPro
                        ? 'border-cyan-500 bg-cyan-50/70 dark:bg-cyan-950/30'
                        : 'border-gray-200 dark:border-slate-800 hover:border-cyan-400/60 bg-gray-50/60 dark:bg-slate-800/40'
                    }`}
                  >
                    <div>
                      <div className="text-xs font-bold text-gray-900 dark:text-white">
                        До тарифа «PRO» (2 490 баллов)
                      </div>
                      <div className="text-[11px] text-gray-500 dark:text-slate-400">
                        Безлимит роботов + доступ к Multik на 30 дней
                      </div>
                    </div>
                    <span className="px-2.5 py-1 rounded-lg bg-cyan-600 text-white font-extrabold text-xs font-mono shrink-0">
                      +{missingForPro} ₽
                    </span>
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Preset Amounts + Custom Input */}
          <form onSubmit={handleCreateTopUpOrder} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-gray-600 dark:text-slate-400 mb-2">
                Выберите сумму или укажите произвольную (в рублях):
              </label>
              <div className="flex flex-wrap items-center gap-2 mb-3">
                {PRESET_TOPUP_AMOUNTS.map((amt) => {
                  const isSelected = Number(topUpAmount) === amt && !topUpTargetPlan;
                  return (
                    <button
                      key={amt}
                      type="button"
                      onClick={() => {
                        setTopUpAmount(String(amt));
                        setTopUpTargetPlan(null);
                      }}
                      className={`px-3.5 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer border ${
                        isSelected
                          ? 'bg-amber-500 text-white border-amber-500 shadow-xs'
                          : 'bg-gray-50 dark:bg-slate-800 text-gray-700 dark:text-slate-200 border-gray-200 dark:border-slate-700 hover:border-amber-400'
                      }`}
                    >
                      +{amt} баллов ({amt} ₽)
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
                <div className="relative flex-1 max-w-xs">
                  <input
                    type="number"
                    min={1}
                    max={500000}
                    step="1"
                    value={topUpAmount}
                    onChange={(e) => setTopUpAmount(e.target.value)}
                    placeholder="Сумма в рублях"
                    className="w-full pl-4 pr-16 py-2.5 rounded-xl bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-gray-900 dark:text-white font-bold text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                  <span className="absolute right-3.5 top-1/2 -translate-y-1/2 text-xs font-bold text-gray-400">
                    ₽ / балл
                  </span>
                </div>

                <button
                  type="submit"
                  disabled={isCreatingOrder}
                  className="px-6 py-2.5 rounded-xl bg-gradient-to-r from-amber-500 to-yellow-500 hover:from-amber-600 hover:to-yellow-600 text-slate-950 font-extrabold text-xs sm:text-sm shadow-sm transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  {isCreatingOrder ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Формирование счёта...</span>
                    </>
                  ) : (
                    <>
                      <CreditCard className="w-4 h-4" />
                      <span>
                        Оплатить {Number(topUpAmount) > 0 ? `${Number(topUpAmount)} ₽` : ''} через Робокассу
                        {topUpTargetPlan ? ` (и подключить ${topUpTargetPlan.toUpperCase()})` : ''}
                      </span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </form>

          {/* Active Created Order Checkout Box */}
          {activeOrder && activeOrder.paymentUrl && (
            <div className="p-4 rounded-2xl bg-indigo-50/80 dark:bg-indigo-950/40 border border-indigo-300 dark:border-indigo-500/40 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <Receipt className="w-5 h-5 text-indigo-600 dark:text-indigo-400 shrink-0" />
                  <div>
                    <div className="text-xs font-bold text-gray-900 dark:text-white flex items-center gap-2">
                      <span>Счёт №{activeOrder.invId} на сумму {activeOrder.amountRub} ₽ готов к оплате</span>
                      {activeOrder.isTest && (
                        <span className="px-2 py-0.5 rounded-md bg-amber-500/20 text-amber-700 dark:text-amber-300 text-[10px] font-bold">
                          IsTest=1
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-gray-500 dark:text-slate-400">
                      Будет начислено: <strong>+{activeOrder.pointsToCredit} баллов</strong> (с формированием онлайн-чека 54-ФЗ)
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <a
                    href={activeOrder.paymentUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs flex items-center gap-1.5 shadow-xs transition-all cursor-pointer"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Открыть страницу оплаты Робокассы</span>
                  </a>

                  <button
                    type="button"
                    onClick={() => handleVerifyOrder(activeOrder.invId, false)}
                    disabled={verifyingInvId === activeOrder.invId}
                    className="px-3 py-2 rounded-xl bg-white dark:bg-slate-800 hover:bg-gray-100 dark:hover:bg-slate-700 text-gray-800 dark:text-slate-200 border border-gray-200 dark:border-slate-700 font-semibold text-xs flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${verifyingInvId === activeOrder.invId ? 'animate-spin' : ''}`} />
                    <span>Проверить оплату</span>
                  </button>

                  {activeOrder.isTest && (
                    <button
                      type="button"
                      onClick={() => handleVerifyOrder(activeOrder.invId, true)}
                      disabled={verifyingInvId === activeOrder.invId}
                      className="px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
                      title="Мгновенно подтвердить тестовый платёж (IsTest=1)"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Подтвердить тест-оплату</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 3. CHECKLIST OF 7 ACTIVITIES */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-gray-200 dark:border-slate-800 p-5 sm:p-6 shadow-xs">
        <div className="flex items-center justify-between mb-4">
          <div>
            <h3 className="text-base font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <Gift className="w-5 h-5 text-amber-500" />
              Задания для получения 250 приветственных баллов
            </h3>
            <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5">
              Выполняйте базовые настройки платформы и получайте баллы прямо на кошелек
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 sm:gap-4">
          {(walletStatus?.activities || []).map((activity) => {
            const IconComponent = getIconComponent(activity.icon);
            const isCompleted = activity.completed;

            return (
              <div 
                key={activity.code}
                className={`p-4 rounded-2xl border transition-all flex flex-col justify-between ${
                  isCompleted 
                    ? 'bg-emerald-50/40 dark:bg-emerald-950/20 border-emerald-200/70 dark:border-emerald-800/50' 
                    : 'bg-gray-50/70 dark:bg-slate-800/40 border-gray-200/90 dark:border-slate-700/80 hover:border-amber-400/60'
                }`}
              >
                <div className="flex items-start gap-3">
                  <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                    isCompleted 
                      ? 'bg-emerald-500 text-white shadow-xs' 
                      : 'bg-amber-100 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400'
                  }`}>
                    <IconComponent className="w-5 h-5" />
                  </div>

                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <h4 className="text-sm font-bold text-gray-900 dark:text-white truncate">
                        {activity.title}
                      </h4>
                      <span className={`px-2 py-0.5 rounded-full text-[11px] font-black shrink-0 ${
                        isCompleted
                          ? 'bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300'
                          : 'bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300'
                      }`}>
                        +{activity.rewardPoints}
                      </span>
                    </div>
                    <p className="text-xs text-gray-500 dark:text-slate-400 mt-1 leading-relaxed">
                      {activity.description}
                    </p>
                  </div>
                </div>

                <div className="mt-4 pt-3 border-t border-gray-200/60 dark:border-slate-700/60 flex items-center justify-between">
                  {isCompleted ? (
                    <div className="flex items-center gap-1.5 text-xs font-bold text-emerald-600 dark:text-emerald-400">
                      <CheckCircle2 className="w-4 h-4 text-emerald-500" />
                      <span>Выполнено</span>
                      {activity.completedAt && (
                        <span className="text-[10px] text-gray-400 dark:text-slate-500 font-normal">
                          ({new Date(activity.completedAt).toLocaleDateString('ru-RU')})
                        </span>
                      )}
                    </div>
                  ) : (
                    <div className="text-xs text-amber-600 dark:text-amber-400 font-semibold flex items-center gap-1">
                      <Clock className="w-3.5 h-3.5" />
                      <span>Ожидает выполнения</span>
                    </div>
                  )}

                  {!isCompleted && (
                    <div>
                      {activity.code === 'READ_GUIDE' ? (
                        <button
                          type="button"
                          onClick={handleClaimGuide}
                          disabled={claimingActivity === 'READ_GUIDE'}
                          className="px-3 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-600 text-white font-bold text-xs flex items-center gap-1.5 shadow-2xs transition-all cursor-pointer disabled:opacity-50"
                        >
                          {claimingActivity === 'READ_GUIDE' ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Sparkles className="w-3.5 h-3.5" />
                          )}
                          <span>Забрать +30</span>
                        </button>
                      ) : activity.code === 'CREATE_PRESET' ? (
                        <button
                          type="button"
                          onClick={() => onNavigateToPresets?.()}
                          className="px-3 py-1.5 rounded-xl bg-gray-900 dark:bg-white text-white dark:text-gray-900 font-bold text-xs flex items-center gap-1 shadow-2xs hover:opacity-90 transition-all cursor-pointer"
                        >
                          <span>К пресетам</span>
                          <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                      ) : activity.code === 'FIRST_BOT_LAUNCH' ? (
                        <button
                          type="button"
                          onClick={() => onNavigateToDashboard?.()}
                          className="px-3 py-1.5 rounded-xl bg-gray-900 dark:bg-white text-white dark:text-gray-900 font-bold text-xs flex items-center gap-1 shadow-2xs hover:opacity-90 transition-all cursor-pointer"
                        >
                          <span>В дашборд</span>
                          <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            if (activity.targetTab) {
                              onNavigateTab(activity.targetTab as any);
                            }
                          }}
                          className="px-3 py-1.5 rounded-xl bg-cyan-600 hover:bg-cyan-700 text-white font-bold text-xs flex items-center gap-1 shadow-2xs transition-all cursor-pointer"
                        >
                          <span>{activity.actionLabel}</span>
                          <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* 3.5 RECENT ROBOKASSA ORDERS (if any) */}
      {walletStatus?.recentOrders && walletStatus.recentOrders.length > 0 && (
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-gray-200 dark:border-slate-800 p-5 sm:p-6 shadow-xs">
          <h3 className="text-base font-bold text-gray-900 dark:text-white mb-1 flex items-center gap-2">
            <Receipt className="w-5 h-5 text-indigo-500" />
            Счета на пополнение (Робокасса)
          </h3>
          <p className="text-xs text-gray-500 dark:text-slate-400 mb-4">
            Статус ваших счетов на пополнение бонусного баланса
          </p>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-gray-100 dark:border-slate-800 text-gray-400 dark:text-slate-500 uppercase tracking-wider text-[10px]">
                  <th className="py-2.5 px-3">Счёт (InvId)</th>
                  <th className="py-2.5 px-3">Дата</th>
                  <th className="py-2.5 px-3">Назначение</th>
                  <th className="py-2.5 px-3 text-right">Сумма</th>
                  <th className="py-2.5 px-3">Статус</th>
                  <th className="py-2.5 px-3 text-right">Действие</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
                {walletStatus.recentOrders.map((ord) => {
                  const isPaid = ord.status === 'paid';
                  return (
                    <tr key={ord.invId} className="hover:bg-gray-50/70 dark:hover:bg-slate-800/40 transition-colors">
                      <td className="py-3 px-3 font-mono font-bold text-gray-900 dark:text-white whitespace-nowrap">
                        №{ord.invId}
                        {ord.isTest && (
                          <span className="ml-1.5 px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-600 dark:text-amber-400 text-[9px] font-bold">
                            TEST
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-3 text-gray-500 dark:text-slate-400 whitespace-nowrap">
                        {new Date(ord.createdAt).toLocaleDateString('ru-RU', {
                          day: '2-digit',
                          month: 'short',
                          hour: '2-digit',
                          minute: '2-digit'
                        })}
                      </td>
                      <td className="py-3 px-3 text-gray-800 dark:text-slate-200">
                        {ord.description}
                      </td>
                      <td className="py-3 px-3 text-right font-extrabold text-gray-900 dark:text-white whitespace-nowrap font-mono">
                        {ord.amountRub} ₽
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        {isPaid ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300 font-bold text-[10px]">
                            <CheckCircle2 className="w-3 h-3" />
                            Оплачен
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950/70 text-amber-700 dark:text-amber-300 font-bold text-[10px]">
                            <Clock className="w-3 h-3" />
                            Ожидает оплаты
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-3 text-right whitespace-nowrap">
                        {!isPaid && (
                          <div className="inline-flex items-center gap-1.5">
                            {ord.paymentUrl && (
                              <a
                                href={ord.paymentUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-[11px] inline-flex items-center gap-1"
                              >
                                <span>Оплатить</span>
                                <ExternalLink className="w-3 h-3" />
                              </a>
                            )}
                            <button
                              type="button"
                              onClick={() => handleVerifyOrder(ord.invId, false)}
                              disabled={verifyingInvId === ord.invId}
                              className="px-2.5 py-1 rounded-lg bg-gray-100 dark:bg-slate-800 hover:bg-gray-200 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-300 font-semibold text-[11px] cursor-pointer"
                            >
                              Проверить
                            </button>
                            {ord.isTest && (
                              <button
                                type="button"
                                onClick={() => handleVerifyOrder(ord.invId, true)}
                                disabled={verifyingInvId === ord.invId}
                                className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-[11px] cursor-pointer"
                                title="Подтвердить тестовую оплату (IsTest=1)"
                              >
                                Тест ОК
                              </button>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 4. TRANSACTION AUDIT HISTORY */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-gray-200 dark:border-slate-800 p-5 sm:p-6 shadow-xs">
        <h3 className="text-base font-bold text-gray-900 dark:text-white mb-1 flex items-center gap-2">
          <Clock className="w-5 h-5 text-gray-500" />
          История операций кошелька
        </h3>
        <p className="text-xs text-gray-500 dark:text-slate-400 mb-4">
          Прозрачный аудит всех начислений, пополнений через Робокассу и списаний баллов
        </p>

        {(!walletStatus?.transactions || walletStatus.transactions.length === 0) ? (
          <div className="py-8 text-center border border-dashed border-gray-200 dark:border-slate-800 rounded-2xl bg-gray-50/50 dark:bg-slate-800/30">
            <Gift className="w-8 h-8 text-amber-500 mx-auto mb-2 opacity-60" />
            <p className="text-sm font-semibold text-gray-700 dark:text-slate-300">
              Транзакций пока нет
            </p>
            <p className="text-xs text-gray-500 dark:text-slate-400 mt-1 max-w-sm mx-auto">
              Выполните задание из списка выше или пополните кошелек через Робокассу!
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-gray-100 dark:border-slate-800 text-gray-400 dark:text-slate-500 uppercase tracking-wider text-[10px]">
                  <th className="py-2.5 px-3">Дата</th>
                  <th className="py-2.5 px-3">Операция</th>
                  <th className="py-2.5 px-3">Описание</th>
                  <th className="py-2.5 px-3 text-right">Сумма</th>
                  <th className="py-2.5 px-3 text-right">Баланс после</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
                {walletStatus.transactions.map((tx) => {
                  const isCredit = tx.type === 'credit';
                  return (
                    <tr key={tx.id} className="hover:bg-gray-50/70 dark:hover:bg-slate-800/40 transition-colors">
                      <td className="py-3 px-3 text-gray-500 dark:text-slate-400 whitespace-nowrap">
                        {new Date(tx.createdAt).toLocaleDateString('ru-RU', {
                          day: '2-digit',
                          month: 'short',
                          hour: '2-digit',
                          minute: '2-digit'
                        })}
                      </td>
                      <td className="py-3 px-3">
                        <span className={`inline-flex items-center px-2 py-0.5 rounded-full font-bold text-[10px] ${
                          isCredit
                            ? 'bg-emerald-100 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300'
                            : 'bg-rose-100 dark:bg-rose-950/70 text-rose-700 dark:text-rose-300'
                        }`}>
                          {isCredit ? 'Начисление' : 'Списание'}
                        </span>
                      </td>
                      <td className="py-3 px-3 font-medium text-gray-800 dark:text-slate-200">
                        {tx.description}
                      </td>
                      <td className={`py-3 px-3 text-right font-black whitespace-nowrap ${
                        isCredit 
                          ? 'text-emerald-600 dark:text-emerald-400' 
                          : 'text-rose-600 dark:text-rose-400'
                      }`}>
                        {isCredit ? `+${tx.amount}` : tx.amount}
                      </td>
                      <td className="py-3 px-3 text-right text-gray-600 dark:text-slate-400 font-semibold whitespace-nowrap">
                        {tx.balanceAfter}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
