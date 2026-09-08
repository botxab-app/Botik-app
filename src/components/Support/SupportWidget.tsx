import React, { useState, useEffect } from 'react';
import { 
  HelpCircle, 
  X, 
  Send, 
  CheckCircle2, 
  AlertCircle, 
  Loader2, 
  MessageSquare, 
  Info, 
  Cpu, 
  Mail, 
  User as UserIcon,
  ShieldCheck
} from 'lucide-react';
import { User } from '../../types/auth';
import { botApiService, ServerSystemInfo } from '../../services/botApiService';

interface SupportWidgetProps {
  currentUser: User | null;
  serverInfo?: ServerSystemInfo | null;
  activeBotsCount?: number;
}

const CATEGORIES = [
  'Вопрос по настройке робота',
  'Ошибка / Баг в работе платформы',
  'Помощь с подключением БКС Trade API',
  'Предложение по улучшению / Функция',
  'Вопрос по расчету прибыли (P&L)',
  'Другое'
];

export const SupportWidget: React.FC<SupportWidgetProps> = ({
  currentUser,
  serverInfo,
  activeBotsCount = 0
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [category, setCategory] = useState(CATEGORIES[0]);
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [includeDiagnostics, setIncludeDiagnostics] = useState(true);

  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState<{
    type: 'idle' | 'success' | 'error';
    message: string;
  }>({ type: 'idle', message: '' });

  // Sync with current user profile
  useEffect(() => {
    if (currentUser) {
      if (currentUser.email) setEmail(currentUser.email);
      if (currentUser.name) setName(currentUser.name);
    }
  }, [currentUser]);

  // Handle ESC key to close modal
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isOpen) {
        setIsOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !email.includes('@')) {
      setStatus({ type: 'error', message: 'Пожалуйста, укажите корректный email адрес' });
      return;
    }
    if (!message.trim() || message.trim().length < 5) {
      setStatus({ type: 'error', message: 'Пожалуйста, опишите ваш вопрос (минимум 5 символов)' });
      return;
    }

    setLoading(true);
    setStatus({ type: 'idle', message: '' });

    // Build safe client diagnostics (NO secrets/tokens)
    let diagnosticsPayload: any = undefined;
    if (includeDiagnostics) {
      diagnosticsPayload = {
        app: 'BOTIK Trading Platform',
        timestamp: new Date().toISOString(),
        userAgent: navigator.userAgent,
        screenSize: `${window.innerWidth}x${window.innerHeight}`,
        activeBotsCount,
        serverPlatform: serverInfo?.platform || 'linux',
        serverNodeVersion: serverInfo?.nodeVersion || 'v20',
        bcsConnected: currentUser?.bcsConnected ?? false,
        userRole: currentUser?.role || 'trader',
      };
    }

    const result = await botApiService.sendFeedback({
      email: email.trim(),
      name: name.trim() || undefined,
      category,
      subject: subject.trim() || undefined,
      message: message.trim(),
      systemDiagnostics: diagnosticsPayload
    });

    setLoading(false);

    if (result.success) {
      setStatus({
        type: 'success',
        message: result.message || 'Ваше обращение успешно отправлено на info@ralys.ru!'
      });
      // Clear message after success
      setMessage('');
      setSubject('');
    } else {
      setStatus({
        type: 'error',
        message: result.message || 'Не удалось отправить сообщение. Попробуйте снова или напишите на info@ralys.ru'
      });
    }
  };

  const handleOpen = () => {
    setStatus({ type: 'idle', message: '' });
    setIsOpen(true);
  };

  return (
    <>
      {/* FLOATING ACTION BUTTON "ПОМОЩЬ" */}
      <button
        id="btn-floating-support"
        onClick={handleOpen}
        aria-label="Служба поддержки и помощь"
        className="fixed bottom-6 right-6 z-40 flex items-center gap-2.5 px-4 py-3 bg-gradient-to-r from-cyan-600 via-sky-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white rounded-full shadow-lg shadow-cyan-900/30 hover:shadow-cyan-500/40 transition-all duration-300 transform hover:-translate-y-0.5 active:translate-y-0 focus:outline-none focus:ring-2 focus:ring-cyan-400 focus:ring-offset-2 dark:focus:ring-offset-slate-900 group"
      >
        <div className="relative">
          <HelpCircle className="w-5 h-5 transition-transform duration-300 group-hover:rotate-12" />
          <span className="absolute -top-1 -right-1 flex h-2 w-2">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-cyan-300 opacity-75"></span>
            <span className="relative inline-flex rounded-full h-2 w-2 bg-white"></span>
          </span>
        </div>
        <span className="font-semibold text-sm tracking-wide">Помощь</span>
      </button>

      {/* SUPPORT MODAL OVERLAY */}
      {isOpen && (
        <div 
          id="modal-support-backdrop"
          className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto animate-fadeIn"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsOpen(false);
          }}
        >
          <div 
            id="modal-support-container"
            className="bg-white dark:bg-[#111827] border border-gray-200 dark:border-transparent w-full max-w-lg rounded-2xl shadow-2xl overflow-hidden flex flex-col my-auto transition-all animate-scaleUp"
          >
            {/* MODAL HEADER */}
            <div className="px-6 py-5 bg-gradient-to-r from-slate-900 via-slate-800 to-cyan-950 text-white flex items-center justify-between border-b border-cyan-900/40">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-cyan-500/20 border border-cyan-400/30 flex items-center justify-center text-cyan-400 shadow-inner">
                  <MessageSquare className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white flex items-center gap-2">
                    Служба поддержки BOTIK
                  </h3>
                  <p className="text-xs text-cyan-200/80">
                    Обращение отправляется на <span className="font-mono text-cyan-300 font-semibold">info@ralys.ru</span>
                  </p>
                </div>
              </div>
              <button
                id="btn-close-support-modal"
                onClick={() => setIsOpen(false)}
                className="text-slate-400 hover:text-white p-1.5 rounded-lg hover:bg-white/10 transition-colors"
                title="Закрыть"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* MODAL CONTENT */}
            <div className="p-6 overflow-y-auto max-h-[80vh]">
              {status.type === 'success' ? (
                <div className="py-6 text-center space-y-4">
                  <div className="w-16 h-16 bg-emerald-500/15 text-emerald-500 dark:text-emerald-400 rounded-full flex items-center justify-center mx-auto border border-emerald-500/30">
                    <CheckCircle2 className="w-10 h-10" />
                  </div>
                  <div>
                    <h4 className="text-lg font-bold text-gray-900 dark:text-white">
                      Сообщение отправлено!
                    </h4>
                    <p className="text-sm text-gray-600 dark:text-slate-300 mt-2 max-w-sm mx-auto">
                      {status.message}
                    </p>
                    <p className="text-xs text-gray-500 dark:text-slate-400 mt-3">
                      Ответ поступит на ваш email: <strong className="text-gray-700 dark:text-slate-200">{email}</strong>
                    </p>
                  </div>
                  <div className="pt-4">
                    <button
                      id="btn-support-success-close"
                      onClick={() => setIsOpen(false)}
                      className="px-6 py-2.5 bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-800 dark:text-white font-medium rounded-xl text-sm transition-colors"
                    >
                      Закрыть окно
                    </button>
                  </div>
                </div>
              ) : (
                <form onSubmit={handleSubmit} className="space-y-4">
                  {status.type === 'error' && (
                    <div className="p-3.5 bg-rose-500/10 border border-rose-500/20 text-rose-600 dark:text-rose-400 rounded-xl text-xs flex items-start gap-2.5">
                      <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
                      <span>{status.message}</span>
                    </div>
                  )}

                  {/* SENDER NAME & EMAIL */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                    <div>
                      <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300 mb-1">
                        Ваше имя
                      </label>
                      <div className="relative">
                        <UserIcon className="w-4 h-4 absolute left-3 top-2.5 text-gray-400" />
                        <input
                          id="input-support-name"
                          type="text"
                          value={name}
                          onChange={(e) => setName(e.target.value)}
                          placeholder="Александр"
                          className="w-full pl-9 pr-3 py-2 text-sm bg-gray-50 dark:bg-slate-900/60 border border-gray-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-cyan-500 dark:focus:ring-cyan-400 focus:outline-none text-gray-900 dark:text-white placeholder-gray-400 dark:placeholder-slate-500"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300 mb-1">
                        Email для ответа <span className="text-rose-500">*</span>
                      </label>
                      <div className="relative">
                        <Mail className="w-4 h-4 absolute left-3 top-2.5 text-gray-400" />
                        <input
                          id="input-support-email"
                          type="email"
                          required
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                          placeholder="your@email.com"
                          className="w-full pl-9 pr-3 py-2 text-sm bg-gray-50 dark:bg-slate-900/60 border border-gray-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-cyan-500 dark:focus:ring-cyan-400 focus:outline-none text-gray-900 dark:text-white placeholder-gray-400 dark:placeholder-slate-500"
                        />
                      </div>
                    </div>
                  </div>

                  {/* CATEGORY */}
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300 mb-1">
                      Категория обращения
                    </label>
                    <select
                      id="select-support-category"
                      value={category}
                      onChange={(e) => setCategory(e.target.value)}
                      className="w-full px-3 py-2 text-sm bg-gray-50 dark:bg-slate-900/60 border border-gray-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-cyan-500 dark:focus:ring-cyan-400 focus:outline-none text-gray-900 dark:text-white"
                    >
                      {CATEGORIES.map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* SUBJECT */}
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300 mb-1">
                      Тема обращения
                    </label>
                    <input
                      id="input-support-subject"
                      type="text"
                      value={subject}
                      onChange={(e) => setSubject(e.target.value)}
                      placeholder="Краткая суть вопроса..."
                      className="w-full px-3 py-2 text-sm bg-gray-50 dark:bg-slate-900/60 border border-gray-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-cyan-500 dark:focus:ring-cyan-400 focus:outline-none text-gray-900 dark:text-white placeholder-gray-400 dark:placeholder-slate-500"
                    />
                  </div>

                  {/* MESSAGE TEXT */}
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300">
                        Текст сообщения <span className="text-rose-500">*</span>
                      </label>
                      <span className="text-[11px] text-gray-400 dark:text-slate-500">
                        {message.length} симв.
                      </span>
                    </div>
                    <textarea
                      id="textarea-support-message"
                      required
                      rows={4}
                      value={message}
                      onChange={(e) => setMessage(e.target.value)}
                      placeholder="Опишите подробно, с чем требуется помощь или какое предложение вы хотите внести..."
                      className="w-full px-3.5 py-2.5 text-sm bg-gray-50 dark:bg-slate-900/60 border border-gray-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-cyan-500 dark:focus:ring-cyan-400 focus:outline-none text-gray-900 dark:text-white placeholder-gray-400 dark:placeholder-slate-500 resize-y"
                    />
                  </div>

                  {/* DIAGNOSTICS CHECKBOX */}
                  <div className="pt-1">
                    <label className="flex items-start gap-2.5 cursor-pointer select-none">
                      <input
                        id="checkbox-support-diagnostics"
                        type="checkbox"
                        checked={includeDiagnostics}
                        onChange={(e) => setIncludeDiagnostics(e.target.checked)}
                        className="mt-0.5 rounded text-cyan-600 focus:ring-cyan-500 border-gray-300 dark:border-slate-700 dark:bg-slate-900"
                      />
                      <div className="text-xs text-gray-600 dark:text-slate-400">
                        <span className="font-medium text-gray-800 dark:text-slate-300 flex items-center gap-1.5">
                          <Cpu className="w-3.5 h-3.5 text-cyan-500 inline" />
                          Прикрепить техническую информацию для быстрой диагностики
                        </span>
                        <span className="block text-[11px] text-gray-400 dark:text-slate-500 mt-0.5">
                          (Версия системы, ОС, кол-во роботов — без токенов и паролей)
                        </span>
                      </div>
                    </label>
                  </div>

                  {/* PRIVACY & DELIVERY NOTICE */}
                  <div className="p-3 bg-cyan-500/5 dark:bg-cyan-500/10 border border-cyan-500/20 rounded-xl text-xs text-gray-600 dark:text-cyan-200/80 flex items-start gap-2">
                    <ShieldCheck className="w-4 h-4 text-cyan-500 flex-shrink-0 mt-0.5" />
                    <div>
                      Письмо поступит на адрес <strong>info@ralys.ru</strong>. В письме автоматически настраивается прямой ответ на указанный вами email.
                    </div>
                  </div>

                  {/* SUBMIT BUTTON */}
                  <div className="pt-2 flex items-center justify-end gap-3">
                    <button
                      id="btn-support-cancel"
                      type="button"
                      onClick={() => setIsOpen(false)}
                      disabled={loading}
                      className="px-4 py-2.5 text-sm font-medium text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white transition-colors"
                    >
                      Отмена
                    </button>
                    <button
                      id="btn-support-submit"
                      type="submit"
                      disabled={loading}
                      className="flex items-center gap-2 px-5 py-2.5 bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white font-semibold text-sm rounded-xl shadow-md shadow-cyan-900/20 hover:shadow-cyan-500/30 transition-all disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                    >
                      {loading ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>Отправка...</span>
                        </>
                      ) : (
                        <>
                          <Send className="w-4 h-4" />
                          <span>Отправить письмо</span>
                        </>
                      )}
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
};
