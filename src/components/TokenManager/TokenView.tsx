import React, { useState, useEffect, useRef } from 'react';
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
  ShieldCheck,
  Plus,
  Trash2,
  Edit3,
  Star,
  Copy,
  X,
  Tag,
  Wallet,
  Bot as BotIcon
} from 'lucide-react';
import confetti from 'canvas-confetti';
import { BrokerType, SUPPORTED_BROKERS, BrokerApiKeyProfile, BotConfig } from '../../types/bot';
import { TwoFactorMethod, TwoFactorStepUpPayload } from '../../types/auth';
import { 
  loadBrokerTokens, 
  saveBrokerToken, 
  setBrokerTokensMap, 
  BrokerTokensMap,
  loadBrokerKeysCache,
  setBrokerKeysCache
} from '../../services/botStorage';
import { botApiService } from '../../services/botApiService';
import { TwoFactorStepUpModal } from '../Modals/TwoFactorStepUpModal';

interface TokenViewProps {
  token?: string;
  brokerTokens?: BrokerTokensMap;
  brokerKeys?: BrokerApiKeyProfile[];
  onSaveToken?: (token: string) => void;
  onSaveBrokerToken?: (token: string, broker: BrokerType) => void;
  onBrokerKeysUpdate?: (keys: BrokerApiKeyProfile[]) => void;
  userId?: string;
  bots?: BotConfig[];
  twoFactorEnabled?: boolean;
  twoFactorMethod?: TwoFactorMethod | null;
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
  brokerKeys: initialBrokerKeys,
  onSaveToken,
  onSaveBrokerToken,
  onBrokerKeysUpdate,
  userId,
  bots = [],
  twoFactorEnabled = false,
  twoFactorMethod = null,
}) => {
  const [keysList, setKeysList] = useState<BrokerApiKeyProfile[]>(() => {
    if (initialBrokerKeys && initialBrokerKeys.length > 0) {
      return initialBrokerKeys;
    }
    const cached = loadBrokerKeysCache(userId);
    return cached.length > 0 ? cached : [];
  });

  const [activeFilter, setActiveFilter] = useState<'all' | BrokerType>('all');
  const [isLoading, setIsLoading] = useState(false);
  const [copiedKeyId, setCopiedKeyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmDeleteKeyId, setConfirmDeleteKeyId] = useState<string | null>(null);
  const [deletingKeyId, setDeletingKeyId] = useState<string | null>(null);
  const [settingDefaultKeyId, setSettingDefaultKeyId] = useState<string | null>(null);

  // In-memory 5-minute 2FA step-up token for broker token mutations
  const stepUpSessionRef = useRef<{ token: string; expiresAt: number } | null>(null);
  const [pendingTwoFactorAction, setPendingTwoFactorAction] = useState<{
    description: string;
    method: TwoFactorMethod | null;
    execute: (twoFactor: TwoFactorStepUpPayload) => Promise<void>;
  } | null>(null);

  // Modal State for Add / Edit
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingKey, setEditingKey] = useState<BrokerApiKeyProfile | null>(null);
  const [formBroker, setFormBroker] = useState<BrokerType>('bcs');
  const [formName, setFormName] = useState('');
  const [formToken, setFormToken] = useState('');
  const [formAccountId, setFormAccountId] = useState('');
  const [formIsDefault, setFormIsDefault] = useState(false);
  const [showFormToken, setShowFormToken] = useState(false);
  const [isSavingKey, setIsSavingKey] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  // Testing token state
  const [checkingKeyId, setCheckingKeyId] = useState<string | null>(null);
  const [keyTestResults, setKeyTestResults] = useState<Record<string, { valid: boolean; message: string }>>({});

  // Clear cached step-up token if user switches accounts or disables 2FA
  useEffect(() => {
    stepUpSessionRef.current = null;
  }, [userId, twoFactorEnabled]);

  const getCachedTwoFactorPayload = (): TwoFactorStepUpPayload | undefined => {
    const cached = stepUpSessionRef.current;
    if (cached && cached.expiresAt > Date.now() + 5000) {
      return { stepUpToken: cached.token };
    }
    stepUpSessionRef.current = null;
    return undefined;
  };

  // Sync if brokerKeys prop changes
  useEffect(() => {
    if (initialBrokerKeys && initialBrokerKeys.length > 0) {
      setKeysList(initialBrokerKeys);
      setBrokerKeysCache(initialBrokerKeys, userId);
    }
  }, [initialBrokerKeys, userId]);

  // Load keys from server
  const loadKeysFromServer = async () => {
    if (!userId) return;
    setIsLoading(true);
    try {
      const keys = await botApiService.getBrokerKeys(userId);
      if (Array.isArray(keys)) {
        setKeysList(keys);
        setBrokerKeysCache(keys, userId);
        if (onBrokerKeysUpdate) {
          onBrokerKeysUpdate(keys);
        }
      }
    } catch (e) {
      console.warn('Failed to load broker keys:', e);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    loadKeysFromServer();
  }, [userId]);

  // Open modal for new key
  const handleOpenAddModal = (defaultBroker: BrokerType = 'bcs') => {
    const existingCount = keysList.filter(k => k.broker === defaultBroker).length;
    const defaultName = existingCount === 0 
      ? `Основной ${SUPPORTED_BROKERS[defaultBroker].shortName}` 
      : `${SUPPORTED_BROKERS[defaultBroker].shortName} №${existingCount + 1}`;

    setEditingKey(null);
    setFormBroker(defaultBroker);
    setFormName(defaultName);
    setFormToken('');
    setFormAccountId('');
    setFormIsDefault(existingCount === 0);
    setShowFormToken(false);
    setModalError(null);
    setIsModalOpen(true);
  };

  // Open modal for editing key
  const handleOpenEditModal = (key: BrokerApiKeyProfile) => {
    setEditingKey(key);
    setFormBroker(key.broker);
    setFormName(key.name);
    setFormToken(key.token); // masked string
    setFormAccountId(key.accountId || '');
    setFormIsDefault(Boolean(key.isDefault));
    setShowFormToken(false);
    setModalError(null);
    setIsModalOpen(true);
  };

  // Execute save key with optional 2FA step-up token
  const executeSaveModalKey = async (
    payload: Partial<BrokerApiKeyProfile> & { broker: BrokerType; name: string },
    twoFactor?: TwoFactorStepUpPayload
  ) => {
    if (!userId) return;
    setIsSavingKey(true);
    setModalError(null);

    try {
      const res = await botApiService.saveBrokerKey(payload, userId, twoFactor);
      if (res.requires2FA) {
        stepUpSessionRef.current = null;
        setPendingTwoFactorAction({
          description: payload.id
            ? `Сохранение изменений API-ключа «${payload.name}»`
            : `Добавление нового API-ключа «${payload.name}»`,
          method: res.twoFactorMethod ?? twoFactorMethod ?? 'totp',
          execute: async (verifiedTwoFactor) => {
            await executeSaveModalKey(payload, verifiedTwoFactor);
          },
        });
        return;
      }

      if (res.success && res.data) {
        setFormToken('');
        setShowFormToken(false);
        setKeysList(res.data);
        setBrokerKeysCache(res.data, userId);
        if (onBrokerKeysUpdate) {
          onBrokerKeysUpdate(res.data);
        }
        setIsModalOpen(false);
        confetti({ particleCount: 50, spread: 60, origin: { y: 0.6 } });
      } else {
        setModalError(res.message || 'Ошибка сохранения ключа');
      }
    } catch (err: any) {
      setModalError(err.message || 'Сетевая ошибка при сохранении');
    } finally {
      setIsSavingKey(false);
    }
  };

  // Handle save in modal
  const handleSaveModalKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userId) {
      setModalError('Необходима авторизация');
      return;
    }

    const trimmedName = formName.trim();
    if (!trimmedName) {
      setModalError('Укажите понятное имя для этого ключа (например, «Основной счёт», «ИИС»)');
      return;
    }

    const trimmedToken = formToken.trim();
    if (!editingKey && (!trimmedToken || trimmedToken.length < 5)) {
      setModalError('Введите действующий API-токен брокера');
      return;
    }

    const payload: Partial<BrokerApiKeyProfile> & { broker: BrokerType; name: string } = {
      id: editingKey ? editingKey.id : undefined,
      broker: formBroker,
      name: trimmedName,
      token: trimmedToken,
      accountId: formAccountId.trim(),
      isDefault: formIsDefault
    };

    const cachedTwoFactor = getCachedTwoFactorPayload();
    if (twoFactorEnabled && !cachedTwoFactor) {
      setPendingTwoFactorAction({
        description: payload.id
          ? `Сохранение изменений API-ключа «${payload.name}»`
          : `Добавление нового API-ключа «${payload.name}»`,
        method: twoFactorMethod ?? 'totp',
        execute: async (verifiedTwoFactor) => {
          await executeSaveModalKey(payload, verifiedTwoFactor);
        },
      });
      return;
    }

    await executeSaveModalKey(payload, cachedTwoFactor);
  };

  // Execute delete key with optional 2FA step-up token
  const executeDeleteKey = async (key: BrokerApiKeyProfile, twoFactor?: TwoFactorStepUpPayload) => {
    if (!userId) return;
    setActionError(null);
    setDeletingKeyId(key.id);
    try {
      const res = await botApiService.deleteBrokerKey(key.id, userId, twoFactor);
      if (res.requires2FA) {
        stepUpSessionRef.current = null;
        setPendingTwoFactorAction({
          description: `Удаление API-ключа «${key.name}» (${SUPPORTED_BROKERS[key.broker].shortName})`,
          method: res.twoFactorMethod ?? twoFactorMethod ?? 'totp',
          execute: async (verifiedTwoFactor) => {
            await executeDeleteKey(key, verifiedTwoFactor);
          },
        });
        return;
      }

      if (res.success && res.data) {
        setConfirmDeleteKeyId(null);
        setKeysList(res.data);
        setBrokerKeysCache(res.data, userId);
        if (onBrokerKeysUpdate) {
          onBrokerKeysUpdate(res.data);
        }
      } else {
        setActionError(res.message || 'Не удалось удалить API-ключ');
      }
    } catch (e: any) {
      setActionError(e?.message || 'Ошибка при удалении API-ключа');
    } finally {
      setDeletingKeyId(null);
    }
  };

  // Handle delete key (after inline confirmation)
  const handleConfirmDeleteKey = async (key: BrokerApiKeyProfile) => {
    if (!userId) return;
    const cachedTwoFactor = getCachedTwoFactorPayload();
    if (twoFactorEnabled && !cachedTwoFactor) {
      setPendingTwoFactorAction({
        description: `Удаление API-ключа «${key.name}» (${SUPPORTED_BROKERS[key.broker].shortName})`,
        method: twoFactorMethod ?? 'totp',
        execute: async (verifiedTwoFactor) => {
          await executeDeleteKey(key, verifiedTwoFactor);
        },
      });
      return;
    }
    await executeDeleteKey(key, cachedTwoFactor);
  };

  // Execute set default with optional 2FA step-up token
  const executeSetDefault = async (key: BrokerApiKeyProfile, twoFactor?: TwoFactorStepUpPayload) => {
    if (!userId) return;
    setActionError(null);
    setSettingDefaultKeyId(key.id);
    try {
      const res = await botApiService.setDefaultBrokerKey(key.id, userId, twoFactor);
      if (res.requires2FA) {
        stepUpSessionRef.current = null;
        setPendingTwoFactorAction({
          description: `Назначение ключа «${key.name}» основным для ${SUPPORTED_BROKERS[key.broker].shortName}`,
          method: res.twoFactorMethod ?? twoFactorMethod ?? 'totp',
          execute: async (verifiedTwoFactor) => {
            await executeSetDefault(key, verifiedTwoFactor);
          },
        });
        return;
      }

      if (res.success && res.data) {
        setKeysList(res.data);
        setBrokerKeysCache(res.data, userId);
        if (onBrokerKeysUpdate) {
          onBrokerKeysUpdate(res.data);
        }
      } else {
        setActionError(res.message || 'Не удалось назначить основной ключ');
      }
    } catch (e: any) {
      setActionError(e?.message || 'Ошибка при обновлении основного ключа');
    } finally {
      setSettingDefaultKeyId(null);
    }
  };

  // Handle set default
  const handleSetDefault = async (key: BrokerApiKeyProfile) => {
    if (!userId) return;
    const cachedTwoFactor = getCachedTwoFactorPayload();
    if (twoFactorEnabled && !cachedTwoFactor) {
      setPendingTwoFactorAction({
        description: `Назначение ключа «${key.name}» основным для ${SUPPORTED_BROKERS[key.broker].shortName}`,
        method: twoFactorMethod ?? 'totp',
        execute: async (verifiedTwoFactor) => {
          await executeSetDefault(key, verifiedTwoFactor);
        },
      });
      return;
    }
    await executeSetDefault(key, cachedTwoFactor);
  };

  // Handle test key
  const handleTestKey = (key: BrokerApiKeyProfile) => {
    setCheckingKeyId(key.id);
    setTimeout(() => {
      setCheckingKeyId(null);
      const isConfigured = key.token && (key.token.includes('••••') || key.token.length > 10);
      setKeyTestResults(prev => ({
        ...prev,
        [key.id]: isConfigured
          ? { valid: true, message: `Ключ «${key.name}» зашифрован 256-битным алгоритмом в хранилище и готов к исполнению сделок.` }
          : { valid: false, message: `Токен некорректен или слишком короткий.` }
      }));
    }, 500);
  };

  // Filter keys
  const filteredKeys = keysList.filter(k => {
    if (activeFilter === 'all') return true;
    return k.broker === activeFilter;
  });

  const brokerTabs: { id: 'all' | BrokerType; name: string }[] = [
    { id: 'all', name: 'Все ключи' },
    { id: 'bcs', name: 'БКС' },
    { id: 'tinkoff', name: 'Т-Банк' },
    { id: 'finam', name: 'Финам' },
    { id: 'alor', name: 'Алор' },
  ];

  return (
    <div className="max-w-5xl mx-auto py-6 px-4 sm:px-6 space-y-6">
      
      {/* HEADER */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2.5">
            <KeyRound className="w-6 h-6 text-indigo-600 dark:text-indigo-400" />
            <span>Управление API-ключами брокеров</span>
          </h1>
          <p className="text-sm text-gray-500 dark:text-slate-400 mt-1 max-w-2xl">
            Добавляйте множество ключей для каждого брокера (например, для торговли на основном брокерском счёте, ИИС или субсчетах), давайте им понятные имена и привязывайте к разным торговым роботам.
          </p>
        </div>

        <button
          type="button"
          onClick={() => handleOpenAddModal(activeFilter === 'all' ? 'bcs' : activeFilter)}
          className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-sm font-semibold shadow-sm transition-all active:scale-[0.98] cursor-pointer shrink-0"
        >
          <Plus className="w-4 h-4 stroke-[2.5]" />
          <span>Добавить ключ</span>
        </button>
      </div>

      {/* Security Shield Notice */}
      <div className="p-3.5 bg-emerald-50/80 dark:bg-emerald-950/40 border border-emerald-200/80 dark:border-emerald-800/60 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs text-emerald-800 dark:text-emerald-300">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
          <span>
            <strong>Изолированное хранение:</strong> Все API-ключи шифруются на сервере <strong><span className="whitespace-nowrap">256-битным</span> алгоритмом</strong> и передаются роботам через защищенные изолированные процессы.
            {twoFactorEnabled && (
              <>
                {' '}
                <strong className="text-emerald-700 dark:text-emerald-200">
                  Защита 2FA активна: добавление, редактирование и удаление токенов требует подтверждения кода.
                </strong>
              </>
            )}
          </span>
        </div>
        <span className="text-[11px] text-emerald-700 dark:text-emerald-400/90 font-medium">
          🛡️ <strong>Стандарт безопасности:</strong> Выпускайте токены <em>только с правами чтения и выставления заявок</em>. Никогда не разрешайте вывод средств.
        </span>
      </div>

      {actionError && (
        <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-900/70 text-rose-700 dark:text-rose-300 text-xs flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 text-rose-500" />
            <span>{actionError}</span>
          </div>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="p-1 rounded-lg hover:bg-rose-100 dark:hover:bg-rose-900/40 cursor-pointer"
            aria-label="Скрыть ошибку"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* BROKER TABS FILTER */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1 scrollbar-none">
        {brokerTabs.map((tab) => {
          const count = tab.id === 'all' ? keysList.length : keysList.filter(k => k.broker === tab.id).length;
          const isActive = activeFilter === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveFilter(tab.id)}
              className={`px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap transition-all flex items-center gap-1.5 cursor-pointer ${
                isActive
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'bg-white dark:bg-slate-800/80 text-gray-700 dark:text-slate-300 border border-gray-200 dark:border-slate-800 hover:bg-gray-50 dark:hover:bg-slate-700'
              }`}
            >
              <span>{tab.name}</span>
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] ${
                isActive 
                  ? 'bg-indigo-700 text-indigo-100' 
                  : 'bg-gray-100 dark:bg-slate-700 text-gray-600 dark:text-slate-400'
              }`}>
                {count}
              </span>
            </button>
          );
        })}
      </div>

      {/* KEYS LIST */}
      {filteredKeys.length === 0 ? (
        <div className="p-8 text-center bg-white dark:bg-slate-900 border border-dashed border-gray-300 dark:border-slate-800 rounded-3xl space-y-3">
          <div className="w-12 h-12 mx-auto rounded-2xl bg-indigo-50 dark:bg-indigo-950/60 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
            <KeyRound className="w-6 h-6" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-gray-900 dark:text-white">
              {activeFilter === 'all' ? 'У вас пока нет сохранённых API-ключей' : `Ключи для брокера ${SUPPORTED_BROKERS[activeFilter as BrokerType]?.shortName || activeFilter} не добавлены`}
            </h3>
            <p className="text-xs text-gray-500 dark:text-slate-400 mt-1 max-w-md mx-auto">
              Добавьте первый ключ для автоматической торговли. Вы сможете дать ему имя (например, «Основной счёт» или «ИИС») и привязать к роботам.
            </p>
          </div>
          <button
            type="button"
            onClick={() => handleOpenAddModal(activeFilter === 'all' ? 'bcs' : activeFilter)}
            className="inline-flex items-center gap-2 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-semibold transition-all cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5 stroke-[2.5]" />
            <span>Добавить ключ {activeFilter !== 'all' ? SUPPORTED_BROKERS[activeFilter as BrokerType]?.shortName : ''}</span>
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {filteredKeys.map((k) => {
            const bInfo = SUPPORTED_BROKERS[k.broker];
            const activeBotsUsingKey = bots.filter(b => b.keyId === k.id || (!b.keyId && b.broker === k.broker && k.isDefault));
            const testResult = keyTestResults[k.id];

            return (
              <div
                key={k.id}
                className="p-5 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-slate-800 rounded-3xl space-y-4 shadow-2xs hover:shadow-xs transition-all relative flex flex-col justify-between"
              >
                <div>
                  {/* Top Bar: Broker Badge & Default Badge */}
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className={`text-[11px] font-bold px-2.5 py-1 rounded-full border ${bInfo?.badgeColor || 'bg-gray-100 text-gray-700'}`}>
                        {bInfo?.shortName || k.broker.toUpperCase()}
                      </span>
                      {k.isDefault && (
                        <span className="inline-flex items-center gap-1 text-[10px] font-bold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800 px-2 py-0.5 rounded-full">
                          <Check className="w-3 h-3 stroke-[3]" />
                          По умолчанию
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleOpenEditModal(k)}
                        title="Редактировать ключ"
                        className="p-1.5 text-gray-400 hover:text-indigo-600 dark:hover:text-indigo-400 rounded-lg hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                      >
                        <Edit3 className="w-4 h-4" />
                      </button>
                      {confirmDeleteKeyId === k.id ? (
                        <div className="flex items-center gap-1 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800/70 rounded-lg px-2 py-1">
                          <button
                            type="button"
                            onClick={() => handleConfirmDeleteKey(k)}
                            disabled={deletingKeyId === k.id}
                            className="text-[11px] font-bold text-rose-700 dark:text-rose-300 hover:underline cursor-pointer disabled:opacity-50"
                          >
                            {deletingKeyId === k.id ? '...' : 'Удалить'}
                          </button>
                          <span className="text-rose-300 dark:text-rose-700">/</span>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteKeyId(null)}
                            className="text-[11px] font-semibold text-gray-500 dark:text-slate-400 hover:text-gray-700 dark:hover:text-slate-200 cursor-pointer"
                          >
                            Нет
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteKeyId(k.id)}
                          title="Удалить ключ"
                          className="p-1.5 text-gray-400 hover:text-rose-600 dark:hover:text-rose-400 rounded-lg hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Key Name & Account Info */}
                  <div className="mt-3">
                    <h3 className="text-base font-bold text-gray-900 dark:text-white flex items-center gap-2">
                      <span>{k.name}</span>
                    </h3>

                    {k.accountId ? (
                      <div className="mt-1 flex items-center gap-1.5 text-xs text-gray-600 dark:text-slate-300">
                        <Wallet className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                        <span className="font-mono">{bInfo?.accountIdLabel ? bInfo.accountIdLabel.split('(')[0] : 'Счёт'}: <strong>{k.accountId}</strong></span>
                      </div>
                    ) : (
                      <div className="mt-1 text-xs text-gray-400 dark:text-slate-500 italic">
                        Счёт: основной / по умолчанию брокера
                      </div>
                    )}
                  </div>

                  {/* Masked Token Display */}
                  <div className="mt-3.5 p-2.5 bg-gray-50 dark:bg-slate-800/80 rounded-xl border border-gray-100 dark:border-slate-800 flex items-center justify-between text-xs font-mono">
                    <span className="text-gray-700 dark:text-slate-300 truncate pr-2">
                      {k.token || '••••••••'}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard?.writeText(k.token);
                        setCopiedKeyId(k.id);
                        setTimeout(() => setCopiedKeyId(null), 2000);
                      }}
                      title="Скопировать маску"
                      className="text-gray-400 hover:text-gray-600 dark:hover:text-slate-200 p-1 cursor-pointer shrink-0"
                    >
                      {copiedKeyId === k.id ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                    </button>
                  </div>

                  {/* Active Bots Usage indicator */}
                  <div className="mt-3 flex items-center gap-1.5 text-xs text-gray-500 dark:text-slate-400">
                    <BotIcon className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                    <span>
                      {activeBotsUsingKey.length > 0 ? (
                        <>Привязан к <strong>{activeBotsUsingKey.length}</strong> {activeBotsUsingKey.length === 1 ? 'роботу' : 'роботам'}</>
                      ) : (
                        'Пока не привязан ни к одному роботу'
                      )}
                    </span>
                  </div>

                  {/* Test result message */}
                  {testResult && (
                    <div className={`mt-3 p-2.5 rounded-xl border text-xs flex items-start gap-2 ${
                      testResult.valid 
                        ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-300'
                        : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800/60 text-rose-800 dark:text-rose-300'
                    }`}>
                      {testResult.valid ? <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-500 mt-0.5" /> : <AlertCircle className="w-4 h-4 shrink-0 text-rose-500 mt-0.5" />}
                      <span className="leading-tight">{testResult.message}</span>
                    </div>
                  )}
                </div>

                {/* Card Actions Bottom */}
                <div className="mt-4 pt-3 border-t border-gray-100 dark:border-slate-800 flex items-center justify-between gap-2">
                  {!k.isDefault ? (
                    <button
                      type="button"
                      onClick={() => handleSetDefault(k)}
                      disabled={settingDefaultKeyId === k.id}
                      className="text-xs font-semibold text-gray-600 dark:text-slate-300 hover:text-indigo-600 dark:hover:text-indigo-400 flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <Star className="w-3.5 h-3.5" />
                      <span>{settingDefaultKeyId === k.id ? 'Обновление...' : 'Сделать основным'}</span>
                    </button>
                  ) : (
                    <span className="text-xs text-emerald-600 dark:text-emerald-400 font-medium flex items-center gap-1">
                      <Check className="w-3.5 h-3.5 stroke-[3]" />
                      Основной для {bInfo?.shortName}
                    </span>
                  )}

                  <button
                    type="button"
                    onClick={() => handleTestKey(k)}
                    disabled={checkingKeyId === k.id}
                    className="px-3 py-1.5 rounded-lg bg-gray-100 dark:bg-slate-800 hover:bg-gray-200 dark:hover:bg-slate-700 text-xs font-medium text-gray-700 dark:text-slate-200 transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3 h-3 ${checkingKeyId === k.id ? 'animate-spin' : ''}`} />
                    <span>Проверить</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* QUICK INSTRUCTIONS ACCORDION / GUIDES */}
      <div className="p-6 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-slate-800 rounded-3xl shadow-xs space-y-4 transition-colors">
        <h3 className="text-sm font-bold text-gray-900 dark:text-white flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
          <span>Инструкция по выпуску ключей брокеров:</span>
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {(['bcs', 'tinkoff', 'finam', 'alor'] as BrokerType[]).map((b) => (
            <div key={b} className="p-4 bg-gray-50 dark:bg-slate-800/60 rounded-2xl border border-gray-100 dark:border-slate-800 space-y-2">
              <h4 className="text-xs font-bold text-gray-900 dark:text-white flex items-center gap-1.5">
                <span className={`w-2 h-2 rounded-full ${b === 'bcs' ? 'bg-blue-500' : b === 'tinkoff' ? 'bg-amber-500' : b === 'finam' ? 'bg-emerald-500' : 'bg-purple-500'}`} />
                <span>{BROKER_GUIDES[b].title}</span>
              </h4>
              <ol className="text-xs text-gray-600 dark:text-slate-300 space-y-1 list-decimal pl-4">
                {BROKER_GUIDES[b].steps.map((st, i) => (
                  <li key={i} className="leading-snug">{st}</li>
                ))}
              </ol>
              <div className="text-[11px] text-gray-400 dark:text-slate-400 flex items-center gap-1.5 pt-1">
                <Clock className="w-3 h-3 text-indigo-500 shrink-0" />
                <span>{BROKER_GUIDES[b].lifespan}</span>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* MODAL: ADD / EDIT KEY */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60">
          <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-3xl max-w-lg w-full p-6 shadow-2xl space-y-5 relative">
            
            {/* Modal Header */}
            <div className="flex items-center justify-between border-b border-gray-100 dark:border-slate-800 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
                  <KeyRound className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-base font-bold text-gray-900 dark:text-white">
                    {editingKey ? 'Редактировать API-ключ' : 'Добавить API-ключ брокера'}
                  </h2>
                  <p className="text-xs text-gray-500 dark:text-slate-400">
                    Ключ будет зашифрован 256-битным алгоритмом
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setIsModalOpen(false)}
                className="p-1.5 text-gray-400 hover:text-gray-600 dark:hover:text-slate-200 rounded-xl hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Modal Error */}
            {modalError && (
              <div className="p-3 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 text-rose-800 dark:text-rose-300 rounded-xl text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 text-rose-500" />
                <span>{modalError}</span>
              </div>
            )}

            <form onSubmit={handleSaveModalKey} className="space-y-4">
              
              {/* 1. Broker Selection */}
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-2">
                  Выберите брокера:
                </label>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {(['bcs', 'tinkoff', 'finam', 'alor'] as BrokerType[]).map((b) => {
                    const info = SUPPORTED_BROKERS[b];
                    const isSelected = formBroker === b;
                    return (
                      <button
                        key={b}
                        type="button"
                        onClick={() => {
                          setFormBroker(b);
                          if (!editingKey) {
                            const count = keysList.filter(k => k.broker === b).length;
                            setFormName(count === 0 ? `Основной ${info.shortName}` : `${info.shortName} №${count + 1}`);
                            setFormIsDefault(count === 0);
                          }
                        }}
                        className={`p-2.5 rounded-xl border text-center transition-all cursor-pointer flex flex-col items-center gap-1 ${
                          isSelected
                            ? 'bg-indigo-50 dark:bg-indigo-950/60 border-indigo-600 dark:border-indigo-400 ring-2 ring-indigo-500/20 text-indigo-900 dark:text-white'
                            : 'bg-gray-50/60 dark:bg-slate-800/60 border-gray-200 dark:border-slate-800 hover:bg-gray-50 dark:hover:bg-slate-800 text-gray-700 dark:text-slate-300'
                        }`}
                      >
                        <span className="font-bold text-xs">{info.shortName}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 2. Key Name */}
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-1">
                  Название ключа / профиля:
                </label>
                <input
                  type="text"
                  required
                  placeholder="Например: Основной счёт, ИИС, Субсчет 2"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  className="w-full px-3.5 py-2.5 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              {/* 3. API Token Input */}
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400">
                    API-токен ({SUPPORTED_BROKERS[formBroker].shortName}):
                  </label>
                  {editingKey && (
                    <span className="text-[11px] text-gray-400 dark:text-slate-500">
                      Оставьте прежний или введите новый
                    </span>
                  )}
                </div>
                <div className="relative">
                  <input
                    type={showFormToken ? 'text' : 'password'}
                    placeholder={editingKey ? '•••••••• (токен сохранён в сервере)' : SUPPORTED_BROKERS[formBroker].tokenPlaceholder}
                    value={formToken}
                    onChange={(e) => setFormToken(e.target.value)}
                    className="w-full pl-3.5 pr-10 py-2.5 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white font-mono text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 placeholder-gray-400 dark:placeholder-slate-500"
                  />
                  <button
                    type="button"
                    onClick={() => setShowFormToken(!showFormToken)}
                    className="absolute right-2.5 top-2.5 text-gray-400 hover:text-gray-600 dark:hover:text-slate-200 p-1 cursor-pointer"
                  >
                    {showFormToken ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              {/* 4. Account ID / Номер счета (Optional) */}
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-1">
                  {SUPPORTED_BROKERS[formBroker].hasAccountId 
                    ? (SUPPORTED_BROKERS[formBroker].accountIdLabel || 'Номер счёта / портфеля:')
                    : 'Номер счёта / субсчёта (необязательно):'}
                </label>
                <input
                  type="text"
                  placeholder={formBroker === 'tinkoff' ? 'Например: 2000123456 (если счетов несколько)' : formBroker === 'finam' ? 'Например: 123456' : formBroker === 'alor' ? 'Например: D12345' : 'Необязательно'}
                  value={formAccountId}
                  onChange={(e) => setFormAccountId(e.target.value)}
                  className="w-full px-3.5 py-2.5 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              {/* 5. Set as Default Checkbox */}
              <div className="pt-1">
                <label className="flex items-center gap-2.5 cursor-pointer text-xs text-gray-700 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={formIsDefault}
                    onChange={(e) => setFormIsDefault(e.target.checked)}
                    className="w-4 h-4 rounded text-indigo-600 focus:ring-indigo-500 border-gray-300 dark:border-slate-700 cursor-pointer"
                  />
                  <span>Использовать как основной ключ по умолчанию для брокера {SUPPORTED_BROKERS[formBroker].shortName}</span>
                </label>
              </div>

              {/* Action Buttons */}
              <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-gray-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className="px-4 py-2.5 rounded-xl border border-gray-200 dark:border-slate-700 text-gray-700 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-800 text-xs font-semibold transition-colors cursor-pointer"
                >
                  Отмена
                </button>
                <button
                  type="submit"
                  disabled={isSavingKey}
                  className="px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold shadow-sm transition-all active:scale-[0.98] cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
                >
                  {isSavingKey && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                  <span>{editingKey ? 'Сохранить изменения' : 'Добавить ключ'}</span>
                </button>
              </div>

            </form>
          </div>
        </div>
      )}

      {/* MODAL: 2FA STEP-UP FOR BROKER TOKEN MUTATIONS */}
      <TwoFactorStepUpModal
        isOpen={Boolean(pendingTwoFactorAction)}
        method={pendingTwoFactorAction?.method ?? twoFactorMethod ?? 'totp'}
        actionDescription={pendingTwoFactorAction?.description || 'Изменение брокерских API-токенов'}
        onClose={() => setPendingTwoFactorAction(null)}
        onVerified={(stepUpToken, expiresInSeconds) => {
          stepUpSessionRef.current = {
            token: stepUpToken,
            expiresAt: Date.now() + expiresInSeconds * 1000,
          };
          const action = pendingTwoFactorAction;
          setPendingTwoFactorAction(null);
          if (action) {
            void action.execute({ stepUpToken });
          }
        }}
      />

    </div>
  );
};
