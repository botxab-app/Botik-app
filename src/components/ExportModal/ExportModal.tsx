import React, { useState } from 'react';
import { 
  X, 
  Download, 
  Copy, 
  Check, 
  FileCode, 
  FileJson, 
  Terminal, 
  Sparkles,
  Layers
} from 'lucide-react';
import { BotConfig } from '../../types/bot';
import { 
  generateBotConfigJson, 
  generateSingleBotPythonScript, 
  generateMultiBotRunnerScript 
} from '../../services/pythonGenerator';

interface ExportModalProps {
  configs: BotConfig[];
  selectedConfig?: BotConfig | null;
  onClose: () => void;
}

export const ExportModal: React.FC<ExportModalProps> = ({
  configs,
  selectedConfig,
  onClose,
}) => {
  const [activeTab, setActiveTab] = useState<'config' | 'single_py' | 'multi_py' | 'bat'>('config');
  const [copied, setCopied] = useState(false);

  const targetConfig = selectedConfig || configs[0] || {
    id: 'sample',
    name: 'Сбербанк Лонг',
    ticker: 'SBER',
    E: 50000,
    C: 0.8,
    P: 1.5,
    Z: 0.8,
    orderType: 'market',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  const getExportContent = () => {
    switch (activeTab) {
      case 'config':
        return generateBotConfigJson(targetConfig, configs);
      case 'single_py':
        return generateSingleBotPythonScript(targetConfig);
      case 'multi_py':
        return generateMultiBotRunnerScript(configs);
      case 'bat':
        return `@echo off
chcp 65001 > nul
echo ========================================================
echo   Запуск роботов Martingale v3 через Botik Multi-Runner
echo ========================================================
python --version >nul 2>&1
if errorlevel 1 (
    echo [ОШИБКА] Python не найден! Установите Python 3.9+ с официального сайта python.org
    pause
    exit /b
)
echo Установка зависимостей...
pip install -q requests websocket-client urllib3
echo Запуск торговых экземпляров...
python run_all_bots.py
pause
`;
    }
  };

  const getFileName = () => {
    switch (activeTab) {
      case 'config':
        return 'long_bot_config.json';
      case 'single_py':
        return `run_${targetConfig.ticker.toLowerCase()}_bot.py`;
      case 'multi_py':
        return 'run_all_bots.py';
      case 'bat':
        return 'start_bots.bat';
    }
  };

  const handleCopy = () => {
    navigator.clipboard.writeText(getExportContent());
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleDownload = () => {
    const text = getExportContent();
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = getFileName();
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="fixed inset-0 z-50 bg-gray-900/40 dark:bg-black/70 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-transparent w-full max-w-3xl rounded-3xl overflow-hidden shadow-2xl flex flex-col max-h-[90vh]">
        
        {/* HEADER */}
        <div className="p-5 border-b border-gray-200 dark:border-slate-800 bg-gray-50/70 dark:bg-slate-900/90 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-indigo-50 dark:bg-indigo-950/70 border border-indigo-100 dark:border-indigo-800/60 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
              <Download className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-bold text-gray-900 dark:text-white text-base">
                Экспорт файлов для запуска Python-робота
              </h2>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                Сохранение конфигураций и готовых скриптов запуска
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            className="p-1.5 text-gray-400 hover:text-gray-700 dark:hover:text-slate-200 rounded-lg hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* TABS */}
        <div className="flex border-b border-gray-200 dark:border-slate-800 bg-gray-50/40 dark:bg-slate-950/40 p-2 gap-2 overflow-x-auto text-xs">
          <button
            onClick={() => setActiveTab('config')}
            className={`flex items-center gap-1.5 px-3 py-2 rounded-xl font-semibold transition-all whitespace-nowrap cursor-pointer ${
              activeTab === 'config'
                ? 'bg-white dark:bg-slate-800 text-indigo-600 dark:text-indigo-400 border border-gray-200 dark:border-slate-700 shadow-2xs'
                : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
            }`}
          >
            <FileJson className="w-4 h-4" />
            <span>long_bot_config.json</span>
          </button>

          <button
            onClick={() => setActiveTab('single_py')}
            className={`flex items-center gap-1.5 px-3 py-2 rounded-xl font-semibold transition-all whitespace-nowrap cursor-pointer ${
              activeTab === 'single_py'
                ? 'bg-white dark:bg-slate-800 text-indigo-600 dark:text-indigo-400 border border-gray-200 dark:border-slate-700 shadow-2xs'
                : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
            }`}
          >
            <FileCode className="w-4 h-4" />
            <span>Скрипт {targetConfig.ticker} (.py)</span>
          </button>

          <button
            onClick={() => setActiveTab('multi_py')}
            className={`flex items-center gap-1.5 px-3 py-2 rounded-xl font-semibold transition-all whitespace-nowrap cursor-pointer ${
              activeTab === 'multi_py'
                ? 'bg-white dark:bg-slate-800 text-indigo-600 dark:text-indigo-400 border border-gray-200 dark:border-slate-700 shadow-2xs'
                : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
            }`}
          >
            <Layers className="w-4 h-4" />
            <span>Менеджер всех роботов (run_all_bots.py)</span>
          </button>

          <button
            onClick={() => setActiveTab('bat')}
            className={`flex items-center gap-1.5 px-3 py-2 rounded-xl font-semibold transition-all whitespace-nowrap cursor-pointer ${
              activeTab === 'bat'
                ? 'bg-white dark:bg-slate-800 text-indigo-600 dark:text-indigo-400 border border-gray-200 dark:border-slate-700 shadow-2xs'
                : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
            }`}
          >
            <Terminal className="w-4 h-4" />
            <span>1-Click Батник (.bat)</span>
          </button>
        </div>

        {/* CODE PREVIEW */}
        <div className="flex-1 p-4 bg-gray-900 dark:bg-slate-950 overflow-y-auto font-mono text-xs text-gray-100 border-t border-b border-transparent dark:border-slate-800/80">
          <pre className="whitespace-pre-wrap select-all">{getExportContent()}</pre>
        </div>

        {/* FOOTER ACTIONS */}
        <div className="p-4 border-t border-gray-200 dark:border-slate-800 bg-gray-50/70 dark:bg-slate-900/90 flex items-center justify-between gap-3">
          <span className="text-xs text-gray-500 dark:text-slate-400 truncate">
            Файл: <strong className="text-gray-900 dark:text-white font-mono">{getFileName()}</strong>
          </span>

          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={handleCopy}
              className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-white dark:bg-slate-800 hover:bg-gray-50 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-200 font-semibold text-xs border border-gray-200 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
            >
              {copied ? <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400" /> : <Copy className="w-4 h-4" />}
              <span>{copied ? 'Скопировано!' : 'Копировать'}</span>
            </button>

            <button
              onClick={handleDownload}
              className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 dark:bg-indigo-600 dark:hover:bg-indigo-500 text-white font-medium text-xs shadow-sm active:scale-[0.98] transition-all cursor-pointer"
            >
              <Download className="w-4 h-4 stroke-[2.5]" />
              <span>Скачать файл</span>
            </button>
          </div>
        </div>

      </div>
    </div>
  );
};
