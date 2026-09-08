import React from 'react';
import { 
  ShieldCheck, 
  Scale, 
  Zap, 
  Target, 
  Sparkles, 
  ArrowRight, 
  Sliders,
  CheckCircle2
} from 'lucide-react';
import { DEFAULT_PRESETS } from '../../services/botStorage';
import { PresetConfig, BotConfig } from '../../types/bot';

interface PresetsViewProps {
  onApplyPreset: (preset: PresetConfig) => void;
}

export const PresetsView: React.FC<PresetsViewProps> = ({ onApplyPreset }) => {
  const getIcon = (iconName: string) => {
    switch (iconName) {
      case 'ShieldCheck':
        return <ShieldCheck className="w-6 h-6 text-indigo-600" />;
      case 'Scale':
        return <Scale className="w-6 h-6 text-blue-600" />;
      case 'Zap':
        return <Zap className="w-6 h-6 text-amber-600" />;
      case 'Target':
        return <Target className="w-6 h-6 text-purple-600" />;
      default:
        return <Sliders className="w-6 h-6 text-gray-600" />;
    }
  };

  return (
    <div className="max-w-7xl mx-auto py-6 px-4 sm:px-6 lg:px-8 space-y-6">
      
      {/* HEADER */}
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2.5">
          <Sliders className="w-6 h-6 text-indigo-600 dark:text-indigo-400" />
          <span>Готовые проверенные шаблоны конфигурации</span>
        </h1>
        <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
          Выберите готовый профиль риска для стратегии Martingale v3 под ваш стиль торговли
        </p>
      </div>

      {/* PRESETS GRID */}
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
  );
};
