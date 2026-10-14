import React, { useState } from 'react';
import { 
  ShieldCheck, 
  Scale, 
  Zap, 
  Target, 
  Sparkles, 
  ArrowRight, 
  Sliders,
  BookmarkPlus,
  Bookmark,
  Trash2,
  Bot,
  UserCheck
} from 'lucide-react';
import { DEFAULT_PRESETS } from '../../services/botStorage';
import { PresetConfig } from '../../types/bot';

interface PresetsViewProps {
  onApplyPreset: (preset: PresetConfig) => void;
  customPresets?: PresetConfig[];
  onDeleteCustomPreset?: (presetId: string) => void;
  onOpenCreatePreset?: () => void;
  availableBotsCount?: number;
}

export const PresetsView: React.FC<PresetsViewProps> = ({ 
  onApplyPreset,
  customPresets = [],
  onDeleteCustomPreset,
  onOpenCreatePreset,
  availableBotsCount = 0
}) => {
  const [activeFilter, setActiveFilter] = useState<'all' | 'custom' | 'system'>('all');

  const getIcon = (iconName: string, isCustom?: boolean) => {
    switch (iconName) {
      case 'ShieldCheck':
        return <ShieldCheck className="w-6 h-6 text-indigo-600 dark:text-indigo-400" />;
      case 'Scale':
        return <Scale className="w-6 h-6 text-blue-600 dark:text-blue-400" />;
      case 'Zap':
        return <Zap className="w-6 h-6 text-amber-600 dark:text-amber-400" />;
      case 'Target':
        return <Target className="w-6 h-6 text-purple-600 dark:text-purple-400" />;
      default:
        return isCustom ? (
          <Bookmark className="w-6 h-6 text-emerald-600 dark:text-emerald-400" />
        ) : (
          <Sliders className="w-6 h-6 text-gray-600 dark:text-slate-400" />
        );
    }
  };

  const hasCustom = customPresets.length > 0;

  return (
    <div className="max-w-7xl mx-auto py-6 px-4 sm:px-6 lg:px-8 space-y-6">
      
      {/* HEADER WITH ACTION BUTTON */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2.5">
            <Sliders className="w-6 h-6 text-indigo-600 dark:text-indigo-400" />
            <span>Шаблоны торговых стратегий</span>
          </h1>
          <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
            Готовые профили риска Антимартингейл и ваши сохраненные пользовательские сетапы
          </p>
        </div>

        {onOpenCreatePreset && availableBotsCount > 0 && (
          <button
            type="button"
            onClick={onOpenCreatePreset}
            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-xs shadow-sm transition-all cursor-pointer whitespace-nowrap"
          >
            <BookmarkPlus className="w-4 h-4" />
            <span>Создать шаблон из робота</span>
          </button>
        )}
      </div>

      {/* FILTER BUTTONS / TABS */}
      <div className="flex items-center gap-2 border-b border-gray-200 dark:border-slate-800 pb-3">
        <button
          type="button"
          onClick={() => setActiveFilter('all')}
          className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold transition-colors cursor-pointer ${
            activeFilter === 'all'
              ? 'bg-indigo-600 text-white shadow-2xs'
              : 'bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
          }`}
        >
          Все ({DEFAULT_PRESETS.length + customPresets.length})
        </button>

        <button
          type="button"
          onClick={() => setActiveFilter('custom')}
          className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold transition-colors cursor-pointer ${
            activeFilter === 'custom'
              ? 'bg-emerald-600 text-white shadow-2xs'
              : 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100'
          }`}
        >
          <Bookmark className="w-3.5 h-3.5" />
          <span>Мои шаблоны ({customPresets.length})</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveFilter('system')}
          className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold transition-colors cursor-pointer ${
            activeFilter === 'system'
              ? 'bg-indigo-600 text-white shadow-2xs'
              : 'bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
          }`}
        >
          Базовые ({DEFAULT_PRESETS.length})
        </button>
      </div>

      {/* 1. SECTION: USER CUSTOM PRESETS */}
      {(activeFilter === 'all' || activeFilter === 'custom') && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <Bookmark className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
              <span>Мои шаблоны</span>
              <span className="text-xs px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 font-semibold">
                {customPresets.length}
              </span>
            </h2>
          </div>

          {!hasCustom ? (
            <div className="p-6 bg-white dark:bg-slate-900 border border-dashed border-gray-300 dark:border-slate-800 rounded-2xl text-center space-y-3">
              <div className="w-12 h-12 mx-auto rounded-2xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
                <BookmarkPlus className="w-6 h-6" />
              </div>
              <div className="max-w-md mx-auto">
                <h3 className="text-sm font-bold text-gray-900 dark:text-white">
                  Нет сохраненных шаблонов
                </h3>
                <p className="text-xs text-gray-500 dark:text-slate-400 mt-1 leading-relaxed">
                  Вы можете сохранить проверенные параметры любого вашего робота в виде многоразового шаблона. Нажмите иконку закладки на карточке робота на Дашборде или кнопку сверху.
                </p>
              </div>
              {onOpenCreatePreset && availableBotsCount > 0 && (
                <button
                  type="button"
                  onClick={onOpenCreatePreset}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-2xs transition-colors cursor-pointer"
                >
                  <BookmarkPlus className="w-3.5 h-3.5" />
                  <span>Создать шаблон прямо сейчас</span>
                </button>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              {customPresets.map((preset) => {
                const isMultik = preset.botType === 'multik';
                return (
                  <div
                    key={preset.id}
                    className={`p-6 bg-white dark:bg-slate-900 border rounded-3xl space-y-4 shadow-xs hover:shadow-md transition-all flex flex-col justify-between relative group ${
                      isMultik
                        ? 'border-purple-200/90 dark:border-purple-900/40'
                        : 'border-emerald-200/90 dark:border-emerald-900/40'
                    }`}
                  >
                    <div className="space-y-3">
                      
                      {/* TOP ROW: ICON + TITLE + BADGES + DELETE */}
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className={`w-12 h-12 rounded-2xl flex items-center justify-center shrink-0 border ${
                            isMultik
                              ? 'bg-purple-50 dark:bg-purple-950/70 border-purple-100 dark:border-transparent text-purple-600 dark:text-purple-400'
                              : 'bg-emerald-50 dark:bg-emerald-950/70 border-emerald-100 dark:border-transparent'
                          }`}>
                            {getIcon(preset.icon, true)}
                          </div>
                          <div className="min-w-0">
                            <h3 className="font-bold text-lg text-gray-900 dark:text-white truncate">
                              {preset.name}
                            </h3>
                            <span className="text-xs text-gray-500 dark:text-slate-400 line-clamp-1">
                              {preset.description}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                          {isMultik && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-purple-500/15 text-purple-700 dark:text-purple-300 border border-purple-500/30">
                              MULTIK PRO
                            </span>
                          )}
                          <span className={`px-2.5 py-1 rounded-full text-xs font-semibold border ${
                            isMultik
                              ? 'bg-purple-50 dark:bg-purple-950/80 text-purple-700 dark:text-purple-300 border-purple-200 dark:border-transparent'
                              : 'bg-emerald-50 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-transparent'
                          }`}>
                            {preset.badge || 'Мой сетап'}
                          </span>

                          {onDeleteCustomPreset && (
                            <button
                              type="button"
                              onClick={() => onDeleteCustomPreset(preset.id)}
                              title="Удалить этот шаблон"
                              className="p-1.5 rounded-lg text-gray-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </div>

                      {/* EXPLANATION */}
                      <p className={`text-xs p-3.5 rounded-2xl border leading-relaxed ${
                        isMultik
                          ? 'text-purple-950 dark:text-purple-200 bg-purple-50/40 dark:bg-slate-800/60 border-purple-100/60 dark:border-transparent'
                          : 'text-gray-600 dark:text-slate-300 bg-emerald-50/40 dark:bg-slate-800/60 border-emerald-100/60 dark:border-transparent'
                      }`}>
                        {preset.explanation}
                      </p>

                      {/* PARAMETER CHIPS: POLYMORPHIC */}
                      {isMultik ? (
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono">
                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Режим:</span>
                            <span className="text-purple-600 dark:text-purple-400 font-bold text-sm uppercase">{preset.tradeMode || 'BOTH'}</span>
                          </div>

                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Таймфрейм:</span>
                            <span className="text-indigo-600 dark:text-indigo-400 font-bold text-sm">{preset.timeframe || 'M5'}</span>
                          </div>

                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Защит. стоп:</span>
                            <span className="text-rose-600 dark:text-rose-400 font-bold text-sm">
                              {preset.adverseExitPercent ? `-${preset.adverseExitPercent}%` : 'Выкл'}
                            </span>
                          </div>

                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Позиция:</span>
                            <span className="text-emerald-600 dark:text-emerald-400 font-bold text-sm">{preset.maxPositionPercent || 100}%</span>
                          </div>
                        </div>
                      ) : (
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono">
                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Шаг падения (P):</span>
                            <span className="text-rose-600 dark:text-rose-400 font-bold text-sm">-{preset.P}%</span>
                          </div>

                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Тейк-профит (Z):</span>
                            <span className="text-emerald-600 dark:text-emerald-400 font-bold text-sm">+{preset.Z}%</span>
                          </div>

                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Множитель (C):</span>
                            <span className="text-amber-600 dark:text-amber-400 font-bold text-sm">{preset.C}x</span>
                          </div>

                          <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                            <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Тип заявок:</span>
                            <span className="text-gray-900 dark:text-white font-bold text-sm uppercase">{preset.orderType}</span>
                          </div>
                        </div>
                      )}

                      {/* TAGS */}
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {preset.tags.map((t) => (
                          <span
                            key={t}
                            className={`px-2.5 py-0.5 rounded-md text-[11px] font-medium border ${
                              isMultik
                                ? 'bg-purple-50 dark:bg-slate-800 text-purple-800 dark:text-purple-300 border-purple-100 dark:border-transparent'
                                : 'bg-emerald-50 dark:bg-slate-800 text-emerald-800 dark:text-emerald-300 border-emerald-100 dark:border-transparent'
                            }`}
                          >
                            #{t}
                          </span>
                        ))}
                      </div>
                    </div>

                    {/* ACTION BUTTON */}
                    <div className="pt-2">
                      <button
                        type="button"
                        onClick={() => onApplyPreset(preset)}
                        className={`w-full py-2.5 px-4 rounded-xl text-white font-semibold text-xs flex items-center justify-center gap-2 shadow-2xs transition-all cursor-pointer ${
                          isMultik
                            ? 'bg-purple-600 hover:bg-purple-700 dark:bg-purple-600 dark:hover:bg-purple-500'
                            : 'bg-emerald-600 hover:bg-emerald-700 dark:bg-emerald-600 dark:hover:bg-emerald-500'
                        }`}
                      >
                        <span>Применить этот шаблон в мастере</span>
                        <ArrowRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 2. SECTION: SYSTEM DEFAULT PRESETS */}
      {(activeFilter === 'all' || activeFilter === 'system') && (
        <div className="space-y-4 pt-2">
          <h2 className="text-base font-bold text-gray-900 dark:text-white flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
            <span>Базовые проверенные шаблоны</span>
            <span className="text-xs px-2 py-0.5 rounded-full bg-indigo-100 dark:bg-indigo-950 text-indigo-800 dark:text-indigo-300 font-semibold">
              {DEFAULT_PRESETS.length}
            </span>
          </h2>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            {DEFAULT_PRESETS.map((preset) => (
              <div
                key={preset.id}
                className="p-6 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-3xl space-y-4 shadow-xs hover:shadow-md hover:border-gray-300 dark:hover:border-transparent transition-all flex flex-col justify-between"
              >
                <div className="space-y-3">
                  
                  {/* TOP ROW: ICON + TITLE + BADGE */}
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <div className="w-12 h-12 rounded-2xl bg-indigo-50 dark:bg-indigo-950/70 border border-indigo-100 dark:border-transparent flex items-center justify-center">
                        {getIcon(preset.icon)}
                      </div>
                      <div>
                        <h3 className="font-bold text-lg text-gray-900 dark:text-white">{preset.name}</h3>
                        <span className="text-xs text-gray-500 dark:text-slate-400">{preset.description}</span>
                      </div>
                    </div>

                    <span className="px-3 py-1 rounded-full text-xs font-semibold bg-indigo-50 dark:bg-indigo-950/80 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-transparent shrink-0">
                      {preset.badge}
                    </span>
                  </div>

                  {/* EXPLANATION */}
                  <p className="text-xs text-gray-600 dark:text-slate-300 bg-gray-50 dark:bg-slate-800/60 p-3.5 rounded-2xl border border-gray-200/80 dark:border-transparent leading-relaxed">
                    {preset.explanation}
                  </p>

                  {/* PARAMETER CHIPS */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono">
                    <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                      <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Шаг падения (P):</span>
                      <span className="text-rose-600 dark:text-rose-400 font-bold text-sm">-{preset.P}%</span>
                    </div>

                    <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                      <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Тейк-профит (Z):</span>
                      <span className="text-emerald-600 dark:text-emerald-400 font-bold text-sm">+{preset.Z}%</span>
                    </div>

                    <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                      <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Множитель (C):</span>
                      <span className="text-amber-600 dark:text-amber-400 font-bold text-sm">{preset.C}x</span>
                    </div>

                    <div className="p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-transparent">
                      <span className="text-gray-400 dark:text-slate-400 block text-[10px] uppercase font-sans">Тип заявок:</span>
                      <span className="text-gray-900 dark:text-white font-bold text-sm uppercase">{preset.orderType}</span>
                    </div>
                  </div>

                  {/* TAGS */}
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {preset.tags.map((t) => (
                      <span
                        key={t}
                        className="px-2.5 py-0.5 rounded-md bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-300 text-[11px] font-medium"
                      >
                        #{t}
                      </span>
                    ))}
                  </div>
                </div>

                {/* ACTION BUTTON */}
                <div className="pt-2">
                  <button
                    type="button"
                    onClick={() => onApplyPreset(preset)}
                    className="w-full py-2.5 px-4 rounded-xl bg-white dark:bg-slate-800 hover:bg-indigo-50 dark:hover:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300 font-semibold text-xs flex items-center justify-center gap-2 border border-gray-200 dark:border-transparent shadow-2xs hover:border-indigo-300 dark:hover:border-transparent transition-all cursor-pointer"
                  >
                    <span>Применить этот шаблон в мастере</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

    </div>
  );
};
