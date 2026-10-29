import React, { useState, useEffect } from 'react';
import { 
  Send, 
  Mail, 
  Bell, 
  CheckCircle2, 
  AlertCircle, 
  ExternalLink, 
  Sparkles, 
  Volume2, 
  VolumeX, 
  RefreshCw, 
  Trash2, 
  TrendingUp, 
  ShieldAlert, 
  Server, 
  Layers, 
  Check, 
  Copy,
  Info
} from 'lucide-react';
import { notificationService, NotificationSettingsResponse } from '../../services/notificationService';
import { UserNotificationPreferences, DEFAULT_NOTIFICATION_PREFERENCES } from '../../server/notifications/eventTypes';
import { playNotificationChime } from '../../utils/notificationSound';

export const NotificationSettingsTab: React.FC = () => {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [data, setData] = useState<NotificationSettingsResponse | null>(null);
  const [prefs, setPrefs] = useState<UserNotificationPreferences>(DEFAULT_NOTIFICATION_PREFERENCES);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  
  // Telegram bind states
  const [isGeneratingBind, setIsGeneratingBind] = useState(false);
  const [bindInfo, setBindInfo] = useState<{ deepLink: string; tgLink?: string; command: string; expiresAt: number } | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedCommand, setCopiedCommand] = useState(false);

  // Testing states
  const [testingChannel, setTestingChannel] = useState<'telegram' | 'email' | 'in_app' | null>(null);
  const [testResult, setTestResult] = useState<{ channel: string; msg: string; success: boolean } | null>(null);
  const [isTriggeringDigest, setIsTriggeringDigest] = useState(false);

  const fetchSettings = async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await notificationService.getSettings();
      setData(res);
      setPrefs(res.settings);
    } catch (err: any) {
      setErrorMsg(err.message || 'Не удалось загрузить настройки');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchSettings();
  }, []);

  const handleSave = async () => {
    setSaving(true);
    setSuccessMsg(null);
    setErrorMsg(null);
    try {
      const updated = await notificationService.updateSettings(prefs);
      setPrefs(updated);
      setSuccessMsg('Настройки уведомлений успешно сохранены и применены!');
      setTimeout(() => setSuccessMsg(null), 4000);
    } catch (err: any) {
      setErrorMsg(err.message || 'Ошибка сохранения настроек');
    } finally {
      setSaving(false);
    }
  };

  const handleGenerateTelegramBind = async () => {
    setIsGeneratingBind(true);
    setErrorMsg(null);
    try {
      const result = await notificationService.generateTelegramBindToken();
      setBindInfo({ 
        deepLink: result.deepLink, 
        tgLink: result.tgLink, 
        command: result.command || `/start bind_${result.token}`, 
        expiresAt: result.expiresAt 
      });
      // Prefer native tg:// scheme for mobile devices, fallback to t.me
      const targetUrl = result.deepLink;
      window.open(targetUrl, '_blank', 'noopener,noreferrer');
    } catch (err: any) {
      setErrorMsg(err.message || 'Не удалось сгенерировать ссылку для Telegram');
    } finally {
      setIsGeneratingBind(false);
    }
  };

  const handleMockBind = async () => {
    setSaving(true);
    setErrorMsg(null);
    try {
      await notificationService.mockBindTelegram('@demo_trader');
      await fetchSettings();
      setSuccessMsg('Telegram успешно подключен в тестовом режиме!');
      setTimeout(() => setSuccessMsg(null), 4000);
    } catch (err: any) {
      setErrorMsg(err.message || 'Ошибка тестовой привязки');
    } finally {
      setSaving(false);
    }
  };

  const handleUnbindTelegram = async () => {
    if (!window.confirm('Отвязать Telegram-аккаунт от платформы? Вы перестанете получать торговые сигналы в мессенджер.')) {
      return;
    }
    setSaving(true);
    try {
      await notificationService.unbindTelegram();
      await fetchSettings();
      setSuccessMsg('Telegram-аккаунт успешно отвязан.');
      setTimeout(() => setSuccessMsg(null), 3000);
    } catch (err: any) {
      setErrorMsg(err.message || 'Ошибка отвязки Telegram');
    } finally {
      setSaving(false);
    }
  };

  const handleSendTest = async (channel: 'telegram' | 'email' | 'in_app') => {
    setTestingChannel(channel);
    setTestResult(null);
    try {
      const res = await notificationService.sendTest(channel);
      setTestResult({ channel, msg: res.message, success: true });
      if (channel === 'in_app' && prefs.inApp.soundEnabled) {
        playNotificationChime('info');
      }
    } catch (err: any) {
      setTestResult({ channel, msg: err.message || 'Ошибка отправки', success: false });
    } finally {
      setTestingChannel(null);
    }
  };

  const handleTriggerDailyDigest = async () => {
    setIsTriggeringDigest(true);
    setSuccessMsg(null);
    setErrorMsg(null);
    try {
      const res = await notificationService.triggerDailyDigest();
      setSuccessMsg(res.message || 'Сводка портфеля сформирована и отправлена!');
      if (prefs.inApp.soundEnabled) {
        playNotificationChime('info');
      }
      setTimeout(() => setSuccessMsg(null), 5000);
    } catch (err: any) {
      setErrorMsg(err.message || 'Ошибка формирования сводки');
    } finally {
      setIsTriggeringDigest(false);
    }
  };

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2000);
  };

  if (loading) {
    return (
      <div className="py-16 text-center text-gray-500 dark:text-slate-400">
        <RefreshCw className="w-7 h-7 animate-spin mx-auto mb-3 text-cyan-500" />
        <p className="text-sm font-medium">Загрузка параметров уведомлений...</p>
      </div>
    );
  }

  const hasTelegram = Boolean(data?.hasTelegram);

  return (
    <div className="space-y-6">

      {/* Top Banner Alert Messages */}
      {successMsg && (
        <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 text-sm flex items-center gap-3 animate-in fade-in">
          <CheckCircle2 className="w-5 h-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
          <span>{successMsg}</span>
        </div>
      )}

      {errorMsg && (
        <div className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200 text-sm flex items-center gap-3 animate-in fade-in">
          <AlertCircle className="w-5 h-5 shrink-0 text-rose-600 dark:text-rose-400" />
          <span>{errorMsg}</span>
        </div>
      )}

      {testResult && (
        <div className={`p-3.5 rounded-xl text-sm flex items-center justify-between gap-3 animate-in fade-in ${
          testResult.success 
            ? 'bg-cyan-50 dark:bg-cyan-950/40 border border-cyan-200 dark:border-cyan-800 text-cyan-800 dark:text-cyan-200' 
            : 'bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
        }`}>
          <div className="flex items-center gap-2">
            {testResult.success ? <Check className="w-4 h-4 text-cyan-600" /> : <AlertCircle className="w-4 h-4 text-rose-600" />}
            <span>{testResult.msg}</span>
          </div>
          <button 
            type="button" 
            onClick={() => setTestResult(null)}
            className="text-xs opacity-70 hover:opacity-100"
          >
            ✕
          </button>
        </div>
      )}

      {/* 1. TELEGRAM BOT INTEGRATION CARD */}
      <div className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 shadow-xs">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-gray-100 dark:border-slate-800">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-sky-500/10 text-sky-500 flex items-center justify-center shrink-0">
              <Send className="w-5 h-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="font-bold text-base text-gray-900 dark:text-white">Telegram-бот платформы</h3>
                {hasTelegram ? (
                  <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-emerald-100 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-300 flex items-center gap-1">
                    <Check className="w-3 h-3" />
                    Подключен {data?.telegramUsername || ''}
                  </span>
                ) : (
                  <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-amber-100 dark:bg-amber-950/80 text-amber-700 dark:text-amber-300">
                    Не привязан
                  </span>
                )}
                {data?.botInfo?.isConfigured && (
                  <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800/80 flex items-center gap-1.5" title="Режим прямого Long Polling без зависаний на внешних вебхуках">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                    Long Polling (getUpdates)
                  </span>
                )}
              </div>
              <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5">
                Мгновенные сигналы исполнения тейк-профитов, шагов сетки и супервизора через Long Polling
              </p>
            </div>
          </div>

          <label className="relative inline-flex items-center cursor-pointer shrink-0">
            <input 
              type="checkbox" 
              className="sr-only peer"
              checked={prefs.telegram.enabled}
              onChange={(e) => setPrefs({
                ...prefs,
                telegram: { ...prefs.telegram, enabled: e.target.checked }
              })}
            />
            <div className="w-11 h-6 bg-gray-200 peer-focus:outline-hidden rounded-full peer dark:bg-slate-700 peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all dark:border-gray-600 peer-checked:bg-sky-500"></div>
          </label>
        </div>

        <div className="mt-4 pt-1">
          {hasTelegram ? (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-xl bg-gray-50 dark:bg-slate-800/50 border border-gray-100 dark:border-slate-800">
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-full bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 flex items-center justify-center font-bold text-xs">
                  TG
                </div>
                <div>
                  <div className="text-sm font-semibold text-gray-800 dark:text-slate-200">
                    Привязан аккаунт: <span className="text-sky-500">{data?.telegramUsername || 'Telegram User'}</span>
                  </div>
                  <div className="text-xs text-gray-400 dark:text-slate-500">
                    Сообщения отправляются через официального бота @{data?.botInfo.botUsername || 'BotikAlertsBot'}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleSendTest('telegram')}
                  disabled={testingChannel === 'telegram'}
                  className="px-3 py-1.5 rounded-xl text-xs font-semibold bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 hover:bg-sky-100 dark:hover:bg-sky-900/60 transition-colors flex items-center gap-1.5"
                >
                  {testingChannel === 'telegram' ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                  <span>Тестовое сообщение</span>
                </button>

                <button
                  type="button"
                  onClick={handleUnbindTelegram}
                  className="px-3 py-1.5 rounded-xl text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors flex items-center gap-1"
                  title="Отвязать Telegram"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Отвязать</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-sky-50/60 dark:bg-sky-950/30 border border-sky-100 dark:border-sky-900/40 text-xs text-sky-800 dark:text-sky-200 leading-relaxed">
                <b>Как подключить Telegram:</b> Нажмите кнопку ниже. Откроется Telegram с командой <code className="px-1 py-0.5 rounded bg-sky-100 dark:bg-sky-900/80 font-mono text-sky-900 dark:text-sky-100">/start</code>. Нажмите <b>«Запустить»</b> в боте (или отправьте скопированную команду). Сервер обрабатывает команды через активный Long Polling в реальном времени, а ссылка действует 24 часа.
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={handleGenerateTelegramBind}
                  disabled={isGeneratingBind}
                  className="px-4 py-2.5 rounded-xl text-xs sm:text-sm font-semibold bg-gradient-to-r from-sky-500 to-blue-600 hover:from-sky-600 hover:to-blue-700 text-white shadow-xs transition-all flex items-center gap-2"
                >
                  {isGeneratingBind ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                  <span>Подключить Telegram через бота</span>
                  <ExternalLink className="w-3.5 h-3.5 opacity-80" />
                </button>

                <button
                  type="button"
                  onClick={handleMockBind}
                  disabled={saving}
                  className="px-3 py-2 rounded-xl text-xs font-medium bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300 hover:bg-gray-200 dark:hover:bg-slate-700 transition-colors"
                  title="Тестовая привязка демо-аккаунта"
                >
                  <span>Тестовая привязка (Demo)</span>
                </button>
              </div>

              {bindInfo && (
                <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-sky-200/70 dark:border-sky-900/40 text-xs space-y-3 animate-in fade-in">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-gray-800 dark:text-slate-200">
                      Способ 1: Прямой переход в приложение
                    </span>
                    <a
                      href={bindInfo.tgLink || bindInfo.deepLink}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-3 py-1.5 rounded-lg bg-sky-500 hover:bg-sky-600 text-white font-medium flex items-center gap-1.5 transition-colors"
                    >
                      <span>Открыть бота</span>
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  </div>

                  <div className="pt-2 border-t border-gray-200 dark:border-slate-700">
                    <div className="text-gray-600 dark:text-slate-400 mb-2">
                      Способ 2 (надежный): Если бот не ответил по кнопке, скопируйте команду и отправьте в чат боту:
                    </div>
                    <div className="flex items-center gap-2">
                      <code className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 font-mono text-sky-600 dark:text-sky-400 select-all truncate flex-1">
                        {bindInfo.command}
                      </code>
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText(bindInfo.command);
                          setCopiedCommand(true);
                          setTimeout(() => setCopiedCommand(false), 2500);
                        }}
                        className="px-3 py-1.5 rounded-lg bg-white dark:bg-slate-700 text-gray-700 dark:text-slate-200 border border-gray-200 dark:border-slate-600 hover:bg-gray-100 dark:hover:bg-slate-600 font-medium shrink-0 flex items-center gap-1.5 transition-colors"
                      >
                        {copiedCommand ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                        <span>{copiedCommand ? 'Скопировано!' : 'Скопировать команду'}</span>
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 2. CATEGORY CONFIGURATION MATRIX */}
      <div className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 shadow-xs">
        <div className="pb-4 border-b border-gray-100 dark:border-slate-800">
          <h3 className="font-bold text-base text-gray-900 dark:text-white">Категории и каналы оповещений</h3>
          <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5">
            Выберите, какие события отправлять в Telegram и на Email
          </p>
        </div>

        <div className="overflow-x-auto mt-4">
          <table className="w-full text-left text-xs sm:text-sm">
            <thead>
              <tr className="border-b border-gray-100 dark:border-slate-800 text-gray-400 dark:text-slate-400 text-xs">
                <th className="py-2.5 font-semibold">Категория события</th>
                <th className="py-2.5 font-semibold text-center w-28">Telegram</th>
                <th className="py-2.5 font-semibold text-center w-28">Email</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-slate-800/60">
              
              {/* Row 1: Take Profit */}
              <tr className="hover:bg-gray-50/50 dark:hover:bg-slate-800/30">
                <td className="py-3 pr-4">
                  <div className="flex items-center gap-2.5">
                    <div className="w-7 h-7 rounded-lg bg-emerald-100 dark:bg-emerald-950/80 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
                      <TrendingUp className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="font-semibold text-gray-900 dark:text-white">Тейк-профиты и закрытие циклов</div>
                      <div className="text-[11px] text-gray-400 dark:text-slate-500">Фиксация прибыли при закрытии позиций сетки</div>
                    </div>
                  </div>
                </td>
                <td className="py-3 text-center">
                  <input
                    type="checkbox"
                    className="w-4 h-4 text-cyan-600 rounded-md border-gray-300 dark:border-slate-600 focus:ring-cyan-500 dark:bg-slate-800 cursor-pointer"
                    checked={prefs.telegram.categories.take_profit}
                    onChange={(e) => setPrefs({
                      ...prefs,
                      telegram: {
                        ...prefs.telegram,
                        categories: { ...prefs.telegram.categories, take_profit: e.target.checked }
                      }
                    })}
                  />
                </td>
                <td className="py-3 text-center">
                  <input
                    type="checkbox"
                    className="w-4 h-4 text-cyan-600 rounded-md border-gray-300 dark:border-slate-600 focus:ring-cyan-500 dark:bg-slate-800 cursor-pointer"
                    checked={prefs.email.categories.take_profit}
                    onChange={(e) => setPrefs({
                      ...prefs,
                      email: {
                        ...prefs.email,
                        categories: { ...prefs.email.categories, take_profit: e.target.checked }
                      }
                    })}
                  />
                </td>
              </tr>

              {/* Row 2: Grid Trades */}
              <tr className="hover:bg-gray-50/50 dark:hover:bg-slate-800/30">
                <td className="py-3 pr-4">
                  <div className="flex items-center gap-2.5">
                    <div className="w-7 h-7 rounded-lg bg-blue-100 dark:bg-blue-950/80 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
                      <Layers className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="font-semibold text-gray-900 dark:text-white">Ордера сетки и усреднения</div>
                      <div className="text-[11px] text-gray-400 dark:text-slate-500">Исполнение заявок на покупку/продажу шагов сетки (с антифлуд защитой)</div>
                    </div>
                  </div>
                </td>
                <td className="py-3 text-center">
                  <input
                    type="checkbox"
                    className="w-4 h-4 text-cyan-600 rounded-md border-gray-300 dark:border-slate-600 focus:ring-cyan-500 dark:bg-slate-800 cursor-pointer"
                    checked={prefs.telegram.categories.trades}
                    onChange={(e) => setPrefs({
                      ...prefs,
                      telegram: {
                        ...prefs.telegram,
                        categories: { ...prefs.telegram.categories, trades: e.target.checked }
                      }
                    })}
                  />
                </td>
                <td className="py-3 text-center">
                  <input
                    type="checkbox"
                    className="w-4 h-4 text-cyan-600 rounded-md border-gray-300 dark:border-slate-600 focus:ring-cyan-500 dark:bg-slate-800 cursor-pointer"
                    checked={prefs.email.categories.trades}
                    onChange={(e) => setPrefs({
                      ...prefs,
                      email: {
                        ...prefs.email,
                        categories: { ...prefs.email.categories, trades: e.target.checked }
                      }
                    })}
                  />
                </td>
              </tr>

              {/* Row 3: Risk Alerts */}
              <tr className="hover:bg-gray-50/50 dark:hover:bg-slate-800/30">
                <td className="py-3 pr-4">
                  <div className="flex items-center gap-2.5">
                    <div className="w-7 h-7 rounded-lg bg-amber-100 dark:bg-amber-950/80 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
                      <ShieldAlert className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="font-semibold text-gray-900 dark:text-white">Защитные выходы и просадка</div>
                      <div className="text-[11px] text-gray-400 dark:text-slate-500">Срабатывание защитного выхода против тренда или суточного лимита потерь</div>
                    </div>
                  </div>
                </td>
                <td className="py-3 text-center">
                  <input
                    type="checkbox"
                    className="w-4 h-4 text-cyan-600 rounded-md border-gray-300 dark:border-slate-600 focus:ring-cyan-500 dark:bg-slate-800 cursor-pointer"
                    checked={prefs.telegram.categories.risk_alerts}
                    onChange={(e) => setPrefs({
                      ...prefs,
                      telegram: {
                        ...prefs.telegram,
                        categories: { ...prefs.telegram.categories, risk_alerts: e.target.checked }
                      }
                    })}
                  />
                </td>
                <td className="py-3 text-center">
                  <input
                    type="checkbox"
                    className="w-4 h-4 text-cyan-600 rounded-md border-gray-300 dark:border-slate-600 focus:ring-cyan-500 dark:bg-slate-800 cursor-pointer"
                    checked={prefs.email.categories.risk_alerts}
                    onChange={(e) => setPrefs({
                      ...prefs,
                      email: {
                        ...prefs.email,
                        categories: { ...prefs.email.categories, risk_alerts: e.target.checked }
                      }
                    })}
                  />
                </td>
              </tr>

              {/* Row 4: System Alerts & Supervisor */}
              <tr className="hover:bg-gray-50/50 dark:hover:bg-slate-800/30">
                <td className="py-3 pr-4">
                  <div className="flex items-center gap-2.5">
                    <div className="w-7 h-7 rounded-lg bg-rose-100 dark:bg-rose-950/80 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0">
                      <Server className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="font-semibold text-gray-900 dark:text-white">Сбои процессов и супервизор</div>
                      <div className="text-[11px] text-gray-400 dark:text-slate-500">Аварийное завершение процесса Python, рестарт и восстановление после перезагрузки</div>
                    </div>
                  </div>
                </td>
                <td className="py-3 text-center">
                  <input
                    type="checkbox"
                    className="w-4 h-4 text-cyan-600 rounded-md border-gray-300 dark:border-slate-600 focus:ring-cyan-500 dark:bg-slate-800 cursor-pointer"
                    checked={prefs.telegram.categories.system}
                    onChange={(e) => setPrefs({
                      ...prefs,
                      telegram: {
                        ...prefs.telegram,
                        categories: { ...prefs.telegram.categories, system: e.target.checked }
                      }
                    })}
                  />
                </td>
                <td className="py-3 text-center">
                  <input
                    type="checkbox"
                    className="w-4 h-4 text-cyan-600 rounded-md border-gray-300 dark:border-slate-600 focus:ring-cyan-500 dark:bg-slate-800 cursor-pointer"
                    checked={prefs.email.categories.system}
                    onChange={(e) => setPrefs({
                      ...prefs,
                      email: {
                        ...prefs.email,
                        categories: { ...prefs.email.categories, system: e.target.checked }
                      }
                    })}
                  />
                </td>
              </tr>

              {/* Row 5: Broker & API Tokens */}
              <tr className="hover:bg-gray-50/50 dark:hover:bg-slate-800/30">
                <td className="py-3 pr-4">
                  <div className="flex items-center gap-2.5">
                    <div className="w-7 h-7 rounded-lg bg-indigo-100 dark:bg-indigo-950/80 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
                      <AlertCircle className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="font-semibold text-gray-900 dark:text-white">Токены и связь с биржей MOEX</div>
                      <div className="text-[11px] text-gray-400 dark:text-slate-500">Истечение токена брокера, ошибки авторизации или разрыв биржевого соединения</div>
                    </div>
                  </div>
                </td>
                <td className="py-3 text-center">
                  <input
                    type="checkbox"
                    className="w-4 h-4 text-cyan-600 rounded-md border-gray-300 dark:border-slate-600 focus:ring-cyan-500 dark:bg-slate-800 cursor-pointer"
                    checked={prefs.telegram.categories.broker}
                    onChange={(e) => setPrefs({
                      ...prefs,
                      telegram: {
                        ...prefs.telegram,
                        categories: { ...prefs.telegram.categories, broker: e.target.checked }
                      }
                    })}
                  />
                </td>
                <td className="py-3 text-center">
                  <input
                    type="checkbox"
                    className="w-4 h-4 text-cyan-600 rounded-md border-gray-300 dark:border-slate-600 focus:ring-cyan-500 dark:bg-slate-800 cursor-pointer"
                    checked={prefs.email.categories.broker}
                    onChange={(e) => setPrefs({
                      ...prefs,
                      email: {
                        ...prefs.email,
                        categories: { ...prefs.email.categories, broker: e.target.checked }
                      }
                    })}
                  />
                </td>
              </tr>

              {/* Row 6: Daily Digest */}
              <tr className="hover:bg-gray-50/50 dark:hover:bg-slate-800/30">
                <td className="py-3 pr-4">
                  <div className="flex items-center gap-2.5">
                    <div className="w-7 h-7 rounded-lg bg-purple-100 dark:bg-purple-950/80 text-purple-600 dark:text-purple-400 flex items-center justify-center shrink-0">
                      <Sparkles className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="font-semibold text-gray-900 dark:text-white">Суточный дайджест доходности</div>
                      <div className="text-[11px] text-gray-400 dark:text-slate-500">Итоговая сводка реализованного профита и открытых позиций в конце сессий MOEX (18:50 и 23:50 МСК)</div>
                      <button
                        type="button"
                        onClick={handleTriggerDailyDigest}
                        disabled={isTriggeringDigest}
                        className="mt-1.5 inline-flex items-center gap-1 px-2.5 py-0.5 rounded-lg text-[11px] font-semibold bg-purple-50 dark:bg-purple-950/50 text-purple-700 dark:text-purple-300 hover:bg-purple-100 dark:hover:bg-purple-900/60 border border-purple-200 dark:border-purple-800 transition-colors"
                      >
                        {isTriggeringDigest ? <RefreshCw className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
                        <span>Запросить сводку прямо сейчас</span>
                      </button>
                    </div>
                  </div>
                </td>
                <td className="py-3 text-center">
                  <input
                    type="checkbox"
                    className="w-4 h-4 text-cyan-600 rounded-md border-gray-300 dark:border-slate-600 focus:ring-cyan-500 dark:bg-slate-800 cursor-pointer"
                    checked={prefs.telegram.categories.daily_digest}
                    onChange={(e) => setPrefs({
                      ...prefs,
                      telegram: {
                        ...prefs.telegram,
                        categories: { ...prefs.telegram.categories, daily_digest: e.target.checked }
                      }
                    })}
                  />
                </td>
                <td className="py-3 text-center">
                  <input
                    type="checkbox"
                    className="w-4 h-4 text-cyan-600 rounded-md border-gray-300 dark:border-slate-600 focus:ring-cyan-500 dark:bg-slate-800 cursor-pointer"
                    checked={prefs.email.categories.daily_digest}
                    onChange={(e) => setPrefs({
                      ...prefs,
                      email: {
                        ...prefs.email,
                        categories: { ...prefs.email.categories, daily_digest: e.target.checked }
                      }
                    })}
                  />
                </td>
              </tr>

            </tbody>
          </table>
        </div>
      </div>

      {/* 3. EMAIL & IN-APP SOUND CONTROLS */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
        
        {/* Email Settings Card */}
        <div className="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 shadow-xs">
          <div className="flex items-center justify-between pb-3 border-b border-gray-100 dark:border-slate-800">
            <div className="flex items-center gap-2.5">
              <Mail className="w-4 h-4 text-cyan-500" />
              <span className="font-bold text-sm text-gray-900 dark:text-white">Email-оповещения</span>
            </div>
            <label className="relative inline-flex items-center cursor-pointer">
              <input 
                type="checkbox" 
                className="sr-only peer"
                checked={prefs.email.enabled}
                onChange={(e) => setPrefs({
                  ...prefs,
                  email: { ...prefs.email, enabled: e.target.checked }
                })}
              />
              <div className="w-9 h-5 bg-gray-200 peer-focus:outline-hidden rounded-full peer dark:bg-slate-700 peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-cyan-500"></div>
            </label>
          </div>

          <p className="text-xs text-gray-500 dark:text-slate-400 mt-3 leading-relaxed">
            Отправка писем через настроенный SMTP-шлюз платформы при ключевых изменениях состояния роботов.
          </p>

          <button
            type="button"
            onClick={() => handleSendTest('email')}
            disabled={testingChannel === 'email'}
            className="mt-4 px-3 py-1.5 rounded-xl text-xs font-semibold bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300 hover:bg-gray-200 dark:hover:bg-slate-700 transition-colors flex items-center gap-1.5"
          >
            {testingChannel === 'email' ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Mail className="w-3.5 h-3.5" />}
            <span>Отправить тестовый Email</span>
          </button>
        </div>

        {/* In-App Bell & Sound Card */}
        <div className="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 shadow-xs">
          <div className="flex items-center justify-between pb-3 border-b border-gray-100 dark:border-slate-800">
            <div className="flex items-center gap-2.5">
              <Bell className="w-4 h-4 text-cyan-500" />
              <span className="font-bold text-sm text-gray-900 dark:text-white">Внутрисистемный колокольчик</span>
            </div>
            <label className="relative inline-flex items-center cursor-pointer">
              <input 
                type="checkbox" 
                className="sr-only peer"
                checked={prefs.inApp.soundEnabled}
                onChange={(e) => {
                  setPrefs({
                    ...prefs,
                    inApp: { ...prefs.inApp, soundEnabled: e.target.checked }
                  });
                  try {
                    localStorage.setItem('botik_notif_sound', String(e.target.checked));
                  } catch (_) {}
                }}
              />
              <div className="w-9 h-5 bg-gray-200 peer-focus:outline-hidden rounded-full peer dark:bg-slate-700 peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-cyan-500"></div>
            </label>
          </div>

          <p className="text-xs text-gray-500 dark:text-slate-400 mt-3 leading-relaxed">
            Звуковой сигнал (Web Audio API) при получении важных торговых событий в браузере в реальном времени.
          </p>

          <button
            type="button"
            onClick={() => handleSendTest('in_app')}
            disabled={testingChannel === 'in_app'}
            className="mt-4 px-3 py-1.5 rounded-xl text-xs font-semibold bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300 hover:bg-gray-200 dark:hover:bg-slate-700 transition-colors flex items-center gap-1.5"
          >
            {testingChannel === 'in_app' ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Volume2 className="w-3.5 h-3.5" />}
            <span>Проверить звук алертов</span>
          </button>
        </div>

      </div>

      {/* 4. SAVE BUTTON */}
      <div className="pt-2 flex items-center justify-end">
        <button
          type="button"
          onClick={handleSave}
          disabled={saving}
          className="px-6 py-2.5 rounded-xl text-sm font-bold bg-cyan-600 hover:bg-cyan-700 text-white shadow-md hover:shadow-lg transition-all flex items-center gap-2 cursor-pointer"
        >
          {saving ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
          <span>{saving ? 'Сохранение...' : 'Сохранить настройки уведомлений'}</span>
        </button>
      </div>

    </div>
  );
};
