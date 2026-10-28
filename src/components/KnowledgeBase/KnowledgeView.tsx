import React, { useState, useEffect } from 'react';
import { 
  BookOpen, 
  HelpCircle, 
  KeyRound, 
  Layers, 
  CheckCircle2, 
  AlertTriangle,
  Lightbulb,
  TrendingDown,
  TrendingUp,
  Target,
  Activity,
  Sliders,
  ShieldAlert,
  Cpu,
  BarChart2,
  Clock,
  ArrowUpDown,
  Building2,
  ExternalLink,
  ShieldCheck,
  Zap,
  Filter,
  Sparkles,
  Loader2
} from 'lucide-react';
import confetti from 'canvas-confetti';
import { User } from '../../types/auth';
import { bonusApiService } from '../../services/bonusApiService';
import { playNotificationChime } from '../../utils/notificationSound';

type SectionCategory = 'all' | 'antigeil' | 'multik' | 'brokers';

interface KnowledgeViewProps {
  currentUser?: User | null;
  onUserUpdate?: (user: User) => void;
  onNavigateToWallet?: () => void;
}

export const KnowledgeView: React.FC<KnowledgeViewProps> = ({
  currentUser,
  onUserUpdate,
  onNavigateToWallet
}) => {
  const [activeCategory, setActiveCategory] = useState<SectionCategory>('all');
  const [selectedBrokerTab, setSelectedBrokerTab] = useState<'all' | 'bcs' | 'tinkoff' | 'finam' | 'alor'>('all');
  const [isClaiming, setIsClaiming] = useState(false);
  const [isCheckingStatus, setIsCheckingStatus] = useState<boolean>(Boolean(currentUser?.id));
  const [claimSuccess, setClaimSuccess] = useState(false);
  const [claimMessage, setClaimMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!currentUser?.id) {
      setIsCheckingStatus(false);
      return;
    }

    let isMounted = true;
    bonusApiService.getStatus()
      .then((status) => {
        if (!isMounted) return;
        if (status?.activities) {
          const guideActivity = status.activities.find((a) => a.code === 'READ_GUIDE');
          if (guideActivity?.completed) {
            setClaimSuccess(true);
            setClaimMessage('Начислено +30 бонусов на кошелек!');
          }
        }
      })
      .catch((err) => {
        console.warn('[KnowledgeView] Failed to check guide reward status:', err);
      })
      .finally(() => {
        if (isMounted) setIsCheckingStatus(false);
      });

    return () => {
      isMounted = false;
    };
  }, [currentUser?.id]);

  const handleClaimReward = async () => {
    setIsClaiming(true);
    setClaimMessage(null);
    try {
      const res = await bonusApiService.readGuide();
      const awarded = res.result ? res.result.awarded : res.success;
      if (awarded) {
        confetti({ particleCount: 75, spread: 70, origin: { y: 0.6 } });
        playNotificationChime('success');
        setClaimSuccess(true);
        setClaimMessage('🎉 Начислено +30 бонусов на кошелек!');
        if (res.user && onUserUpdate) {
          onUserUpdate(res.user);
        }
      } else {
        setClaimSuccess(true);
        setClaimMessage(res.result?.message || res.message || 'Начислено +30 бонусов на кошелек!');
        if (res.user && onUserUpdate) {
          onUserUpdate(res.user);
        }
      }
    } catch (e: any) {
      setClaimMessage(e.message || 'Ошибка сети');
    } finally {
      setIsClaiming(false);
    }
  };

  const categories = [
    { id: 'all', label: 'Все темы', count: 5 },
    { id: 'antigeil', label: 'Antigeil', count: 2, color: 'text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-950/70 border-indigo-200 dark:border-indigo-800' },
    { id: 'multik', label: 'Multik', count: 2, color: 'text-purple-600 dark:text-purple-400 bg-purple-50 dark:bg-purple-950/70 border-purple-200 dark:border-purple-800' },
    { id: 'brokers', label: 'Брокеры', count: 1, color: 'text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/70 border-amber-200 dark:border-amber-800' },
  ];

  const showAntigeil = activeCategory === 'all' || activeCategory === 'antigeil';
  const showMultik = activeCategory === 'all' || activeCategory === 'multik';
  const showBrokers = activeCategory === 'all' || activeCategory === 'brokers';

  return (
    <div className="max-w-4xl mx-auto py-6 px-4 sm:px-6 space-y-8">
      
      {/* HEADER */}
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2.5">
          <BookOpen className="w-6 h-6 text-indigo-600 dark:text-indigo-400" />
          <span>База знаний: Все что нужно для быстрого старта</span>
        </h1>
        <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
          Простые и понятные объяснения для новичков и опытных трейдеров без лишних усложнений
        </p>
      </div>

      {/* BONUS PROMO BANNER */}
      {currentUser && (
        <div className="p-4 rounded-2xl bg-gradient-to-r from-amber-500/10 via-yellow-500/10 to-amber-500/10 border border-amber-300/40 dark:border-amber-500/30 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-500 text-white flex items-center justify-center shrink-0 shadow-xs">
              <Sparkles className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold text-amber-900 dark:text-amber-200">
                  Бонусная программа онбординга
                </span>
                <span className="px-2 py-0.5 rounded-full bg-amber-200/60 dark:bg-amber-900/60 text-amber-800 dark:text-amber-300 text-[10px] font-black">
                  +30 баллов
                </span>
              </div>
              <p className="text-xs text-amber-800/90 dark:text-amber-300/80 mt-0.5">
                Изучите материалы базы знаний и получите 30 баллов на внутренний кошелек BOTIK.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 self-end sm:self-center shrink-0">
            {isCheckingStatus ? (
              <div className="flex items-center gap-1.5 px-3 py-2 text-xs text-amber-700/80 dark:text-amber-300/80 font-medium">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Проверка...</span>
              </div>
            ) : claimSuccess || claimMessage ? (
              <div className="text-xs font-bold text-emerald-600 dark:text-emerald-400 flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4 text-emerald-500" />
                <span>{claimMessage || 'Начислено +30 бонусов на кошелек!'}</span>
              </div>
            ) : (
              <button
                type="button"
                onClick={handleClaimReward}
                disabled={isClaiming}
                className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-white font-bold text-xs flex items-center gap-1.5 shadow-2xs transition-all cursor-pointer disabled:opacity-50"
              >
                {isClaiming ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                <span>Забрать +30 баллов</span>
              </button>
            )}

            {onNavigateToWallet && (
              <button
                type="button"
                onClick={onNavigateToWallet}
                className="px-3 py-2 rounded-xl bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-gray-700 dark:text-slate-200 hover:bg-gray-50 text-xs font-semibold transition-colors cursor-pointer"
              >
                В кошелек
              </button>
            )}
          </div>
        </div>
      )}

      {/* CATEGORY FILTER TABS */}
      <div className="flex flex-wrap items-center gap-2 p-1.5 bg-gray-100/80 dark:bg-slate-800/80 backdrop-blur rounded-2xl border border-gray-200/80 dark:border-transparent">
        {categories.map((cat) => {
          const isActive = activeCategory === cat.id;
          return (
            <button
              key={cat.id}
              onClick={() => setActiveCategory(cat.id as SectionCategory)}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold flex items-center gap-2 transition-all ${
                isActive
                  ? 'bg-white dark:bg-slate-900 text-gray-900 dark:text-white shadow-xs border border-gray-200/80 dark:border-slate-700'
                  : 'text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white hover:bg-white/50 dark:hover:bg-slate-700/50'
              }`}
            >
              <span>{cat.label}</span>
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] ${
                isActive 
                  ? 'bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300' 
                  : 'bg-gray-200/60 dark:bg-slate-700/60 text-gray-500 dark:text-slate-400'
              }`}>
                {cat.count}
              </span>
            </button>
          );
        })}
      </div>

      {/* ========================================================================= */}
      {/* SUBSECTION 1: ANTIGEIL */}
      {/* ========================================================================= */}
      {showAntigeil && (
        <div className="space-y-6 animate-fadeIn">
          
          {/* Subheader Banner */}
          <div className="flex items-center justify-between pb-2 border-b border-indigo-100 dark:border-indigo-950/80">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-indigo-50 dark:bg-indigo-950/70 text-indigo-600 dark:text-indigo-400 flex items-center justify-center border border-indigo-200/80 dark:border-indigo-800/80">
                <Zap className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-lg font-bold text-gray-900 dark:text-white">
                  Подраздел: Antigeil
                </h2>
                <p className="text-xs text-gray-500 dark:text-slate-400">
                  Стратегия усреднения позиции с понижающимся шагом объема и быстрым тейк-профитом
                </p>
              </div>
            </div>
            <span className="hidden sm:inline-flex px-2.5 py-1 rounded-full text-[11px] font-medium bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 border border-indigo-200/70 dark:border-indigo-800">
              2 статьи
            </span>
          </div>

          {/* ITEM 1: ANTIGEIL HOW IT WORKS */}
          <div className="p-6 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-3xl space-y-4 shadow-xs transition-colors">
            <div className="flex items-center gap-3 text-indigo-600 dark:text-indigo-400 font-bold text-base">
              <Lightbulb className="w-5 h-5 shrink-0" />
              <span>1. Как работает стратегия робота Antigeil на пальцах?</span>
            </div>
            <p className="text-sm text-gray-700 dark:text-slate-300 leading-relaxed">
              Представьте, что вы хотите купить яблоки. Вы купили 1 яблоко за 100 ₽. Если цена яблок упала до 80 ₽, вы покупаете еще 1 яблоко. Теперь у вас 2 яблока общей стоимостью 180 ₽, а значит средняя цена одного яблока стала <strong className="text-gray-900 dark:text-white">90 ₽</strong>!
            </p>
            <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/70 border border-gray-200 dark:border-transparent text-xs text-gray-700 dark:text-slate-300 space-y-2 font-mono">
              <div className="text-indigo-600 dark:text-indigo-400 font-bold font-sans text-sm">В чем выгода:</div>
              <div>• Без усреднения: нужно ждать пока цена вырастет обратно до 101 ₽ (рост +26%).</div>
              <div>• С усреднением Антимартингейла: достаточно роста всего лишь до 91 ₽ (рост +13%), чтобы зафиксировать прибыль!</div>
            </div>
          </div>

          {/* ITEM 2: ANTIGEIL PARAMETERS */}
          <div className="p-6 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-3xl space-y-4 shadow-xs transition-colors">
            <div className="flex items-center gap-3 text-indigo-600 dark:text-indigo-400 font-bold text-base">
              <Layers className="w-5 h-5 shrink-0" />
              <span>2. Что значат параметры в роботе Antigeil</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent space-y-1">
                <span className="font-bold text-indigo-600 dark:text-indigo-400 font-mono text-sm">Кошелек E (RUB)</span>
                <p className="text-gray-600 dark:text-slate-400">Максимальный бюджет, выделенный роботу. Робот никогда не возьмет больше этой суммы.</p>
              </div>

              <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent space-y-1">
                <span className="font-bold text-cyan-600 dark:text-cyan-400 font-mono text-sm">Стартовый вход M (RUB)</span>
                <p className="text-gray-600 dark:text-slate-400">Рассчитывается автоматически (5–10% от E). Робот заходит маленьким объемом на старте.</p>
              </div>

              <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent space-y-1">
                <span className="font-bold text-rose-600 dark:text-rose-400 font-mono text-sm">Шаг падения P (%)</span>
                <p className="text-gray-600 dark:text-slate-400">На сколько процентов цена должна снизиться от предыдущей сделки для совершения докупки.</p>
              </div>

              <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent space-y-1">
                <span className="font-bold text-amber-600 dark:text-amber-400 font-mono text-sm">Множитель C (0.1 - 1.0)</span>
                <p className="text-gray-600 dark:text-slate-400">Коэффициент объема следующей докупки относительно предыдущей (например, 0.8 = 80%).</p>
              </div>

              <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent space-y-1">
                <span className="font-bold text-emerald-600 dark:text-emerald-400 font-mono text-sm">Тейк-профит Z (%)</span>
                <p className="text-gray-600 dark:text-slate-400">Процент прибыли от средней цены, при достижении которого робот продает всю позицию в плюс.</p>
              </div>

              <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent space-y-1">
                <span className="font-bold text-purple-600 dark:text-purple-400 font-mono text-sm">Тип заявки (Market / Limit)</span>
                <p className="text-gray-600 dark:text-slate-400">Market — мгновенно по рынку (в аукционах ожидает 10:00). Limit — точная заявка в стакан (разрешена и в аукционах открытия/закрытия).</p>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* SUBSECTION 2: MULTIK */}
      {/* ========================================================================= */}
      {showMultik && (
        <div className="space-y-6 animate-fadeIn">
          
          {/* Subheader Banner */}
          <div className="flex items-center justify-between pb-2 border-b border-purple-100 dark:border-purple-950/80">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-purple-50 dark:bg-purple-950/70 text-purple-600 dark:text-purple-400 flex items-center justify-center border border-purple-200/80 dark:border-purple-800/80">
                <Cpu className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-lg font-bold text-gray-900 dark:text-white">
                  Подраздел: Multik
                </h2>
                <p className="text-xs text-gray-500 dark:text-slate-400">
                  Мульти-индикаторная трендовая торговля по скользящим средним (MA), импульсу MACD и перекупленности RSI
                </p>
              </div>
            </div>
            <span className="hidden sm:inline-flex px-2.5 py-1 rounded-full text-[11px] font-medium bg-purple-50 dark:bg-purple-950/60 text-purple-600 dark:text-purple-400 border border-purple-200/70 dark:border-purple-800">
              2 статьи
            </span>
          </div>

          {/* ITEM 3: MULTIK HOW IT WORKS */}
          <div className="p-6 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-3xl space-y-4 shadow-xs transition-colors">
            <div className="flex items-center gap-3 text-purple-600 dark:text-purple-400 font-bold text-base">
              <Activity className="w-5 h-5 shrink-0" />
              <span>3. Как работает стратегия робота Multik на пальцах?</span>
            </div>
            
            <p className="text-sm text-gray-700 dark:text-slate-300 leading-relaxed">
              Если Antigeil работает по принципу математического усреднения цены при просадке, то <strong className="text-gray-900 dark:text-white">Multik</strong> — это умный трендовый робот на основе технического анализа. Он не входит в рынок наугад: бот непрерывно сканирует свечной график и ищет подтвержденные рыночные сигналы от индикаторов.
            </p>

            <div className="p-4 rounded-2xl bg-purple-50/70 dark:bg-purple-950/40 border border-purple-100 dark:border-purple-800/50 text-xs text-gray-700 dark:text-slate-300 space-y-3">
              <div className="text-purple-700 dark:text-purple-300 font-bold font-sans text-sm flex items-center gap-2">
                <Zap className="w-4 h-4" />
                Простая аналогия с серфером:
              </div>
              <p className="leading-relaxed">
                Представьте серфера на океанском побережье. Он не прыгает в воду без волн. Серфер следит за направлением ветра, высотой гребня и течением — в нашем случае это <strong className="text-gray-900 dark:text-white">Скользящие средние (MA)</strong>, импульс <strong className="text-gray-900 dark:text-white">MACD</strong> и сила покупателей <strong className="text-gray-900 dark:text-white">RSI</strong>.
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1 font-mono text-[11px]">
                <div className="p-2.5 rounded-xl bg-white/80 dark:bg-slate-800/80 border border-purple-200/60 dark:border-transparent">
                  <span className="font-bold text-indigo-600 dark:text-indigo-400 block font-sans">Скользящие (MA)</span>
                  Показывают общее направление тренда (куда дует ветер).
                </div>
                <div className="p-2.5 rounded-xl bg-white/80 dark:bg-slate-800/80 border border-purple-200/60 dark:border-transparent">
                  <span className="font-bold text-cyan-600 dark:text-cyan-400 block font-sans">Импульс (MACD)</span>
                  Показывает силу и ускорение волны в моменте.
                </div>
                <div className="p-2.5 rounded-xl bg-white/80 dark:bg-slate-800/80 border border-purple-200/60 dark:border-transparent">
                  <span className="font-bold text-emerald-600 dark:text-emerald-400 block font-sans">Сила рынка (RSI)</span>
                  Предупреждает о перегреве цен (не пора ли сойти с волны).
                </div>
              </div>
            </div>

            <p className="text-xs text-gray-600 dark:text-slate-400">
              Как только индикаторы подают согласованный сигнал, Multik входит в позицию (покупка при росте или шорт при падении), а при смене тренда или срабатывании условий тейк-профита быстро фиксирует результат.
            </p>
          </div>

          {/* ITEM 4: MULTIK PARAMETERS */}
          <div className="p-6 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-3xl space-y-4 shadow-xs transition-colors">
            <div className="flex items-center gap-3 text-purple-600 dark:text-purple-400 font-bold text-base">
              <Sliders className="w-5 h-5 shrink-0" />
              <span>4. Что значат параметры в роботе Multik</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent space-y-1">
                <span className="font-bold text-purple-600 dark:text-purple-400 font-mono text-sm">Направление сделок (Long / Short / Both)</span>
                <p className="text-gray-600 dark:text-slate-400">Long — только покупки при росте. Short — открытие коротких позиций на падении. Both — двусторонняя торговля со сменой позиции.</p>
              </div>

              <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent space-y-1">
                <span className="font-bold text-indigo-600 dark:text-indigo-400 font-mono text-sm">Таймфрейм свечей (M1, M5, M15, M30, H1, D)</span>
                <p className="text-gray-600 dark:text-slate-400">Интервал свечи для расчета индикаторов. M1–M5 подходят для активного скальпинга, а M15–H1 дают более чистые и надежные трендовые сигналы.</p>
              </div>

              <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent space-y-1">
                <span className="font-bold text-cyan-600 dark:text-cyan-400 font-mono text-sm">Скользящие средние (Fast MA / Slow MA)</span>
                <p className="text-gray-600 dark:text-slate-400">Периоды быстрой и медленной MA (например, 9 и 21). При пересечении снизу вверх возникает сигнал на покупку, сверху вниз — на продажу.</p>
              </div>

              <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent space-y-1">
                <span className="font-bold text-amber-600 dark:text-amber-400 font-mono text-sm">Индикатор MACD (Fast, Slow, Signal)</span>
                <p className="text-gray-600 dark:text-slate-400">Оценивает схождение/расхождение скользящих и гистограмму. Подтверждает зарождение сильного рыночного импульса.</p>
              </div>

              <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent space-y-1">
                <span className="font-bold text-emerald-600 dark:text-emerald-400 font-mono text-sm">Индикатор RSI (Период, 70/30)</span>
                <p className="text-gray-600 dark:text-slate-400">Индекс перекупленности и перепроданности. Помогает вовремя войти от границы перепроданности и не заходить на пике эйфории.</p>
              </div>

              <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent space-y-1">
                <span className="font-bold text-blue-600 dark:text-blue-400 font-mono text-sm">Режим объединения сигналов (Combine Mode)</span>
                <p className="text-gray-600 dark:text-slate-400">Any — вход по любому индикатору. All — строгий вход только при одновременном согласии всех индикаторов (высокая надежность). Majority — по большинству.</p>
              </div>

              <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent space-y-1">
                <span className="font-bold text-rose-600 dark:text-rose-400 font-mono text-sm">Дневной лимит убытка (Daily Loss Limit)</span>
                <p className="text-gray-600 dark:text-slate-400">Сумма в рублях. Если дневная просадка достигает этого значения, бот автоматически останавливает торговлю до следующего торгового дня.</p>
              </div>

              <div className="p-3.5 rounded-2xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent space-y-1">
                <span className="font-bold text-teal-600 dark:text-teal-400 font-mono text-sm">Макс. доля позиции (% от бюджета)</span>
                <p className="text-gray-600 dark:text-slate-400">Ограничивает максимальный объем капитала, который может быть задействован в одной открытой позиции.</p>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* SUBSECTION 3: BROKERS */}
      {/* ========================================================================= */}
      {showBrokers && (
        <div className="space-y-6 animate-fadeIn">
          
          {/* Subheader Banner */}
          <div className="flex items-center justify-between pb-2 border-b border-amber-100 dark:border-amber-950/80">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-amber-50 dark:bg-amber-950/70 text-amber-600 dark:text-amber-400 flex items-center justify-center border border-amber-200/80 dark:border-amber-800/80">
                <Building2 className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-lg font-bold text-gray-900 dark:text-white">
                  Подраздел: Брокеры
                </h2>
                <p className="text-xs text-gray-500 dark:text-slate-400">
                  Инструкции по безопасному выпуску торговых токенов и ключей API: БКС, Т-Банк, Финам, Алор
                </p>
              </div>
            </div>
            <span className="hidden sm:inline-flex px-2.5 py-1 rounded-full text-[11px] font-medium bg-amber-50 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400 border border-amber-200/70 dark:border-amber-800">
              4 брокера
            </span>
          </div>

          {/* ITEM 5: HOW TO GET REFRESH TOKEN */}
          <div className="p-6 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-3xl space-y-5 shadow-xs transition-colors">
            <div className="flex items-center gap-3 text-amber-600 dark:text-amber-400 font-bold text-base">
              <KeyRound className="w-5 h-5 shrink-0" />
              <span>5. Как получить Refresh Token у брокера?</span>
            </div>

            <p className="text-sm text-gray-700 dark:text-slate-300">
              Для безопасного подключения робота к торгам вам понадобится API-токен вашего брокера. Бот использует официальные шлюзы и защищенное шифрование.
            </p>

            {/* BROKER TABS FILTER */}
            <div className="flex flex-wrap gap-2 pt-1">
              {[
                { id: 'all', label: 'Все брокеры' },
                { id: 'bcs', label: 'БКС Мир Инвестиций' },
                { id: 'tinkoff', label: 'Т-Банк (Т-Инвестиции)' },
                { id: 'finam', label: 'Финам (Trade API)' },
                { id: 'alor', label: 'Алор Брокер' },
              ].map(tab => (
                <button
                  key={tab.id}
                  onClick={() => setSelectedBrokerTab(tab.id as any)}
                  className={`px-3 py-1.5 rounded-xl text-xs font-medium transition-all ${
                    selectedBrokerTab === tab.id
                      ? 'bg-amber-500 text-white shadow-xs'
                      : 'bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 hover:bg-gray-200 dark:hover:bg-slate-700'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {/* BROKERS LIST */}
            <div className="space-y-4">
              
              {/* BCS */}
              {(selectedBrokerTab === 'all' || selectedBrokerTab === 'bcs') && (
                <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200 dark:border-transparent space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <div className="w-6 h-6 rounded-lg bg-blue-600 text-white font-bold flex items-center justify-center text-xs">
                        Б
                      </div>
                      <h3 className="font-bold text-sm text-gray-900 dark:text-white">БКС Мир Инвестиций</h3>
                    </div>
                    <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 border border-blue-200 dark:border-blue-900">
                      Срок: 90 дней
                    </span>
                  </div>
                  <ol className="space-y-1.5 text-xs text-gray-700 dark:text-slate-300 list-decimal list-inside leading-relaxed">
                    <li>Откройте личный кабинет или веб-терминал БКС (<strong className="text-gray-900 dark:text-white">bcs.ru</strong>).</li>
                    <li>Перейдите в <strong className="text-gray-900 dark:text-white">Настройки → API-интеграции</strong> (или Профиль → Счета и тарифы → Токены API).</li>
                    <li>Нажмите «Создать токен» и скопируйте предоставленный <strong className="text-indigo-600 dark:text-indigo-400">Refresh Token</strong>.</li>
                    <li>Вставьте полученный токен во вкладке <strong className="text-gray-900 dark:text-white">«Мои токены»</strong> (выбрав БКС).</li>
                  </ol>
                  <p className="text-[11px] text-gray-500 dark:text-slate-400">
                    💡 Робот автоматически обновляет активную торговую сессию каждые 24 часа с помощью вашего Refresh Token.
                  </p>
                </div>
              )}

              {/* T-BANK (TINKOFF) */}
              {(selectedBrokerTab === 'all' || selectedBrokerTab === 'tinkoff') && (
                <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200 dark:border-transparent space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <div className="w-6 h-6 rounded-lg bg-yellow-400 text-black font-black flex items-center justify-center text-xs">
                        Т
                      </div>
                      <h3 className="font-bold text-sm text-gray-900 dark:text-white">Т-Банк Инвестиции (Т-Инвестиции)</h3>
                    </div>
                    <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-yellow-50 dark:bg-yellow-950/60 text-yellow-700 dark:text-yellow-400 border border-yellow-200 dark:border-yellow-900">
                      Бессрочный
                    </span>
                  </div>
                  <ol className="space-y-1.5 text-xs text-gray-700 dark:text-slate-300 list-decimal list-inside leading-relaxed">
                    <li>Откройте веб-кабинет Т-Банк Инвестиции на компьютере (<strong className="text-gray-900 dark:text-white">tinkoff.ru/invest</strong>).</li>
                    <li>Перейдите в <strong className="text-gray-900 dark:text-white">«Настройки» профиля</strong> и прокрутите вниз до блока <strong className="text-gray-900 dark:text-white">«Токены OpenAPI»</strong>.</li>
                    <li>Нажмите <strong className="text-indigo-600 dark:text-indigo-400">«Выпустить токен»</strong> и обязательно выберите уровень доступа <strong className="text-gray-900 dark:text-white">«Полный доступ»</strong> (для совершения торговых сделок).</li>
                    <li>Скопируйте сгенерированный токен формата <code className="px-1.5 py-0.5 rounded bg-gray-200 dark:bg-slate-700 font-mono text-[11px]">t.xxxx</code> и сохраните во вкладке <strong className="text-gray-900 dark:text-white">«Мои токены»</strong>.</li>
                  </ol>
                  <p className="text-[11px] text-gray-500 dark:text-slate-400">
                    💡 Токен бессрочный и действует до тех пор, пока вы не отзовете его в кабинете Т-Банка.
                  </p>
                </div>
              )}

              {/* FINAM */}
              {(selectedBrokerTab === 'all' || selectedBrokerTab === 'finam') && (
                <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200 dark:border-transparent space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <div className="w-6 h-6 rounded-lg bg-orange-600 text-white font-bold flex items-center justify-center text-xs">
                        Ф
                      </div>
                      <h3 className="font-bold text-sm text-gray-900 dark:text-white">Финам (Trade API)</h3>
                    </div>
                    <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-orange-50 dark:bg-orange-950/60 text-orange-600 dark:text-orange-400 border border-orange-200 dark:border-orange-900">
                      По регламенту Финам
                    </span>
                  </div>
                  <ol className="space-y-1.5 text-xs text-gray-700 dark:text-slate-300 list-decimal list-inside leading-relaxed">
                    <li>Войдите в личный кабинет Финам (<strong className="text-gray-900 dark:text-white">finam.ru</strong>) или сервис автоследования Comon.</li>
                    <li>Перейдите в раздел управления торговым доступом <strong className="text-gray-900 dark:text-white">«Trade API»</strong>.</li>
                    <li>Сгенерируйте секретный торговый ключ (<strong className="text-indigo-600 dark:text-indigo-400">Secret Key / tapi_sk_...</strong>) с правами на отправку торговых поручений.</li>
                    <li>Скопируйте ключ и вставьте во вкладке <strong className="text-gray-900 dark:text-white">«Мои токены»</strong> для брокера Финам.</li>
                  </ol>
                </div>
              )}

              {/* ALOR */}
              {(selectedBrokerTab === 'all' || selectedBrokerTab === 'alor') && (
                <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200 dark:border-transparent space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <div className="w-6 h-6 rounded-lg bg-red-600 text-white font-bold flex items-center justify-center text-xs">
                        А
                      </div>
                      <h3 className="font-bold text-sm text-gray-900 dark:text-white">Алор Брокер (Alor Open API)</h3>
                    </div>
                    <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-red-50 dark:bg-red-950/60 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900">
                      Постоянный Refresh Token
                    </span>
                  </div>
                  <ol className="space-y-1.5 text-xs text-gray-700 dark:text-slate-300 list-decimal list-inside leading-relaxed">
                    <li>Войдите в личный кабинет на официальном сайте Алор Брокер (<strong className="text-gray-900 dark:text-white">alor.ru</strong>).</li>
                    <li>Откройте раздел <strong className="text-gray-900 dark:text-white">«Alor Open API»</strong>.</li>
                    <li>Зарегистрируйте приложение и получите постоянный <strong className="text-indigo-600 dark:text-indigo-400">Refresh Token</strong> для торгового шлюза.</li>
                    <li>Вставьте полученный токен в приложении в разделе <strong className="text-gray-900 dark:text-white">«Мои токены»</strong>.</li>
                  </ol>
                </div>
              )}

            </div>

            <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-transparent text-xs text-amber-900 dark:text-amber-300 flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div className="leading-relaxed">
                <strong>Безопасность:</strong> Никогда не передавайте ваши токены третьим лицам. Бот использует защищенное соединение и взаимодействует напрямую с официальными API биржевых брокеров. Вы также можете использовать режим <strong>«Демо-симулятор MOEX ISS»</strong> для тренировки без токенов брокера.
              </div>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};
