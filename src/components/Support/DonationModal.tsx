import React, { useState } from 'react';
import { Heart, Copy, Check, X, CreditCard, Sparkles } from 'lucide-react';

interface DonationModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const DonationModal: React.FC<DonationModalProps> = ({ isOpen, onClose }) => {
  const [copied, setCopied] = useState(false);
  const cardNumber = '2203 6203 2364 7178';
  const rawCardNumber = cardNumber.replace(/\s+/g, '');

  if (!isOpen) return null;

  const handleCopy = async () => {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(rawCardNumber);
      } else {
        const textArea = document.createElement('textarea');
        textArea.value = rawCardNumber;
        document.body.appendChild(textArea);
        textArea.select();
        document.execCommand('copy');
        document.body.removeChild(textArea);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch (err) {
      console.error('Failed to copy card number:', err);
    }
  };

  return (
    <div
      id="donation-modal-overlay"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-fade-in"
      onClick={onClose}
    >
      <div
        id="donation-modal-card"
        className="relative w-full max-w-md bg-white dark:bg-slate-900 border border-gray-100 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden animate-scale-up"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Декоративная подсветка фона */}
        <div className="absolute -top-24 -right-24 w-48 h-48 bg-rose-500/10 rounded-full blur-3xl pointer-events-none" />
        <div className="absolute -bottom-24 -left-24 w-48 h-48 bg-blue-500/10 rounded-full blur-3xl pointer-events-none" />

        {/* Шапка модального окна */}
        <div className="relative flex items-center justify-between p-5 border-b border-gray-100 dark:border-slate-800/80">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-rose-50 dark:bg-rose-950/40 text-rose-500 flex items-center justify-center border border-rose-100 dark:border-rose-900/40 shadow-sm">
              <Heart className="w-5 h-5 fill-rose-500/20" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-gray-900 dark:text-white leading-tight flex items-center gap-1.5">
                Поддержать проект
                <Sparkles className="w-3.5 h-3.5 text-amber-500" />
              </h3>
              <p className="text-xs text-gray-500 dark:text-slate-400">Развитие платформы алготрейдинга</p>
            </div>
          </div>
          <button
            id="donation-close-btn"
            onClick={onClose}
            className="p-1.5 text-gray-400 hover:text-gray-600 dark:hover:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-800 rounded-lg transition-colors"
            title="Закрыть"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Содержимое */}
        <div className="p-5 space-y-4">
          <p className="text-sm text-gray-600 dark:text-slate-300 leading-relaxed">
            BOTIK развивается как независимая система умной автоматизации торговли. 
            Если алгоритмы экономят ваше время и помогают в работе с биржей, вы можете поддержать разработку и оплату серверов.
          </p>

          {/* Стилизованная банковская карта БКС Банка */}
          <div className="relative rounded-xl p-5 bg-gradient-to-br from-slate-900 via-sky-950 to-slate-900 text-white shadow-xl border border-sky-500/20 overflow-hidden">
            <div className="absolute top-0 right-0 w-36 h-36 bg-sky-400/10 rounded-full blur-2xl pointer-events-none" />
            
            <div className="flex items-center justify-between mb-6">
              <div className="flex items-center gap-2">
                <CreditCard className="w-5 h-5 text-sky-400" />
                <span className="text-xs font-bold tracking-wider text-sky-300 uppercase">БКС Банк</span>
              </div>
              <span className="text-[11px] font-semibold px-2 py-0.5 rounded bg-white/10 text-white/90 tracking-wider">
                МИР
              </span>
            </div>

            <div className="space-y-1 mb-4">
              <div className="text-[10px] text-sky-200/70 font-mono uppercase tracking-wider">Номер карты получателя</div>
              <div className="font-mono text-xl sm:text-2xl font-bold tracking-widest text-white drop-shadow-sm select-all">
                {cardNumber}
              </div>
            </div>

            <div className="flex items-center justify-between pt-2 border-t border-white/10 text-xs text-sky-200/80">
              <span>Для переводов по СБП / номеру карты</span>
              <span className="text-emerald-400 font-medium">Без комиссии</span>
            </div>
          </div>

          {/* Кнопка быстрого копирования номера */}
          <button
            id="donation-copy-card-btn"
            onClick={handleCopy}
            className={`w-full py-2.5 px-4 rounded-xl font-medium text-sm transition-all duration-200 flex items-center justify-center gap-2 shadow-sm ${
              copied
                ? 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-emerald-500/20'
                : 'bg-rose-500 hover:bg-rose-600 text-white shadow-rose-500/25 active:scale-[0.99]'
            }`}
          >
            {copied ? (
              <>
                <Check className="w-4 h-4 stroke-[2.5]" />
                <span>Номер карты скопирован!</span>
              </>
            ) : (
              <>
                <Copy className="w-4 h-4" />
                <span>Скопировать номер карты</span>
              </>
            )}
          </button>
        </div>

        {/* Подвал модального окна */}
        <div className="px-5 py-3.5 bg-gray-50/80 dark:bg-slate-900/80 border-t border-gray-100 dark:border-slate-800/80 flex items-center justify-between text-xs text-gray-500 dark:text-slate-400">
          <span>Спасибо за ваш вклад в проект!</span>
          <button
            onClick={onClose}
            className="font-medium text-gray-700 dark:text-slate-300 hover:underline"
          >
            Закрыть
          </button>
        </div>
      </div>
    </div>
  );
};
