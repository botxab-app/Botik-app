import React, { useEffect, useState } from 'react';
import {
  KeyRound,
  ShieldCheck,
  Monitor,
  Trash2,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  Info,
} from 'lucide-react';
import { TrustedDeviceInfo } from '../../types/auth';
import { authService } from '../../services/authService';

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

function isSimpleSequentialOrRepeatedPin(pin: string): boolean {
  if (!/^\d{4,6}$/.test(pin)) return false;
  if (/^(\d)\1+$/.test(pin)) return true;
  let asc = true;
  let desc = true;
  for (let i = 1; i < pin.length; i += 1) {
    if (pin.charCodeAt(i) !== pin.charCodeAt(i - 1) + 1) asc = false;
    if (pin.charCodeAt(i) !== pin.charCodeAt(i - 1) - 1) desc = false;
  }
  return asc || desc;
}

export const DevicePinManager: React.FC = () => {
  const [devices, setDevices] = useState<TrustedDeviceInfo[]>([]);
  const [isLoadingList, setIsLoadingList] = useState<boolean>(true);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);

  const [pin, setPin] = useState<string>('');
  const [confirmPin, setConfirmPin] = useState<string>('');
  const [deviceName, setDeviceName] = useState<string>('');
  const [showPin, setShowPin] = useState<boolean>(false);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [confirmRevokeAll, setConfirmRevokeAll] = useState<boolean>(false);
  const [isRevokingAll, setIsRevokingAll] = useState<boolean>(false);

  const currentBrowserDevice = devices.find((d) => d.isCurrentDevice) || null;

  const loadDevices = async () => {
    setIsLoadingList(true);
    const res = await authService.listTrustedDevices();
    setIsLoadingList(false);
    if (res.success) {
      setDevices(res.devices);
    } else if (res.error) {
      setErrorMsg(res.error);
    }
  };

  useEffect(() => {
    loadDevices();
  }, []);

  const handlePinInput = (value: string, setter: (v: string) => void) => {
    const digitsOnly = value.replace(/\D/g, '').slice(0, 6);
    setter(digitsOnly);
  };

  const handleSetupPin = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);

    if (pin.length < 4 || pin.length > 6) {
      setErrorMsg('PIN-код должен содержать от 4 до 6 цифр.');
      return;
    }
    if (isSimpleSequentialOrRepeatedPin(pin)) {
      setErrorMsg('Слишком простой PIN-код (например, 0000 или 1234). Придумайте более надёжную комбинацию.');
      return;
    }
    if (pin !== confirmPin) {
      setErrorMsg('Введённые PIN-коды не совпадают.');
      return;
    }

    setIsSubmitting(true);
    const res = await authService.setupDevicePin(pin, deviceName);
    setIsSubmitting(false);

    if (res.success && res.device) {
      setPin('');
      setConfirmPin('');
      setDeviceName('');
      setSuccessMsg(
        res.replacedExisting
          ? `PIN-код для устройства «${res.device.deviceName}» успешно обновлён (срок действия — 30 дней).`
          : `Быстрый вход по PIN включён для «${res.device.deviceName}» на 30 дней.`
      );
      setTimeout(() => setSuccessMsg(null), 5000);
      await loadDevices();
    } else {
      setErrorMsg(res.error || 'Не удалось сохранить PIN-код');
    }
  };

  const handleRevokeDevice = async (id: string) => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setRevokingId(id);
    const res = await authService.revokeTrustedDevice(id);
    setRevokingId(null);

    if (res.success) {
      setDevices((prev) => prev.filter((item) => item.id !== id));
      setConfirmRevokeId(null);
      setSuccessMsg(
        res.wasCurrentDevice
          ? 'Вход по PIN на этом браузере отключён. Вход по паролю остаётся доступным.'
          : 'Доверенное устройство отозвано.'
      );
      setTimeout(() => setSuccessMsg(null), 4000);
    } else {
      setErrorMsg(res.error || 'Не удалось отозвать устройство');
    }
  };

  const handleRevokeAll = async () => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setIsRevokingAll(true);
    const res = await authService.revokeAllTrustedDevices();
    setIsRevokingAll(false);

    if (res.success) {
      setDevices([]);
      setConfirmRevokeAll(false);
      setSuccessMsg('Все доверенные PIN-устройства отозваны.');
      setTimeout(() => setSuccessMsg(null), 4000);
    } else {
      setErrorMsg(res.error || 'Не удалось отозвать устройства');
    }
  };

  return (
    <section
      aria-labelledby="device-pin-section-heading"
      className="p-5 rounded-2xl bg-gray-50/80 dark:bg-slate-800/50 border border-gray-200/80 dark:border-slate-700/60 space-y-4"
    >
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-500/10 dark:bg-indigo-500/15 border border-indigo-500/20 flex items-center justify-center shrink-0">
            <KeyRound className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h3 id="device-pin-section-heading" className="text-base font-bold text-gray-900 dark:text-white">
                Быстрый вход по PIN на этом устройстве
              </h3>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border border-indigo-500/20">
                <ShieldCheck className="w-3 h-3" />
                {currentBrowserDevice ? 'Активен в этом браузере' : '4–6 цифр • 30 дней'}
              </span>
            </div>
            <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
              Удобный вход без пароля для ПК без Windows Hello. PIN привязывается к этому браузеру криптографическим токеном и работает только на доверенном устройстве.
            </p>
          </div>
        </div>
      </div>

      {/* Personal device notice */}
      <div className="p-3 rounded-xl bg-slate-100/80 dark:bg-slate-900/60 border border-gray-200/70 dark:border-slate-700/60 text-[11px] text-gray-600 dark:text-slate-300 flex items-start gap-2">
        <Info className="w-3.5 h-3.5 text-indigo-500 shrink-0 mt-0.5" />
        <span>
          <strong>Включайте только на личном устройстве.</strong> После 5 неверных попыток ввода PIN, смены пароля или выхода со всех устройств привязка автоматически отзывается.
        </span>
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

      {/* Setup / Update PIN form */}
      <form onSubmit={handleSetupPin} className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <div>
            <label
              htmlFor="device-pin-input"
              className="block text-[11px] font-semibold text-gray-600 dark:text-slate-300 mb-1"
            >
              PIN-код (4–6 цифр)
            </label>
            <div className="relative">
              <input
                id="device-pin-input"
                type={showPin ? 'text' : 'password'}
                inputMode="numeric"
                autoComplete="new-password"
                value={pin}
                onChange={(e) => handlePinInput(e.target.value, setPin)}
                maxLength={6}
                placeholder="••••••"
                className="w-full px-3.5 pr-9 py-2.5 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white text-xs font-mono tracking-widest focus:outline-none focus:ring-2 focus:ring-indigo-500 transition-all placeholder:text-gray-400 dark:placeholder:text-slate-500"
                required
              />
              <button
                type="button"
                onClick={() => setShowPin((prev) => !prev)}
                aria-label={showPin ? 'Скрыть PIN' : 'Показать PIN'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-700 dark:hover:text-white cursor-pointer"
              >
                {showPin ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
              </button>
            </div>
          </div>

          <div>
            <label
              htmlFor="device-pin-confirm-input"
              className="block text-[11px] font-semibold text-gray-600 dark:text-slate-300 mb-1"
            >
              Повторите PIN
            </label>
            <input
              id="device-pin-confirm-input"
              type={showPin ? 'text' : 'password'}
              inputMode="numeric"
              autoComplete="new-password"
              value={confirmPin}
              onChange={(e) => handlePinInput(e.target.value, setConfirmPin)}
              maxLength={6}
              placeholder="••••••"
              className="w-full px-3.5 py-2.5 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white text-xs font-mono tracking-widest focus:outline-none focus:ring-2 focus:ring-indigo-500 transition-all placeholder:text-gray-400 dark:placeholder:text-slate-500"
              required
            />
          </div>

          <div>
            <label
              htmlFor="device-pin-label-input"
              className="block text-[11px] font-semibold text-gray-600 dark:text-slate-300 mb-1"
            >
              Название устройства (опц.)
            </label>
            <input
              id="device-pin-label-input"
              type="text"
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
              maxLength={80}
              placeholder={currentBrowserDevice?.deviceName || 'Напр. Домашний ПК'}
              className="w-full px-3.5 py-2.5 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500 transition-all placeholder:text-gray-400 dark:placeholder:text-slate-500"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <button
            type="submit"
            disabled={isSubmitting || pin.length < 4 || confirmPin.length < 4}
            className="px-4 py-2.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-semibold text-xs rounded-xl shadow-xs transition-all cursor-pointer flex items-center justify-center gap-2"
          >
            {isSubmitting ? (
              <>
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                <span>Сохранение...</span>
              </>
            ) : (
              <>
                <KeyRound className="w-3.5 h-3.5" />
                <span>
                  {currentBrowserDevice ? 'Обновить PIN для этого браузера' : 'Включить вход по PIN'}
                </span>
              </>
            )}
          </button>

          {devices.length > 1 && (
            <div className="flex items-center gap-1.5">
              {confirmRevokeAll ? (
                <>
                  <button
                    type="button"
                    onClick={handleRevokeAll}
                    disabled={isRevokingAll}
                    className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-semibold cursor-pointer flex items-center gap-1"
                  >
                    {isRevokingAll ? <RefreshCw className="w-3 h-3 animate-spin" /> : <span>Подтвердить отзыв всех</span>}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmRevokeAll(false)}
                    className="px-2.5 py-1.5 rounded-lg bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-300 text-[11px] font-semibold cursor-pointer"
                  >
                    Отмена
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmRevokeAll(true)}
                  className="px-3 py-1.5 rounded-lg text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 text-[11px] font-semibold transition-colors cursor-pointer"
                >
                  Отозвать все ({devices.length})
                </button>
              )}
            </div>
          )}
        </div>
      </form>

      {/* Active trusted devices list */}
      <div className="space-y-2">
        {isLoadingList ? (
          <div className="py-3 text-center text-xs text-gray-400 dark:text-slate-500 flex items-center justify-center gap-2">
            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            <span>Загрузка доверенных устройств...</span>
          </div>
        ) : devices.length === 0 ? (
          <div className="p-3.5 rounded-xl bg-white/70 dark:bg-slate-900/50 border border-dashed border-gray-200 dark:border-slate-700 text-center">
            <p className="text-xs font-medium text-gray-600 dark:text-slate-300">
              Доверенные устройства с PIN не подключены
            </p>
            <p className="text-[11px] text-gray-400 dark:text-slate-500 mt-0.5">
              Задайте 4–6-значный PIN выше, чтобы быстро входить с этого браузера без повторного ввода email и пароля.
            </p>
          </div>
        ) : (
          <ul className="space-y-2" aria-label="Список доверенных устройств с PIN">
            {devices.map((dev) => {
              const isConfirmingRevoke = confirmRevokeId === dev.id;
              return (
                <li
                  key={dev.id}
                  className="p-3.5 rounded-xl bg-white dark:bg-slate-900/80 border border-gray-200/80 dark:border-slate-700/70 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="flex items-start gap-3 min-w-0 flex-1">
                    <div className="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-800 flex items-center justify-center shrink-0 mt-0.5">
                      <Monitor className={`w-4 h-4 ${dev.isCurrentDevice ? 'text-indigo-500' : 'text-slate-500 dark:text-slate-400'}`} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-bold text-gray-900 dark:text-white truncate">
                          {dev.deviceName}
                        </span>
                        {dev.isCurrentDevice && (
                          <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border border-indigo-500/20">
                            Это устройство
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-gray-400 dark:text-slate-500 mt-1 flex items-center gap-3 flex-wrap">
                        <span>Добавлено: {formatShortDate(dev.createdAt)}</span>
                        <span>Последний вход: {dev.lastUsedAt ? formatShortDate(dev.lastUsedAt) : 'ещё не использовался'}</span>
                        <span>Действует до: {formatShortDate(dev.expiresAt)}</span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-center">
                    {isConfirmingRevoke ? (
                      <>
                        <button
                          type="button"
                          onClick={() => handleRevokeDevice(dev.id)}
                          disabled={revokingId === dev.id}
                          aria-label={`Подтвердить отзыв устройства «${dev.deviceName}»`}
                          className="px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-semibold cursor-pointer flex items-center gap-1"
                        >
                          {revokingId === dev.id ? (
                            <RefreshCw className="w-3 h-3 animate-spin" />
                          ) : (
                            <span>Отозвать</span>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRevokeId(null)}
                          className="px-2.5 py-1.5 rounded-lg bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-300 text-[11px] font-semibold cursor-pointer"
                        >
                          Отмена
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmRevokeId(dev.id)}
                        aria-label={`Отозвать устройство «${dev.deviceName}»`}
                        title="Отозвать доверенное устройство"
                        className="px-2.5 py-1.5 rounded-lg text-gray-500 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 transition-colors cursor-pointer text-[11px] font-semibold flex items-center gap-1"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Отозвать</span>
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
};
