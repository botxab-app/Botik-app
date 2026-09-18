import React, { useState, useEffect } from 'react';
import { 
  X, 
  Bot, 
  Sparkles, 
  CheckCircle2, 
  AlertCircle, 
  Loader2, 
  ArrowLeft, 
  ArrowRight, 
  Send, 
  ShieldCheck, 
  TrendingUp, 
  Cpu, 
  Coins,
  FileCheck2,
  Mail,
  User as UserIcon,
  MessageCircle,
  BarChart3,
  Layers
} from 'lucide-react';
import { botApiService } from '../../services/botApiService';

interface PartnershipModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const MARKET_PRESETS = [
  'Акции Московской Биржи (MOEX TQBR)',
  'Фьючерсы FORTS (Si, RTS, CNY, Нефть, Золото)',
  'Валютный рынок (USDRUB, CNYRUB)',
  'Мультирыночный алгоритм',
  'Другое'
];

export const PartnershipModal: React.FC<PartnershipModalProps> = ({ isOpen, onClose }) => {
  const [view, setView] = useState<'overview' | 'form' | 'success'>('overview');

  // Form states
  const [authorName, setAuthorName] = useState('');
  const [email, setEmail] = useState('');
  const [contactTelegram, setContactTelegram] = useState('');
  const [robotName, setRobotName] = useState('');
  const [marketInstrument, setMarketInstrument] = useState(MARKET_PRESETS[0]);
  const [customMarket, setCustomMarket] = useState('');
  const [trackRecordLink, setTrackRecordLink] = useState('');
  const [strategyDescription, setStrategyDescription] = useState('');
  const [additionalNotes, setAdditionalNotes] = useState('');

  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Close on Escape key
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isOpen) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  // Reset view when opening
  useEffect(() => {
    if (isOpen) {
      setErrorMsg(null);
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const handleSubmitApplication = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    // Validation
    if (!authorName.trim()) {
      setErrorMsg('Пожалуйста, укажите ваше имя или никнейм');
      return;
    }
    if (!email.trim() || !email.includes('@')) {
      setErrorMsg('Пожалуйста, укажите корректный адрес электронной почты');
      return;
    }
    if (!robotName.trim()) {
      setErrorMsg('Пожалуйста, укажите название вашего робота или стратегии');
      return;
    }
    if (!strategyDescription.trim() || strategyDescription.trim().length < 10) {
      setErrorMsg('Пожалуйста, опишите логику работы и результаты робота (минимум 10 символов)');
      return;
    }

    setLoading(true);

    const chosenMarket = marketInstrument === 'Другое' && customMarket.trim() 
      ? customMarket.trim() 
      : marketInstrument;

    const formattedMessage = `ЗАЯВКА НА ПАРТНЕРСТВО: «ПОДКЛЮЧИТЬ СВОЕГО РОБОТА»
================================================================
Автор / Разработчик: ${authorName.trim()}
Email для связи: ${email.trim().toLowerCase()}
Telegram / Телефон: ${contactTelegram.trim() || 'Не указан'}

ПАРАМЕТРЫ РОБОТА:
- Название робота/стратегии: ${robotName.trim()}
- Рынок и инструменты: ${chosenMarket}
- Ссылка на торговую историю / мониторинг: ${trackRecordLink.trim() || 'Указана в описании'}

ОПИСАНИЕ АЛГОРИТМА И ТОРГОВОЙ ИСТОРИИ:
${strategyDescription.trim()}

${additionalNotes.trim() ? `ДОПОЛНИТЕЛЬНЫЕ ПОЖЕЛАНИЯ / КОММЕНТАРИИ:\n${additionalNotes.trim()}\n` : ''}
================================================================
Заявка сформирована через стартовый лэндинг BOTIK и отправлена на info@ralys.ru`;

    const result = await botApiService.sendFeedback({
      email: email.trim(),
      name: authorName.trim(),
      category: 'Партнерство: Подключение робота',
      subject: `Заявка на подключение робота «${robotName.trim()}» от ${authorName.trim()}`,
      message: formattedMessage,
      systemDiagnostics: {
        source: 'PartnershipModal_Landing',
        robotName: robotName.trim(),
        market: chosenMarket,
        hasTrackRecordLink: Boolean(trackRecordLink.trim()),
        timestamp: new Date().toISOString()
      }
    });

    setLoading(false);

    if (result.success) {
      setView('success');
    } else {
      setErrorMsg(result.message || 'Произошла ошибка при отправке заявки. Пожалуйста, напишите нам напрямую на info@ralys.ru');
    }
  };

  const handleResetForm = () => {
    setView('overview');
    setRobotName('');
    setTrackRecordLink('');
    setStrategyDescription('');
    setAdditionalNotes('');
    setErrorMsg(null);
  };

  return (
    <div
      id="partnership-modal-overlay"
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/85 backdrop-blur-md animate-in fade-in duration-200"
      onClick={onClose}
    >
      <div
        id="partnership-modal-card"
        className="relative w-full max-w-2xl max-h-[92vh] flex flex-col rounded-3xl bg-gradient-to-b from-[#0D152D] via-[#0A0F22] to-[#070B18] border border-white/20 shadow-[0_25px_80px_rgba(0,0,0,0.9),0_0_40px_rgba(56,189,248,0.25)] text-left overflow-hidden animate-in zoom-in-95 duration-200"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Ambient Neon Glows */}
        <div className="absolute -top-24 -right-24 w-56 h-56 bg-gradient-to-br from-[#EC4899]/30 to-[#A855F7]/25 rounded-full blur-[80px] pointer-events-none" />
        <div className="absolute -bottom-24 -left-24 w-56 h-56 bg-gradient-to-tr from-[#00F0FF]/25 to-[#38BDF8]/20 rounded-full blur-[80px] pointer-events-none" />

        {/* Modal Header */}
        <div className="relative z-10 flex items-center justify-between px-6 py-4 border-b border-white/10 bg-white/[0.02]">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-[#00F0FF]/20 via-[#A855F7]/20 to-[#EC4899]/20 border border-[#00F0FF]/40 flex items-center justify-center text-[#00F0FF] shadow-sm">
              <Sparkles className="w-4 h-4 text-[#00F0FF]" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold uppercase tracking-wider text-transparent bg-clip-text bg-gradient-to-r from-[#00F0FF] via-[#A855F7] to-[#EC4899]">
                  Партнерская программа BOTIK
                </span>
              </div>
              <h2 className="text-base sm:text-lg font-bold text-white leading-tight">
                {view === 'overview' && 'Партнерство и монетизация роботов'}
                {view === 'form' && 'Заявка на добавление робота'}
                {view === 'success' && 'Заявка успешно отправлена!'}
              </h2>
            </div>
          </div>

          <button
            id="btn-close-partnership-modal"
            onClick={onClose}
            className="p-2 rounded-xl text-slate-400 hover:text-white bg-white/5 hover:bg-white/10 transition-colors cursor-pointer"
            aria-label="Закрыть модальное окно"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Scrollable Body */}
        <div className="relative z-10 overflow-y-auto p-6 sm:p-7 overscroll-contain flex-1 space-y-6">

          {/* ================= VIEW 1: OVERVIEW ================= */}
          {view === 'overview' && (
            <div className="space-y-6 animate-in fade-in duration-150">
              
              {/* Introduction Banner */}
              <div className="p-4 sm:p-5 rounded-2xl bg-gradient-to-r from-sky-500/10 via-purple-500/10 to-pink-500/10 border border-sky-500/30">
                <p className="text-xs sm:text-sm text-slate-200 leading-relaxed">
                  Мы приглашаем к сотрудничеству авторов и разработчиков торговых алгоритмов. 
                  Разместите свою стратегию на платформе BOTIK и получайте пассивный доход за счет масштабирования на аудиторию трейдеров и инвесторов.
                </p>
              </div>

              {/* Main Card: Вид сотрудничества №1 "Подключить своего робота" */}
              <div className="relative p-5 sm:p-6 rounded-3xl bg-[#091126]/90 border-2 border-[#00F0FF]/40 shadow-[0_0_30px_rgba(0,240,255,0.15)] overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                  <span className="px-3 py-1 rounded-full text-[11px] font-bold uppercase tracking-wider bg-[#00F0FF]/15 text-[#00F0FF] border border-[#00F0FF]/30">
                    Первый вид сотрудничества
                  </span>
                  <span className="text-xs text-slate-400 flex items-center gap-1">
                    <Coins className="w-3.5 h-3.5 text-amber-400" />
                    <span>Регулярное вознаграждение</span>
                  </span>
                </div>

                <h3 className="text-xl sm:text-2xl font-black text-white uppercase tracking-tight mb-2">
                  Подключить своего робота
                </h3>

                <p className="text-xs sm:text-sm text-slate-300 leading-relaxed mb-4">
                  Данный формат доступен для разработчиков, которые создают собственных торговых роботов. 
                  Главные требования: робот должен быть <strong className="text-white">полностью работоспособным</strong> и иметь <strong className="text-white">реальную торговую историю</strong>.
                </p>

                {/* Key Points Grid */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 my-4">
                  <div className="p-3.5 rounded-2xl bg-white/5 border border-white/10 flex items-start gap-2.5">
                    <div className="w-7 h-7 rounded-lg bg-[#34D399]/15 text-[#34D399] flex items-center justify-center shrink-0 mt-0.5">
                      <FileCheck2 className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="text-xs font-bold text-white mb-0.5">Работоспособный алгоритм</div>
                      <div className="text-[11px] text-slate-400 leading-snug">
                        Стабильный код с автоматической обработкой ордеров и защитой от сбоев биржи.
                      </div>
                    </div>
                  </div>

                  <div className="p-3.5 rounded-2xl bg-white/5 border border-white/10 flex items-start gap-2.5">
                    <div className="w-7 h-7 rounded-lg bg-[#38BDF8]/15 text-[#38BDF8] flex items-center justify-center shrink-0 mt-0.5">
                      <TrendingUp className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="text-xs font-bold text-white mb-0.5">Реальная торговая история</div>
                      <div className="text-[11px] text-slate-400 leading-snug">
                        Подтвержденный трек-рекорд торговли на реальном брокерском счете или мониторинге.
                      </div>
                    </div>
                  </div>

                  <div className="p-3.5 rounded-2xl bg-white/5 border border-white/10 flex items-start gap-2.5">
                    <div className="w-7 h-7 rounded-lg bg-[#FBBF24]/15 text-[#FBBF24] flex items-center justify-center shrink-0 mt-0.5">
                      <Coins className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="text-xs font-bold text-white mb-0.5">Вознаграждение партнеру</div>
                      <div className="text-[11px] text-slate-400 leading-snug">
                        Партнер получает авторское вознаграждение за работу своего робота от использования другими пользователями.
                      </div>
                    </div>
                  </div>

                  <div className="p-3.5 rounded-2xl bg-white/5 border border-white/10 flex items-start gap-2.5">
                    <div className="w-7 h-7 rounded-lg bg-[#A855F7]/15 text-[#A855F7] flex items-center justify-center shrink-0 mt-0.5">
                      <Cpu className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="text-xs font-bold text-white mb-0.5">Инфраструктура BOTIK</div>
                      <div className="text-[11px] text-slate-400 leading-snug">
                        Мы берем на себя серверную платформу 24/7, безопасность токенов, биллинг и техподдержку.
                      </div>
                    </div>
                  </div>
                </div>

                {/* Monetization Highlight */}
                <div className="p-3.5 rounded-2xl bg-[#030712]/70 border border-white/10 flex items-center gap-3 text-xs text-slate-300">
                  <ShieldCheck className="w-5 h-5 text-[#00F0FF] shrink-0" />
                  <span>
                    Ваш исходный код и интеллектуальная собственность защищены. Алгоритм запускается в изолированном контейнере.
                  </span>
                </div>

                {/* Action CTA Button "Добавить робота" */}
                <div className="mt-6 pt-4 border-t border-white/10 flex flex-col sm:flex-row items-center justify-between gap-3">
                  <div className="text-xs text-slate-400">
                    Готовы предложить стратегию? Заполните короткую анкету:
                  </div>
                  <button
                    id="btn-add-robot-cta"
                    onClick={() => setView('form')}
                    className="w-full sm:w-auto px-6 py-3 rounded-full font-bold text-xs uppercase tracking-wider text-white bg-gradient-to-r from-[#A855F7] via-[#EC4899] to-[#06B6D4] hover:opacity-95 shadow-[0_0_25px_rgba(236,72,153,0.45)] hover:shadow-[0_0_35px_rgba(236,72,153,0.65)] active:scale-95 transition-all cursor-pointer flex items-center justify-center gap-2"
                  >
                    <Bot className="w-4 h-4" />
                    <span>Добавить робота</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Direct email info note */}
              <div className="text-center text-xs text-slate-400">
                Есть индивидуальные вопросы по интеграции? Пишите напрямую на{' '}
                <a href="mailto:info@ralys.ru" className="text-[#00F0FF] hover:underline font-semibold">
                  info@ralys.ru
                </a>
              </div>

            </div>
          )}

          {/* ================= VIEW 2: FEEDBACK FORM ================= */}
          {view === 'form' && (
            <form onSubmit={handleSubmitApplication} className="space-y-4 animate-in fade-in duration-150">
              
              {/* Back to overview button */}
              <button
                type="button"
                onClick={() => setView('overview')}
                className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-white transition-colors cursor-pointer mb-1"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Назад к описанию партнерства</span>
              </button>

              {/* Notice Banner */}
              <div className="p-3.5 rounded-2xl bg-sky-500/10 border border-sky-500/25 text-xs text-sky-200 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Mail className="w-4 h-4 text-sky-400 shrink-0" />
                  <span>Заявка будет направлена кураторам партнерской программы на <strong>info@ralys.ru</strong></span>
                </div>
              </div>

              {/* Error Banner */}
              {errorMsg && (
                <div className="p-3.5 rounded-2xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{errorMsg}</span>
                </div>
              )}

              {/* Row 1: Name & Contact */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    Ваше имя или никнейм <span className="text-[#EC4899]">*</span>
                  </label>
                  <div className="relative">
                    <UserIcon className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                    <input
                      type="text"
                      value={authorName}
                      onChange={(e) => setAuthorName(e.target.value)}
                      placeholder="Алексей"
                      className="w-full pl-10 pr-3.5 py-2.5 rounded-xl bg-white/5 border border-white/10 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-[#00F0FF] transition-colors"
                      required
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    Telegram или телефон для связи
                  </label>
                  <div className="relative">
                    <MessageCircle className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                    <input
                      type="text"
                      value={contactTelegram}
                      onChange={(e) => setContactTelegram(e.target.value)}
                      placeholder="@username или +7 (999) ..."
                      className="w-full pl-10 pr-3.5 py-2.5 rounded-xl bg-white/5 border border-white/10 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-[#00F0FF] transition-colors"
                    />
                  </div>
                </div>
              </div>

              {/* Row 2: Email */}
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">
                  Электронная почта для официального ответа <span className="text-[#EC4899]">*</span>
                </label>
                <div className="relative">
                  <Mail className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="developer@example.com"
                    className="w-full pl-10 pr-3.5 py-2.5 rounded-xl bg-white/5 border border-white/10 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-[#00F0FF] transition-colors"
                    required
                  />
                </div>
              </div>

              {/* Row 3: Robot Name & Market */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    Название робота / алгоритма <span className="text-[#EC4899]">*</span>
                  </label>
                  <div className="relative">
                    <Bot className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                    <input
                      type="text"
                      value={robotName}
                      onChange={(e) => setRobotName(e.target.value)}
                      placeholder="Например: Trend-Rider SBER v2"
                      className="w-full pl-10 pr-3.5 py-2.5 rounded-xl bg-white/5 border border-white/10 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-[#00F0FF] transition-colors"
                      required
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    Рынок и торговые инструменты
                  </label>
                  <div className="relative">
                    <Layers className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
                    <select
                      value={marketInstrument}
                      onChange={(e) => setMarketInstrument(e.target.value)}
                      className="w-full pl-10 pr-3.5 py-2.5 rounded-xl bg-[#091126] border border-white/10 text-white text-xs focus:outline-none focus:border-[#00F0FF] transition-colors cursor-pointer"
                    >
                      {MARKET_PRESETS.map((m) => (
                        <option key={m} value={m} className="bg-[#091126] text-white">{m}</option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>

              {marketInstrument === 'Другое' && (
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Укажите ваш рынок</label>
                  <input
                    type="text"
                    value={customMarket}
                    onChange={(e) => setCustomMarket(e.target.value)}
                    placeholder="Например: Драгоценные металлы, спот..."
                    className="w-full px-3.5 py-2.5 rounded-xl bg-white/5 border border-white/10 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-[#00F0FF]"
                  />
                </div>
              )}

              {/* Row 4: Track Record / History Link */}
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">
                  Ссылка на реальную торговую историю или мониторинг
                </label>
                <div className="relative">
                  <BarChart3 className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                  <input
                    type="text"
                    value={trackRecordLink}
                    onChange={(e) => setTrackRecordLink(e.target.value)}
                    placeholder="Ссылка на Comon, T-Invest, Myfxbook, брокерский отчет или облачный диск"
                    className="w-full pl-10 pr-3.5 py-2.5 rounded-xl bg-white/5 border border-white/10 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-[#00F0FF] transition-colors"
                  />
                </div>
                <p className="text-[11px] text-slate-400 mt-1">
                  Подтверждение доходности на реальном счете — ключевое условие для допуска стратегии в общий каталог.
                </p>
              </div>

              {/* Row 5: Strategy Logic & Metrics */}
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">
                  Описание логики работы, таймфрейма и доходности <span className="text-[#EC4899]">*</span>
                </label>
                <textarea
                  value={strategyDescription}
                  onChange={(e) => setStrategyDescription(e.target.value)}
                  placeholder="Опишите принцип принятия торговых решений (трендовая, контртрендовая, сетка, скальпинг), используемые индикаторы, максимальную просадку и среднюю доходность..."
                  rows={3}
                  className="w-full p-3 rounded-xl bg-white/5 border border-white/10 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-[#00F0FF] transition-colors leading-relaxed"
                  required
                />
              </div>

              {/* Row 6: Additional notes */}
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">
                  Дополнительные комментарии или пожелания по вознаграждению
                </label>
                <input
                  type="text"
                  value={additionalNotes}
                  onChange={(e) => setAdditionalNotes(e.target.value)}
                  placeholder="Желаемая модель вознаграждения, язык реализации (Python, C++ и т.д.)"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-white/5 border border-white/10 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-[#00F0FF] transition-colors"
                />
              </div>

              {/* Action Buttons */}
              <div className="pt-3 border-t border-white/10 flex items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => setView('overview')}
                  className="px-4 py-2.5 rounded-xl text-xs font-semibold text-slate-300 hover:text-white bg-white/5 hover:bg-white/10 transition-colors cursor-pointer"
                >
                  Отмена
                </button>

                <button
                  id="btn-submit-partner-robot"
                  type="submit"
                  disabled={loading}
                  className="px-6 py-2.5 rounded-full text-xs font-bold uppercase tracking-wider text-white bg-gradient-to-r from-[#A855F7] via-[#EC4899] to-[#06B6D4] hover:opacity-95 shadow-[0_0_20px_rgba(236,72,153,0.4)] disabled:opacity-50 transition-all cursor-pointer flex items-center gap-2"
                >
                  {loading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Отправка на info@ralys.ru...</span>
                    </>
                  ) : (
                    <>
                      <Send className="w-4 h-4" />
                      <span>Отправить заявку</span>
                    </>
                  )}
                </button>
              </div>

            </form>
          )}

          {/* ================= VIEW 3: SUCCESS STATE ================= */}
          {view === 'success' && (
            <div className="py-6 text-center space-y-4 animate-in zoom-in-95 duration-200">
              <div className="w-16 h-16 rounded-3xl bg-emerald-500/20 border border-emerald-500/40 text-emerald-400 flex items-center justify-center mx-auto shadow-[0_0_30px_rgba(52,211,153,0.3)]">
                <CheckCircle2 className="w-8 h-8" />
              </div>

              <div className="space-y-2">
                <h3 className="text-xl sm:text-2xl font-black text-white uppercase tracking-tight">
                  Заявка успешно отправлена!
                </h3>
                <p className="text-xs sm:text-sm text-slate-300 max-w-md mx-auto leading-relaxed">
                  Ваша заявка на подключение робота направлена кураторам партнерской программы BOTIK на{' '}
                  <span className="text-[#00F0FF] font-semibold">info@ralys.ru</span>.
                </p>
              </div>

              <div className="p-4 rounded-2xl bg-white/5 border border-white/10 text-xs text-slate-300 max-w-lg mx-auto text-left space-y-2">
                <div className="font-semibold text-white flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-emerald-400" />
                  <span>Что происходит дальше:</span>
                </div>
                <ul className="space-y-1.5 text-slate-400 list-disc list-inside">
                  <li>Мы свяжемся с вами в течение 24 часов в Telegram или по Email.</li>
                  <li>Обсудим техническую интеграцию и параметры тестирования робота.</li>
                  <li>Согласуем условия вашего партнерского вознаграждения за использование робота другими пользователями.</li>
                </ul>
              </div>

              <div className="pt-4 flex flex-wrap items-center justify-center gap-3">
                <button
                  onClick={onClose}
                  className="px-7 py-2.5 rounded-full text-xs font-bold uppercase tracking-wider text-white bg-gradient-to-r from-[#A855F7] via-[#EC4899] to-[#06B6D4] shadow-lg hover:opacity-95 transition-all cursor-pointer"
                >
                  Понятно, спасибо!
                </button>
                <button
                  onClick={handleResetForm}
                  className="px-4 py-2.5 rounded-xl text-xs font-semibold text-slate-400 hover:text-white bg-white/5 hover:bg-white/10 transition-colors cursor-pointer"
                >
                  Отправить еще одну заявку
                </button>
              </div>
            </div>
          )}

        </div>
      </div>
    </div>
  );
};
