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
  ShieldCheck, 
  MailCheck, 
  UserCheck, 
  Send, 
  KeyRound, 
  Sliders, 
  Play, 
  BookOpen,
  Loader2,
  AlertCircle
} from 'lucide-react';
import confetti from 'canvas-confetti';
import { User } from '../../types/auth';
import { BonusWalletStatus, UserBonusActivityItem, BonusTransaction } from '../../types/bonus';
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

  const handleClaimGuide = async () => {
    setClaimingActivity('READ_GUIDE');
    setErrorMessage(null);
    try {
      const res = await bonusApiService.readGuide();
      if (res.success) {
        confetti({ particleCount: 75, spread: 70, origin: { y: 0.6 } });
        playNotificationChime('success');
        setSuccessMessage('🎉 Начислено +30 баллов за ознакомление с Базой знаний!');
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
    const balance = walletStatus?.balance || 0;
    if (balance < 250) {
      setErrorMessage('Для активации необходимо минимум 250 бонусных баллов.');
      return;
    }

    setRedeemingPlan('plus');
    setErrorMessage(null);
    try {
      const res = await bonusApiService.redeemTariff('plus', 250);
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

  const currentBalance = typeof walletStatus?.balance === 'number' ? walletStatus.balance : (currentUser?.bonusBalance || 0);
  const earnedPoints = walletStatus?.earnedPoints || 0;
  const maxPoints = walletStatus?.maxPossiblePoints || 250;
  const progressPercent = Math.min(100, Math.round((earnedPoints / maxPoints) * 100));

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

        <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-6">
          <div>
            <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/20 backdrop-blur-md text-white text-xs font-semibold mb-3 border border-white/20">
              <Sparkles className="w-3.5 h-3.5 text-yellow-200" />
              Внутренний кошелек BOTIK
            </div>
            <div className="flex items-baseline gap-2">
              <span className="text-4xl sm:text-5xl font-black tracking-tight drop-shadow-xs">
                {currentBalance.toLocaleString('ru-RU')}
              </span>
              <span className="text-2xl sm:text-3xl font-bold opacity-90">баллов</span>
            </div>
            <p className="text-amber-100 text-xs sm:text-sm mt-1 font-medium">
              1 бонусный балл = 1 российский рубль (1 ₽).
              Баллами можно оплатить тариф или авторские настройки в маркетплейсе.
            </p>
          </div>

          {/* Quick CTA Actions */}
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 shrink-0">
            {currentUser?.role === 'trader' ? (
              <button
                type="button"
                onClick={handleRedeemPlusWithBonus}
                disabled={redeemingPlan === 'plus' || currentBalance < 250}
                className="px-4 py-3 rounded-2xl bg-white text-amber-900 hover:bg-amber-50 font-bold text-xs sm:text-sm shadow-md transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                title={currentBalance < 250 ? 'Необходимо 250 баллов' : 'Оплатить тариф Plus бонусами'}
              >
                {redeemingPlan === 'plus' ? (
                  <Loader2 className="w-4 h-4 animate-spin text-amber-700" />
                ) : (
                  <Zap className="w-4 h-4 text-amber-600 fill-amber-500" />
                )}
                <span>Оплатить Plus (250)</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onOpenChangePlanModal}
                className="px-4 py-3 rounded-2xl bg-white text-amber-900 hover:bg-amber-50 font-bold text-xs sm:text-sm shadow-md transition-all flex items-center justify-center gap-2 cursor-pointer"
              >
                <Zap className="w-4 h-4 text-amber-600" />
                <span>Сменить тариф со скидкой</span>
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
              Прогресс стартовой программы: {earnedPoints} из {maxPoints} баллов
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
                ? '🏆 Поздравляем! Вы забрали все 250 баллов онбординга!' 
                : `Осталось собрать ${250 - earnedPoints} баллов до полного набора!`}
            </span>
            <span>Выполнено: {walletStatus?.completedCount || 0} из {walletStatus?.totalActivitiesCount || 7}</span>
          </div>
        </div>
      </div>

      {/* 3. CHECKLIST OF 7 ACTIVITIES */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-gray-200 dark:border-slate-800 p-5 sm:p-6 shadow-xs">
        <div className="flex items-center justify-between mb-4">
          <div>
            <h3 className="text-base font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <Gift className="w-5 h-5 text-amber-500" />
              Задания для получения 250 баллов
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

      {/* 4. TRANSACTION AUDIT HISTORY */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-gray-200 dark:border-slate-800 p-5 sm:p-6 shadow-xs">
        <h3 className="text-base font-bold text-gray-900 dark:text-white mb-1 flex items-center gap-2">
          <Clock className="w-5 h-5 text-gray-500" />
          История операций кошелька
        </h3>
        <p className="text-xs text-gray-500 dark:text-slate-400 mb-4">
          Прозрачный аудит всех начислений и списаний баллов на ваш внутренний счет
        </p>

        {(!walletStatus?.transactions || walletStatus.transactions.length === 0) ? (
          <div className="py-8 text-center border border-dashed border-gray-200 dark:border-slate-800 rounded-2xl bg-gray-50/50 dark:bg-slate-800/30">
            <Gift className="w-8 h-8 text-amber-500 mx-auto mb-2 opacity-60" />
            <p className="text-sm font-semibold text-gray-700 dark:text-slate-300">
              Транзакций пока нет
            </p>
            <p className="text-xs text-gray-500 dark:text-slate-400 mt-1 max-w-sm mx-auto">
              Выполните первое задание из списка выше, и баллы моментально поступят на ваш кошелек!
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
