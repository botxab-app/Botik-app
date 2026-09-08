import React, { useState, useEffect } from 'react';
import { 
  X, 
  ShieldAlert, 
  FileText, 
  Lock, 
  Scale, 
  Printer,
  ChevronDown
} from 'lucide-react';

interface LegalModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialTab?: 'risk' | 'terms' | 'privacy';
}

export const LegalModal: React.FC<LegalModalProps> = ({
  isOpen,
  onClose,
  initialTab = 'risk'
}) => {
  const [activeDoc, setActiveDoc] = useState<'risk' | 'terms' | 'privacy'>(initialTab);

  useEffect(() => {
    if (isOpen) {
      setActiveDoc(initialTab);
    }
  }, [isOpen, initialTab]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isOpen) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handlePrint = () => {
    window.print();
  };

  return (
    <div 
      id="legal-modal-backdrop"
      className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-2 sm:p-4 md:p-6 overflow-hidden animate-fadeIn"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div 
        id="legal-modal-container"
        className="bg-white dark:bg-[#0B1120] border border-gray-200 dark:border-transparent w-full max-w-4xl h-[94vh] sm:h-[88vh] rounded-2xl shadow-2xl flex flex-col overflow-hidden animate-scaleUp text-gray-900 dark:text-slate-100"
      >
        {/* 1. FIXED MODAL HEADER */}
        <div className="shrink-0 px-4 sm:px-6 py-3.5 bg-slate-900 text-white flex items-center justify-between border-b border-slate-800">
          <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
            <div className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-cyan-500/20 border border-cyan-400/30 flex items-center justify-center text-cyan-400 shrink-0">
              <Scale className="w-4 h-4 sm:w-5 sm:h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-bold text-white truncate">
                Правовая информация и регламенты
              </h2>
              <p className="text-[11px] sm:text-xs text-cyan-200/80 truncate">
                BOTIK • Редакция от 01 сентября 2026 г.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <button
              onClick={handlePrint}
              title="Распечатать документ"
              className="p-2 text-slate-400 hover:text-white rounded-lg hover:bg-white/10 transition-colors hidden sm:inline-flex cursor-pointer"
            >
              <Printer className="w-4 h-4" />
            </button>
            <button
              id="btn-close-legal-modal"
              onClick={onClose}
              className="text-slate-400 hover:text-white p-2 rounded-lg hover:bg-white/10 transition-colors cursor-pointer"
              title="Закрыть"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* 2. FIXED NAVIGATION TABS BAR (100% OPAQUE BACKGROUND TO PREVENT OVERLAY) */}
        <div className="shrink-0 bg-slate-100 dark:bg-[#0E1626] border-b border-gray-200 dark:border-slate-800 px-3 sm:px-6 py-2">
          
          {/* MOBILE DROPDOWN SELECT (Screens < 640px) */}
          <div className="sm:hidden relative">
            <label htmlFor="mobile-legal-select" className="sr-only">Выберите документ</label>
            <div className="relative">
              <select
                id="mobile-legal-select"
                value={activeDoc}
                onChange={(e) => setActiveDoc(e.target.value as any)}
                className="w-full appearance-none pl-3.5 pr-10 py-2.5 text-xs font-semibold bg-white dark:bg-slate-900 border border-gray-300 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-cyan-500"
              >
                <option value="risk">⚠️ 1. Уведомление о рисках</option>
                <option value="terms">📄 2. Пользовательское соглашение (Оферта)</option>
                <option value="privacy">🔒 3. Политика конфиденциальности</option>
              </select>
              <div className="absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none text-gray-400">
                <ChevronDown className="w-4 h-4" />
              </div>
            </div>
          </div>

          {/* DESKTOP & TABLET TAB BUTTONS (Screens >= 640px) */}
          <div className="hidden sm:flex items-center gap-2">
            <button
              id="tab-legal-risk"
              onClick={() => setActiveDoc('risk')}
              className={`flex items-center gap-2 px-3.5 py-2 text-xs md:text-sm font-semibold rounded-xl transition-all cursor-pointer ${
                activeDoc === 'risk'
                  ? 'bg-cyan-500/15 text-cyan-600 dark:text-cyan-400 border border-cyan-500/30 shadow-sm'
                  : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-slate-200 hover:bg-black/5 dark:hover:bg-white/5 border border-transparent'
              }`}
            >
              <ShieldAlert className="w-4 h-4 text-amber-500 shrink-0" />
              <span>Уведомление о рисках</span>
            </button>

            <button
              id="tab-legal-terms"
              onClick={() => setActiveDoc('terms')}
              className={`flex items-center gap-2 px-3.5 py-2 text-xs md:text-sm font-semibold rounded-xl transition-all cursor-pointer ${
                activeDoc === 'terms'
                  ? 'bg-cyan-500/15 text-cyan-600 dark:text-cyan-400 border border-cyan-500/30 shadow-sm'
                  : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-slate-200 hover:bg-black/5 dark:hover:bg-white/5 border border-transparent'
              }`}
            >
              <FileText className="w-4 h-4 text-blue-500 shrink-0" />
              <span>Пользовательское соглашение</span>
            </button>

            <button
              id="tab-legal-privacy"
              onClick={() => setActiveDoc('privacy')}
              className={`flex items-center gap-2 px-3.5 py-2 text-xs md:text-sm font-semibold rounded-xl transition-all cursor-pointer ${
                activeDoc === 'privacy'
                  ? 'bg-cyan-500/15 text-cyan-600 dark:text-cyan-400 border border-cyan-500/30 shadow-sm'
                  : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-slate-200 hover:bg-black/5 dark:hover:bg-white/5 border border-transparent'
              }`}
            >
              <Lock className="w-4 h-4 text-emerald-500 shrink-0" />
              <span>Политика конфиденциальности</span>
            </button>
          </div>
        </div>

        {/* 3. SCROLLABLE DOCUMENT BODY (STRICTLY ISOLATED WITH flex-1 min-h-0) */}
        <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-6 md:p-8 text-xs sm:text-sm leading-relaxed text-gray-700 dark:text-slate-300 space-y-6">
          
          {/* 1. УВЕДОМЛЕНИЕ О РИСКАХ */}
          {activeDoc === 'risk' && (
            <div className="space-y-6 animate-fadeIn">
              <div className="p-4 bg-amber-500/10 border border-amber-500/20 rounded-xl flex items-start gap-3">
                <ShieldAlert className="w-5 h-5 text-amber-500 flex-shrink-0 mt-0.5" />
                <div className="text-xs sm:text-sm text-amber-900 dark:text-amber-200 leading-relaxed">
                  <strong>ПРЕДУПРЕЖДЕНИЕ О ВЫСОКИХ РИСКАХ:</strong> Торговля ценными бумагами и производными финансовыми инструментами на Московской бирже сопряжена с высоким уровнем риска потери части или всего инвестированного капитала. Использование автоматизированных торговых роботов и алгоритмов усреднения (Мартингейл) требует осознания всех технологических и рыночных факторов.
                </div>
              </div>

              <div>
                <h3 className="text-base sm:text-lg font-bold text-gray-900 dark:text-white mb-1.5">
                  Уведомление о рисках при алгоритмической торговле
                </h3>
                <p className="text-xs text-gray-500 dark:text-slate-400">
                  Дата публикации: 01 сентября 2026 года • Редакция 3.0
                </p>
              </div>

              <div className="space-y-4">
                <div>
                  <h4 className="font-semibold text-gray-900 dark:text-white text-sm sm:text-base mb-1">
                    1. Рыночный риск
                  </h4>
                  <p>
                    Финансовые инструменты характеризуются постоянной ценовой волатильностью, ликвидностью, непредсказуемостью и риском макроэкономических изменений. Прошлые результаты доходности торговых стратегий не гарантируют их повторения в будущем. Вы можете потерять часть или весь объем средств, выделенных в управление алгоритмическим роботам.
                  </p>
                </div>

                <div>
                  <h4 className="font-semibold text-gray-900 dark:text-white text-sm sm:text-base mb-1">
                    2. Специфика алгоритмических стратегий
                  </h4>
                  <ul className="list-disc pl-5 space-y-2 mt-1">
                    <li>
                      <strong>Управление шагом усреднения:</strong> Точность математических коэффициентов шага цены, прироста объема усреднения и параметров тейк-профита напрямую определяет финансовый результат торговли.
                    </li>
                    <li>
                      <strong>Проскальзывание и исполнение заявок:</strong> Ордера отправляются по рыночным или лимитным условиям биржи. При резких импульсных движениях фактическая цена исполнения может отличаться от расчетной цены срабатывания триггера (Slippage).
                    </li>
                    <li>
                      <strong>Ограничения по объему ликвидности:</strong> Недостаточная глубина биржевого стакана по выбранной акции может приводить к частичному исполнению выставленных заявок.
                    </li>
                  </ul>
                </div>

                <div>
                  <h4 className="font-semibold text-gray-900 dark:text-white text-sm sm:text-base mb-1">
                    3. Технические и инфраструктурные риски
                  </h4>
                  <ul className="list-disc pl-5 space-y-2 mt-1">
                    <li>
                      <strong>Сбои каналов связи:</strong> Прерывание доступа к сети интернет или отключение сервера может временно задержать выставление ордеров на закрытие позиции.
                    </li>
                    <li>
                      <strong>Ограничения пропускной способности API (Rate Limits):</strong> При превышении частоты обращений к серверам БКС или шлюзам биржи брокер вправе временно ограничить обработку запросов.
                    </li>
                    <li>
                      <strong>Технические паузы биржи:</strong> Торговые сессии MOEX имеют дискретные аукционы, периоды клиринга и технические перерывы, во время которых выставление заявок блокируется.
                    </li>
                  </ul>
                </div>

                <div>
                  <h4 className="font-semibold text-gray-900 dark:text-white text-sm sm:text-base mb-1">
                    4. Риск маржинальных требований (при торговле с плечом)
                  </h4>
                  <p>
                    Использование заемных средств брокера (маржинальное кредитование) пропорционально увеличивает как потенциальную прибыль, так и скорость расходования свободных средств. В случае сильного движения цены против открытой позиции брокер вправе принудительно закрыть часть или все позиции (Margin Call / Stop Out) во избежание образования задолженности.
                  </p>
                </div>

                <div className="p-4 bg-gray-100 dark:bg-slate-900/90 border border-gray-200 dark:border-slate-800 rounded-xl text-xs space-y-2">
                  <p className="font-semibold text-gray-900 dark:text-white">
                    Безопасность API-токенов:
                  </p>
                  <p>
                    Подключая токен БКС Trade API к платформе, вы подтверждаете, что храните приватные данные в безопасном окружении, самостоятельно контролируете объем выделенного депозита и не передаете учетные данные третьим лицам.
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* 2. ПОЛЬЗОВАТЕЛЬСКОЕ СОГЛАШЕНИЕ (ОФЕРТА) */}
          {activeDoc === 'terms' && (
            <div className="space-y-6 animate-fadeIn">
              <div>
                <h3 className="text-base sm:text-lg font-bold text-gray-900 dark:text-white mb-1.5">
                  Пользовательское соглашение (Публичная оферта)
                </h3>
                <p className="text-xs text-gray-500 dark:text-slate-400">
                  Вступает в силу с «01» сентября 2026 г. • Действует до отзыва
                </p>
              </div>

              <div className="text-xs sm:text-sm bg-cyan-500/10 border border-cyan-500/20 p-4 rounded-xl text-cyan-900 dark:text-cyan-200">
                Настоящее Пользовательское соглашение регулирует отношения между Администрацией программного комплекса <strong>BOTIK</strong> и Пользователем платформы. Регистрация, ввод учетных данных или использование функционала расценивается как полный и безоговорочный акцепт условий (в соответствии со ст. 438 Гражданского кодекса РФ).
              </div>

              <div className="space-y-4">
                <div>
                  <h4 className="font-semibold text-gray-900 dark:text-white text-sm sm:text-base mb-1">
                    1. Термины и определения
                  </h4>
                  <ul className="space-y-2 pl-2">
                    <li><strong>Платформа BOTIK:</strong> Программное обеспечение, предоставляющее аналитический и автоматизационный интерфейс для взаимодействия с биржевой инфраструктурой через сертифицированное брокерское API.</li>
                    <li><strong>Пользователь:</strong> Дееспособное физическое или юридическое лицо, прошедшее авторизацию и управляющее собственным брокерским счетом.</li>
                    <li><strong>Торговый робот:</strong> Автоматизированный алгоритмический скрипт исполнения стратегий усреднения и фиксации прибыли.</li>
                    <li><strong>API-ключ (токен):</strong> Идентификационный маркер доступа, генерируемый в личном кабинете брокера БКС для совершения операций от имени пользователя.</li>
                  </ul>
                </div>

                <div>
                  <h4 className="font-semibold text-gray-900 dark:text-white text-sm sm:text-base mb-1">
                    2. Правовой статус и отсутствие финансовых рекомендаций
                  </h4>
                  <p>
                    2.1. Платформа BOTIK является исключительно <strong>программным техническим инструментом</strong> (интерфейсом автоматизации вычислений и маршрутизации ордеров).
                  </p>
                  <p className="mt-2">
                    2.2. Администрация платформы:
                  </p>
                  <ul className="list-disc pl-5 space-y-1 mt-1">
                    <li>НЕ является брокером, дилером, доверительным управляющим или инвестиционным консультантом;</li>
                    <li>НЕ оказывает индивидуальных инвестиционных рекомендаций по смыслу Федерального закона № 39-ФЗ «О рынке ценных бумаг»;</li>
                    <li>НЕ принимает, не хранит и не распоряжается денежными средствами или ценными бумагами пользователей;</li>
                    <li>Все денежные средства находятся исключительно на расчетном счете Пользователя в АО «БКС Банк» / ООО «Компания БКС».</li>
                  </ul>
                </div>

                <div>
                  <h4 className="font-semibold text-gray-900 dark:text-white text-sm sm:text-base mb-1">
                    3. Порядок использования и безопасность API
                  </h4>
                  <p>
                    3.1. Пользователь самостоятельно получает и передает авторизационный токен БКС Trade API платформе для выполнения команд на покупку/продажу активов.
                  </p>
                  <p className="mt-2">
                    3.2. Пользователь обязан следить за актуальностью и безопасностью токенов и вправе в любой момент отозвать токен в личном кабинете брокера.
                  </p>
                </div>

                <div>
                  <h4 className="font-semibold text-gray-900 dark:text-white text-sm sm:text-base mb-1">
                    4. Ограничение ответственности («AS IS»)
                  </h4>
                  <p>
                    4.1. Программное обеспечение предоставляется на условиях <strong>«КАК ЕСТЬ» («AS IS»)</strong>. Администрация не гарантирует абсолютную безошибочность работы серверов и сторонних каналов связи.
                  </p>
                  <p className="mt-2">
                    4.2. Администрация не несет ответственности за возможные убытки Пользователя, возникшие вследствие рыночных изменений цен, задержек брокерского API (latency), сбоев на стороне биржи MOEX или форс-мажорных обстоятельств.
                  </p>
                </div>

                <div>
                  <h4 className="font-semibold text-gray-900 dark:text-white text-sm sm:text-base mb-1">
                    5. Заключительные положения и контакты
                  </h4>
                  <p>
                    Все споры и разногласия разрешаются путем переговоров. Срок ответа на претензионные обращения — до 30 календарных дней.
                  </p>
                  <p className="mt-2 font-mono text-cyan-600 dark:text-cyan-400">
                    Официальный контактный адрес: <strong>info@botik.online</strong>
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* 3. ПОЛИТИКА КОНФИДЕНЦИАЛЬНОСТИ */}
          {activeDoc === 'privacy' && (
            <div className="space-y-6 animate-fadeIn">
              <div>
                <h3 className="text-base sm:text-lg font-bold text-gray-900 dark:text-white mb-1.5">
                  Политика обработки персональных данных и конфиденциальности
                </h3>
                <p className="text-xs text-gray-500 dark:text-slate-400">
                  Редакция введена в действие: «01» сентября 2026 г. • Федеральный закон № 152-ФЗ
                </p>
              </div>

              <div className="space-y-4">
                <div>
                  <h4 className="font-semibold text-gray-900 dark:text-white text-sm sm:text-base mb-1">
                    1. Общие положения
                  </h4>
                  <p>
                    1.1. Настоящая Политика определяет порядок сбора, хранения и защиты данных пользователей платформы BOTIK.
                  </p>
                  <p className="mt-1">
                    1.2. Платформа собирает минимально необходимый объем информации исключительно для обеспечения работоспособности личного кабинета и отправки кодов верификации.
                  </p>
                </div>

                <div>
                  <h4 className="font-semibold text-gray-900 dark:text-white text-sm sm:text-base mb-1">
                    2. Категории обрабатываемых данных
                  </h4>
                  <ul className="list-disc pl-5 space-y-1.5">
                    <li>Адрес электронной почты (используется для авторизации и подтверждения кодов через SMTP);</li>
                    <li>Имя или псевдоним пользователя в системе;</li>
                    <li>Пользовательские параметры конфигурации торговых роботов (тикер, шаг цены, объем депозита);</li>
                    <li>Зашифрованный токен БКС Trade API (хранится с правами доступа 0600 на сервере исключительно для вызова авторизованных запросов к API БКС).</li>
                  </ul>
                </div>

                <div>
                  <h4 className="font-semibold text-gray-900 dark:text-white text-sm sm:text-base mb-1">
                    3. Защита и конфиденциальность API-ключей
                  </h4>
                  <p>
                    3.1. Платформа BOTIK никогда не передает токены и ключи доступа третьим лицам или рекламным сетям.
                  </p>
                  <p className="mt-1">
                    3.2. Токен используется строго для обмена данными между вашим экземпляром платформы и защищенными шлюзами брокера БКС (https://be.broker.ru).
                  </p>
                </div>

                <div>
                  <h4 className="font-semibold text-gray-900 dark:text-white text-sm sm:text-base mb-1">
                    4. Права пользователя
                  </h4>
                  <p>
                    Пользователь вправе в любой момент удалить сохраненные конфигурации роботов, стереть токен доступа из менеджера ключей или отправить запрос на полное удаление учетной записи по адресу: <strong>info@botik.online</strong>.
                  </p>
                </div>

                <div className="p-4 bg-gray-50 dark:bg-slate-900/60 border border-gray-200 dark:border-slate-800 rounded-xl text-xs space-y-1">
                  <div className="font-semibold text-gray-800 dark:text-slate-200">
                    Реквизиты оператора и обратная связь:
                  </div>
                  <div>Email службы комплаенс и поддержки: <strong className="font-mono text-cyan-600 dark:text-cyan-400">info@botik.online</strong></div>
                  <div>Служба поддержки по техническим вопросам: <strong className="font-mono text-cyan-600 dark:text-cyan-400">info@ralys.ru</strong></div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* 4. FIXED MODAL FOOTER */}
        <div className="shrink-0 px-4 sm:px-6 py-3.5 bg-gray-50 dark:bg-[#0E1626] border-t border-gray-200 dark:border-slate-800 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-gray-500 dark:text-slate-400">
          <div className="flex items-center gap-2 text-center sm:text-left">
            <span>Вопросы по регламентам? Пишите на:</span>
            <a 
              href="mailto:info@botik.online" 
              className="text-cyan-600 dark:text-cyan-400 font-semibold hover:underline"
            >
              info@botik.online
            </a>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              id="btn-legal-close-bottom"
              onClick={onClose}
              className="px-5 py-2 bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white font-semibold rounded-xl text-xs sm:text-sm shadow-md transition-colors cursor-pointer"
            >
              Понятно, закрыть
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
