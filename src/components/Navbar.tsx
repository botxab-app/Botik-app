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
  ChevronRight,
  LogOut,
  User as UserIcon,
  Sparkles,
  ShieldCheck,
  BarChart3
} from 'lucide-react';
import { User } from '../types/auth';
import { BrandLogo } from './BrandLogo';
import { ThemeToggle } from './ThemeToggle';
import { NotificationBell } from './Notifications/NotificationBell';

interface NavbarProps {
  activeTab: 'dashboard' | 'statistics' | 'wizard' | 'calculator' | 'presets' | 'knowledge' | 'token' | 'profile' | 'cp';
  setActiveTab: (tab: 'dashboard' | 'statistics' | 'wizard' | 'calculator' | 'presets' | 'knowledge' | 'token' | 'profile' | 'cp') => void;
  activeBotsCount: number;
  totalBotsCount: number;
  hasValidToken: boolean;
  onOpenCreateModal: () => void;
  currentUser?: User | null;
  onLogout?: () => void;
  onOpenBonusWallet?: () => void;
  onOpenProfileGeneral?: () => void;
}

export const Navbar: React.FC<NavbarProps> = ({
  activeTab,
  setActiveTab,
  activeBotsCount,
  totalBotsCount,
  hasValidToken,
  onOpenCreateModal,
  currentUser,
  onLogout,
  onOpenBonusWallet,
  onOpenProfileGeneral,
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
    <header className="sticky top-0 z-40 bg-white/95 dark:bg-[#0E121A]/95 backdrop-blur-md border-b border-gray-200 dark:border-slate-800 text-gray-900 dark:text-slate-100 shadow-xs transition-colors duration-200">
      <div className="max-w-7xl mx-auto px-2.5 sm:px-6 lg:px-8">
        <div className="flex items-center justify-between h-16 gap-1.5 sm:gap-4">
          
          {/* ZONE 1: BRAND TITLE */}
          <div className="flex items-center gap-2 sm:gap-3 min-w-0 shrink-0">
            <BrandLogo
              size="md"
              variant="auto"
              onClick={() => setActiveTab('dashboard')}
              badge={
                activeBotsCount > 0 ? (
                  <span className="hidden xs:inline-flex items-center gap-1 px-2 py-0.5 bg-green-50 dark:bg-emerald-950/60 text-green-700 dark:text-emerald-400 text-[10px] sm:text-[11px] font-semibold rounded-full border border-green-200 dark:border-emerald-800/60">
                    <span className="w-1.5 h-1.5 bg-green-500 rounded-full animate-pulse"></span>
                    <span>{activeBotsCount} акт.</span>
                  </span>
                ) : (
                  <span className="hidden xs:inline-block text-[10px] sm:text-[11px] font-semibold px-2 py-0.5 rounded-full bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 border border-gray-200 dark:border-slate-700">
                    Готов
                  </span>
                )
              }
            />
          </div>

          {/* ZONE 2: NAVIGATION LINKS WITH ARROWS AND NO SCROLLBAR */}
          <div className="hidden md:flex items-center relative min-w-0 flex-1 max-w-2xl px-1">
            {/* Left Scroll Arrow */}
            {canScrollLeft && (
              <button
                type="button"
                onClick={() => scrollNav(desktopNavRef, 'left')}
                className="absolute left-0 z-10 w-7 h-7 flex items-center justify-center rounded-lg bg-white/90 dark:bg-slate-800/90 shadow-md border border-gray-200 dark:border-slate-700 text-gray-700 dark:text-slate-200 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-gray-50 dark:hover:bg-slate-700 transition-all cursor-pointer -ml-2"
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
                    ? 'bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 font-semibold shadow-2xs border border-indigo-100 dark:border-indigo-800/60'
                    : 'text-gray-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-gray-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <Layers className="w-4 h-4" />
                <span>Панель роботов</span>
                {activeBotsCount > 0 && (
                  <span className="ml-1 px-1.5 py-0.2 text-xs font-bold rounded-full bg-indigo-100 dark:bg-indigo-900/80 text-indigo-700 dark:text-indigo-300">
                    {activeBotsCount}
                  </span>
                )}
              </button>

              <button
                onClick={() => setActiveTab('wizard')}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-sm font-medium transition-all whitespace-nowrap shrink-0 ${
                  activeTab === 'wizard'
                    ? 'bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 font-semibold shadow-2xs border border-indigo-100 dark:border-indigo-800/60'
                    : 'text-gray-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-gray-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <PlusCircle className="w-4 h-4" />
                <span>Мастер настройки</span>
              </button>

              <button
                onClick={() => setActiveTab('token')}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-sm font-medium transition-all whitespace-nowrap shrink-0 ${
                  activeTab === 'token'
                    ? 'bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 font-semibold shadow-2xs border border-indigo-100 dark:border-indigo-800/60'
                    : 'text-gray-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-gray-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <KeyRound className="w-4 h-4" />
                <span>Мои токены</span>
                {hasValidToken ? (
                  <span className="w-2 h-2 rounded-full bg-green-500"></span>
                ) : (
                  <span className="w-2 h-2 rounded-full bg-amber-500"></span>
                )}
              </button>

              <button
                onClick={() => setActiveTab('presets')}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-sm font-medium transition-all whitespace-nowrap shrink-0 ${
                  activeTab === 'presets'
                    ? 'bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 font-semibold shadow-2xs border border-indigo-100 dark:border-indigo-800/60'
                    : 'text-gray-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-gray-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <Sliders className="w-4 h-4" />
                <span>Маркетплейс</span>
              </button>

              <button
                onClick={() => setActiveTab('statistics')}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-sm font-medium transition-all whitespace-nowrap shrink-0 cursor-pointer ${
                  activeTab === 'statistics'
                    ? 'bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 font-semibold shadow-2xs border border-indigo-100 dark:border-indigo-800/60'
                    : 'text-gray-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-gray-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <BarChart3 className="w-4 h-4" />
                <span>Статистика</span>
              </button>

              <button
                onClick={() => setActiveTab('calculator')}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-sm font-medium transition-all whitespace-nowrap shrink-0 ${
                  activeTab === 'calculator'
                    ? 'bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 font-semibold shadow-2xs border border-indigo-100 dark:border-indigo-800/60'
                    : 'text-gray-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-gray-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <Calculator className="w-4 h-4" />
                <span>Калькулятор лесенки</span>
              </button>

              <button
                onClick={() => setActiveTab('knowledge')}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-sm font-medium transition-all whitespace-nowrap shrink-0 ${
                  activeTab === 'knowledge'
                    ? 'bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 font-semibold shadow-2xs border border-indigo-100 dark:border-indigo-800/60'
                    : 'text-gray-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-gray-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <BookOpen className="w-4 h-4" />
                <span>База знаний</span>
              </button>

              <button
                onClick={() => setActiveTab('profile')}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-sm font-medium transition-all whitespace-nowrap shrink-0 cursor-pointer ${
                  activeTab === 'profile'
                    ? 'bg-cyan-50 dark:bg-cyan-950/70 text-cyan-700 dark:text-cyan-300 font-semibold shadow-2xs border border-cyan-200 dark:border-cyan-800/60'
                    : 'text-gray-600 dark:text-slate-400 hover:text-cyan-600 dark:hover:text-cyan-400 hover:bg-gray-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <UserIcon className="w-4 h-4 text-cyan-500" />
                <span>Кабинет</span>
              </button>

              {currentUser?.role === 'admin' && (
                <button
                  onClick={() => setActiveTab('cp')}
                  className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-sm font-medium transition-all whitespace-nowrap shrink-0 cursor-pointer ${
                    activeTab === 'cp'
                      ? 'bg-rose-50 dark:bg-rose-950/70 text-rose-700 dark:text-rose-300 font-semibold shadow-2xs border border-rose-200 dark:border-rose-800/60'
                      : 'text-rose-600 dark:text-rose-400 hover:bg-rose-50/70 dark:hover:bg-rose-950/40'
                  }`}
                  title="Панель управления /cp"
                >
                  <ShieldCheck className="w-4 h-4 text-rose-600 dark:text-rose-400" />
                  <span>Админка</span>
                </button>
              )}
            </nav>

            {/* Right Scroll Arrow */}
            {canScrollRight && (
              <button
                type="button"
                onClick={() => scrollNav(desktopNavRef, 'right')}
                className="absolute right-0 z-10 w-7 h-7 flex items-center justify-center rounded-lg bg-white/90 dark:bg-slate-800/90 shadow-md border border-gray-200 dark:border-slate-700 text-gray-700 dark:text-slate-200 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-gray-50 dark:hover:bg-slate-700 transition-all cursor-pointer -ml-2"
                title="Прокрутить вправо"
                aria-label="Прокрутить меню вправо"
              >
                <ChevronRight className="w-4 h-4 stroke-[2.5]" />
              </button>
            )}
          </div>

          {/* ZONE 3: PRIMARY ACTIONS, THEME TOGGLE & USER PROFILE */}
          <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
            {/* Notification Bell Component */}
            <NotificationBell onNavigateToSettings={() => setActiveTab('profile')} />

            {/* Theme Toggle Component */}
            <ThemeToggle variant="dropdown" />

            {/* + Новый робот (desktop only; on mobile it is in the nav bar right below as '+ Настроить') */}
            <button
              onClick={() => {
                setActiveTab('wizard');
                onOpenCreateModal();
              }}
              className="hidden sm:flex items-center gap-1 sm:gap-2 px-2.5 sm:px-4 py-1.5 sm:py-2 rounded-xl text-xs sm:text-sm font-medium bg-indigo-600 hover:bg-indigo-700 dark:bg-indigo-600 dark:hover:bg-indigo-500 text-white shadow-xs active:scale-[0.98] transition-all whitespace-nowrap cursor-pointer"
              title="Создать нового торгового робота"
            >
              <PlusCircle className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[2.5]" />
              <span className="hidden xs:inline">Новый робот</span>
              <span className="inline xs:hidden">Робот</span>
            </button>

            {currentUser && (
              <div className="flex items-center gap-2 sm:gap-2.5 pl-2 sm:pl-3 border-l border-gray-200 dark:border-slate-800 shrink-0">
                {/* Clickable Bonus Wallet Pill */}
                <button
                  type="button"
                  onClick={() => {
                    if (onOpenBonusWallet) {
                      onOpenBonusWallet();
                    } else {
                      setActiveTab('profile');
                    }
                  }}
                  className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-gradient-to-r from-amber-500/10 via-yellow-500/10 to-amber-500/10 hover:from-amber-500/20 hover:to-yellow-500/20 border border-amber-300/40 dark:border-amber-500/30 text-amber-700 dark:text-amber-300 font-bold text-xs shadow-2xs transition-all cursor-pointer group"
                  title="Бонусный кошелек: 1 балл = 1 рубль. Нажмите для перехода к наградам"
                >
                  <Sparkles className="w-3.5 h-3.5 text-amber-500 group-hover:rotate-12 transition-transform" />
                  <span>{(typeof currentUser.bonusBalance === 'number' ? currentUser.bonusBalance : 0).toLocaleString('ru-RU')}</span>
                </button>

                {/* Clickable Profile trigger */}
                <button
                  type="button"
                  onClick={() => {
                    if (onOpenProfileGeneral) {
                      onOpenProfileGeneral();
                    } else {
                      setActiveTab('profile');
                    }
                  }}
                  className="flex items-center gap-2 group cursor-pointer hover:opacity-90 transition-opacity text-left"
                  title="Открыть Личный кабинет"
                >
                  <div className="hidden lg:flex items-center text-right">
                    <span className="text-xs font-bold text-gray-800 dark:text-slate-200 group-hover:text-cyan-600 dark:group-hover:text-cyan-400 transition-colors leading-tight truncate max-w-[140px]">
                      {currentUser.name || currentUser.email.split('@')[0]}
                    </span>
                  </div>

                  <div 
                    className="w-7 h-7 sm:w-9 sm:h-9 rounded-xl bg-gradient-to-tr from-cyan-500 to-blue-600 text-white font-bold text-xs flex items-center justify-center shadow-xs ring-1 ring-black/5 shrink-0 overflow-hidden"
                  >
                    {currentUser.avatar ? (
                      <img 
                        src={currentUser.avatar} 
                        alt={currentUser.name} 
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      (currentUser.name || currentUser.email || 'U').charAt(0).toUpperCase()
                    )}
                  </div>
                </button>

                {onLogout && (
                  <button
                    type="button"
                    onClick={onLogout}
                    className="hidden sm:flex p-1.5 sm:p-2 rounded-xl text-gray-500 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 bg-gray-50 dark:bg-slate-800/60 sm:bg-transparent border border-gray-200 dark:border-slate-700 sm:border-transparent transition-colors cursor-pointer shrink-0"
                    title="Выйти из аккаунта"
                    aria-label="Выйти из аккаунта"
                  >
                    <LogOut className="w-4 h-4" />
                  </button>
                )}
              </div>
            )}
          </div>

        </div>

        {/* Mobile Navigation bar with arrows and no scrollbar */}
        <div className="flex md:hidden items-center relative py-2 border-t border-gray-100 dark:border-slate-800/80 text-xs">
          {/* Mobile Left Arrow */}
          {canScrollMobileLeft && (
            <button
              type="button"
              onClick={() => scrollNav(mobileNavRef, 'left')}
              className="shrink-0 p-1 mr-1 rounded-md bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-gray-600 dark:text-slate-300 shadow-xs"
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
                activeTab === 'dashboard' 
                  ? 'bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 font-semibold' 
                  : 'text-gray-500 dark:text-slate-400'
              }`}
            >
              Роботы ({totalBotsCount})
            </button>
            <button
              onClick={() => {
                setActiveTab('wizard');
                onOpenCreateModal();
              }}
              className={`px-2.5 py-1 rounded-lg whitespace-nowrap font-medium shrink-0 ${
                activeTab === 'wizard' 
                  ? 'bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 font-semibold' 
                  : 'text-gray-500 dark:text-slate-400'
              }`}
            >
              + Настроить
            </button>
            <button
              onClick={() => setActiveTab('token')}
              className={`px-2.5 py-1 rounded-lg whitespace-nowrap font-medium shrink-0 ${
                activeTab === 'token' 
                  ? 'bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 font-semibold' 
                  : 'text-gray-500 dark:text-slate-400'
              }`}
            >
              Мои токены
            </button>
            <button
              onClick={() => setActiveTab('presets')}
              className={`px-2.5 py-1 rounded-lg whitespace-nowrap font-medium shrink-0 ${
                activeTab === 'presets' 
                  ? 'bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 font-semibold' 
                  : 'text-gray-500 dark:text-slate-400'
              }`}
            >
              Маркетплейс
            </button>
            <button
              onClick={() => setActiveTab('statistics')}
              className={`px-2.5 py-1 rounded-lg whitespace-nowrap font-medium shrink-0 ${
                activeTab === 'statistics' 
                  ? 'bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 font-semibold' 
                  : 'text-gray-500 dark:text-slate-400'
              }`}
            >
              Статистика
            </button>
            <button
              onClick={() => setActiveTab('calculator')}
              className={`px-2.5 py-1 rounded-lg whitespace-nowrap font-medium shrink-0 ${
                activeTab === 'calculator' 
                  ? 'bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 font-semibold' 
                  : 'text-gray-500 dark:text-slate-400'
              }`}
            >
              Калькулятор
            </button>
            <button
              onClick={() => setActiveTab('knowledge')}
              className={`px-2.5 py-1 rounded-lg whitespace-nowrap font-medium shrink-0 ${
                activeTab === 'knowledge' 
                  ? 'bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 font-semibold' 
                  : 'text-gray-500 dark:text-slate-400'
              }`}
            >
              Обучение
            </button>
            <button
              onClick={() => {
                if (onOpenProfileGeneral) onOpenProfileGeneral();
                else setActiveTab('profile');
              }}
              className={`px-2.5 py-1 rounded-lg whitespace-nowrap font-medium shrink-0 ${
                activeTab === 'profile' 
                  ? 'bg-cyan-50 dark:bg-cyan-950 text-cyan-700 dark:text-cyan-300 font-semibold' 
                  : 'text-gray-500 dark:text-slate-400'
              }`}
            >
              Кабинет
            </button>
            {currentUser?.role === 'admin' && (
              <button
                onClick={() => setActiveTab('cp')}
                className={`px-2.5 py-1 rounded-lg whitespace-nowrap font-medium shrink-0 flex items-center gap-1 ${
                  activeTab === 'cp' 
                    ? 'bg-rose-50 dark:bg-rose-950 text-rose-700 dark:text-rose-300 font-semibold' 
                    : 'text-rose-600 dark:text-rose-400'
                }`}
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>Админка</span>
              </button>
            )}
          </div>

          {/* Mobile Right Arrow */}
          {canScrollMobileRight && (
            <button
              type="button"
              onClick={() => scrollNav(mobileNavRef, 'right')}
              className="shrink-0 p-1 ml-1 rounded-md bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-gray-600 dark:text-slate-300 shadow-xs"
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

