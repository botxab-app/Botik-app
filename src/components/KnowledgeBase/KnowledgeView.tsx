import React from 'react';
import { 
  BookOpen, 
  HelpCircle, 
  KeyRound, 
  Terminal, 
  Layers, 
  CheckCircle2, 
  AlertTriangle,
  Lightbulb,
  TrendingDown,
  Target
} from 'lucide-react';

export const KnowledgeView: React.FC = () => {
  return (
    <div className="max-w-4xl mx-auto py-6 px-4 sm:px-6 space-y-8">
      
      {/* HEADER */}
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2.5">
          <BookOpen className="w-6 h-6 text-indigo-600 dark:text-indigo-400" />
          <span>База знаний: Как устроен робот Martingale v3</span>
        </h1>
        <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
          Простые и понятные объяснения для новичков и опытных трейдеров без лишних усложнений
        </p>
      </div>

      {/* SECTION 1: HOW IT WORKS IN SIMPLE TERMS */}
      <div className="p-6 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-slate-800 rounded-3xl space-y-4 shadow-xs transition-colors">
        <div className="flex items-center gap-3 text-indigo-600 dark:text-indigo-400 font-bold text-base">
          <Lightbulb className="w-5 h-5" />
          <span>1. Как работает стратегия Мартингейла на пальцах?</span>
        </div>
        <p className="text-sm text-gray-700 dark:text-slate-300 leading-relaxed">
          Представьте, что вы хотите купить яблоки. Вы купили 1 яблоко за 100 ₽. Если цена яблок упала до 80 ₽, вы покупаете еще 1 яблоко. Теперь у вас 2 яблока общей стоимостью 180 ₽, а значит средняя цена одного яблока стала <strong className="text-gray-900 dark:text-white">90 ₽</strong>!
        </p>
        <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/70 border border-gray-200 dark:border-slate-700 text-xs text-gray-700 dark:text-slate-300 space-y-2 font-mono">
          <div className="text-indigo-600 dark:text-indigo-400 font-bold font-sans text-sm">В чем выгода:</div>
          <div>• Без усреднения: нужно ждать пока цена вырастет обратно до 101 ₽ (рост +26%).</div>
          <div>• С усреднением Мартингейла: достаточно роста всего лишь до 91 ₽ (рост +13%), чтобы зафиксировать прибыль!</div>
        </div>
      </div>

      {/* SECTION 2: PARAMETERS DICTIONARY */}
      <div className="p-6 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-slate-800 rounded-3xl space-y-4 shadow-xs transition-colors">
        <div className="flex items-center gap-3 text-indigo-600 dark:text-indigo-400 font-bold text-base">
          <Layers className="w-5 h-5" />
          <span>2. Что значат параметры в скрипте martingale v 3.py?</span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-slate-700 space-y-1">
            <span className="font-bold text-indigo-600 dark:text-indigo-400 font-mono text-sm">Кошелек E (RUB)</span>
            <p className="text-gray-600 dark:text-slate-400">Максимальный бюджет, выделенный роботу. Робот никогда не возьмет больше этой суммы.</p>
          </div>

          <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-slate-700 space-y-1">
            <span className="font-bold text-cyan-600 dark:text-cyan-400 font-mono text-sm">Стартовый вход M (RUB)</span>
            <p className="text-gray-600 dark:text-slate-400">Рассчитывается автоматически (5–10% от E). Робот заходит маленьким объемом на старте.</p>
          </div>

          <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-slate-700 space-y-1">
            <span className="font-bold text-rose-600 dark:text-rose-400 font-mono text-sm">Шаг падения P (%)</span>
            <p className="text-gray-600 dark:text-slate-400">На сколько процентов цена должна снизиться от предыдущей сделки для совершения докупки.</p>
          </div>

          <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-slate-700 space-y-1">
            <span className="font-bold text-amber-600 dark:text-amber-400 font-mono text-sm">Множитель C (0.1 - 1.0)</span>
            <p className="text-gray-600 dark:text-slate-400">Коэффициент объема следующей докупки относительно предыдущей (например, 0.8 = 80%).</p>
          </div>

          <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-slate-700 space-y-1">
            <span className="font-bold text-emerald-600 dark:text-emerald-400 font-mono text-sm">Тейк-профит Z (%)</span>
            <p className="text-gray-600 dark:text-slate-400">Процент прибыли от средней цены, при достижении которого робот продает всю позицию в плюс.</p>
          </div>

          <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-slate-700 space-y-1">
            <span className="font-bold text-purple-600 dark:text-purple-400 font-mono text-sm">Тип заявки (Market / Limit)</span>
            <p className="text-gray-600 dark:text-slate-400">Market — быстро по рынку. Limit — точная заявка в стакан биржи без проскальзываний.</p>
          </div>
        </div>
      </div>

      {/* SECTION 3: HOW TO GET BCS REFRESH TOKEN */}
      <div className="p-6 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-slate-800 rounded-3xl space-y-4 shadow-xs transition-colors">
        <div className="flex items-center gap-3 text-amber-600 dark:text-amber-400 font-bold text-base">
          <KeyRound className="w-5 h-5" />
          <span>3. Как получить Refresh Token в БКС Мир Инвестиций?</span>
        </div>

        <ol className="space-y-3 text-xs text-gray-700 dark:text-slate-300 list-decimal list-inside leading-relaxed">
          <li>Откройте личный кабинет или веб-версию терминала БКС (<strong className="text-gray-900 dark:text-white">trade-api.bcs.ru</strong> / <strong className="text-gray-900 dark:text-white">be.broker.ru</strong>).</li>
          <li>Перейдите в раздел <strong className="dark:text-white">Настройки / API ключи / Токены</strong>.</li>
          <li>Сгенерируйте <strong className="text-indigo-600 dark:text-indigo-400">Refresh Token</strong> (он действует до 90 дней).</li>
          <li>Вставьте полученный токен в приложении Botik во вкладке <strong className="dark:text-white">"БКС Токен"</strong>. Токен сохранится в файл <code className="text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-950/60 px-1 py-0.5 rounded">long_bot_config.json</code>.</li>
        </ol>

        <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800/60 text-xs text-amber-900 dark:text-amber-300">
          ⚠️ <strong>Безопасность:</strong> Никогда не передавайте ваш токен посторонним лицам. Бот использует его исключительно для совершения сделок по вашей стратегии через официальный шлюз БКС.
        </div>
      </div>

      {/* SECTION 4: RUNNING STANDALONE PYTHON ROBOT */}
      <div className="p-6 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-slate-800 rounded-3xl space-y-4 shadow-xs transition-colors">
        <div className="flex items-center gap-3 text-indigo-600 dark:text-indigo-400 font-bold text-base">
          <Terminal className="w-5 h-5" />
          <span>4. Как запустить оригинальный скрипт на ПК или VPS?</span>
        </div>

        <p className="text-sm text-gray-700 dark:text-slate-300 leading-relaxed">
          Вы можете скачать готовый файл конфигурации и запустить оригинальный Python-скрипт <code className="text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-950/60 px-1 py-0.5 rounded font-bold font-mono">martingale_v3.py</code> в терминале:
        </p>

        <div className="p-4 rounded-2xl bg-gray-900 dark:bg-slate-950 text-gray-100 font-mono text-xs space-y-2 border border-transparent dark:border-slate-800">
          <div className="text-gray-400 dark:text-slate-400"># 1. Установка необходимых библиотек Python:</div>
          <div className="text-emerald-400">pip install requests websocket-client urllib3</div>
          <div className="text-gray-400 dark:text-slate-400 pt-2"># 2. Запуск одного робота:</div>
          <div className="text-white">python martingale_v3.py</div>
          <div className="text-gray-400 dark:text-slate-400 pt-2"># 3. Или запуск параллельного менеджера:</div>
          <div className="text-white">python run_all_bots.py</div>
        </div>
      </div>

    </div>
  );
};
