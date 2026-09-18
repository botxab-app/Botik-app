import React, { useState, useEffect } from 'react';
import { 
  Mail, 
  Send, 
  History, 
  Sparkles, 
  AlertCircle, 
  CheckCircle2, 
  Clock, 
  Users, 
  Bot, 
  Filter, 
  RefreshCw,
  ExternalLink,
  ChevronRight,
  Eye,
  Check
} from 'lucide-react';
import { 
  adminApiService, 
  AdminUserItem, 
  BroadcastCampaignItem, 
  SendBroadcastResponse 
} from '../../services/adminApiService';
import { User } from '../../types/auth';

interface AdminBroadcastProps {
  currentUser: User;
  users: AdminUserItem[];
  onRefreshUsers: () => void;
}

export const AdminBroadcast: React.FC<AdminBroadcastProps> = ({
  currentUser,
  users,
  onRefreshUsers
}) => {
  // Mode: compose new email or view history
  const [subTab, setSubTab] = useState<'compose' | 'history'>('compose');

  // Campaign Compose Form
  const [audience, setAudience] = useState<'all' | 'pro' | 'plus' | 'trader' | 'active_bots' | 'custom'>('all');
  const [selectedEmails, setSelectedEmails] = useState<string[]>([]);
  const [subject, setSubject] = useState<string>('');
  const [messageText, setMessageText] = useState<string>('');
  const [actionUrl, setActionUrl] = useState<string>('https://botik.online');
  const [actionText, setActionText] = useState<string>('Перейти в личный кабинет');
  
  // Sending state
  const [sending, setSending] = useState(false);
  const [sendResult, setSendResult] = useState<SendBroadcastResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // History state
  const [history, setHistory] = useState<BroadcastCampaignItem[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [previewCampaign, setPreviewCampaign] = useState<BroadcastCampaignItem | null>(null);

  // Template Quick presets
  const presets = [
    {
      title: 'Технические работы / Обновление',
      subject: 'Важное обновление платформы BOTIK: технические работы и новые функции',
      message: `Здравствуйте, {name}!

Мы проводим плановое обновление серверов торговой платформы BOTIK. 

Что изменилось в этом обновлении:
• Повышена стабильность WebSocket-подключения к биржевым котировкам MOEX.
• Добавлен улучшенный мониторинг нагрузки и процессорного времени.
• Оптимизированы алгоритмы расстановки сеточных ордеров.

Все запущенные роботы продолжают функционировать в штатном режиме без сбоев. Если у вас возникнут вопросы, наша служба поддержки всегда на связи.`,
      actionUrl: 'https://botik.online',
      actionText: 'Открыть панель управления'
    },
    {
      title: 'Приветствие и инструкция по запуску роботов',
      subject: 'Добро пожаловать в BOTIK! Как запустить первого торгового робота на MOEX',
      message: `Здравствуйте, {name}!

Рады приветствовать вас на платформе BOTIK! 

Чтобы начать торговлю и запустить вашего первого робота:
1. Перейдите в раздел «Настройки» и привяжите ваш Refresh Token от БКС Мир Инвестиций.
2. Выберите подходящую стратегию (например, базовый пресет на SBER или GAZP).
3. Проверьте параметры шага сетки (C) и целевого профита (P) и нажмите «Запустить робота».

Робот начнет автоматически анализировать стакан и сопровождать сетку сделок на бирже!`,
      actionUrl: 'https://botik.online',
      actionText: 'Запустить робота прямо сейчас'
    },
    {
      title: 'Активация PRO-тарифа',
      subject: 'Специальное предложение: доступ ко всем функциям PRO-тарифа BOTIK',
      message: `Здравствуйте, {name}!

Хотите масштабировать вашу алготорговлю на Московской бирже?

С тарифом PRO вам станут доступны:
• Одновременный запуск до 10 торговых роботов на любых тикерах TQBR.
• Приоритетные слоты серверного выполнения с пониженной задержкой.
• Расширенная экстренная телеметрия и уведомления о сделках.

Ознакомьтесь с условиями и активируйте PRO в один клик.`,
      actionUrl: 'https://botik.online',
      actionText: 'Узнать больше о тарифе PRO'
    }
  ];

  const loadHistory = async () => {
    setLoadingHistory(true);
    try {
      const data = await adminApiService.getBroadcastHistory(currentUser.id);
      setHistory(data);
    } catch (err: any) {
      console.error('[AdminBroadcast] Failed to load history:', err);
    } finally {
      setLoadingHistory(false);
    }
  };

  useEffect(() => {
    if (subTab === 'history') {
      loadHistory();
    }
  }, [subTab]);

  // Calculate recipients count dynamically
  const getEstimatedRecipientsCount = () => {
    switch (audience) {
      case 'pro':
        return users.filter(u => u.role === 'pro').length;
      case 'plus':
        return users.filter(u => u.role === 'plus').length;
      case 'trader':
        return users.filter(u => u.role === 'trader').length;
      case 'active_bots':
        return users.filter(u => u.botsCount > 0).length;
      case 'custom':
        return selectedEmails.length;
      case 'all':
      default:
        return users.length;
    }
  };

  const handleApplyPreset = (preset: typeof presets[0]) => {
    setSubject(preset.subject);
    setMessageText(preset.message);
    setActionUrl(preset.actionUrl);
    setActionText(preset.actionText);
    setSuccess(`Шаблон «${preset.title}» применен`);
    setTimeout(() => setSuccess(null), 3000);
  };

  const handleToggleSelectEmail = (email: string) => {
    setSelectedEmails(prev => 
      prev.includes(email) ? prev.filter(e => e !== email) : [...prev, email]
    );
  };

  const handleSendTestToMe = async () => {
    if (!currentUser.email) {
      setError('У текущего администратора не указан email');
      return;
    }
    if (!subject.trim() || !messageText.trim()) {
      setError('Заполните тему и текст письма перед тестовой отправкой');
      return;
    }

    setError(null);
    setSending(true);
    try {
      const resp = await adminApiService.sendBroadcast(currentUser.id, {
        audience: 'custom',
        subject,
        messageText,
        actionUrl: actionUrl.trim() || undefined,
        actionText: actionText.trim() || undefined,
        testRecipient: currentUser.email
      });
      setSendResult(resp);
      setSuccess(`Тестовое письмо успешно отправлено на ваш email: ${currentUser.email}`);
    } catch (err: any) {
      setError(err.message || 'Ошибка тестовой отправки');
    } finally {
      setSending(false);
    }
  };

  const handleSendBroadcast = async () => {
    if (!subject.trim()) {
      setError('Укажите тему рассылки');
      return;
    }
    if (!messageText.trim()) {
      setError('Укажите текст письма');
      return;
    }

    const count = getEstimatedRecipientsCount();
    if (count === 0) {
      setError('Для выбранной аудитории не найдено ни одного получателя');
      return;
    }

    const confirmed = window.confirm(
      `Вы уверены, что хотите отправить email-рассылку для ${count} пользователей?\nТема: "${subject}"`
    );
    if (!confirmed) return;

    setError(null);
    setSending(true);
    try {
      const resp = await adminApiService.sendBroadcast(currentUser.id, {
        audience,
        customEmails: audience === 'custom' ? selectedEmails : undefined,
        subject,
        messageText,
        actionUrl: actionUrl.trim() || undefined,
        actionText: actionText.trim() || undefined,
      });

      setSendResult(resp);
      setSuccess(`Рассылка завершена! Успешно доставлено: ${resp.sentCount} из ${resp.recipientsCount}`);
    } catch (err: any) {
      setError(err.message || 'Ошибка выполнения рассылки');
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Top Controls & Sub-tabs */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-white dark:bg-slate-900 p-4 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs">
        <div className="flex items-center gap-3">
          <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/60 text-rose-600 dark:text-rose-400 border border-rose-200 dark:border-transparent">
            <Mail className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-bold text-gray-900 dark:text-white flex items-center gap-2">
              Email-рассылка пользователям
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300 font-mono">
                SMTP Active
              </span>
            </h2>
            <p className="text-xs text-gray-500 dark:text-slate-400">
              Массовые и целевые уведомления трейдерам платформы BOTIK с поддержкой шаблонов
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 bg-gray-100 dark:bg-slate-800 p-1 rounded-xl">
          <button
            onClick={() => setSubTab('compose')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
              subTab === 'compose'
                ? 'bg-white dark:bg-slate-700/80 text-gray-900 dark:text-white shadow-2xs'
                : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
            }`}
          >
            <Send className="w-3.5 h-3.5 text-rose-500" />
            Создать рассылку
          </button>
          <button
            onClick={() => setSubTab('history')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
              subTab === 'history'
                ? 'bg-white dark:bg-slate-700/80 text-gray-900 dark:text-white shadow-2xs'
                : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
            }`}
          >
            <History className="w-3.5 h-3.5 text-indigo-500" />
            История кампаний
          </button>
        </div>
      </div>

      {/* Notifications */}
      {error && (
        <div className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300 text-xs flex items-center justify-between">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
            <span>{error}</span>
          </div>
          <button onClick={() => setError(null)} className="text-rose-600 hover:underline">Закрыть</button>
        </div>
      )}

      {success && (
        <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-900 text-emerald-700 dark:text-emerald-300 text-xs flex items-center justify-between">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
            <span>{success}</span>
          </div>
          <button onClick={() => setSuccess(null)} className="text-emerald-600 hover:underline">Закрыть</button>
        </div>
      )}

      {/* SUBTAB 1: COMPOSE */}
      {subTab === 'compose' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          
          {/* Main Form (2 cols) */}
          <div className="lg:col-span-2 space-y-6">
            
            {/* Quick Templates */}
            <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-gray-700 dark:text-slate-300 flex items-center gap-1.5">
                  <Sparkles className="w-4 h-4 text-amber-500" />
                  Готовые шаблоны сообщений
                </span>
                <span className="text-[11px] text-gray-400">Нажмите, чтобы вставить текст</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {presets.map((p, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => handleApplyPreset(p)}
                    className="p-3 text-left rounded-xl bg-gray-50 dark:bg-slate-800/70 hover:bg-rose-50/50 dark:hover:bg-rose-950/30 border border-gray-200/80 dark:border-transparent hover:border-rose-300 dark:hover:border-rose-800 transition-all text-xs cursor-pointer group"
                  >
                    <div className="font-semibold text-gray-800 dark:text-slate-200 group-hover:text-rose-600 dark:group-hover:text-rose-400 line-clamp-1">
                      {p.title}
                    </div>
                    <div className="text-[11px] text-gray-400 mt-1 line-clamp-2">
                      {p.subject}
                    </div>
                  </button>
                ))}
              </div>
            </div>

            {/* Audience Selector */}
            <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs space-y-4">
              <div className="flex items-center justify-between">
                <label className="text-xs font-bold text-gray-800 dark:text-slate-200 flex items-center gap-1.5">
                  <Users className="w-4 h-4 text-rose-500" />
                  Целевая аудитория получателей:
                </label>
                <span className="text-xs font-mono font-bold px-2.5 py-0.5 rounded-full bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-transparent">
                  {getEstimatedRecipientsCount()} адресатов
                </span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
                <button
                  type="button"
                  onClick={() => setAudience('all')}
                  className={`p-2.5 rounded-xl text-xs font-medium border text-center transition-all cursor-pointer ${
                    audience === 'all'
                      ? 'bg-rose-50 dark:bg-rose-950/60 border-rose-500 text-rose-700 dark:text-rose-300 font-bold'
                      : 'bg-gray-50 dark:bg-slate-800/70 border-gray-200 dark:border-transparent text-gray-600 dark:text-slate-400 hover:border-gray-300'
                  }`}
                >
                  Все пользователи
                  <div className="text-[10px] text-gray-400 font-mono mt-0.5">{users.length} чел.</div>
                </button>

                <button
                  type="button"
                  onClick={() => setAudience('pro')}
                  className={`p-2.5 rounded-xl text-xs font-medium border text-center transition-all cursor-pointer ${
                    audience === 'pro'
                      ? 'bg-rose-50 dark:bg-rose-950/60 border-rose-500 text-rose-700 dark:text-rose-300 font-bold'
                      : 'bg-gray-50 dark:bg-slate-800/70 border-gray-200 dark:border-transparent text-gray-600 dark:text-slate-400 hover:border-gray-300'
                  }`}
                >
                  Тариф PRO
                  <div className="text-[10px] text-gray-400 font-mono mt-0.5">
                    {users.filter(u => u.role === 'pro').length} чел.
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setAudience('plus')}
                  className={`p-2.5 rounded-xl text-xs font-medium border text-center transition-all cursor-pointer ${
                    audience === 'plus'
                      ? 'bg-rose-50 dark:bg-rose-950/60 border-rose-500 text-rose-700 dark:text-rose-300 font-bold'
                      : 'bg-gray-50 dark:bg-slate-800/70 border-gray-200 dark:border-transparent text-gray-600 dark:text-slate-400 hover:border-gray-300'
                  }`}
                >
                  Тариф Plus
                  <div className="text-[10px] text-gray-400 font-mono mt-0.5">
                    {users.filter(u => u.role === 'plus').length} чел.
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setAudience('trader')}
                  className={`p-2.5 rounded-xl text-xs font-medium border text-center transition-all cursor-pointer ${
                    audience === 'trader'
                      ? 'bg-rose-50 dark:bg-rose-950/60 border-rose-500 text-rose-700 dark:text-rose-300 font-bold'
                      : 'bg-gray-50 dark:bg-slate-800/70 border-gray-200 dark:border-transparent text-gray-600 dark:text-slate-400 hover:border-gray-300'
                  }`}
                >
                  Трейдеры
                  <div className="text-[10px] text-gray-400 font-mono mt-0.5">
                    {users.filter(u => u.role === 'trader').length} чел.
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setAudience('active_bots')}
                  className={`p-2.5 rounded-xl text-xs font-medium border text-center transition-all cursor-pointer ${
                    audience === 'active_bots'
                      ? 'bg-rose-50 dark:bg-rose-950/60 border-rose-500 text-rose-700 dark:text-rose-300 font-bold'
                      : 'bg-gray-50 dark:bg-slate-800/70 border-gray-200 dark:border-transparent text-gray-600 dark:text-slate-400 hover:border-gray-300'
                  }`}
                >
                  С роботами
                  <div className="text-[10px] text-gray-400 font-mono mt-0.5">
                    {users.filter(u => u.botsCount > 0).length} чел.
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setAudience('custom')}
                  className={`p-2.5 rounded-xl text-xs font-medium border text-center transition-all cursor-pointer ${
                    audience === 'custom'
                      ? 'bg-rose-50 dark:bg-rose-950/60 border-rose-500 text-rose-700 dark:text-rose-300 font-bold'
                      : 'bg-gray-50 dark:bg-slate-800/70 border-gray-200 dark:border-transparent text-gray-600 dark:text-slate-400 hover:border-gray-300'
                  }`}
                >
                  Выборочно
                  <div className="text-[10px] text-gray-400 font-mono mt-0.5">
                    {selectedEmails.length} выбр.
                  </div>
                </button>
              </div>

              {/* If custom selected, show quick user checklist */}
              {audience === 'custom' && (
                <div className="p-3 bg-gray-50 dark:bg-slate-800/60 rounded-xl border border-gray-200 dark:border-transparent max-h-44 overflow-y-auto space-y-1.5">
                  <div className="text-[11px] text-gray-500 mb-2 flex justify-between">
                    <span>Выберите конкретных пользователей для рассылки:</span>
                    <button
                      type="button"
                      onClick={() => setSelectedEmails(users.map(u => u.email))}
                      className="text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                    >
                      Выбрать всех
                    </button>
                  </div>
                  {users.map(u => (
                    <label
                      key={u.id}
                      className="flex items-center justify-between p-2 rounded-lg bg-white dark:bg-slate-900 border border-gray-200/80 dark:border-transparent hover:bg-gray-50 dark:hover:bg-slate-800 cursor-pointer text-xs"
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={selectedEmails.includes(u.email)}
                          onChange={() => handleToggleSelectEmail(u.email)}
                          className="rounded text-rose-600 focus:ring-rose-500"
                        />
                        <span className="font-medium text-gray-900 dark:text-white">{u.name}</span>
                        <span className="text-gray-400 font-mono">({u.email})</span>
                      </div>
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 uppercase">
                        {u.role}
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </div>

            {/* Email Message Content Fields */}
            <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs space-y-4">
              <div>
                <label className="block text-xs font-bold text-gray-800 dark:text-slate-200 mb-1.5">
                  Тема письма (Subject):
                </label>
                <input
                  type="text"
                  placeholder="Например: Обновление торговой платформы BOTIK"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  className="w-full px-3.5 py-2.5 text-sm rounded-xl bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-transparent text-gray-900 dark:text-white focus:outline-none focus:border-rose-500 transition-colors"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="text-xs font-bold text-gray-800 dark:text-slate-200">
                    Текст сообщения:
                  </label>
                  <div className="flex items-center gap-2 text-[11px] text-gray-400">
                    <span>Поддерживаемые переменные:</span>
                    <button
                      type="button"
                      onClick={() => setMessageText(prev => prev + ' {name}')}
                      className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-slate-800 text-indigo-600 dark:text-indigo-400 font-mono hover:bg-gray-200"
                    >
                      {'{name}'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setMessageText(prev => prev + ' {email}')}
                      className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-slate-800 text-indigo-600 dark:text-indigo-400 font-mono hover:bg-gray-200"
                    >
                      {'{email}'}
                    </button>
                  </div>
                </div>
                <textarea
                  rows={8}
                  placeholder="Введите текст сообщения. Двойной перенос строки автоматически разделит абзацы в письме..."
                  value={messageText}
                  onChange={(e) => setMessageText(e.target.value)}
                  className="w-full px-3.5 py-2.5 text-sm rounded-xl bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-transparent text-gray-900 dark:text-white focus:outline-none focus:border-rose-500 transition-colors font-sans leading-relaxed"
                />
              </div>

              {/* Optional Call to Action Button */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-gray-100 dark:border-transparent">
                <div>
                  <label className="block text-[11px] font-semibold text-gray-600 dark:text-slate-400 mb-1">
                    Текст кнопки перехода (опционально):
                  </label>
                  <input
                    type="text"
                    value={actionText}
                    onChange={(e) => setActionText(e.target.value)}
                    placeholder="Перейти в личный кабинет"
                    className="w-full px-3 py-2 text-xs rounded-xl bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-transparent text-gray-900 dark:text-white focus:outline-none focus:border-rose-500"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-gray-600 dark:text-slate-400 mb-1">
                    Ссылка кнопки перехода (URL):
                  </label>
                  <input
                    type="text"
                    value={actionUrl}
                    onChange={(e) => setActionUrl(e.target.value)}
                    placeholder="https://botik.online"
                    className="w-full px-3 py-2 text-xs rounded-xl bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-transparent text-gray-900 dark:text-white focus:outline-none focus:border-rose-500"
                  />
                </div>
              </div>

              {/* Action Buttons */}
              <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-4 border-t border-gray-100 dark:border-transparent">
                <button
                  type="button"
                  onClick={handleSendTestToMe}
                  disabled={sending || !subject || !messageText}
                  className="w-full sm:w-auto px-4 py-2.5 rounded-xl border border-gray-200 dark:border-transparent hover:bg-gray-100 dark:hover:bg-slate-800 text-gray-700 dark:text-slate-300 text-xs font-semibold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 transition-colors"
                >
                  <Eye className="w-4 h-4 text-indigo-500" />
                  Отправить тест на мой email ({currentUser.email})
                </button>

                <button
                  type="button"
                  onClick={handleSendBroadcast}
                  disabled={sending || !subject || !messageText || getEstimatedRecipientsCount() === 0}
                  className="w-full sm:w-auto px-6 py-2.5 rounded-xl bg-gradient-to-r from-rose-600 to-rose-700 hover:from-rose-500 hover:to-rose-600 text-white text-xs font-bold flex items-center justify-center gap-2 shadow-sm cursor-pointer disabled:opacity-50 transition-all"
                >
                  {sending ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      Идет пакетная отправка...
                    </>
                  ) : (
                    <>
                      <Send className="w-4 h-4" />
                      Запустить рассылку ({getEstimatedRecipientsCount()} пользователей)
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* Live Result Report */}
            {sendResult && (
              <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-emerald-200 dark:border-transparent shadow-xs space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-emerald-600 font-bold text-xs">
                    <CheckCircle2 className="w-4 h-4" />
                    Результаты отправки рассылки:
                  </div>
                  <span className="text-[11px] font-mono text-gray-400">ID: {sendResult.campaign.id}</span>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div className="p-3 bg-gray-50 dark:bg-slate-800/80 rounded-xl text-center">
                    <div className="text-[11px] text-gray-400">Всего получателей</div>
                    <div className="text-xl font-bold font-mono text-gray-900 dark:text-white mt-0.5">
                      {sendResult.recipientsCount}
                    </div>
                  </div>
                  <div className="p-3 bg-emerald-50 dark:bg-emerald-950/40 rounded-xl text-center">
                    <div className="text-[11px] text-emerald-600">Успешно доставлено</div>
                    <div className="text-xl font-bold font-mono text-emerald-600 mt-0.5">
                      {sendResult.sentCount}
                    </div>
                  </div>
                  <div className="p-3 bg-rose-50 dark:bg-rose-950/40 rounded-xl text-center">
                    <div className="text-[11px] text-rose-600">Ошибок доставки</div>
                    <div className="text-xl font-bold font-mono text-rose-600 mt-0.5">
                      {sendResult.failedCount}
                    </div>
                  </div>
                </div>

                {sendResult.results.length > 0 && (
                  <div className="max-h-36 overflow-y-auto space-y-1 text-[11px] font-mono p-2 bg-gray-50 dark:bg-slate-800/60 rounded-xl border border-gray-100 dark:border-transparent">
                    {sendResult.results.map((r, i) => (
                      <div key={i} className="flex items-center justify-between py-1 border-b border-gray-100 dark:border-transparent last:border-0">
                        <span className="text-gray-700 dark:text-slate-300">{r.email}</span>
                        {r.success ? (
                          <span className="text-emerald-600 flex items-center gap-1 font-semibold">
                            <Check className="w-3 h-3" />
                            {r.simulated ? 'OK (резервный режим)' : 'Доставлено'}
                          </span>
                        ) : (
                          <span className="text-rose-500 font-semibold">{r.error || 'Ошибка'}</span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Right Column: Live Email Preview (1 col) */}
          <div className="space-y-4">
            <div className="bg-white dark:bg-slate-900 p-4 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs">
              <div className="flex items-center justify-between pb-3 border-b border-gray-100 dark:border-transparent mb-3">
                <span className="text-xs font-bold text-gray-800 dark:text-slate-200 flex items-center gap-1.5">
                  <Eye className="w-4 h-4 text-rose-500" />
                  Предпросмотр письма в почтовике:
                </span>
                <span className="text-[10px] px-2 py-0.5 rounded bg-gray-100 dark:bg-slate-800 text-gray-500 font-mono">
                  HTML-шаблон
                </span>
              </div>

              {/* Email Client Mockup */}
              <div className="bg-[#0b1329] text-white rounded-xl p-4 text-xs font-sans shadow-inner border border-transparent space-y-3">
                <div className="border-b border-slate-800/80 pb-2 text-[11px] text-slate-400 space-y-1">
                  <div>
                    <span className="text-slate-500">От:</span> BOTIK Platform &lt;noreply@botik.online&gt;
                  </div>
                  <div>
                    <span className="text-slate-500">Кому:</span> Иван Трейдер &lt;trader@example.com&gt;
                  </div>
                  <div className="text-slate-200 font-semibold">
                    <span className="text-slate-500">Тема:</span> {subject || 'Тема не указана'}
                  </div>
                </div>

                <div className="bg-[#111e3b] rounded-lg p-4 border border-[#1e3a6a] space-y-3">
                  <div className="text-center pb-2 border-b border-[#1e3a6a]/60">
                    <div className="text-base font-black tracking-wider text-sky-400">BOTIK</div>
                    <div className="text-[10px] text-slate-400">Интеллектуальная торговая платформа и торговые роботы БКС</div>
                  </div>

                  <div className="text-slate-100 font-semibold text-xs">
                    Здравствуйте, Иван Трейдер!
                  </div>

                  <div className="text-slate-300 text-[11px] leading-relaxed whitespace-pre-wrap">
                    {messageText.replace(/{name}/g, 'Иван Трейдер').replace(/{email}/g, 'trader@example.com') || 'Текст сообщения появится здесь...'}
                  </div>

                  {actionUrl && (
                    <div className="text-center pt-2">
                      <span className="inline-block bg-sky-600 text-white font-bold px-4 py-2 rounded-lg text-[11px] shadow-sm">
                        {actionText || 'Перейти в личный кабинет'}
                      </span>
                    </div>
                  )}

                  <div className="pt-3 border-t border-[#1e293b] text-[10px] text-slate-500 text-center">
                    Вы получили это письмо, поскольку зарегистрированы на платформе BOTIK.<br/>
                    Служба поддержки: info@ralys.ru
                  </div>
                </div>
              </div>
            </div>

            {/* SMTP Settings Reminder Box */}
            <div className="bg-gray-50 dark:bg-slate-900 p-4 rounded-2xl border border-gray-200 dark:border-transparent text-xs space-y-2">
              <div className="font-bold text-gray-800 dark:text-slate-200 flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-indigo-500" />
                Параметры доставки SMTP
              </div>
              <p className="text-[11px] text-gray-500 dark:text-slate-400 leading-relaxed">
                Отправка производится через активный почтовый шлюз Node.js / Exim. При отправке больших списков применяется задержка 150 мс между письмами для защиты от лимитов почтовых провайдеров.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* SUBTAB 2: HISTORY */}
      {subTab === 'history' && (
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs overflow-hidden">
          <div className="p-4 border-b border-gray-200 dark:border-transparent flex items-center justify-between">
            <div className="flex items-center gap-2">
              <History className="w-4 h-4 text-indigo-500" />
              <h3 className="text-sm font-bold text-gray-900 dark:text-white">
                Архив отправленных email-рассылок
              </h3>
            </div>
            <button
              onClick={loadHistory}
              disabled={loadingHistory}
              className="p-1.5 rounded-lg text-gray-500 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-800 cursor-pointer text-xs flex items-center gap-1"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingHistory ? 'animate-spin' : ''}`} />
              Обновить
            </button>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-gray-50 dark:bg-slate-800/60 text-gray-500 border-b border-gray-200 dark:border-transparent font-semibold">
                <tr>
                  <th className="py-3 px-4">Дата / Время</th>
                  <th className="py-3 px-4">Тема рассылки</th>
                  <th className="py-3 px-4">Аудитория</th>
                  <th className="py-3 px-4">Получатели</th>
                  <th className="py-3 px-4">Статус</th>
                  <th className="py-3 px-4 text-right">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-slate-800/40">
                {history.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-8 text-center text-gray-400">
                      История рассылок пуста. Создайте первую email-рассылку во вкладке выше.
                    </td>
                  </tr>
                ) : (
                  history.map((c) => (
                    <tr key={c.id} className="hover:bg-gray-50 dark:hover:bg-slate-800/40">
                      <td className="py-3 px-4 whitespace-nowrap text-gray-500 font-mono text-[11px]">
                        {new Date(c.createdAt).toLocaleString('ru-RU')}
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-semibold text-gray-900 dark:text-white line-clamp-1">
                          {c.subject}
                        </div>
                        {c.isTest && (
                          <span className="inline-block mt-0.5 text-[10px] px-1.5 py-0.2 rounded bg-amber-50 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400 font-semibold">
                            Тестовая отправка на {c.testRecipient}
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        <span className="px-2 py-0.5 rounded-full bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300 font-mono text-[10px]">
                          {c.audience}
                        </span>
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap font-mono">
                        <span className="text-emerald-600 font-bold">{c.sentCount}</span> / {c.totalRecipients}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        {c.failedCount === 0 ? (
                          <span className="inline-flex items-center gap-1 text-emerald-600 font-medium text-[11px]">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            {c.simulated ? 'Доставлено (резерв)' : 'Успешно'}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-rose-500 font-medium text-[11px]">
                            <AlertCircle className="w-3.5 h-3.5" />
                            Ошибок: {c.failedCount}
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <button
                          onClick={() => setPreviewCampaign(c)}
                          className="px-2.5 py-1 rounded-lg text-xs bg-gray-100 dark:bg-slate-800 hover:bg-gray-200 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-300 cursor-pointer font-medium inline-flex items-center gap-1"
                        >
                          <Eye className="w-3 h-3" />
                          Просмотр
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Campaign Details Modal */}
      {previewCampaign && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 w-full max-w-lg rounded-2xl border border-gray-200 dark:border-transparent shadow-2xl p-6 space-y-4 max-h-[85vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-gray-100 dark:border-transparent pb-3">
              <div>
                <h3 className="text-sm font-bold text-gray-900 dark:text-white">
                  Детали рассылки
                </h3>
                <div className="text-[11px] text-gray-400 font-mono">
                  {new Date(previewCampaign.createdAt).toLocaleString('ru-RU')}
                </div>
              </div>
              <button
                onClick={() => setPreviewCampaign(null)}
                className="text-gray-400 hover:text-gray-700 dark:hover:text-white cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <div className="text-gray-500 text-[11px]">Тема:</div>
                <div className="font-bold text-gray-900 dark:text-white">{previewCampaign.subject}</div>
              </div>

              <div>
                <div className="text-gray-500 text-[11px]">Аудитория и охват:</div>
                <div className="font-mono text-gray-800 dark:text-slate-200">
                  {previewCampaign.audience} • Доставлено: {previewCampaign.sentCount} из {previewCampaign.totalRecipients}
                </div>
              </div>

              <div>
                <div className="text-gray-500 text-[11px] mb-1">Текст письма:</div>
                <div className="p-3 rounded-xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200 dark:border-transparent text-gray-800 dark:text-slate-200 whitespace-pre-wrap text-[11px] leading-relaxed">
                  {previewCampaign.messageText}
                </div>
              </div>

              {previewCampaign.actionUrl && (
                <div>
                  <div className="text-gray-500 text-[11px]">Кнопка ссылки:</div>
                  <a
                    href={previewCampaign.actionUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="text-sky-600 dark:text-sky-400 hover:underline flex items-center gap-1 font-mono text-[11px]"
                  >
                    {previewCampaign.actionUrl}
                    <ExternalLink className="w-3 h-3" />
                  </a>
                </div>
              )}
            </div>

            <div className="pt-3 border-t border-gray-100 dark:border-transparent flex justify-end">
              <button
                onClick={() => setPreviewCampaign(null)}
                className="px-4 py-2 rounded-xl bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300 text-xs font-semibold hover:bg-gray-200 dark:hover:bg-slate-700 cursor-pointer"
              >
                Закрыть
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
