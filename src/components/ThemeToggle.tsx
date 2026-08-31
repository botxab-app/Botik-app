import React, { useState, useRef, useEffect } from 'react';
import { Sun, Moon, Laptop, Check } from 'lucide-react';
import { useTheme, ThemeMode } from '../context/ThemeContext';

interface ThemeToggleProps {
  variant?: 'simple' | 'dropdown' | 'pill';
  className?: string;
}

export const ThemeToggle: React.FC<ThemeToggleProps> = ({
  variant = 'dropdown',
  className = '',
}) => {
  const { theme, isDark, setTheme, toggleTheme } = useTheme();
  const [isOpen, setIsOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  // Close dropdown on outside click
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen]);

  if (variant === 'simple') {
    return (
      <button
        type="button"
        onClick={toggleTheme}
        className={`p-2 rounded-xl transition-all duration-200 cursor-pointer ${
          isDark
            ? 'bg-slate-800 text-amber-400 hover:bg-slate-700 hover:text-amber-300 border border-slate-700'
            : 'bg-gray-100 text-gray-700 hover:bg-gray-200 hover:text-indigo-600 border border-gray-200'
        } ${className}`}
        title={isDark ? 'Переключить на светлую тему' : 'Переключить на тёмную тему'}
        aria-label="Переключить тему"
      >
        {isDark ? (
          <Sun className="w-4 h-4 transition-transform hover:rotate-45" />
        ) : (
          <Moon className="w-4 h-4 transition-transform hover:-rotate-12" />
        )}
      </button>
    );
  }

  if (variant === 'pill') {
    return (
      <div
        className={`inline-flex items-center p-1 rounded-xl border ${
          isDark
            ? 'bg-slate-900/90 border-slate-800 text-slate-400'
            : 'bg-gray-100 border-gray-200 text-gray-600'
        } ${className}`}
      >
        <button
          type="button"
          onClick={() => setTheme('light')}
          className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold transition-all ${
            theme === 'light'
              ? 'bg-white text-gray-900 shadow-xs border border-gray-200/80'
              : 'hover:text-gray-900'
          }`}
        >
          <Sun className="w-3.5 h-3.5 text-amber-500" />
          <span>Светлая</span>
        </button>
        <button
          type="button"
          onClick={() => setTheme('dark')}
          className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold transition-all ${
            theme === 'dark'
              ? 'bg-slate-800 text-white shadow-xs border border-slate-700'
              : 'hover:text-white'
          }`}
        >
          <Moon className="w-3.5 h-3.5 text-blue-400" />
          <span>Тёмная</span>
        </button>
        <button
          type="button"
          onClick={() => setTheme('system')}
          className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold transition-all ${
            theme === 'system'
              ? isDark
                ? 'bg-slate-800 text-white shadow-xs border border-slate-700'
                : 'bg-white text-gray-900 shadow-xs border border-gray-200/80'
              : 'hover:text-gray-900 dark:hover:text-white'
          }`}
        >
          <Laptop className="w-3.5 h-3.5" />
          <span>Авто</span>
        </button>
      </div>
    );
  }

  // Dropdown variant
  return (
    <div className={`relative ${className}`} ref={dropdownRef}>
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className={`flex items-center gap-1.5 p-2 rounded-xl transition-all duration-200 cursor-pointer ${
          isDark
            ? 'bg-slate-800/90 hover:bg-slate-700 text-amber-400 border border-slate-700'
            : 'bg-white hover:bg-gray-50 text-gray-700 border border-gray-200 shadow-2xs'
        }`}
        title="Выбрать тему оформления"
        aria-label="Выбрать тему"
        aria-expanded={isOpen}
      >
        {isDark ? (
          <Moon className="w-4 h-4 text-blue-400 transition-transform" />
        ) : (
          <Sun className="w-4 h-4 text-amber-500 transition-transform" />
        )}
      </button>

      {isOpen && (
        <div
          className={`absolute right-0 mt-2 w-44 rounded-2xl p-1.5 shadow-xl border z-50 animate-in fade-in zoom-in-95 duration-150 ${
            isDark
              ? 'bg-slate-900 border-slate-800 text-slate-200 shadow-black/50'
              : 'bg-white border-gray-200 text-gray-800 shadow-gray-200/80'
          }`}
        >
          <div className="px-2.5 py-1.5 text-[11px] font-bold uppercase tracking-wider text-gray-400 dark:text-slate-400">
            Тема оформления
          </div>

          <button
            type="button"
            onClick={() => {
              setTheme('light');
              setIsOpen(false);
            }}
            className={`w-full flex items-center justify-between px-2.5 py-2 rounded-xl text-xs font-medium transition-colors cursor-pointer ${
              theme === 'light'
                ? isDark
                  ? 'bg-slate-800 text-white font-semibold'
                  : 'bg-indigo-50 text-indigo-700 font-semibold'
                : 'hover:bg-gray-100 dark:hover:bg-slate-800/80'
            }`}
          >
            <div className="flex items-center gap-2">
              <Sun className="w-4 h-4 text-amber-500" />
              <span>Светлая тема</span>
            </div>
            {theme === 'light' && <Check className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />}
          </button>

          <button
            type="button"
            onClick={() => {
              setTheme('dark');
              setIsOpen(false);
            }}
            className={`w-full flex items-center justify-between px-2.5 py-2 rounded-xl text-xs font-medium transition-colors cursor-pointer ${
              theme === 'dark'
                ? isDark
                  ? 'bg-slate-800 text-white font-semibold'
                  : 'bg-indigo-50 text-indigo-700 font-semibold'
                : 'hover:bg-gray-100 dark:hover:bg-slate-800/80'
            }`}
          >
            <div className="flex items-center gap-2">
              <Moon className="w-4 h-4 text-blue-400" />
              <span>Тёмная тема</span>
            </div>
            {theme === 'dark' && <Check className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />}
          </button>

          <button
            type="button"
            onClick={() => {
              setTheme('system');
              setIsOpen(false);
            }}
            className={`w-full flex items-center justify-between px-2.5 py-2 rounded-xl text-xs font-medium transition-colors cursor-pointer ${
              theme === 'system'
                ? isDark
                  ? 'bg-slate-800 text-white font-semibold'
                  : 'bg-indigo-50 text-indigo-700 font-semibold'
                : 'hover:bg-gray-100 dark:hover:bg-slate-800/80'
            }`}
          >
            <div className="flex items-center gap-2">
              <Laptop className="w-4 h-4 text-gray-500 dark:text-slate-400" />
              <span>Системная (авто)</span>
            </div>
            {theme === 'system' && <Check className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />}
          </button>
        </div>
      )}
    </div>
  );
};
