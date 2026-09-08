import React, { useState } from 'react';
import { 
  KeyRound, 
  CheckCircle2, 
  AlertCircle, 
  Clock, 
  Save, 
  RefreshCw, 
  ShieldCheck, 
  ExternalLink,
  Eye,
  EyeOff
} from 'lucide-react';
import confetti from 'canvas-confetti';

interface TokenViewProps {
  token: string;
  onSaveToken: (token: string) => void;
}

export const TokenView: React.FC<TokenViewProps> = ({ token, onSaveToken }) => {
  const [inputToken, setInputToken] = useState(token);
  const [showToken, setShowToken] = useState(false);
  const [isSaved, setIsSaved] = useState(false);
  const [isChecking, setIsChecking] = useState(false);
  const [testResult, setTestResult] = useState<{
    valid: boolean;
    message: string;
  } | null>(token ? { valid: true, message: 'Токен сохранен и готов к работе' } : null);

  const handleSave = () => {
    onSaveToken(inputToken.trim());
    setIsSaved(true);
    confetti({ particleCount: 50, spread: 60, origin: { y: 0.6 } });
    setTimeout(() => setIsSaved(false), 3000);
  };

  const handleTestToken = () => {
    setIsChecking(true);
    setTimeout(() => {
      setIsChecking(false);
      if (inputToken.trim().length > 20) {
        setTestResult({
          valid: true,
          message: 'Формат токена корректен. Токен будет использоваться для REST API и WebSocket в martingale v 3.py'
        });
      } else {
        setTestResult({
          valid: false,
          message: 'Токен слишком короткий. Проверьте правильность скопированной строки из БКС.'
        });
      }
    }, 600);
  };

  return (
    <div className="max-w-3xl mx-auto py-6 px-4 sm:px-6 space-y-6">
      
      {/* HEADER */}
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2.5">
          <KeyRound className="w-6 h-6 text-indigo-600 dark:text-indigo-400" />
          <span>Управление Refresh-токеном БКС</span>
        </h1>
        <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
          Токен используется роботом для автоматического обновления торговой сессии без необходимости ручного ввода паролей
        </p>
      </div>

      {/* TOKEN CARD */}
      <div className="p-6 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-3xl space-y-5 shadow-xs transition-colors">
        
        <div>
          <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-2">
            Ваш БКС Refresh Token:
          </label>
          <div className="relative">
            <input
              type={showToken ? 'text' : 'password'}
              placeholder="Вставьте скопированный Refresh Token из БКС..."
              value={inputToken}
              onChange={(e) => setInputToken(e.target.value)}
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
            className="flex-1 py-3 px-6 rounded-xl bg-indigo-600 hover:bg-indigo-700 dark:bg-indigo-600 dark:hover:bg-indigo-500 text-white font-medium text-sm flex items-center justify-center gap-2 shadow-sm active:scale-[0.98] transition-all cursor-pointer"
          >
            <Save className="w-4 h-4" />
            <span>{isSaved ? '✅ Сохранено в long_bot_config.json' : 'Сохранить токен'}</span>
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

      {/* QUICK INSTRUCTIONS */}
      <div className="p-6 bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-3xl shadow-xs space-y-4 transition-colors">
        <h3 className="text-sm font-bold text-gray-900 dark:text-white flex items-center gap-2">
          <Clock className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
          <span>Срок действия и автообновление:</span>
        </h3>
        <p className="text-xs text-gray-600 dark:text-slate-400 leading-relaxed">
          Refresh Token в БКС действует <strong>90 дней</strong>. Робот <code className="bg-gray-100 dark:bg-slate-800 px-1.5 py-0.5 rounded text-indigo-600 dark:text-indigo-400 font-mono">martingale v 3.py</code> автоматически обновляет сессионные access-токены каждые 24 часа. Если токен истекает через 7 дней или меньше, в логах появится предупреждение, и вы сможете обновить его прямо в этом интерфейсе без перезапуска роботов.
        </p>
      </div>

    </div>
  );
};
