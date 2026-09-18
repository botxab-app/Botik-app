import React, { useState, useEffect } from 'react';
import { 
  X, 
  BookmarkPlus, 
  Sliders, 
  ShieldCheck, 
  Scale, 
  Zap, 
  Target, 
  Check, 
  Bot,
  AlertCircle 
} from 'lucide-react';
import { BotConfig, PresetConfig } from '../../types/bot';

interface SavePresetModalProps {
  isOpen: boolean;
  onClose: () => void;
  botConfig: BotConfig | null;
  availableBots?: BotConfig[];
  onSavePreset: (preset: PresetConfig) => void;
}

const BADGE_PRESETS = [
  'Мой сетап',
  'Проверенный',
  'Консервативный',
  'Для волатильности',
  'Скальпинг',
  'Сбалансированный'
];

const ICONS = [
  { id: 'Sliders', label: 'Ползунки', Icon: Sliders },
  { id: 'ShieldCheck', label: 'Защита', Icon: ShieldCheck },
  { id: 'Scale', label: 'Баланс', Icon: Scale },
  { id: 'Zap', label: 'Скорость', Icon: Zap },
  { id: 'Target', label: 'Цель', Icon: Target }
];

export const SavePresetModal: React.FC<SavePresetModalProps> = ({
  isOpen,
  onClose,
  botConfig,
  availableBots = [],
  onSavePreset
}) => {
  const [selectedBotId, setSelectedBotId] = useState<string>('');
  const [name, setName] = useState('');
  const [badge, setBadge] = useState('Мой сетап');
  const [description, setDescription] = useState('');
  const [selectedIcon, setSelectedIcon] = useState('Sliders');
  const [riskLevel, setRiskLevel] = useState<'low' | 'medium' | 'high'>('medium');
  const [customTag, setCustomTag] = useState('');

  // Determine which bot is currently active
  const effectiveBot = 
    (botConfig) || 
    (availableBots.find(b => b.id === selectedBotId)) || 
    (availableBots.length > 0 ? availableBots[0] : null);

  useEffect(() => {
    if (botConfig) {
      setSelectedBotId(botConfig.id);
    } else if (availableBots.length > 0 && !selectedBotId) {
      setSelectedBotId(availableBots[0].id);
    }
  }, [botConfig, availableBots]);

  useEffect(() => {
    if (isOpen && effectiveBot) {
      setName(`Шаблон: ${effectiveBot.name}`);
      setDescription(`Стратегия Martingale v3 на основе робота ${effectiveBot.ticker} (P: -${effectiveBot.P}%, Z: +${effectiveBot.Z}%, C: ${effectiveBot.C}x)`);
      setBadge('Мой сетап');
      setSelectedIcon('Sliders');
      
      // Auto-assign sensible risk level based on P
      if (effectiveBot.P >= 2.5) {
        setRiskLevel('low');
      } else if (effectiveBot.P <= 1.0) {
        setRiskLevel('high');
      } else {
        setRiskLevel('medium');
      }
    }
  }, [isOpen, effectiveBot?.id]);

  if (!isOpen) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!effectiveBot) return;

    const trimmedName = name.trim() || `Шаблон ${effectiveBot.ticker}`;
    const trimmedBadge = badge.trim() || 'Мой сетап';

    const tags = [effectiveBot.ticker, 'Мой шаблон'];
    if (trimmedBadge && !tags.includes(trimmedBadge)) {
      tags.push(trimmedBadge);
    }
    if (customTag.trim()) {
      tags.push(customTag.trim());
    }

    const newPreset: PresetConfig = {
      id: `custom-${Date.now()}`,
      name: trimmedName,
      badge: trimmedBadge,
      description: description.trim() || `Шаблон на базе параметров ${effectiveBot.ticker}`,
      icon: selectedIcon,
      explanation: `Пользовательский шаблон стратегии, сформированный на базе конфигурации ${effectiveBot.name} (${effectiveBot.ticker}). Шаг усреднения: -${effectiveBot.P}%, множитель: ${effectiveBot.C}x, тейк-профит: +${effectiveBot.Z}%, тип заявок: ${effectiveBot.orderType === 'limit' ? 'Лимитные' : 'Рыночные'}.`,
      recommendedWallet: effectiveBot.E,
      C: effectiveBot.C,
      P: effectiveBot.P,
      Z: effectiveBot.Z,
      orderType: effectiveBot.orderType,
      riskLevel,
      tags,
      isCustom: true,
      ticker: effectiveBot.ticker,
      sourceBotId: effectiveBot.id,
      createdAt: new Date().toISOString()
    };

    onSavePreset(newPreset);
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs animate-in fade-in duration-150">
      <div 
        className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-2xl shadow-xl max-w-lg w-full overflow-hidden flex flex-col max-h-[92vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* HEADER */}
        <div className="p-5 border-b border-gray-100 dark:border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-950/70 text-indigo-600 dark:text-indigo-400 flex items-center justify-center border border-indigo-100 dark:border-transparent">
              <BookmarkPlus className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-gray-900 dark:text-white">Сохранить как шаблон</h2>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                Создайте многоразовый шаблон стратегии из конфигурации робота
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* CONTENT FORM */}
        {!effectiveBot ? (
          <div className="p-8 text-center space-y-3">
            <AlertCircle className="w-10 h-10 text-amber-500 mx-auto" />
            <p className="text-sm text-gray-700 dark:text-slate-300">
              Нет доступных роботов для создания шаблона. Сначала создайте робота в системе.
            </p>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 bg-gray-100 dark:bg-slate-800 text-gray-800 dark:text-slate-200 rounded-xl text-xs font-semibold"
            >
              Закрыть
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="p-5 space-y-4 overflow-y-auto flex-1 text-xs">
            
            {/* SOURCE BOT SELECTOR (IF MULTIPLE BOTS EXIST AND NOT PRE-LOCKED) */}
            {!botConfig && availableBots.length > 1 && (
              <div className="space-y-1.5">
                <label className="font-semibold text-gray-700 dark:text-slate-300 flex items-center gap-1.5">
                  <Bot className="w-3.5 h-3.5 text-indigo-500" />
                  <span>Исходный робот:</span>
                </label>
                <select
                  value={selectedBotId}
                  onChange={(e) => setSelectedBotId(e.target.value)}
                  className="w-full px-3 py-2 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white font-medium focus:ring-2 focus:ring-indigo-500 outline-hidden"
                >
                  {availableBots.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name} ({b.ticker}) — P: -{b.P}%, Z: +{b.Z}%, C: {b.C}x
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* PREVIEW OF INHERITED PARAMETERS */}
            <div className="p-3.5 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/40 border border-indigo-100 dark:border-indigo-900/40 space-y-2">
              <div className="flex items-center justify-between text-indigo-900 dark:text-indigo-200 font-semibold">
                <span className="flex items-center gap-1.5">
                  <span
                    className="w-2.5 h-2.5 rounded-full"
                    style={{ backgroundColor: effectiveBot.color || '#6366f1' }}
                  />
                  <span>Базовая конфигурация: {effectiveBot.name} ({effectiveBot.ticker})</span>
                </span>
                <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-indigo-100 dark:bg-indigo-900/60 text-indigo-800 dark:text-indigo-300">
                  {effectiveBot.orderType === 'limit' ? 'Лимитки' : 'По рынку'}
                </span>
              </div>

              <div className="grid grid-cols-4 gap-2 text-center font-mono">
                <div className="p-1.5 bg-white dark:bg-slate-900 rounded-lg border border-indigo-100 dark:border-slate-800">
                  <span className="text-[9px] text-gray-400 block font-sans">Шаг P</span>
                  <span className="font-bold text-rose-600 dark:text-rose-400">-{effectiveBot.P}%</span>
                </div>
                <div className="p-1.5 bg-white dark:bg-slate-900 rounded-lg border border-indigo-100 dark:border-slate-800">
                  <span className="text-[9px] text-gray-400 block font-sans">Тейк Z</span>
                  <span className="font-bold text-emerald-600 dark:text-emerald-400">+{effectiveBot.Z}%</span>
                </div>
                <div className="p-1.5 bg-white dark:bg-slate-900 rounded-lg border border-indigo-100 dark:border-slate-800">
                  <span className="text-[9px] text-gray-400 block font-sans">Множ. C</span>
                  <span className="font-bold text-amber-600 dark:text-amber-400">{effectiveBot.C}x</span>
                </div>
                <div className="p-1.5 bg-white dark:bg-slate-900 rounded-lg border border-indigo-100 dark:border-slate-800">
                  <span className="text-[9px] text-gray-400 block font-sans">Бюджет E</span>
                  <span className="font-bold text-indigo-600 dark:text-indigo-400">{Math.round(effectiveBot.E / 1000)}k ₽</span>
                </div>
              </div>
            </div>

            {/* TEMPLATE NAME */}
            <div className="space-y-1.5">
              <label className="font-semibold text-gray-700 dark:text-slate-300">
                Название шаблона *
              </label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Например: Агрессивный Сбер или Мой Скальпер"
                required
                className="w-full px-3 py-2 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white placeholder-gray-400 focus:ring-2 focus:ring-indigo-500 outline-hidden font-medium"
              />
            </div>

            {/* BADGE CHIPS */}
            <div className="space-y-1.5">
              <label className="font-semibold text-gray-700 dark:text-slate-300">
                Бейдж / Метка категории
              </label>
              <div className="flex flex-wrap gap-1.5 mb-1.5">
                {BADGE_PRESETS.map((bp) => (
                  <button
                    key={bp}
                    type="button"
                    onClick={() => setBadge(bp)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer ${
                      badge === bp
                        ? 'bg-indigo-600 text-white shadow-2xs'
                        : 'bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 hover:bg-gray-200 dark:hover:bg-slate-700'
                    }`}
                  >
                    {bp}
                  </button>
                ))}
              </div>
              <input
                type="text"
                value={badge}
                onChange={(e) => setBadge(e.target.value)}
                placeholder="Или введите свой бейдж..."
                className="w-full px-3 py-1.5 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white placeholder-gray-400 focus:ring-2 focus:ring-indigo-500 outline-hidden"
              />
            </div>

            {/* RISK LEVEL & ICON */}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="font-semibold text-gray-700 dark:text-slate-300">
                  Уровень риска
                </label>
                <select
                  value={riskLevel}
                  onChange={(e) => setRiskLevel(e.target.value as any)}
                  className="w-full px-3 py-2 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white outline-hidden"
                >
                  <option value="low">Низкий (Консервативный)</option>
                  <option value="medium">Средний (Сбалансированный)</option>
                  <option value="high">Высокий (Агрессивный)</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="font-semibold text-gray-700 dark:text-slate-300">
                  Иконка шаблона
                </label>
                <div className="flex gap-1.5">
                  {ICONS.map(({ id, Icon }) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setSelectedIcon(id)}
                      className={`flex-1 p-2 rounded-xl border flex items-center justify-center transition-colors cursor-pointer ${
                        selectedIcon === id
                          ? 'border-indigo-600 bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400'
                          : 'border-gray-200 dark:border-slate-700 bg-gray-50 dark:bg-slate-800 text-gray-500 dark:text-slate-400 hover:border-gray-300'
                      }`}
                    >
                      <Icon className="w-4 h-4" />
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* DESCRIPTION */}
            <div className="space-y-1.5">
              <label className="font-semibold text-gray-700 dark:text-slate-300">
                Заметки / Описание сетапа
              </label>
              <textarea
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Кратко опишите, в каких рыночных условиях или на каких бумагах лучше всего работает данный шаблон..."
                className="w-full px-3 py-2 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl text-gray-900 dark:text-white placeholder-gray-400 focus:ring-2 focus:ring-indigo-500 outline-hidden resize-none"
              />
            </div>

            {/* MODAL ACTIONS */}
            <div className="pt-2 flex items-center justify-end gap-2 border-t border-gray-100 dark:border-slate-800">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-xl text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors font-semibold cursor-pointer"
              >
                Отмена
              </button>
              <button
                type="submit"
                className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold shadow-sm transition-all cursor-pointer"
              >
                <Check className="w-4 h-4" />
                <span>Сохранить в шаблоны</span>
              </button>
            </div>

          </form>
        )}
      </div>
    </div>
  );
};
