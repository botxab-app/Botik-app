import React, { useRef, useState, useEffect, useCallback } from 'react';
import { 
  Bot, 
  PlusCircle, 
  Layers, 
  Calculator, 
  Sliders, 
  BookOpen, 
  KeyRound,
  ChevronLeft,
  ChevronRight
} from 'lucide-react';

interface NavbarProps {
  activeTab: 'dashboard' | 'wizard' | 'calculator' | 'presets' | 'knowledge' | 'token';
  setActiveTab: (tab: 'dashboard' | 'wizard' | 'calculator' | 'presets' | 'knowledge' | 'token') => void;
  activeBotsCount: number;
  totalBotsCount: number;
  hasValidToken: boolean;
  onOpenCreateModal: () => void;
}

export const Navbar: React.FC<NavbarProps> = ({
  activeTab,
  setActiveTab,
  activeBotsCount,
  totalBotsCount,
  hasValidToken,
  onOpenCreateModal,
}) => {
  // Desktop navigation scroll logic
  const desktopNavRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  // Mobile navigation scroll logic
  const mobileNavRef = useRef<HTMLDivElement>(null);
  const [canScrollMobileLeft, setCanScrollMobileLeft] = useState(false);
  const [canScrollMobileRight, setCanScrollMobileRight] = useState(false);

  const checkDesktopScroll = useCallback(() => {
    const el = desktopNavRef.current;
    if (!el) return;
    const { scrollLeft, scrollWidth, clientWidth } = el;
    setCanScrollLeft(scrollLeft > 4);
    setCanScrollRight(scrollLeft < scrollWidth - clientWidth - 4);
  }, []);

  const checkMobileScroll = useCallback(() => {
    const el = mobileNavRef.current;
    if (!el) return;
    const { scrollLeft, scrollWidth, clientWidth } = el;
    setCanScrollMobileLeft(scrollLeft > 4);
    setCanScrollMobileRight(scrollLeft < scrollWidth - clientWidth - 4);
  }, []);

  const scrollNav = (ref: React.RefObject<HTMLDivElement | null>, direction: 'left' | 'right') => {
    const el = ref.current;
    if (!el) return;
    const offset = 200;
    el.scrollBy({
      left: direction === 'left' ? -offset : offset,
      behavior: 'smooth'
    });
  };

  useEffect(() => {
    const dEl = desktopNavRef.current;
    const mEl = mobileNavRef.current;

    checkDesktopScroll();
    checkMobileScroll();

    if (dEl) {
      dEl.addEventListener('scroll', checkDesktopScroll, { passive: true });
    }
    if (mEl) {
      mEl.addEventListener('scroll', checkMobileScroll, { passive: true });
    }

    const handleResize = () => {
      checkDesktopScroll();
      checkMobileScroll();
    };
    window.addEventListener('resize', handleResize);

    return () => {
      if (dEl) dEl.removeEventListener('scroll', checkDesktopScroll);
      if (mEl) mEl.removeEventListener('scroll', checkMobileScroll);
      window.removeEventListener('resize', handleResize);
    };
  }, [checkDesktopScroll, checkMobileScroll]);

  // Re-check scroll buttons when active tab changes
  useEffect(() => {
    const timeout = setTimeout(() => {
      checkDesktopScroll();
      checkMobileScroll();
    }, 100);
    return () => clearTimeout(timeout);
  }, [activeTab, checkDesktopScroll, checkMobileScroll]);

  return (
    <header className="sticky top-0 z-40 bg-white/95 backdrop-blur-md border-b border-gray-200 text-gray-900 shadow-xs">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="flex items-center justify-between h-16 gap-4">
          
          {/* ZONE 1: BRAND TITLE */}
          <div className="flex items-center gap-3 shrink-0">
            <div className="w-10 h-10 bg-indigo-600 rounded-xl flex items-center justify-center text-white font-bold text-lg shadow-sm">
              <Bot className="w-5 h-5 text-white" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="font-bold text-xl tracking-tight text-gray-900">
                  Botik <span className="text-indigo-600 font-semibold text-base">v3.0</span>
                </span>
                {activeBotsCount > 0 ? (
                  <span className="flex items-center gap-1.5 px-2.5 py-0.5 bg-green-50 text-green-700 text-[11px] font-semibold rounded-full border border-green-200">
                    <span className="w-2 h-2 bg-green-500 rounded-full animate-pulse"></span>
                    <span>{activeBotsCount} активен</span>
                  </span>
                ) : (
                  <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-gray-100 text-gray-600 border border-gray-200">
                    Готов
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* ZONE 2: NAVIGATION LINKS WITH ARROWS AND NO SCROLLBAR */}
          <div className="hidden md:flex items-center relative min-w-0 flex-1 max-w-2xl px-1">
            {/* Left Scroll Arrow */}
            {canScrollLeft && (
              <button
                type="button"
                onClick={() => scrollNav(desktopNavRef, 'left')}
                className="absolute left-0 z-10 w-7 h-7 flex items-center justify-center rounded-lg bg-white/90 shadow-md border border-gray-200 text-gray-700 hover:text-indigo-600 hover:bg-gray-50 transition-all cursor-pointer -ml-2"
                title="Прокрутить влево"
                aria-label="Прокрутить меню влево"
              >
                <ChevronLeft className="w-4 h-4 stroke-[2.5]" />
              </button>
            )}

            {/* Nav Items Container without scrollbar */}
            <nav
              ref={desktopNavRef}
              className="flex items-center gap-1 overflow-x-auto no-scrollbar scroll-smooth w-full px-1 py-1"
            >
              <button
                onClick={() => setActiveTab('dashboard')}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-sm font-medium transition-all whitespace-nowrap shrink-0 ${
                  activeTab === 'dashboard'
                    ? 'bg-indigo-50 text-indigo-700 font-semibold shadow-2xs border border-indigo-100'
                    : 'text-gray-600 hover:text-indigo-600 hover:bg-gray-50'
                }`}
              >
                <Layers className="w-4 h-4" />
                <span>Панель роботов</span>
                {activeBotsCount > 0 && (
                  <span className="ml-1 px-1.5 py-0.2 text-xs font-bold rounded-full bg-indigo-100 text-indigo-700">
                    {activeBotsCount}
                  </span>
                )}
              </button>

              <button
                onClick={() => setActiveTab('wizard')}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-sm font-medium transition-all whitespace-nowrap shrink-0 ${
                  activeTab === 'wizard'
                    ? 'bg-indigo-50 text-indigo-700 font-semibold shadow-2xs border border-indigo-100'
                    : 'text-gray-600 hover:text-indigo-600 hover:bg-gray-50'
                }`}
              >
                <PlusCircle className="w-4 h-4" />
                <span>Мастер настройки</span>
              </button>

              <button
                onClick={() => setActiveTab('calculator')}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-sm font-medium transition-all whitespace-nowrap shrink-0 ${
                  activeTab === 'calculator'
                    ? 'bg-indigo-50 text-indigo-700 font-semibold shadow-2xs border border-indigo-100'
                    : 'text-gray-600 hover:text-indigo-600 hover:bg-gray-50'
                }`}
              >
                <Calculator className="w-4 h-4" />
                <span>Калькулятор лесенки</span>
              </button>

              <button
                onClick={() => setActiveTab('presets')}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-sm font-medium transition-all whitespace-nowrap shrink-0 ${
                  activeTab === 'presets'
                    ? 'bg-indigo-50 text-indigo-700 font-semibold shadow-2xs border border-indigo-100'
                    : 'text-gray-600 hover:text-indigo-600 hover:bg-gray-50'
                }`}
              >
                <Sliders className="w-4 h-4" />
                <span>Шаблоны</span>
              </button>

              <button
                onClick={() => setActiveTab('knowledge')}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-sm font-medium transition-all whitespace-nowrap shrink-0 ${
                  activeTab === 'knowledge'
                    ? 'bg-indigo-50 text-indigo-700 font-semibold shadow-2xs border border-indigo-100'
                    : 'text-gray-600 hover:text-indigo-600 hover:bg-gray-50'
                }`}
              >
                <BookOpen className="w-4 h-4" />
                <span>База знаний</span>
              </button>

              <button
                onClick={() => setActiveTab('token')}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-sm font-medium transition-all whitespace-nowrap shrink-0 ${
                  activeTab === 'token'
                    ? 'bg-indigo-50 text-indigo-700 font-semibold shadow-2xs border border-indigo-100'
                    : 'text-gray-600 hover:text-indigo-600 hover:bg-gray-50'
                }`}
              >
                <KeyRound className="w-4 h-4" />
                <span>БКС Токен</span>
                {hasValidToken ? (
                  <span className="w-2 h-2 rounded-full bg-green-500"></span>
                ) : (
                  <span className="w-2 h-2 rounded-full bg-amber-500"></span>
                )}
              </button>
            </nav>

            {/* Right Scroll Arrow */}
            {canScrollRight && (
              <button
                type="button"
                onClick={() => scrollNav(desktopNavRef, 'right')}
                className="absolute right-0 z-10 w-7 h-7 flex items-center justify-center rounded-lg bg-white/90 shadow-md border border-gray-200 text-gray-700 hover:text-indigo-600 hover:bg-gray-50 transition-all cursor-pointer -mr-2"
                title="Прокрутить вправо"
                aria-label="Прокрутить меню вправо"
              >
                <ChevronRight className="w-4 h-4 stroke-[2.5]" />
              </button>
            )}
          </div>

          {/* ZONE 3: PRIMARY ACTIONS */}
          <div className="flex items-center gap-2.5 shrink-0">
            <button
              onClick={() => {
                setActiveTab('wizard');
                onOpenCreateModal();
              }}
              className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-medium bg-indigo-600 hover:bg-indigo-700 text-white shadow-sm active:scale-[0.98] transition-all whitespace-nowrap cursor-pointer"
            >
              <PlusCircle className="w-4 h-4 stroke-[2.5]" />
              <span>Новый робот</span>
            </button>
          </div>

        </div>

        {/* Mobile Navigation bar with arrows and no scrollbar */}
        <div className="flex md:hidden items-center relative py-2 border-t border-gray-100 text-xs">
          {/* Mobile Left Arrow */}
          {canScrollMobileLeft && (
            <button
              type="button"
              onClick={() => scrollNav(mobileNavRef, 'left')}
              className="shrink-0 p-1 mr-1 rounded-md bg-white border border-gray-200 text-gray-600 shadow-xs"
              aria-label="Прокрутить влево"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
          )}

          <div
            ref={mobileNavRef}
            className="flex items-center gap-1.5 overflow-x-auto no-scrollbar scroll-smooth w-full py-0.5"
          >
            <button
              onClick={() => setActiveTab('dashboard')}
              className={`px-2.5 py-1 rounded-lg whitespace-nowrap font-medium shrink-0 ${
                activeTab === 'dashboard' ? 'bg-indigo-50 text-indigo-700 font-semibold' : 'text-gray-500'
              }`}
            >
              Роботы ({totalBotsCount})
            </button>
            <button
              onClick={() => setActiveTab('wizard')}
              className={`px-2.5 py-1 rounded-lg whitespace-nowrap font-medium shrink-0 ${
                activeTab === 'wizard' ? 'bg-indigo-50 text-indigo-700 font-semibold' : 'text-gray-500'
              }`}
            >
              + Настроить
            </button>
            <button
              onClick={() => setActiveTab('calculator')}
              className={`px-2.5 py-1 rounded-lg whitespace-nowrap font-medium shrink-0 ${
                activeTab === 'calculator' ? 'bg-indigo-50 text-indigo-700 font-semibold' : 'text-gray-500'
              }`}
            >
              Калькулятор
            </button>
            <button
              onClick={() => setActiveTab('presets')}
              className={`px-2.5 py-1 rounded-lg whitespace-nowrap font-medium shrink-0 ${
                activeTab === 'presets' ? 'bg-indigo-50 text-indigo-700 font-semibold' : 'text-gray-500'
              }`}
            >
              Шаблоны
            </button>
            <button
              onClick={() => setActiveTab('knowledge')}
              className={`px-2.5 py-1 rounded-lg whitespace-nowrap font-medium shrink-0 ${
                activeTab === 'knowledge' ? 'bg-indigo-50 text-indigo-700 font-semibold' : 'text-gray-500'
              }`}
            >
              Обучение
            </button>
            <button
              onClick={() => setActiveTab('token')}
              className={`px-2.5 py-1 rounded-lg whitespace-nowrap font-medium shrink-0 ${
                activeTab === 'token' ? 'bg-indigo-50 text-indigo-700 font-semibold' : 'text-gray-500'
              }`}
            >
              Токен
            </button>
          </div>

          {/* Mobile Right Arrow */}
          {canScrollMobileRight && (
            <button
              type="button"
              onClick={() => scrollNav(mobileNavRef, 'right')}
              className="shrink-0 p-1 ml-1 rounded-md bg-white border border-gray-200 text-gray-600 shadow-xs"
              aria-label="Прокрутить вправо"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>
    </header>
  );
};

