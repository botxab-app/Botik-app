import React, { useEffect, useState } from 'react';
import {
  ShieldCheck,
  ShieldAlert,
  Smartphone,
  Mail,
  Send,
  KeyRound,
  Copy,
  Check,
  Download,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  Lock,
  Info,
  RotateCcw,
} from 'lucide-react';
import { TwoFactorMethod, TwoFactorStatusInfo, User } from '../../types/auth';
import { authService } from '../../services/authService';

interface TwoFactorManagerProps {
  onUserUpdate?: (updatedUser: User) => void;
  onNavigateToNotifications?: () => void;
}

const METHOD_META: Record<
  TwoFactorMethod,
  { title: string; shortLabel: string; description: string; badge?: string }
> = {
  totp: {
    title: 'Приложение-аутентификатор',
    shortLabel: 'TOTP (Authenticator)',
    description: 'Яндекс Ключ, Google Authenticator, 2FAS или 1Password. Работает офлайн и не зависит от почты.',
    badge: 'Рекомендуется',
  },
  email: {
    title: 'Email OTP',
    shortLabel: 'Email OTP',
    description: 'Одноразовый 6-значный код на вашу электронную почту при входе и изменении API-токенов.',
  },
  telegram: {
    title: 'Telegram OTP',
    shortLabel: 'Telegram OTP',
    description: 'Мгновенный 6-значный код в привязанного Telegram-бота BOTIK.',
  },
};

function formatShortDate(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('ru-RU', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export const TwoFactorManager: React.FC<TwoFactorManagerProps> = ({
  onUserUpdate,
  onNavigateToNotifications,
}) => {
  const [status, setStatus] = useState<TwoFactorStatusInfo | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Setup wizard state
  const [isSetupExpanded, setIsSetupExpanded] = useState(false);
  const [selectedMethod, setSelectedMethod] = useState<TwoFactorMethod>('totp');
  const [setupPassword, setSetupPassword] = useState('');
  const [isStartingSetup, setIsStartingSetup] = useState(false);
  const [pendingSetup, setPendingSetup] = useState<{
    setupToken: string;
    method: TwoFactorMethod;
    manualSecret?: string;
    qrDataUrl?: string;
    maskedDestination?: string;
    simulated?: boolean;
  } | null>(null);
  const [setupCode, setSetupCode] = useState('');
  const [isConfirmingSetup, setIsConfirmingSetup] = useState(false);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [setupResendCooldown, setSetupResendCooldown] = useState(0);

  // One-time recovery codes modal/panel
  const [freshRecoveryCodes, setFreshRecoveryCodes] = useState<string[] | null>(null);
  const [copiedRecovery, setCopiedRecovery] = useState(false);

  // Manage (disable / regenerate recovery codes)
  const [activeAction, setActiveAction] = useState<'none' | 'disable' | 'regenerate'>('none');
  const [actionPassword, setActionPassword] = useState('');
  const [actionCode, setActionCode] = useState('');
  const [actionChallengeId, setActionChallengeId] = useState<string | undefined>(undefined);
  const [actionDestination, setActionDestination] = useState<string>('');
  const [actionCooldown, setActionCooldown] = useState(0);
  const [isSendingActionCode, setIsSendingActionCode] = useState(false);
  const [isSubmittingAction, setIsSubmittingAction] = useState(false);

  const loadStatus = async () => {
    setIsLoading(true);
    const res = await authService.getTwoFactorStatus();
    setIsLoading(false);
    if (res.success && res.status) {
      setStatus(res.status);
    } else if (res.error) {
      setErrorMsg(res.error);
    }
  };

  useEffect(() => {
    loadStatus();
  }, []);

  useEffect(() => {
    if (setupResendCooldown <= 0) return;
    const t = window.setInterval(() => {
      setSetupResendCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(t);
  }, [setupResendCooldown]);

  useEffect(() => {
    if (actionCooldown <= 0) return;
    const t = window.setInterval(() => {
      setActionCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(t);
  }, [actionCooldown]);

  const handleStartSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);

    if (!setupPassword.trim()) {
      setErrorMsg('Введите текущий пароль для подтверждения подключения 2FA.');
      return;
    }

    setIsStartingSetup(true);
    const res = await authService.startTwoFactorSetup(selectedMethod, setupPassword);
    setIsStartingSetup(false);

    if (res.success && res.setupToken && res.method) {
      setSetupPassword('');
      setPendingSetup({
        setupToken: res.setupToken,
        method: res.method,
        manualSecret: res.manualSecret,
        qrDataUrl: res.qrDataUrl,
        maskedDestination: res.maskedDestination,
        simulated: res.simulated,
      });
      setSetupCode('');
      if (res.method !== 'totp') {
        setSetupResendCooldown(30);
      }
    } else {
      setErrorMsg(res.error || 'Не удалось начать настройку 2FA');
    }
  };

  const handleResendSetupCode = async () => {
    if (!pendingSetup || setupResendCooldown > 0) return;
    setErrorMsg(null);
    const res = await authService.resendTwoFactorSetupCode(pendingSetup.setupToken);
    if (res.success) {
      setSetupResendCooldown(res.cooldownSeconds || 30);
      setSuccessMsg('Новый код подтверждения отправлен.');
      setTimeout(() => setSuccessMsg(null), 4000);
    } else {
      if (res.cooldownSeconds) setSetupResendCooldown(res.cooldownSeconds);
      setErrorMsg(res.error || 'Не удалось отправить код повторно');
    }
  };

  const handleConfirmSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingSetup) return;
    setErrorMsg(null);
    setSuccessMsg(null);

    const cleanCode = setupCode.replace(/\s+/g, '').trim();
    if (cleanCode.length < 6) {
      setErrorMsg('Введите 6-значный код подтверждения.');
      return;
    }

    setIsConfirmingSetup(true);
    const res = await authService.confirmTwoFactorSetup(pendingSetup.setupToken, cleanCode);
    setIsConfirmingSetup(false);

    if (res.success && res.status) {
      setStatus(res.status);
      setPendingSetup(null);
      setSetupCode('');
      setIsSetupExpanded(false);
      if (res.recoveryCodes && res.recoveryCodes.length > 0) {
        setFreshRecoveryCodes(res.recoveryCodes);
      }
      setSuccessMsg(res.message || 'Двухфакторная аутентификация успешно включена!');
      if (res.user && onUserUpdate) {
        onUserUpdate(res.user);
      }
    } else {
      setErrorMsg(res.error || 'Неверный код подтверждения');
    }
  };

  const handleCopySecret = async () => {
    if (!pendingSetup?.manualSecret) return;
    try {
      await navigator.clipboard.writeText(pendingSetup.manualSecret);
      setCopiedSecret(true);
      setTimeout(() => setCopiedSecret(false), 2000);
    } catch (_) {}
  };

  const handleCopyRecoveryCodes = async () => {
    if (!freshRecoveryCodes) return;
    try {
      await navigator.clipboard.writeText(freshRecoveryCodes.join('\n'));
      setCopiedRecovery(true);
      setTimeout(() => setCopiedRecovery(false), 2500);
    } catch (_) {}
  };

  const handleDownloadRecoveryCodes = () => {
    if (!freshRecoveryCodes) return;
    const text = [
      'BOTIK Platform — Резервные коды 2FA',
      `Сгенерировано: ${new Date().toLocaleString('ru-RU')}`,
      'Каждый код можно использовать только ОДИН раз.',
      'Храните этот файл в надёжном месте.',
      '',
      ...freshRecoveryCodes,
      '',
    ].join('\n');
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'botik-2fa-recovery-codes.txt';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleRequestActionCode = async (purpose: 'disable_2fa' | 'regenerate_recovery') => {
    if (actionCooldown > 0) return;
    setErrorMsg(null);
    setIsSendingActionCode(true);
    const res = await authService.requestTwoFactorActionChallenge(purpose);
    setIsSendingActionCode(false);

    if (res.success && res.challengeId) {
      setActionChallengeId(res.challengeId);
      setActionDestination(res.maskedDestination || '');
      setActionCooldown(30);
      setSuccessMsg(
        res.method === 'telegram'
          ? `Код отправлен в Telegram (${res.maskedDestination || ''}).`
          : `Код отправлен на ${res.maskedDestination || 'ваш email'}.`
      );
      setTimeout(() => setSuccessMsg(null), 4000);
    } else {
      if (res.cooldownSeconds) setActionCooldown(res.cooldownSeconds);
      setErrorMsg(res.error || 'Не удалось отправить код подтверждения');
    }
  };

  const handleOpenAction = (kind: 'disable' | 'regenerate') => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setActiveAction(kind);
    setActionPassword('');
    setActionCode('');
    setActionChallengeId(undefined);
    setActionDestination('');
    setIsSetupExpanded(false);
    setPendingSetup(null);
  };

  const handleSubmitAction = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);

    if (!actionPassword.trim()) {
      setErrorMsg('Введите текущий пароль.');
      return;
    }
    if (!actionCode.trim()) {
      setErrorMsg('Введите код подтверждения 2FA или резервный код.');
      return;
    }

    setIsSubmittingAction(true);
    if (activeAction === 'disable') {
      const res = await authService.disableTwoFactor(actionPassword, actionCode, actionChallengeId);
      setIsSubmittingAction(false);
      if (res.success && res.status) {
        setStatus(res.status);
        setActiveAction('none');
        setActionPassword('');
        setActionCode('');
        setActionChallengeId(undefined);
        setFreshRecoveryCodes(null);
        setSuccessMsg(res.message || 'Двухфакторная аутентификация отключена.');
        if (res.user && onUserUpdate) {
          onUserUpdate(res.user);
        }
      } else {
        setErrorMsg(res.error || 'Не удалось отключить 2FA');
      }
      return;
    }

    if (activeAction === 'regenerate') {
      const res = await authService.regenerateTwoFactorRecoveryCodes(actionPassword, actionCode, actionChallengeId);
      setIsSubmittingAction(false);
      if (res.success && res.status) {
        setStatus(res.status);
        setActiveAction('none');
        setActionPassword('');
        setActionCode('');
        setActionChallengeId(undefined);
        if (res.recoveryCodes && res.recoveryCodes.length > 0) {
          setFreshRecoveryCodes(res.recoveryCodes);
        }
        setSuccessMsg(res.message || 'Резервные коды обновлены.');
      } else {
        setErrorMsg(res.error || 'Не удалось обновить резервные коды');
      }
    }
  };

  const isEnabled = Boolean(status?.enabled);
  const activeMethod = status?.method || null;

  return (
    <section
      aria-labelledby="two-factor-section-heading"
      className="p-5 rounded-2xl bg-gray-50/80 dark:bg-slate-800/50 border border-gray-200/80 dark:border-slate-700/60 space-y-4"
    >
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <div
            className={`w-10 h-10 rounded-xl border flex items-center justify-center shrink-0 ${
              isEnabled
                ? 'bg-emerald-500/10 dark:bg-emerald-500/15 border-emerald-500/25'
                : 'bg-amber-500/10 dark:bg-amber-500/15 border-amber-500/25'
            }`}
          >
            {isEnabled ? (
              <ShieldCheck className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <ShieldAlert className="w-5 h-5 text-amber-600 dark:text-amber-400" />
            )}
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h3 id="two-factor-section-heading" className="text-base font-bold text-gray-900 dark:text-white">
                Двухфакторная аутентификация (2FA)
              </h3>
              <span
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold border ${
                  isEnabled
                    ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/20'
                    : 'bg-gray-200/70 dark:bg-slate-700/70 text-gray-600 dark:text-slate-300 border-gray-300/60 dark:border-slate-600'
                }`}
              >
                {isLoading
                  ? 'Загрузка...'
                  : isEnabled && activeMethod
                  ? `Включена • ${METHOD_META[activeMethod].shortLabel}`
                  : 'Отключена'}
              </span>
            </div>
            <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
              Дополнительный одноразовый код при входе по паролю и при изменении API-токенов брокеров (БКС, Т-Банк, Финам, Алор).
            </p>
          </div>
        </div>
      </div>

      {successMsg && (
        <div
          role="status"
          className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 text-xs flex items-center gap-2"
        >
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{successMsg}</span>
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2"
        >
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* One-time recovery codes box (shown right after enabling or regenerating) */}
      {freshRecoveryCodes && freshRecoveryCodes.length > 0 && (
        <div
          role="region"
          aria-label="Одноразовые резервные коды 2FA"
          className="p-4 rounded-xl bg-amber-50/90 dark:bg-amber-950/35 border border-amber-300/80 dark:border-amber-700/50 space-y-3"
        >
          <div className="flex items-start justify-between gap-2">
            <div>
              <h4 className="text-xs font-bold text-amber-900 dark:text-amber-200 flex items-center gap-1.5">
                <KeyRound className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                Сохраните одноразовые резервные коды
              </h4>
              <p className="text-[11px] text-amber-800/90 dark:text-amber-200/80 mt-0.5">
                Эти коды показываются <strong>только один раз</strong>. Используйте их для входа или отключения 2FA, если потеряете доступ к телефону или почте.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {freshRecoveryCodes.map((rc) => (
              <div
                key={rc}
                className="px-2.5 py-2 rounded-lg bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-800/60 font-mono text-xs font-bold text-center text-gray-900 dark:text-amber-100 tracking-wider select-all"
              >
                {rc}
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={handleCopyRecoveryCodes}
              className="px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-700 text-xs font-semibold text-amber-900 dark:text-amber-200 hover:bg-amber-100/60 dark:hover:bg-slate-800 cursor-pointer flex items-center gap-1.5"
            >
              {copiedRecovery ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedRecovery ? 'Скопировано' : 'Скопировать все'}</span>
            </button>
            <button
              type="button"
              onClick={handleDownloadRecoveryCodes}
              className="px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-700 text-xs font-semibold text-amber-900 dark:text-amber-200 hover:bg-amber-100/60 dark:hover:bg-slate-800 cursor-pointer flex items-center gap-1.5"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Скачать .txt</span>
            </button>
            <button
              type="button"
              onClick={() => setFreshRecoveryCodes(null)}
              className="ml-auto px-3.5 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold cursor-pointer"
            >
              Я сохранил коды
            </button>
          </div>
        </div>
      )}

      {/* ACTIVE 2FA SUMMARY */}
      {!isLoading && isEnabled && activeMethod && (
        <div className="space-y-3">
          <div className="p-3.5 rounded-xl bg-white dark:bg-slate-900/70 border border-emerald-200/80 dark:border-emerald-800/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-1 text-xs">
              <div className="font-bold text-gray-900 dark:text-white flex items-center gap-2">
                {activeMethod === 'totp' && <Smartphone className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />}
                {activeMethod === 'email' && <Mail className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />}
                {activeMethod === 'telegram' && <Send className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />}
                <span>Активный метод: {METHOD_META[activeMethod].title}</span>
              </div>
              <div className="text-[11px] text-gray-500 dark:text-slate-400 flex flex-wrap gap-x-4 gap-y-1">
                <span>Подключено: {formatShortDate(status?.enabledAt)}</span>
                <span>
                  Резервных кодов осталось:{' '}
                  <strong className={status && status.recoveryCodesRemaining <= 2 ? 'text-amber-600 dark:text-amber-400' : 'text-gray-800 dark:text-slate-200'}>
                    {status?.recoveryCodesRemaining ?? 0}
                  </strong>
                </span>
                <span>Защита токенов брокеров: активна</span>
              </div>
            </div>

            <div className="flex flex-wrap lg:flex-nowrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setActiveAction('none');
                  setPendingSetup(null);
                  setErrorMsg(null);
                  setIsSetupExpanded((prev) => !prev);
                }}
                className="px-3 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-800 dark:text-slate-200 text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer"
              >
                {isSetupExpanded ? 'Скрыть смену метода' : 'Сменить способ'}
              </button>
              <button
                type="button"
                onClick={() => handleOpenAction(activeAction === 'regenerate' ? 'none' as any : 'regenerate')}
                className="px-3 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-800 dark:text-slate-200 text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer flex items-center gap-1.5"
              >
                <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                <span>Новые коды</span>
              </button>
              <button
                type="button"
                onClick={() => handleOpenAction(activeAction === 'disable' ? 'none' as any : 'disable')}
                className="px-3 py-2 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 text-rose-700 dark:text-rose-300 text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer"
              >
                Отключить 2FA
              </button>
            </div>
          </div>

          {/* Inline disable or regenerate form */}
          {(activeAction === 'disable' || activeAction === 'regenerate') && (
            <form
              onSubmit={handleSubmitAction}
              className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 space-y-3"
            >
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-xs font-bold text-gray-900 dark:text-white">
                  {activeAction === 'disable'
                    ? 'Подтвердите отключение двухфакторной аутентификации'
                    : 'Подтвердите выпуск новых резервных кодов'}
                </h4>
                <button
                  type="button"
                  onClick={() => setActiveAction('none')}
                  className="text-xs text-gray-400 hover:text-gray-700 dark:hover:text-white cursor-pointer"
                >
                  Отмена
                </button>
              </div>

              {activeMethod !== 'totp' && (
                <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg bg-cyan-50/70 dark:bg-cyan-950/30 border border-cyan-200/70 dark:border-cyan-800/40 text-[11px] text-cyan-900 dark:text-cyan-200">
                  <span>
                    {actionChallengeId
                      ? `Код отправлен в ${activeMethod === 'telegram' ? 'Telegram' : 'Email'} (${actionDestination || 'ваш канал'}).`
                      : `Для подтверждения запросите одноразовый код в ${activeMethod === 'telegram' ? 'Telegram' : 'Email'} (или введите резервный код).`}
                  </span>
                  <button
                    type="button"
                    disabled={isSendingActionCode || actionCooldown > 0}
                    onClick={() =>
                      handleRequestActionCode(activeAction === 'disable' ? 'disable_2fa' : 'regenerate_recovery')
                    }
                    className="px-2.5 py-1 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white font-semibold cursor-pointer"
                  >
                    {isSendingActionCode
                      ? 'Отправка...'
                      : actionCooldown > 0
                      ? `Повторить (${actionCooldown}с)`
                      : actionChallengeId
                      ? 'Отправить повторно'
                      : 'Отправить код'}
                  </button>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="twofa-action-password"
                    className="block text-[11px] font-semibold text-gray-600 dark:text-slate-300 mb-1"
                  >
                    Текущий пароль
                  </label>
                  <input
                    id="twofa-action-password"
                    type="password"
                    value={actionPassword}
                    onChange={(e) => setActionPassword(e.target.value)}
                    placeholder="••••••••"
                    required
                    className="w-full px-3.5 py-2.5 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl text-xs text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-cyan-500"
                  />
                </div>
                <div>
                  <label
                    htmlFor="twofa-action-code"
                    className="block text-[11px] font-semibold text-gray-600 dark:text-slate-300 mb-1"
                  >
                    Код 2FA или резервный код
                  </label>
                  <input
                    id="twofa-action-code"
                    type="text"
                    value={actionCode}
                    onChange={(e) => setActionCode(e.target.value)}
                    placeholder={activeMethod === 'totp' ? '6 цифр или XXXX-XXXX' : '6 цифр из сообщения'}
                    required
                    className="w-full px-3.5 py-2.5 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl text-xs font-mono tracking-wider text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-cyan-500"
                  />
                </div>
              </div>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="submit"
                  disabled={isSubmittingAction}
                  className={`px-4 py-2 rounded-xl text-white text-xs font-semibold cursor-pointer flex items-center gap-1.5 disabled:opacity-50 ${
                    activeAction === 'disable'
                      ? 'bg-rose-600 hover:bg-rose-500'
                      : 'bg-cyan-600 hover:bg-cyan-500'
                  }`}
                >
                  {isSubmittingAction && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                  <span>{activeAction === 'disable' ? 'Подтвердить отключение 2FA' : 'Сгенерировать новые коды'}</span>
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {/* SETUP WIZARD (always visible when disabled, or toggleable when switching method) */}
      {!isLoading && (!isEnabled || isSetupExpanded) && (
        <div className="space-y-4">
          {!pendingSetup ? (
            <form onSubmit={handleStartSetup} className="space-y-3.5">
              {/* Method selector */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5" role="radiogroup" aria-label="Способ двухфакторной аутентификации">
                {(['totp', 'email', 'telegram'] as TwoFactorMethod[]).map((methodKey) => {
                  const meta = METHOD_META[methodKey];
                  const isTelegramUnavailable = methodKey === 'telegram' && !status?.hasTelegram;
                  const isSelected = selectedMethod === methodKey;
                  return (
                    <button
                      key={methodKey}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      disabled={isTelegramUnavailable}
                      onClick={() => {
                        setSelectedMethod(methodKey);
                        setErrorMsg(null);
                      }}
                      className={`p-3.5 rounded-xl border text-left transition-all flex flex-col justify-between gap-2 ${
                        isTelegramUnavailable
                          ? 'opacity-60 cursor-not-allowed bg-gray-100/80 dark:bg-slate-900/40 border-gray-200 dark:border-slate-700/60'
                          : isSelected
                          ? 'cursor-pointer bg-cyan-50/90 dark:bg-cyan-950/40 border-cyan-500 ring-2 ring-cyan-500/20'
                          : 'cursor-pointer bg-white dark:bg-slate-900/60 border-gray-200 dark:border-slate-700 hover:border-cyan-400/60'
                      }`}
                    >
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="inline-flex items-center gap-1.5 text-xs font-bold text-gray-900 dark:text-white leading-snug">
                            {methodKey === 'totp' && <Smartphone className="w-4 h-4 text-cyan-600 dark:text-cyan-400 shrink-0" />}
                            {methodKey === 'email' && <Mail className="w-4 h-4 text-cyan-600 dark:text-cyan-400 shrink-0" />}
                            {methodKey === 'telegram' && <Send className="w-4 h-4 text-cyan-600 dark:text-cyan-400 shrink-0" />}
                            <span>{meta.title}</span>
                          </span>
                          {meta.badge && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 shrink-0">
                              {meta.badge}
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] leading-relaxed text-gray-500 dark:text-slate-400">
                          {meta.description}
                        </p>
                      </div>

                      <div className="text-[11px] font-medium">
                        {methodKey === 'email' && status?.emailMasked && (
                          <span className="text-cyan-700 dark:text-cyan-300">{status.emailMasked}</span>
                        )}
                        {methodKey === 'telegram' && (
                          status?.hasTelegram ? (
                            <span className="text-emerald-600 dark:text-emerald-400">
                              Привязан: {status.telegramUsername || 'Telegram'}
                            </span>
                          ) : (
                            <span className="text-amber-600 dark:text-amber-400">
                              Сначала привяжите Telegram в «Уведомлениях»
                            </span>
                          )
                        )}
                        {methodKey === 'totp' && (
                          <span className="text-gray-500 dark:text-slate-400">QR-код + 8 резервных кодов</span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>

              {!status?.hasTelegram && onNavigateToNotifications && (
                <div className="text-[11px] text-gray-500 dark:text-slate-400 flex items-center gap-1.5">
                  <Info className="w-3.5 h-3.5 text-cyan-500 shrink-0" />
                  <span>Хотите получать коды в Telegram?</span>
                  <button
                    type="button"
                    onClick={onNavigateToNotifications}
                    className="text-cyan-600 dark:text-cyan-400 font-semibold hover:underline cursor-pointer"
                  >
                    Привязать Telegram-бота
                  </button>
                </div>
              )}

              {/* Current password + Start button */}
              <div className="flex flex-col sm:flex-row sm:items-end gap-2.5">
                <div className="flex-1 max-w-sm">
                  <label
                    htmlFor="twofa-setup-password"
                    className="block text-[11px] font-semibold text-gray-600 dark:text-slate-300 mb-1"
                  >
                    Текущий пароль (для подтверждения)
                  </label>
                  <div className="relative">
                    <Lock className="w-3.5 h-3.5 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      id="twofa-setup-password"
                      type="password"
                      value={setupPassword}
                      onChange={(e) => setSetupPassword(e.target.value)}
                      placeholder="Введите текущий пароль"
                      required
                      className="w-full pl-8 pr-3.5 py-2.5 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 rounded-xl text-xs text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-cyan-500"
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={isStartingSetup}
                  className="px-4 py-2.5 bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white font-semibold text-xs rounded-xl shadow-xs transition-all cursor-pointer flex items-center justify-center gap-2 shrink-0"
                >
                  {isStartingSetup ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      <span>Подготовка...</span>
                    </>
                  ) : (
                    <>
                      <ShieldCheck className="w-3.5 h-3.5" />
                      <span>{isEnabled ? 'Переключить 2FA' : 'Включить 2FA'}</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          ) : (
            /* STEP 2: VERIFY QR / OTP CODE */
            <form
              onSubmit={handleConfirmSetup}
              className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-cyan-200 dark:border-cyan-800/60 space-y-4"
            >
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-sm font-bold text-gray-900 dark:text-white">
                  Шаг 2: Подтвердите подключение ({METHOD_META[pendingSetup.method].title})
                </h4>
                <button
                  type="button"
                  onClick={() => {
                    setPendingSetup(null);
                    setSetupCode('');
                    setErrorMsg(null);
                  }}
                  className="text-xs text-gray-400 hover:text-gray-700 dark:hover:text-white cursor-pointer"
                >
                  Отмена
                </button>
              </div>

              {pendingSetup.method === 'totp' ? (
                <div className="flex flex-col sm:flex-row gap-4 items-center sm:items-start">
                  {pendingSetup.qrDataUrl && (
                    <div className="p-2.5 bg-white rounded-xl border border-gray-200 shadow-xs shrink-0">
                      <img
                        src={pendingSetup.qrDataUrl}
                        alt="QR-код для подключения 2FA (TOTP)"
                        className="w-40 h-40 block"
                      />
                    </div>
                  )}
                  <div className="space-y-2.5 flex-1 text-xs text-gray-600 dark:text-slate-300">
                    <p>
                      1. Откройте приложение-аутентификатор (<strong>Google Authenticator</strong>, <strong>Яндекс Ключ</strong>, <strong>2FAS</strong> или <strong>1Password</strong>) и отсканируйте QR-код.
                    </p>
                    {pendingSetup.manualSecret && (
                      <div className="space-y-1">
                        <span className="text-[11px] font-semibold text-gray-500 dark:text-slate-400 block">
                          Или введите ключ вручную:
                        </span>
                        <div className="flex items-center gap-2">
                          <code
                            data-testid="totp-manual-secret"
                            className="px-3 py-1.5 rounded-lg bg-gray-100 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 font-mono text-xs font-bold text-gray-900 dark:text-cyan-300 tracking-wider select-all break-all"
                          >
                            {pendingSetup.manualSecret}
                          </code>
                          <button
                            type="button"
                            onClick={handleCopySecret}
                            aria-label="Скопировать секретный ключ"
                            className="p-2 rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-200 cursor-pointer shrink-0"
                          >
                            {copiedSecret ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                          </button>
                        </div>
                      </div>
                    )}
                    <p>2. Введите текущий 6-значный код из приложения ниже:</p>
                  </div>
                </div>
              ) : (
                <div className="space-y-2 text-xs text-gray-600 dark:text-slate-300">
                  <p>
                    Мы отправили 6-значный код подтверждения{' '}
                    {pendingSetup.method === 'telegram' ? 'в Telegram ' : 'на почту '}
                    <strong className="text-gray-900 dark:text-white">{pendingSetup.maskedDestination}</strong>.
                  </p>
                  {pendingSetup.simulated && (
                    <p className="text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/40 p-2 rounded-lg">
                      В тестовом/локальном окружении без SMTP или токена Telegram-бота внешняя доставка может быть недоступна. Для офлайн-работы рекомендуем TOTP.
                    </p>
                  )}
                  <button
                    type="button"
                    disabled={setupResendCooldown > 0}
                    onClick={handleResendSetupCode}
                    className="text-cyan-600 dark:text-cyan-400 font-semibold hover:underline disabled:opacity-50 disabled:no-underline cursor-pointer"
                  >
                    {setupResendCooldown > 0
                      ? `Отправить код повторно через ${setupResendCooldown}с`
                      : 'Отправить код повторно'}
                  </button>
                </div>
              )}

              <div className="flex flex-col sm:flex-row sm:items-end gap-2.5">
                <div className="flex-1 max-w-xs">
                  <label
                    htmlFor="twofa-setup-code"
                    className="block text-[11px] font-semibold text-gray-600 dark:text-slate-300 mb-1"
                  >
                    6-значный код подтверждения
                  </label>
                  <input
                    id="twofa-setup-code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={8}
                    value={setupCode}
                    onChange={(e) => setSetupCode(e.target.value.replace(/[^\d\s]/g, '').slice(0, 8))}
                    placeholder="000 000"
                    required
                    className="w-full px-3.5 py-2.5 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl font-mono text-sm tracking-[0.25em] text-center text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-cyan-500"
                  />
                </div>
                <button
                  type="submit"
                  disabled={isConfirmingSetup}
                  className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-semibold text-xs rounded-xl shadow-xs cursor-pointer flex items-center justify-center gap-2 shrink-0"
                >
                  {isConfirmingSetup ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      <span>Проверка...</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Активировать 2FA</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </section>
  );
};
