import React, { useEffect, useState } from 'react';
import {
  Fingerprint,
  Plus,
  Trash2,
  Pencil,
  Check,
  X,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  Cloud,
  Laptop,
  ShieldCheck,
  AlertTriangle,
} from 'lucide-react';
import { PasskeyInfo } from '../../types/auth';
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

export const PasskeysManager: React.FC = () => {
  const [passkeys, setPasskeys] = useState<PasskeyInfo[]>([]);
  const [isLoadingList, setIsLoadingList] = useState<boolean>(true);
  const [isRegistering, setIsRegistering] = useState<boolean>(false);
  const [newKeyName, setNewKeyName] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState<string>('');
  const [savingRenameId, setSavingRenameId] = useState<string | null>(null);

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [platformAuthAvailable, setPlatformAuthAvailable] = useState<boolean | null>(null);

  const isSupported = authService.isPasskeySupported();

  const loadPasskeys = async () => {
    setIsLoadingList(true);
    const res = await authService.listPasskeys();
    setIsLoadingList(false);
    if (res.success) {
      setPasskeys(res.passkeys);
    } else if (res.error) {
      setErrorMsg(res.error);
    }
  };

  useEffect(() => {
    loadPasskeys();
    let cancelled = false;
    authService.isPlatformAuthenticatorAvailable().then((available) => {
      if (!cancelled) {
        setPlatformAuthAvailable(available);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);
    setIsRegistering(true);

    const res = await authService.registerPasskey(newKeyName);
    setIsRegistering(false);

    if (res.success && res.passkey) {
      setPasskeys((prev) => [res.passkey!, ...prev]);
      setNewKeyName('');
      setSuccessMsg(`Ключ доступа «${res.passkey.name}» успешно добавлен!`);
      setTimeout(() => setSuccessMsg(null), 5000);
    } else {
      setErrorMsg(res.error || 'Не удалось зарегистрировать Passkey');
    }
  };

  const handleStartRename = (pk: PasskeyInfo) => {
    setEditingId(pk.id);
    setEditingName(pk.name);
    setConfirmDeleteId(null);
    setErrorMsg(null);
  };

  const handleSaveRename = async (id: string) => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setSavingRenameId(id);
    const res = await authService.renamePasskey(id, editingName);
    setSavingRenameId(null);

    if (res.success && res.passkey) {
      setPasskeys((prev) => prev.map((item) => (item.id === id ? res.passkey! : item)));
      setEditingId(null);
      setEditingName('');
      setSuccessMsg('Название ключа доступа обновлено.');
      setTimeout(() => setSuccessMsg(null), 3500);
    } else {
      setErrorMsg(res.error || 'Не удалось переименовать ключ доступа');
    }
  };

  const handleDelete = async (id: string) => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setDeletingId(id);
    const res = await authService.deletePasskey(id);
    setDeletingId(null);

    if (res.success) {
      setPasskeys((prev) => prev.filter((item) => item.id !== id));
      setConfirmDeleteId(null);
      setSuccessMsg('Ключ доступа удалён. Вход по паролю остаётся доступным.');
      setTimeout(() => setSuccessMsg(null), 4000);
    } else {
      setErrorMsg(res.error || 'Не удалось удалить ключ доступа');
    }
  };

  return (
    <section
      aria-labelledby="passkeys-section-heading"
      className="p-5 rounded-2xl bg-gray-50/80 dark:bg-slate-800/50 border border-gray-200/80 dark:border-slate-700/60 space-y-4"
    >
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-cyan-500/10 dark:bg-cyan-500/15 border border-cyan-500/20 flex items-center justify-center shrink-0">
            <Fingerprint className="w-5 h-5 text-cyan-600 dark:text-cyan-400" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h3 id="passkeys-section-heading" className="text-base font-bold text-gray-900 dark:text-white">
                Ключи доступа (Passkeys)
              </h3>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20">
                <ShieldCheck className="w-3 h-3" />
                {passkeys.length > 0 ? `Активно: ${passkeys.length}` : 'WebAuthn FIDO2'}
              </span>
            </div>
            <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
              Быстрый и защищённый от фишинга вход по Face ID, Touch ID, Windows Hello или PIN устройства — без ввода логина и пароля.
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

      {!isSupported ? (
        <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-800/50 text-xs text-amber-800 dark:text-amber-200">
          Ваш браузер не поддерживает Passkeys или страница открыта по незащищённому HTTP-соединению. Откройте BOTIK по HTTPS в современном браузере.
        </div>
      ) : (
        <div className="space-y-3">
          {platformAuthAvailable === false && (
            <div
              role="note"
              className="p-3.5 rounded-xl bg-amber-50/90 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-700/40 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2.5"
            >
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-semibold">
                  На этом ПК не найден встроенный биометрический модуль (Windows Hello / Touch ID)
                </p>
                <p className="text-[11px] leading-relaxed text-amber-800/90 dark:text-amber-200/80">
                  Без Windows Hello система может запросить физический USB-ключ безопасности. Чтобы входить без пароля на этом компьютере, включите <strong>Windows Hello (PIN)</strong> в настройках Windows или воспользуйтесь блоком <strong>«Быстрый вход по PIN»</strong> ниже.
                </p>
              </div>
            </div>
          )}

          <form onSubmit={handleRegister} className="flex flex-col sm:flex-row gap-2.5">
            <div className="flex-1">
              <label htmlFor="passkey-device-name" className="sr-only">
                Метка устройства для нового Passkey
              </label>
              <input
                id="passkey-device-name"
                type="text"
                value={newKeyName}
                onChange={(e) => setNewKeyName(e.target.value)}
                maxLength={80}
                placeholder="Метка устройства (не PIN), напр. iPhone или MacBook Pro"
                className="w-full px-3.5 py-2.5 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white text-xs focus:outline-none focus:ring-2 focus:ring-cyan-500 transition-all placeholder:text-gray-400 dark:placeholder:text-slate-500"
              />
            </div>
            <button
              type="submit"
              disabled={isRegistering || passkeys.length >= 10}
              className="px-4 py-2.5 bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-semibold text-xs rounded-xl shadow-xs transition-all cursor-pointer flex items-center justify-center gap-2 shrink-0"
            >
              {isRegistering ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>Подтвердите на устройстве...</span>
                </>
              ) : (
                <>
                  <Plus className="w-3.5 h-3.5" />
                  <span>Добавить Passkey</span>
                </>
              )}
            </button>
          </form>
        </div>
      )}

      {/* Registered passkeys list */}
      <div className="space-y-2">
        {isLoadingList ? (
          <div className="py-4 text-center text-xs text-gray-400 dark:text-slate-500 flex items-center justify-center gap-2">
            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            <span>Загрузка ключей доступа...</span>
          </div>
        ) : passkeys.length === 0 ? (
          <div className="p-4 rounded-xl bg-white/70 dark:bg-slate-900/50 border border-dashed border-gray-200 dark:border-slate-700 text-center">
            <p className="text-xs font-medium text-gray-600 dark:text-slate-300">
              Ключи доступа ещё не добавлены
            </p>
            <p className="text-[11px] text-gray-400 dark:text-slate-500 mt-0.5">
              Привяжите биометрию или PIN этого устройства, чтобы входить в личный кабинет в одно касание.
            </p>
          </div>
        ) : (
          <ul className="space-y-2" aria-label="Список подключённых Passkeys">
            {passkeys.map((pk) => {
              const isEditing = editingId === pk.id;
              const isConfirmingDelete = confirmDeleteId === pk.id;
              return (
                <li
                  key={pk.id}
                  className="p-3.5 rounded-xl bg-white dark:bg-slate-900/80 border border-gray-200/80 dark:border-slate-700/70 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="flex items-start gap-3 min-w-0 flex-1">
                    <div className="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-800 flex items-center justify-center shrink-0 mt-0.5">
                      {pk.backedUp ? (
                        <Cloud className="w-4 h-4 text-cyan-600 dark:text-cyan-400" />
                      ) : (
                        <Laptop className="w-4 h-4 text-slate-600 dark:text-slate-300" />
                      )}
                    </div>

                    <div className="min-w-0 flex-1">
                      {isEditing ? (
                        <div className="flex items-center gap-1.5">
                          <label htmlFor={`rename-passkey-${pk.id}`} className="sr-only">
                            Новое название ключа
                          </label>
                          <input
                            id={`rename-passkey-${pk.id}`}
                            type="text"
                            value={editingName}
                            onChange={(e) => setEditingName(e.target.value)}
                            maxLength={80}
                            autoFocus
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                handleSaveRename(pk.id);
                              } else if (e.key === 'Escape') {
                                setEditingId(null);
                              }
                            }}
                            className="flex-1 min-w-0 px-2.5 py-1 bg-gray-50 dark:bg-slate-800 border border-cyan-500 rounded-lg text-xs text-gray-900 dark:text-white focus:outline-none"
                          />
                          <button
                            type="button"
                            onClick={() => handleSaveRename(pk.id)}
                            disabled={savingRenameId === pk.id}
                            aria-label={`Сохранить название ключа «${pk.name}»`}
                            className="p-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white cursor-pointer"
                          >
                            <Check className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingId(null)}
                            aria-label="Отменить переименование"
                            className="p-1.5 rounded-lg bg-gray-100 dark:bg-slate-800 text-gray-500 hover:text-gray-700 dark:hover:text-white cursor-pointer"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs font-bold text-gray-900 dark:text-white truncate">
                            {pk.name}
                          </span>
                          <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400">
                            {pk.backedUp ? 'Синхронизированный' : 'Привязан к устройству'}
                          </span>
                        </div>
                      )}

                      <div className="text-[11px] text-gray-400 dark:text-slate-500 mt-1 flex items-center gap-3 flex-wrap">
                        <span>Добавлен: {formatShortDate(pk.createdAt)}</span>
                        <span>Последний вход: {pk.lastUsedAt ? formatShortDate(pk.lastUsedAt) : 'ещё не использовался'}</span>
                      </div>
                    </div>
                  </div>

                  {!isEditing && (
                    <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-center">
                      {isConfirmingDelete ? (
                        <>
                          <button
                            type="button"
                            onClick={() => handleDelete(pk.id)}
                            disabled={deletingId === pk.id}
                            aria-label={`Подтвердить удаление ключа «${pk.name}»`}
                            className="px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-semibold cursor-pointer flex items-center gap-1"
                          >
                            {deletingId === pk.id ? (
                              <RefreshCw className="w-3 h-3 animate-spin" />
                            ) : (
                              <span>Удалить</span>
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="px-2.5 py-1.5 rounded-lg bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-300 text-[11px] font-semibold cursor-pointer"
                          >
                            Отмена
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => handleStartRename(pk)}
                            aria-label={`Переименовать ключ «${pk.name}»`}
                            title="Переименовать"
                            className="p-1.5 rounded-lg text-gray-400 hover:text-cyan-600 dark:hover:text-cyan-400 hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(pk.id)}
                            aria-label={`Удалить ключ «${pk.name}»`}
                            title="Удалить ключ доступа"
                            className="p-1.5 rounded-lg text-gray-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 transition-colors cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
};
