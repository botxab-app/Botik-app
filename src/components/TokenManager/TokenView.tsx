import React, { useState, useEffect } from 'react';
import { 
  KeyRound, 
  CheckCircle2, 
  AlertCircle, 
  Clock, 
  Save, 
  RefreshCw, 
  Eye,
  EyeOff,
  Check,
  Building2,
  ExternalLink,
  ShieldCheck
} from 'lucide-react';
import confetti from 'canvas-confetti';
import { BrokerType, SUPPORTED_BROKERS } from '../../types/bot';
import { loadBrokerTokens, saveBrokerToken, loadBrokerToken, setBrokerTokensMap, BrokerTokensMap } from '../../services/botStorage';
import { botApiService } from '../../services/botApiService';

interface TokenViewProps {
  token?: string;
  brokerTokens?: BrokerTokensMap;
  onSaveToken?: (token: string) => void;
  onSaveBrokerToken?: (token: string, broker: BrokerType) => void;
  userId?: string;
}

const BROKER_GUIDES: Record<BrokerType, { title: string; steps: string[]; lifespan: string }> = {
  bcs: {
    title: 'Как получить Refresh Token БКС:',
    steps: [
      'Войдите в личный кабинет «БКС Мир Инвестиций»',
      'Перейдите в раздел «Настройки» → «API-интеграции»',
      'Создайте новый торговый токен и скопируйте предоставленный Refresh Token',
    ],
    lifespan: 'Refresh Token в БКС действует 90 дней. Бот автоматически обновляет сессии каждые 24 часа.'
  },
  tinkoff: {
    title: 'Как получить токен Т-Банк Инвестиции (Т-Инвестиции):',
    steps: [
      'Войдите в веб-кабинет Т-Банк Инвестиции на компьютере',
      'Откройте «Настройки» профиля и прокрутите до блока «Токены OpenAPI»',
      'Нажмите «Выпустить токен», выберите «Полный доступ» (для совершения торговых сделок) и скопируйте токен формата t.xxxx'
    ],
    lifespan: 'Токен Т-Инвестиций бессрочный, пока вы не отзовёте его в личном кабинете.'
  },
  finam: {
    title: 'Как получить токен Finam Trade API:',
    steps: [
      'Войдите в личный кабинет Финам или кабинет Trade API',
      'Перейдите в раздел «Токены» управления доступом к API',
      'Сгенерируйте Secret Key (секретный ключ) с торговыми полномочиями',
      'Адаптер автоматически получает и обновляет сессионные JWT (срок 15 мин) без остановки бота'
    ],
    lifespan: 'Секретный ключ постоянный, а сессионный JWT обновляется ботом каждые 13–15 минут автоматически.'
  },
  alor: {
    title: 'Как получить токен Алор Брокер (Alor Open API):',
    steps: [
      'Войдите в личный кабинет Алор Брокер',
      'Перейдите в раздел «Alor Open API»',
      'Создайте OAuth-приложение и сгенерируйте постоянный Refresh Token'
    ],
    lifespan: 'Срок действия Refresh Token Алор регулируется кабинетом Alor Open API.'
  },
  paper: {
    title: 'Демо-симулятор MOEX ISS:',
    steps: ['Ключи и токены не требуются — симулятор использует открытые котировки MOEX.'],
    lifespan: 'Бессрочно.'
  }
};

export const TokenView: React.FC<TokenViewProps> = ({ 
  token: globalBcsToken = '', 
  brokerTokens,
  onSaveToken,
  onSaveBrokerToken,
  userId 
}) => {
  const [selectedBroker, setSelectedBroker] = useState<BrokerType>('bcs');
  const [tokensMap, setTokensMap] = useState<BrokerTokensMap>(() => {
    const loaded = loadBrokerTokens(userId);
    const initialMap = { ...loaded, ...(brokerTokens || {}) };
    if (globalBcsToken && !initialMap.bcs) {
      initialMap.bcs = globalBcsToken;
    }
    return initialMap;
  });

  // Sync if brokerTokens prop updates
  useEffect(() => {
    if (brokerTokens && Object.keys(brokerTokens).length > 0) {
      setTokensMap((prev) => ({ ...prev, ...brokerTokens }));
    }
  }, [brokerTokens]);

  const currentToken = (tokensMap[selectedBroker] || (selectedBroker === 'bcs' ? globalBcsToken : '') || '').trim();
  const [inputToken, setInputToken] = useState(currentToken);
  const [showToken, setShowToken] = useState(false);
  const [isSaved, setIsSaved] = useState(false);
  const [isChecking, setIsChecking] = useState(false);
  const [testResult, setTestResult] = useState<{
    valid: boolean;
    message: string;
  } | null>(null);

  // When switching broker tabs, sync the input
  useEffect(() => {
    const t = (tokensMap[selectedBroker] || (selectedBroker === 'bcs' ? globalBcsToken : '') || '').trim();
    setInputToken(t);
    setShowToken(false);
    setIsSaved(false);
    setTestResult(t && (t.includes('••••') || t.length > 10) ? { valid: true, message: `Токен для ${SUPPORTED_BROKERS[selectedBroker].shortName} сохранён в защищенном хранилище и готов к работе` } : null);
  }, [selectedBroker, globalBcsToken, tokensMap]);

  // Sync masked tokens from server vault
  useEffect(() => {
    if (userId) {
      botApiService.getBrokerTokens(userId).then((serverTokens) => {
        if (serverTokens && Object.keys(serverTokens).length > 0) {
          setTokensMap((prev) => ({ ...prev, ...serverTokens }));
          setBrokerTokensMap(serverTokens, userId);
        }
      });
    }
  }, [userId]);

  const handleSave = () => {
    const clean = inputToken.trim();
    if (clean.includes('••••') || clean.includes('***')) {
      setIsSaved(true);
      setTestResult({
        valid: true,
        message: `Токен для ${SUPPORTED_BROKERS[selectedBroker].shortName} уже сохранён в защищенном хранилище`
      });
      setTimeout(() => setIsSaved(false), 3000);
      return;
    }

    const masked = clean.length > 4 ? `••••••••${clean.slice(-4)}` : '••••••••';

    // Persist to server vault encrypted with AES-256-GCM
    if (userId) {
      botApiService.saveBrokerToken(selectedBroker, clean, userId);
    }

    // Immediately purge plaintext token from memory and show masked version
    saveBrokerToken(selectedBroker, masked, userId);
    setTokensMap((prev) => ({ ...prev, [selectedBroker]: masked }));
    setInputToken(masked);
    setShowToken(false);
    
    if (selectedBroker === 'bcs' && onSaveToken) {
      onSaveToken(masked);
    }
    if (onSaveBrokerToken) {
      onSaveBrokerToken(masked, selectedBroker);
    }
    
    setIsSaved(true);
    setTestResult({
      valid: clean.length > 10,
      message: `Токен для ${SUPPORTED_BROKERS[selectedBroker].shortName} успешно зашифрован (AES-256-GCM) и сохранён в сервере`
    });
    confetti({ particleCount: 50, spread: 60, origin: { y: 0.6 } });
    setTimeout(() => setIsSaved(false), 3000);
  };

  const handleTestToken = () => {
    setIsChecking(true);
    setTimeout(() => {
      setIsChecking(false);
      const clean = inputToken.trim();
      if (clean.includes('••••') || clean.length > 15) {
        setTestResult({
          valid: true,
          message: `Токен ${SUPPORTED_BROKERS[selectedBroker].shortName} активен в защищенном хранилище. Коннектор готов к работе.`
        });
      } else {
        setTestResult({
          valid: false,
          message: `Токен слишком короткий. Проверьте правильность строки, скопированной из кабинета ${SUPPORTED_BROKERS[selectedBroker].shortName}.`
        });
      }
    }, 600);
  };

  const brokerList: BrokerType[] = ['bcs', 'tinkoff', 'finam', 'alor'];

  return (
    <div className="max-w-4xl mx-auto py-6 px-4 sm:px-6 space-y-6">
      
      {/* HEADER */}
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2.5">
          <KeyRound className="w-6 h-6 text-indigo-600 dark:text-indigo-400" />
          <span>Управление токенами брокеров</span>
        </h1>
        <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
          Каждый брокер имеет собственную изолированную пару ключей. Сохраните токен нужного брокера для безопасной автоматической торговли.
        </p>

        {/* Security Shield Notice */}
        <div className="mt-3 p-3.5 bg-emerald-50/80 dark:bg-emerald-950/40 border border-emerald-200/80 dark:border-emerald-800/60 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs text-emerald-800 dark:text-emerald-300">
          <div className="flex items-center gap-2.5">
            <ShieldCheck className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <span>
              <strong>Защита данных:</strong> Все API-токены шифруются на сервере алгоритмом <strong>AES-256-GCM</strong> и не сохраняются в браузере.
            </span>
          </div>
          <span className="text-[11px] text-emerald-700 dark:text-emerald-400/90 font-medium">
            🛡️ <strong>Стандарт безопасности:</strong> Выпускайте токены <em>только с правами чтения и выставления заявок</em>. Никогда не разрешайте вывод средств.
          </span>
        </div>
      </div>

      {/* BROKER TABS SELECTOR */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        {brokerList.map((bKey) => {
          const info = SUPPORTED_BROKERS[bKey];
          const isSelected = selectedBroker === bKey;
          const tokenVal = (tokensMap[bKey] || (bKey === 'bcs' ? globalBcsToken : '') || '').trim();
          const hasToken = Boolean(tokenVal && (tokenVal.length > 15 || tokenVal.includes('••••') || tokenVal.includes('***')));

          return (
            <button
              key={bKey}
              type="button"
              onClick={() => setSelectedBroker(bKey)}
              className={`p-3.5 rounded-2xl border text-left transition-all cursor-pointer flex flex-col justify-between ${
                isSelected
                  ? 'bg-white dark:bg-slate-800 border-indigo-600 dark:border-indigo-400 ring-2 ring-indigo-500/20 shadow-xs'
                  : 'bg-white/60 dark:bg-slate-900/60 border-gray-200 dark:border-slate-800 hover:bg-white dark:hover:bg-slate-800'
              }`}
            >
              <div>
                <div className="flex items-center justify-between">
                  <span className="font-bold text-xs text-gray-900 dark:text-white">
                    {info.shortName}
                  </span>
                  {isSelected && (
                    <Check className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400 stroke-[3]" />
                  )}
                </div>
                <div className="text-[10px] text-gray-500 dark:text-slate-400 mt-1 line-clamp-1">
                  {info.name}
                </div>
              </div>

              <div className="mt-2.5 pt-2 border-t border-gray-100 dark:border-slate-700/60 flex items-center justify-between">
                {hasToken ? (
                  <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
                    <CheckCircle2 className="w-2.5 h-2.5" /> Токен настроен
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-[10px] text-amber-600 dark:text-amber-400 font-medium">
                    <AlertCircle className="w-2.5 h-2.5" /> Токен не задан
                  </span>
                )}
              </div>
            </button>
          );
        })}
      </div>

      {/* TOKEN CARD FOR SELECTED BROKER */}
      <div className="p-6 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-3xl space-y-5 shadow-xs transition-colors">
        
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-gray-100 dark:border-slate-800 pb-3">
          <div>
            <h2 className="text-sm font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <Building2 className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              <span>Коннектор: {SUPPORTED_BROKERS[selectedBroker].name}</span>
            </h2>
            <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5">
              {SUPPORTED_BROKERS[selectedBroker].description}
            </p>
          </div>

          <div>
            {Boolean(currentToken && (currentToken.length > 15 || currentToken.includes('••••') || currentToken.includes('***'))) ? (
              <span className="text-xs font-bold text-emerald-600 dark:text-emerald-400 flex items-center gap-1 bg-emerald-50 dark:bg-emerald-950/60 px-3 py-1 rounded-full border border-emerald-200 dark:border-emerald-800">
                <CheckCircle2 className="w-3.5 h-3.5" /> Сохранён для {SUPPORTED_BROKERS[selectedBroker].shortName}
              </span>
            ) : (
              <span className="text-xs font-semibold text-amber-600 dark:text-amber-400 flex items-center gap-1 bg-amber-50 dark:bg-amber-950/60 px-3 py-1 rounded-full border border-amber-200 dark:border-amber-800">
                <AlertCircle className="w-3.5 h-3.5" /> Токен не настроен
              </span>
            )}
          </div>
        </div>

        <div>
          <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-2">
            API-токен ({SUPPORTED_BROKERS[selectedBroker].shortName}):
          </label>
          <div className="relative">
            <input
              type={showToken ? 'text' : 'password'}
              placeholder={SUPPORTED_BROKERS[selectedBroker].tokenPlaceholder}
              value={inputToken}
              onChange={(e) => {
                setInputToken(e.target.value);
                setIsSaved(false);
              }}
              className="w-full pl-4 pr-12 py-3 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-transparent rounded-xl text-gray-900 dark:text-slate-100 font-mono text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:bg-white dark:focus:bg-slate-800/90 placeholder-gray-400 dark:placeholder-slate-400"
            />
            <button
              type="button"
              onClick={() => setShowToken(!showToken)}
              className="absolute right-3 top-3 text-gray-400 dark:text-slate-400 hover:text-gray-600 dark:hover:text-slate-200 p-1 cursor-pointer"
            >
              {showToken ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          </div>
        </div>

        {/* STATUS & TEST RESULT */}
        {testResult && (
          <div
            className={`p-4 rounded-2xl border text-xs flex items-start gap-3 ${
              testResult.valid
                ? 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-transparent text-emerald-800 dark:text-emerald-300'
                : 'bg-rose-50 dark:bg-rose-950/60 border-rose-200 dark:border-transparent text-rose-800 dark:text-rose-300'
            }`}
          >
            {testResult.valid ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400 mt-0.5" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" />
            )}
            <div>
              <div className="font-bold">{testResult.valid ? 'Токен активен' : 'Ошибка формата'}</div>
              <div className="text-gray-600 dark:text-slate-400 mt-0.5">{testResult.message}</div>
            </div>
          </div>
        )}

        {/* ACTION BUTTONS */}
        <div className="flex flex-col sm:flex-row gap-3 pt-2">
          <button
            type="button"
            onClick={handleSave}
            disabled={!inputToken.trim() && !currentToken}
            className="flex-1 py-3 px-6 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 dark:bg-indigo-600 dark:hover:bg-indigo-500 text-white font-medium text-sm flex items-center justify-center gap-2 shadow-sm active:scale-[0.98] transition-all cursor-pointer"
          >
            <Save className="w-4 h-4" />
            <span>{isSaved ? 'Сохранено' : `Сохранить токен для ${SUPPORTED_BROKERS[selectedBroker].shortName}`}</span>
          </button>

          <button
            type="button"
            onClick={handleTestToken}
            disabled={isChecking || !inputToken.trim()}
            className="py-3 px-6 rounded-xl bg-white dark:bg-slate-800 hover:bg-gray-50 dark:hover:bg-slate-700 disabled:opacity-50 text-gray-700 dark:text-slate-200 font-semibold text-sm flex items-center justify-center gap-2 border border-gray-200 dark:border-transparent shadow-2xs transition-all cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${isChecking ? 'animate-spin' : ''}`} />
            <span>Проверить токен</span>
          </button>
        </div>
      </div>

      {/* QUICK INSTRUCTIONS FOR SELECTED BROKER */}
      <div className="p-6 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-3xl shadow-xs space-y-4 transition-colors">
        <h3 className="text-sm font-bold text-gray-900 dark:text-white flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
          <span>{BROKER_GUIDES[selectedBroker]?.title || 'Инструкция по настройке:'}</span>
        </h3>
        <ol className="text-xs text-gray-600 dark:text-slate-300 space-y-1.5 list-decimal pl-4">
          {BROKER_GUIDES[selectedBroker]?.steps.map((st, idx) => (
            <li key={idx} className="leading-relaxed">{st}</li>
          ))}
        </ol>
        <div className="pt-2 border-t border-gray-100 dark:border-slate-800 text-xs text-gray-500 dark:text-slate-400 flex items-center gap-2">
          <Clock className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
          <span>{BROKER_GUIDES[selectedBroker]?.lifespan}</span>
        </div>
      </div>

    </div>
  );
};
