import React, { useEffect, useState } from 'react';
import {
  ShieldCheck,
  X,
  RefreshCw,
  AlertCircle,
  Smartphone,
  Mail,
  Send,
  KeyRound,
} from 'lucide-react';
import { TwoFactorMethod } from '../../types/auth';
import { authService } from '../../services/authService';

interface TwoFactorStepUpModalProps {
  isOpen: boolean;
  method: TwoFactorMethod | null;
  actionDescription: string;
  onClose: () => void;
  onVerified: (stepUpToken: string, expiresInSeconds: number) => void;
}

export const TwoFactorStepUpModal: React.FC<TwoFactorStepUpModalProps> = ({
  isOpen,
  method,
  actionDescription,
  onClose,
  onVerified,
}) => {
  const [code, setCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [challengeId, setChallengeId] = useState<string | undefined>(undefined);
  const [activeMethod, setActiveMethod] = useState<TwoFactorMethod>(method || 'totp');
  const [maskedDestination, setMaskedDestination] = useState<string>('');
  const [isSendingCode, setIsSendingCode] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [simulatedNotice, setSimulatedNotice] = useState(false);

  const requestChallenge = async () => {
    setErrorMsg(null);
    setIsSendingCode(true);
    const res = await authService.requestTwoFactorActionChallenge('broker_token');
    setIsSendingCode(false);
    if (res.success && res.challengeId) {
      setChallengeId(res.challengeId);
      if (res.method) setActiveMethod(res.method);
      setMaskedDestination(res.maskedDestination || '');
      setSimulatedNotice(Boolean(res.simulated));
      if (res.method && res.method !== 'totp') {
        setCooldown(30);
      }
    } else {
      if (res.cooldownSeconds) setCooldown(res.cooldownSeconds);
      setErrorMsg(res.error || 'Не удалось отправить код подтверждения 2FA');
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    setCode('');
    setUseRecovery(false);
    setErrorMsg(null);
    setChallengeId(undefined);
    setSimulatedNotice(false);
    setActiveMethod(method || 'totp');

    if (method === 'email' || method === 'telegram' || !method) {
      requestChallenge();
    }
  }, [isOpen, method]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = window.setInterval(() => {
      setCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(t);
  }, [cooldown]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const trimmed = code.trim();
    if (!trimmed) {
      setErrorMsg(useRecovery ? 'Введите резервный код формата XXXX-XXXX.' : 'Введите 6-значный код подтверждения.');
      return;
    }

    setIsVerifying(true);
    const res = await authService.verifyTwoFactorActionCode('broker_token', trimmed, challengeId);
    setIsVerifying(false);

    if (res.success && res.stepUpToken) {
      setCode('');
      onVerified(res.stepUpToken, res.expiresInSeconds || 300);
    } else {
      setErrorMsg(res.error || 'Неверный код подтверждения 2FA');
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="twofa-stepup-title"
      className="fixed inset-0 z-[70] bg-black/70 flex items-center justify-center p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isVerifying) onClose();
      }}
    >
      <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-2xl w-full max-w-md shadow-2xl p-5 sm:p-6 space-y-4">
        <div className="flex items-start justify-between gap-3 border-b border-gray-100 dark:border-slate-800 pb-3">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-cyan-500/10 border border-cyan-500/20 flex items-center justify-center text-cyan-600 dark:text-cyan-400 shrink-0">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h2 id="twofa-stepup-title" className="text-base font-bold text-gray-900 dark:text-white">
                Подтверждение 2FA
              </h2>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                {actionDescription}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isVerifying}
            aria-label="Закрыть окно подтверждения 2FA"
            className="p-1.5 rounded-xl text-gray-400 hover:text-gray-700 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Channel info */}
        <div className="p-3 rounded-xl bg-gray-50 dark:bg-slate-800/70 border border-gray-200/70 dark:border-slate-700/60 text-xs text-gray-600 dark:text-slate-300 flex items-start gap-2.5">
          {useRecovery ? (
            <KeyRound className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
          ) : activeMethod === 'totp' ? (
            <Smartphone className="w-4 h-4 text-cyan-500 shrink-0 mt-0.5" />
          ) : activeMethod === 'email' ? (
            <Mail className="w-4 h-4 text-cyan-500 shrink-0 mt-0.5" />
          ) : (
            <Send className="w-4 h-4 text-cyan-500 shrink-0 mt-0.5" />
          )}
          <div className="space-y-1">
            {useRecovery ? (
              <span>Введите один из ваших одноразовых резервных кодов формата <strong className="font-mono">XXXX-XXXX</strong>.</span>
            ) : activeMethod === 'totp' ? (
              <span>Откройте приложение-аутентификатор и введите текущий 6-значный код для BOTIK.</span>
            ) : (
              <span>
                Одноразовый код отправлен {activeMethod === 'telegram' ? 'в Telegram' : 'на email'}{' '}
                {maskedDestination ? <strong className="text-gray-900 dark:text-white">{maskedDestination}</strong> : null}.
              </span>
            )}
            {simulatedNotice && !useRecovery && activeMethod !== 'totp' && (
              <p className="text-[11px] text-amber-600 dark:text-amber-400">
                Внешний шлюз доставки не настроен в этом окружении (режим симуляции).
              </p>
            )}
          </div>
        </div>

        {errorMsg && (
          <div
            role="alert"
            className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 text-rose-800 dark:text-rose-300 text-xs flex items-center gap-2"
          >
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="twofa-stepup-code-input"
              className="block text-xs font-semibold text-gray-600 dark:text-slate-300 mb-1.5"
            >
              {useRecovery ? 'Резервный код' : 'Код подтверждения (6 цифр)'}
            </label>
            <input
              id="twofa-stepup-code-input"
              type="text"
              inputMode={useRecovery ? 'text' : 'numeric'}
              autoComplete="one-time-code"
              autoFocus
              value={code}
              onChange={(e) => {
                const val = e.target.value;
                setCode(useRecovery ? val.toUpperCase().slice(0, 12) : val.replace(/[^\d\s]/g, '').slice(0, 8));
              }}
              placeholder={useRecovery ? 'XXXX-XXXX' : '000 000'}
              required
              className="w-full px-4 py-3 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl font-mono text-base tracking-[0.25em] text-center text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-cyan-500"
            />
          </div>

          <div className="flex items-center justify-between text-xs">
            <button
              type="button"
              onClick={() => {
                setUseRecovery((prev) => !prev);
                setCode('');
                setErrorMsg(null);
              }}
              className="text-cyan-600 dark:text-cyan-400 hover:underline font-medium cursor-pointer"
            >
              {useRecovery ? 'Ввести обычный код' : 'Использовать резервный код'}
            </button>

            {!useRecovery && activeMethod !== 'totp' && (
              <button
                type="button"
                disabled={isSendingCode || cooldown > 0}
                onClick={requestChallenge}
                className="text-gray-600 dark:text-slate-300 hover:text-cyan-600 dark:hover:text-cyan-400 disabled:opacity-50 font-medium cursor-pointer"
              >
                {isSendingCode
                  ? 'Отправка...'
                  : cooldown > 0
                  ? `Повторить (${cooldown}с)`
                  : 'Отправить повторно'}
              </button>
            )}
          </div>

          <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-gray-100 dark:border-slate-800">
            <button
              type="button"
              onClick={onClose}
              disabled={isVerifying}
              className="px-4 py-2.5 rounded-xl border border-gray-200 dark:border-slate-700 text-gray-700 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-800 text-xs font-semibold cursor-pointer"
            >
              Отмена
            </button>
            <button
              type="submit"
              disabled={isVerifying}
              className="px-5 py-2.5 rounded-xl bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white text-xs font-semibold shadow-sm cursor-pointer flex items-center gap-2"
            >
              {isVerifying && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
              <span>Подтвердить</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
