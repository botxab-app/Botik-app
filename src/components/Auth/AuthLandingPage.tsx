import React, { useState, useEffect } from 'react';
import { 
  Bot, 
  Sparkles, 
  TrendingUp, 
  ShieldCheck, 
  Zap, 
  Lock, 
  Mail, 
  Eye, 
  EyeOff, 
  User as UserIcon, 
  ArrowRight, 
  ArrowLeft,
  CheckCircle2, 
  Play, 
  Boxes, 
  Sliders, 
  LayoutDashboard,
  X,
  Cpu,
  Layers,
  Code2,
  Activity,
  Check,
  Globe,
  ExternalLink,
  ChevronRight,
  KeyRound,
  RefreshCw,
  Send,
  AlertCircle
} from 'lucide-react';
import confetti from 'canvas-confetti';
import { User } from '../../types/auth';
import { authService } from '../../services/authService';
import { BrandLogo } from '../BrandLogo';

interface AuthLandingPageProps {
  onLoginSuccess: (user: User) => void;
  onExploreDemo?: () => void;
}

type AuthTab = 'login' | 'register' | 'forgot' | 'verify' | 'reset' | 'reset_success';

export const AuthLandingPage: React.FC<AuthLandingPageProps> = ({
  onLoginSuccess,
}) => {
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);
  const [authTab, setAuthTab] = useState<AuthTab>('login');
  const [isDemoVideoOpen, setIsDemoVideoOpen] = useState(false);
  const [activeModalInfo, setActiveModalInfo] = useState<'features' | 'pricing' | 'docs' | null>(null);

  // Form states
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [name, setName] = useState('');
  const [verificationCode, setVerificationCode] = useState('');
  const [devCode, setDevCode] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [agreeTerms, setAgreeTerms] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [resendTimer, setResendTimer] = useState(0);

  // Resend countdown timer
  useEffect(() => {
    let interval: any = null;
    if (resendTimer > 0) {
      interval = setInterval(() => {
        setResendTimer((prev) => (prev > 0 ? prev - 1 : 0));
      }, 1000);
    }
    return () => clearInterval(interval);
  }, [resendTimer]);

  const emailDomains = ['@gmail.com', '@yandex.ru', '@mail.ru', '@bk.ru'];

  const handleDomainClick = (domain: string) => {
    const atIndex = email.indexOf('@');
    if (atIndex !== -1) {
      setEmail(email.substring(0, atIndex) + domain);
    } else if (email.length > 0) {
      setEmail(email + domain);
    } else {
      setEmail('trader' + domain);
    }
  };

  const getPasswordStrength = (pwd: string = password) => {
    if (!pwd) return { level: 0, text: 'Не указан', color: 'bg-gray-700' };
    if (pwd.length < 5) return { level: 1, text: 'Слабый', color: 'bg-rose-500' };
    if (pwd.length < 8) return { level: 2, text: 'Хороший', color: 'bg-amber-500' };
    return { level: 3, text: 'Надежный', color: 'bg-emerald-500' };
  };

  const strength = getPasswordStrength(password);

  const openAuth = (tab: AuthTab = 'login') => {
    setAuthTab(tab);
    setErrorMessage(null);
    setSuccessMessage(null);
    setIsAuthModalOpen(true);
  };

  // 1. Request Password Reset Code
  const handleSendResetCode = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);

    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setErrorMessage('Пожалуйста, введите корректный адрес электронной почты');
      return;
    }

    setIsLoading(true);
    try {
      const res = await authService.requestPasswordReset(cleanEmail);
      if (res.success) {
        setDevCode(res.devCode || null);
        setSuccessMessage(`Код подтверждения отправлен на ${cleanEmail}`);
        setAuthTab('verify');
        setResendTimer(60); // 60s cooldown
        setVerificationCode(res.devCode || '');
      } else {
        setErrorMessage(res.error || 'Не удалось отправить код на указанный email');
      }
    } catch (err: any) {
      setErrorMessage(err?.message || 'Ошибка сети при отправке кода');
    } finally {
      setIsLoading(false);
    }
  };

  // 2. Verify Code
  const handleVerifyResetCode = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);

    const cleanCode = verificationCode.trim();
    if (!cleanCode || cleanCode.length < 4) {
      setErrorMessage('Введите 6-значный код подтверждения из письма');
      return;
    }

    setIsLoading(true);
    try {
      const res = await authService.verifyResetCode(email, cleanCode);
      if (res.success) {
        setSuccessMessage('Код подтвержден! Придумайте новый пароль');
        setPassword('');
        setConfirmPassword('');
        setAuthTab('reset');
      } else {
        setErrorMessage(res.error || 'Неверный или истекший проверочный код');
      }
    } catch (err: any) {
      setErrorMessage(err?.message || 'Ошибка при проверке кода');
    } finally {
      setIsLoading(false);
    }
  };

  // 3. Set New Password
  const handleSaveNewPassword = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);

    if (password.length < 5) {
      setErrorMessage('Пароль должен содержать минимум 5 символов');
      return;
    }

    if (password !== confirmPassword) {
      setErrorMessage('Пароли не совпадают. Пожалуйста, проверьте ввод.');
      return;
    }

    setIsLoading(true);
    try {
      const res = await authService.resetPassword(email, verificationCode, password);
      if (res.success) {
        setSuccessMessage('Пароль успешно обновлен! Добро пожаловать!');
        confetti({ particleCount: 80, spread: 70, origin: { y: 0.6 } });
        setAuthTab('reset_success');
        if (res.user) {
          setTimeout(() => {
            onLoginSuccess(res.user!);
          }, 1200);
        }
      } else {
        setErrorMessage(res.error || 'Не удалось обновить пароль');
      }
    } catch (err: any) {
      setErrorMessage(err?.message || 'Ошибка сброса пароля');
    } finally {
      setIsLoading(false);
    }
  };

  // Standard Login / Register form submit
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);
    setIsLoading(true);

    try {
      if (authTab === 'login') {
        const res = await authService.login({
          email,
          password,
          rememberMe
        });

        if (res.success && res.user) {
          setSuccessMessage(`Добро пожаловать в BOTIK, ${res.user.name || res.user.email}!`);
          confetti({ particleCount: 70, spread: 60, origin: { y: 0.6 } });
          setTimeout(() => {
            onLoginSuccess(res.user!);
          }, 350);
        } else {
          setErrorMessage(res.error || 'Ошибка авторизации. Проверьте данные.');
          setIsLoading(false);
        }
      } else if (authTab === 'register') {
        if (!agreeTerms) {
          setErrorMessage('Необходимо согласиться с регламентом и биржевыми рисками');
          setIsLoading(false);
          return;
        }

        if (confirmPassword && password !== confirmPassword) {
          setErrorMessage('Введенные пароли не совпадают');
          setIsLoading(false);
          return;
        }

        const res = await authService.register({
          name: name.trim(),
          email: email.trim(),
          password: password.trim(),
        });

        if (res.success && res.user) {
          setSuccessMessage(`Регистрация успешна! Добро пожаловать, ${res.user.name}!`);
          confetti({ particleCount: 90, spread: 70, origin: { y: 0.6 } });
          setTimeout(() => {
            onLoginSuccess(res.user!);
          }, 450);
        } else {
          setErrorMessage(res.error || 'Ошибка при регистрации');
          setIsLoading(false);
        }
      }
    } catch (err: any) {
      setErrorMessage(err?.message || 'Произошла непредвиденная ошибка');
      setIsLoading(false);
    }
  };

  const handleQuickDemo = async () => {
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const demoUser = await authService.quickDemoLogin();
      confetti({ particleCount: 80, spread: 80, origin: { y: 0.5 } });
      onLoginSuccess(demoUser);
    } catch (err) {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#07090E] text-white relative font-sans selection:bg-[#F5BA31] selection:text-black overflow-x-hidden">
      
      {/* ================= BACKGROUND CIRCUIT BOARD PATTERNS ================= */}
      <div className="absolute inset-0 pointer-events-none z-0 overflow-hidden">
        {/* Glow Halos */}
        <div className="absolute top-0 left-1/2 -translate-x-1/2 w-[1000px] h-[550px] bg-gradient-to-b from-[#f5ba31]/10 via-[#e59b15]/5 to-transparent rounded-full blur-[140px]" />
        <div className="absolute top-[650px] left-1/2 -translate-x-1/2 w-[800px] h-[600px] bg-[#f5ba31]/[0.06] rounded-full blur-[160px]" />
        
        {/* Circuit SVG Lines */}
        <svg className="absolute w-full h-full opacity-[0.22]" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="gold-grad" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#F5BA31" stopOpacity="0.8" />
              <stop offset="50%" stopColor="#EAB308" stopOpacity="0.4" />
              <stop offset="100%" stopColor="#713F12" stopOpacity="0.1" />
            </linearGradient>
            <filter id="glow" x="-20%" y="-20%" width="140%" height="140%">
              <feGaussianBlur stdDeviation="2" result="blur" />
              <feComposite in="SourceGraphic" in2="blur" operator="over" />
            </filter>
          </defs>

          {/* Left Circuit Tracks */}
          <path d="M 0 350 H 220 L 320 450 H 500" stroke="url(#gold-grad)" strokeWidth="1.5" fill="none" />
          <path d="M 0 420 H 180 L 260 500 H 420" stroke="url(#gold-grad)" strokeWidth="1.5" fill="none" />
          <circle cx="220" cy="350" r="3" fill="#F5BA31" filter="url(#glow)" />
          <circle cx="320" cy="450" r="3" fill="#F5BA31" filter="url(#glow)" />
          <circle cx="500" cy="450" r="4" fill="#F5BA31" filter="url(#glow)" />

          {/* Right Circuit Tracks */}
          <path d="M 1920 380 H 1680 L 1580 480 H 1380" stroke="url(#gold-grad)" strokeWidth="1.5" fill="none" />
          <path d="M 1920 460 H 1720 L 1640 540 H 1460" stroke="url(#gold-grad)" strokeWidth="1.5" fill="none" />
          <circle cx="1680" cy="380" r="3" fill="#F5BA31" filter="url(#glow)" />
          <circle cx="1580" cy="480" r="3" fill="#F5BA31" filter="url(#glow)" />
          <circle cx="1380" cy="480" r="4" fill="#F5BA31" filter="url(#glow)" />

          {/* Grid micro-dots */}
          <pattern id="grid-dots" width="40" height="40" patternUnits="userSpaceOnUse">
            <circle cx="20" cy="20" r="1" fill="#4B5563" fillOpacity="0.25" />
          </pattern>
          <rect width="100%" height="100%" fill="url(#grid-dots)" />
        </svg>
      </div>

      {/* ================= NAVIGATION BAR ================= */}
      <header className="relative z-20 max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-6 pb-4">
        <div className="flex items-center justify-between">
          
          {/* LOGO: BotXab */}
          <BrandLogo
            size="md"
            variant="dark"
            onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
          />

          {/* CENTER LINKS */}
          <nav className="hidden md:flex items-center gap-8 text-sm font-medium text-slate-300">
            <button 
              onClick={() => setActiveModalInfo('features')}
              className="hover:text-white transition-colors cursor-pointer"
            >
              Возможности
            </button>
            <button 
              onClick={() => setActiveModalInfo('pricing')}
              className="hover:text-white transition-colors cursor-pointer"
            >
              Тарифы
            </button>
            <button 
              onClick={() => setActiveModalInfo('docs')}
              className="hover:text-white transition-colors cursor-pointer"
            >
              Документация
            </button>
          </nav>

          {/* RIGHT AUTH BUTTONS */}
          <div className="flex items-center gap-3.5">
            <button
              onClick={() => openAuth('login')}
              className="px-5 py-2 rounded-xl text-sm font-medium text-slate-200 hover:text-white bg-white/[0.04] hover:bg-white/10 border border-white/10 transition-all cursor-pointer"
            >
              Войти
            </button>
            <button
              onClick={() => openAuth('register')}
              className="px-5 py-2 rounded-xl text-sm font-bold text-black bg-[#F5BA31] hover:bg-[#ffc94d] shadow-lg shadow-yellow-500/25 hover:shadow-yellow-500/40 active:scale-[0.98] transition-all cursor-pointer"
            >
              Начать работу
            </button>
          </div>

        </div>
      </header>

      {/* ================= HERO SECTION ================= */}
      <main className="relative z-10 max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-10 sm:pt-14 pb-24 text-center">
        
        {/* HERO TITLE */}
        <h1 className="text-4xl sm:text-6xl lg:text-[68px] font-black tracking-tight text-white leading-[1.12] max-w-4xl mx-auto">
          Создайте своего торгового<br />
          робота для МосБиржи. <span className="text-white">Шаг за шагом.</span>
        </h1>

        {/* HERO SUBTITLE */}
        <p className="mt-5 text-base sm:text-lg text-slate-400 max-w-2xl mx-auto font-normal leading-relaxed">
          Профессиональная no-code платформа для автоматизации торговли<br className="hidden sm:block" />
          акциями и фьючерсами на Московской Бирже через БКС API.
        </p>

        {/* CALL TO ACTION BUTTONS */}
        <div className="mt-8 flex flex-col sm:flex-row items-center justify-center gap-4">
          <button
            onClick={() => openAuth('register')}
            className="w-full sm:w-auto px-8 py-3.5 rounded-xl font-bold text-sm sm:text-base text-black bg-[#F5BA31] hover:bg-[#ffc94d] shadow-xl shadow-yellow-500/30 hover:shadow-yellow-500/50 hover:scale-[1.02] active:scale-[0.98] transition-all cursor-pointer"
          >
            Создать робота бесплатно
          </button>
          
          <button
            onClick={() => setIsDemoVideoOpen(true)}
            className="w-full sm:w-auto px-7 py-3.5 rounded-xl font-medium text-sm sm:text-base text-white bg-[#0B0E14]/80 hover:bg-[#121722] border border-white/15 hover:border-[#F5BA31]/50 shadow-lg transition-all flex items-center justify-center gap-2.5 cursor-pointer"
          >
            <span className="text-[#F5BA31] text-xs">▶</span>
            <span>Смотреть демо</span>
          </button>
        </div>

        {/* ================= 3D TABLET & ROBOTIC ARM SHOWCASE ================= */}
        <div className="relative mt-12 sm:mt-16 max-w-5xl mx-auto">
          
          {/* High-Tech Circuit Board Floor with Glow */}
          <div className="relative rounded-3xl bg-gradient-to-b from-[#0e131d] to-[#06080c] border border-yellow-500/20 p-4 sm:p-7 shadow-[0_20px_80px_rgba(0,0,0,0.85)] overflow-hidden">
            
            {/* Glowing yellow PCB circuit traces overlay */}
            <div className="absolute inset-0 pointer-events-none opacity-40">
              <svg className="w-full h-full" xmlns="http://www.w3.org/2000/svg">
                <path d="M 50 100 H 200 L 250 150 H 450 L 500 200 H 800" stroke="#F5BA31" strokeWidth="1.5" fill="none" />
                <path d="M 900 120 H 750 L 700 170 H 550" stroke="#F5BA31" strokeWidth="1.5" fill="none" />
                <path d="M 100 450 H 300 L 350 400 H 650" stroke="#F5BA31" strokeWidth="1.5" fill="none" />
                <circle cx="200" cy="100" r="3" fill="#F5BA31" />
                <circle cx="450" cy="150" r="3" fill="#F5BA31" />
                <circle cx="750" cy="120" r="3" fill="#F5BA31" />
                <circle cx="350" cy="400" r="3" fill="#F5BA31" />
              </svg>
            </div>

            {/* Glowing Golden Ambient Center */}
            <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-3/4 h-3/4 bg-[#F5BA31]/[0.08] blur-[90px] rounded-full pointer-events-none" />

            {/* Floating Tablet Canvas */}
            <div className="relative rounded-2xl bg-[#090C12] border border-white/15 shadow-2xl overflow-hidden text-left">
              
              {/* Tablet Top Window Bar */}
              <div className="px-4 py-3 bg-[#0D111A] border-b border-white/10 flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className="flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full bg-rose-500/80" />
                    <span className="w-2.5 h-2.5 rounded-full bg-amber-500/80" />
                    <span className="w-2.5 h-2.5 rounded-full bg-emerald-500/80" />
                  </div>
                  <div className="flex items-center gap-2 pl-3 border-l border-white/10 text-xs text-slate-300 font-bold">
                    <Bot className="w-3.5 h-3.5 text-[#F5BA31]" />
                    <span>Конструктор BOTIK</span>
                    <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-yellow-500/20 text-[#F5BA31] border border-yellow-500/30">
                      LIVE MOEX TQBR
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <span className="hidden sm:inline-flex text-[11px] text-slate-400">БКС API: Подключено</span>
                  <div className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                  <button 
                    onClick={() => openAuth('register')}
                    className="px-3 py-1 rounded-lg bg-[#F5BA31] text-black text-xs font-bold hover:bg-[#ffc94d] transition-colors cursor-pointer"
                  >
                    Быстрый запуск
                  </button>
                </div>
              </div>

              {/* Tablet Content Grid */}
              <div className="p-4 sm:p-5 grid grid-cols-1 md:grid-cols-12 gap-4">
                
                {/* Left Mini Sidebar: Drag & Drop components */}
                <div className="md:col-span-3 space-y-3">
                  <div className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">Модули стратегий</div>
                  
                  <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/10 hover:border-yellow-500/40 transition-colors flex items-center gap-2.5 cursor-pointer">
                    <div className="w-7 h-7 rounded-lg bg-yellow-500/10 text-[#F5BA31] flex items-center justify-center">
                      <Boxes className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="text-xs font-semibold text-white">Сетка Мартингейла</div>
                      <div className="text-[10px] text-slate-400">Шаг P=1.0% | Мульт C=1.5</div>
                    </div>
                  </div>

                  <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/10 hover:border-yellow-500/40 transition-colors flex items-center gap-2.5 cursor-pointer">
                    <div className="w-7 h-7 rounded-lg bg-emerald-500/10 text-emerald-400 flex items-center justify-center">
                      <Sliders className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="text-xs font-semibold text-white">Контроль просадки (E)</div>
                      <div className="text-[10px] text-slate-400">Защита лимита депозита</div>
                    </div>
                  </div>

                  <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/10 hover:border-yellow-500/40 transition-colors flex items-center gap-2.5 cursor-pointer">
                    <div className="w-7 h-7 rounded-lg bg-indigo-500/10 text-indigo-400 flex items-center justify-center">
                      <Zap className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="text-xs font-semibold text-white">Поток ордеров БКС</div>
                      <div className="text-[10px] text-slate-400">Маршрутизатор REST v1</div>
                    </div>
                  </div>
                </div>

                {/* Center: Live Code Editor */}
                <div className="md:col-span-5 rounded-xl bg-[#06080C] border border-white/10 p-3 font-mono text-[11px] text-slate-300 leading-relaxed overflow-hidden">
                  <div className="flex items-center justify-between text-slate-500 pb-2 mb-2 border-b border-white/5 text-[10px]">
                    <span>martingale_v3.py</span>
                    <span className="text-emerald-400">● ВЫПОЛНЯЕТСЯ</span>
                  </div>
                  <div className="text-yellow-400">class <span className="text-white">MartingaleStrategy</span>:</div>
                  <div className="pl-3 text-slate-400">def __init__(self, ticker="SBER", lot_size=10):</div>
                  <div className="pl-6 text-slate-300">self.step_percent = <span className="text-[#F5BA31]">0.010</span></div>
                  <div className="pl-6 text-slate-300">self.multiplier_c = <span className="text-[#F5BA31]">1.50</span></div>
                  <div className="pl-6 text-slate-300">self.take_profit  = <span className="text-emerald-400">+0.008</span></div>
                  <div className="pl-3 text-slate-400 mt-1">def on_tick(self, last_price):</div>
                  <div className="pl-6 text-indigo-300">if last_price &lt;= self.next_buy_level:</div>
                  <div className="pl-9 text-emerald-400">bcs.place_limit_buy(ticker, volume)</div>
                </div>

                {/* Right: Live Charts */}
                <div className="md:col-span-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">График котировок</span>
                    <span className="text-[10px] text-emerald-400 font-bold">+1.4% 24ч</span>
                  </div>

                  {/* Golden Line Chart Preview */}
                  <div className="h-24 rounded-xl bg-[#06080C] border border-white/10 p-2 relative flex flex-col justify-between">
                    <svg className="w-full h-16" viewBox="0 0 100 40" preserveAspectRatio="none">
                      <defs>
                        <linearGradient id="chart-gold" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor="#F5BA31" stopOpacity="0.4" />
                          <stop offset="100%" stopColor="#F5BA31" stopOpacity="0.0" />
                        </linearGradient>
                      </defs>
                      <path
                        d="M 0 35 Q 15 25 30 30 T 50 15 T 70 20 T 90 5 T 100 8 L 100 40 L 0 40 Z"
                        fill="url(#chart-gold)"
                      />
                      <path
                        d="M 0 35 Q 15 25 30 30 T 50 15 T 70 20 T 90 5 T 100 8"
                        fill="none"
                        stroke="#F5BA31"
                        strokeWidth="2"
                      />
                      <circle cx="90" cy="5" r="2.5" fill="#FFFFFF" stroke="#F5BA31" strokeWidth="1.5" />
                    </svg>
                    <div className="flex justify-between text-[9px] text-slate-500">
                      <span>10:00</span>
                      <span>12:00</span>
                      <span>14:00</span>
                      <span>16:00</span>
                      <span>18:40</span>
                    </div>
                  </div>

                  {/* Volume Bars */}
                  <div className="h-14 rounded-xl bg-[#06080C] border border-white/10 p-2 flex items-end justify-between gap-1">
                    {[30, 45, 25, 60, 80, 50, 95, 70, 85, 100, 75, 90].map((v, i) => (
                      <div
                        key={i}
                        className={`w-full rounded-xs transition-all ${
                          i >= 8 ? 'bg-[#F5BA31]' : 'bg-white/15'
                        }`}
                        style={{ height: `${v}%` }}
                      />
                    ))}
                  </div>

                </div>

              </div>

            </div>

            {/* Glowing Golden Microcontroller Component */}
            <div className="mt-4 flex items-center justify-center gap-4 text-xs text-slate-400">
              <div className="px-3.5 py-1.5 rounded-xl bg-[#080B10] border border-[#F5BA31]/40 text-[#F5BA31] font-mono font-bold flex items-center gap-2 shadow-[0_0_15px_rgba(245,186,49,0.2)]">
                <Cpu className="w-4 h-4" />
                <span>BO-CORE v3.1</span>
              </div>
              <div className="hidden sm:flex items-center gap-2 text-slate-400">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                <span>Автономная сетка ордеров с динамическим шагом</span>
              </div>
            </div>

          </div>

        </div>

        {/* ================= 3 STEP PROCESS CARDS ================= */}
        <div className="mt-20 max-w-5xl mx-auto">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            
            {/* STEP 1 */}
            <div 
              onClick={() => openAuth('register')}
              className="group relative rounded-2xl bg-[#0c1017]/90 border border-yellow-500/40 p-6 sm:p-8 backdrop-blur-xl shadow-[0_0_30px_rgba(245,186,49,0.08)] hover:shadow-[0_0_40px_rgba(245,186,49,0.2)] hover:border-yellow-500/80 transition-all cursor-pointer text-center flex flex-col items-center"
            >
              {/* Step 1 Number Pill */}
              <div className="w-8 h-8 rounded-full bg-[#F5BA31] text-black font-bold text-sm flex items-center justify-center -mt-10 sm:-mt-12 mb-5 shadow-lg shadow-yellow-500/30">
                1
              </div>

              {/* Glowing Icon */}
              <div className="w-20 h-20 rounded-2xl bg-yellow-500/[0.06] border border-yellow-500/30 flex items-center justify-center mb-6 group-hover:scale-110 transition-transform">
                {/* 3D Wireframe Cubes */}
                <Boxes className="w-10 h-10 text-[#F5BA31]" strokeWidth={1.5} />
              </div>

              <h3 className="text-xl font-bold text-white mb-2">Выберите стратегию</h3>
              <p className="text-sm text-slate-400">Готовые пресеты или конструктор</p>
            </div>

            {/* STEP 2 */}
            <div 
              onClick={() => openAuth('register')}
              className="group relative rounded-2xl bg-[#0c1017]/90 border border-yellow-500/40 p-6 sm:p-8 backdrop-blur-xl shadow-[0_0_30px_rgba(245,186,49,0.08)] hover:shadow-[0_0_40px_rgba(245,186,49,0.2)] hover:border-yellow-500/80 transition-all cursor-pointer text-center flex flex-col items-center"
            >
              {/* Step 2 Number Pill */}
              <div className="w-8 h-8 rounded-full bg-[#F5BA31] text-black font-bold text-sm flex items-center justify-center -mt-10 sm:-mt-12 mb-5 shadow-lg shadow-yellow-500/30">
                2
              </div>

              {/* Glowing Icon */}
              <div className="w-20 h-20 rounded-2xl bg-yellow-500/[0.06] border border-yellow-500/30 flex items-center justify-center mb-6 group-hover:scale-110 transition-transform">
                <Sliders className="w-10 h-10 text-[#F5BA31]" strokeWidth={1.5} />
              </div>

              <h3 className="text-xl font-bold text-white mb-2">Настройте параметры</h3>
              <p className="text-sm text-slate-400">Шаг сетки, риск-лимит и таймфрейм</p>
            </div>

            {/* STEP 3 */}
            <div 
              onClick={() => openAuth('register')}
              className="group relative rounded-2xl bg-[#0c1017]/90 border border-yellow-500/40 p-6 sm:p-8 backdrop-blur-xl shadow-[0_0_30px_rgba(245,186,49,0.08)] hover:shadow-[0_0_40px_rgba(245,186,49,0.2)] hover:border-yellow-500/80 transition-all cursor-pointer text-center flex flex-col items-center"
            >
              {/* Step 3 Number Pill */}
              <div className="w-8 h-8 rounded-full bg-[#F5BA31] text-black font-bold text-sm flex items-center justify-center -mt-10 sm:-mt-12 mb-5 shadow-lg shadow-yellow-500/30">
                3
              </div>

              {/* Glowing Icon */}
              <div className="w-20 h-20 rounded-2xl bg-yellow-500/[0.06] border border-yellow-500/30 flex items-center justify-center mb-6 group-hover:scale-110 transition-transform">
                <LayoutDashboard className="w-10 h-10 text-[#F5BA31]" strokeWidth={1.5} />
              </div>

              <h3 className="text-xl font-bold text-white mb-2">Запустите торговлю</h3>
              <p className="text-sm text-slate-400">Мониторинг позиций в реальном времени</p>
            </div>

          </div>
        </div>

        {/* ================= PARTNERSHIP: MOSCOW EXCHANGE ================= */}
        <div className="mt-24 max-w-4xl mx-auto relative">
          
          {/* Circuit tracks pointing to partner */}
          <div className="flex items-center justify-center gap-4 sm:gap-6">
            <div className="h-px flex-1 bg-gradient-to-r from-transparent via-yellow-500/30 to-yellow-500/60" />
            
            <div className="flex flex-col items-center gap-2">
              <div className="flex items-center gap-3">
                {/* MOEX Red Icon */}
                <div className="w-9 h-9 rounded-lg bg-[#E30613] flex items-center justify-center shadow-lg shadow-red-600/30">
                  <span className="font-black text-white text-lg tracking-tighter">M</span>
                </div>
                <div className="text-left font-black tracking-wider text-lg sm:text-xl text-white leading-tight">
                  МОСКОВСКАЯ<br />БИРЖА
                </div>
              </div>
              <span className="text-xs sm:text-sm text-slate-400 font-medium">
                Прямое подключение к торгам акциями МосБиржи
              </span>
            </div>

            <div className="h-px flex-1 bg-gradient-to-l from-transparent via-yellow-500/30 to-yellow-500/60" />
          </div>

        </div>

      </main>

      {/* ================= FOOTER ================= */}
      <footer className="relative z-10 border-t border-white/10 py-10 text-slate-400 text-sm">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex flex-col sm:flex-row items-center justify-between gap-6">
          
          {/* Navigation Links */}
          <div className="flex flex-wrap items-center justify-center gap-6 sm:gap-8">
            <button onClick={() => setActiveModalInfo('features')} className="hover:text-white transition-colors cursor-pointer">Возможности</button>
            <button onClick={() => setActiveModalInfo('pricing')} className="hover:text-white transition-colors cursor-pointer">Тарифы</button>
            <button onClick={() => setActiveModalInfo('docs')} className="hover:text-white transition-colors cursor-pointer">Документация</button>
            <button onClick={() => openAuth('login')} className="hover:text-white transition-colors cursor-pointer">Вход</button>
            <button onClick={() => openAuth('register')} className="hover:text-white transition-colors cursor-pointer">Контакты</button>
          </div>

          {/* Social Icons */}
          <div className="flex items-center gap-5 text-slate-400">
            <a href="#telegram" onClick={(e) => { e.preventDefault(); openAuth('register'); }} className="hover:text-[#F5BA31] transition-colors" title="Telegram">
              <svg className="w-5 h-5 fill-current" viewBox="0 0 24 24"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm4.64 6.8c-.15 1.58-.8 5.42-1.13 7.19-.14.75-.42 1-.68 1.03-.58.05-1.02-.38-1.58-.75-.88-.58-1.38-.94-2.23-1.5-.99-.65-.35-1.01.22-1.59.15-.15 2.71-2.48 2.76-2.69a.2.2 0 00-.05-.18c-.06-.05-.14-.03-.21-.02-.09.02-1.49.95-4.22 2.79-.4.27-.76.41-1.08.4-.36-.01-1.04-.2-1.55-.37-.63-.2-1.12-.31-1.08-.66.02-.18.27-.36.74-.55 2.92-1.27 4.86-2.11 5.83-2.52 2.78-1.16 3.35-1.36 3.73-1.36.08 0 .27.02.39.12.1.08.13.19.14.27-.01.06.01.24 0 .34z"/></svg>
            </a>
            <a href="#youtube" onClick={(e) => { e.preventDefault(); setIsDemoVideoOpen(true); }} className="hover:text-[#F5BA31] transition-colors" title="YouTube">
              <svg className="w-5 h-5 fill-current" viewBox="0 0 24 24"><path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/></svg>
            </a>
            <a href="#github" onClick={(e) => { e.preventDefault(); openAuth('login'); }} className="hover:text-[#F5BA31] transition-colors" title="Platform">
              <svg className="w-5 h-5 fill-current" viewBox="0 0 24 24"><path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0024 12c0-6.63-5.37-12-12-12z"/></svg>
            </a>
          </div>

        </div>
      </footer>

      {/* ================= AUTHENTICATION MODAL ================= */}
      {isAuthModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md animate-fadeIn">
          
          <div className="relative w-full max-w-md rounded-3xl bg-[#0D111A] border border-yellow-500/40 p-6 sm:p-8 shadow-[0_0_60px_rgba(245,186,49,0.25)] text-left">
            
            {/* Close Button */}
            <button
              onClick={() => setIsAuthModalOpen(false)}
              className="absolute top-5 right-5 p-2 rounded-xl text-slate-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>

            {/* Modal Logo & Header */}
            <div className="flex items-center gap-3 mb-6">
              <BrandLogo size="sm" variant="dark" />
              <div>
                <h2 className="text-xl font-black text-white">
                  {authTab === 'login' && 'Вход в платформу'}
                  {authTab === 'register' && 'Регистрация трейдера'}
                  {authTab === 'forgot' && 'Восстановление пароля'}
                  {authTab === 'verify' && 'Подтверждение Email'}
                  {authTab === 'reset' && 'Новый пароль'}
                  {authTab === 'reset_success' && 'Доступ восстановлен'}
                </h2>
                <p className="text-xs text-slate-400">
                  {authTab === 'login' && 'Авторизация в торговом терминале BOTIK'}
                  {authTab === 'register' && 'Создайте аккаунт для запуска роботов'}
                  {authTab === 'forgot' && 'Шаг 1 из 3: Введите ваш зарегистрированный email'}
                  {authTab === 'verify' && 'Шаг 2 из 3: Введите 6-значный код из письма'}
                  {authTab === 'reset' && 'Шаг 3 из 3: Установите новый надежный пароль'}
                  {authTab === 'reset_success' && 'Пароль успешно обновлен'}
                </p>
              </div>
            </div>

            {/* Tab Switcher (Visible in login/register) */}
            {(authTab === 'login' || authTab === 'register') && (
              <div className="grid grid-cols-2 p-1 rounded-xl bg-black/60 border border-white/10 text-xs font-semibold mb-5">
                <button
                  type="button"
                  onClick={() => {
                    setAuthTab('login');
                    setErrorMessage(null);
                    setSuccessMessage(null);
                  }}
                  className={`py-2 rounded-lg transition-all cursor-pointer ${
                    authTab === 'login'
                      ? 'bg-[#F5BA31] text-black font-bold shadow-md'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  Авторизация
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAuthTab('register');
                    setErrorMessage(null);
                    setSuccessMessage(null);
                  }}
                  className={`py-2 rounded-lg transition-all cursor-pointer ${
                    authTab === 'register'
                      ? 'bg-[#F5BA31] text-black font-bold shadow-md'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  Регистрация
                </button>
              </div>
            )}

            {/* Step Breadcrumbs for Forgot Password flow */}
            {(authTab === 'forgot' || authTab === 'verify' || authTab === 'reset') && (
              <div className="flex items-center justify-between mb-5 px-1">
                <div className="flex items-center gap-1.5 text-xs font-bold">
                  <span className={`w-6 h-6 rounded-full flex items-center justify-center text-xs ${authTab === 'forgot' ? 'bg-[#F5BA31] text-black ring-2 ring-[#F5BA31]/30' : 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'}`}>
                    1
                  </span>
                  <span className={authTab === 'forgot' ? 'text-white' : 'text-slate-400'}>Email</span>
                </div>
                <div className="w-8 h-0.5 bg-white/10" />
                <div className="flex items-center gap-1.5 text-xs font-bold">
                  <span className={`w-6 h-6 rounded-full flex items-center justify-center text-xs ${authTab === 'verify' ? 'bg-[#F5BA31] text-black ring-2 ring-[#F5BA31]/30' : authTab === 'reset' ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30' : 'bg-white/10 text-slate-500'}`}>
                    2
                  </span>
                  <span className={authTab === 'verify' ? 'text-white' : 'text-slate-400'}>Код</span>
                </div>
                <div className="w-8 h-0.5 bg-white/10" />
                <div className="flex items-center gap-1.5 text-xs font-bold">
                  <span className={`w-6 h-6 rounded-full flex items-center justify-center text-xs ${authTab === 'reset' ? 'bg-[#F5BA31] text-black ring-2 ring-[#F5BA31]/30' : 'bg-white/10 text-slate-500'}`}>
                    3
                  </span>
                  <span className={authTab === 'reset' ? 'text-white' : 'text-slate-400'}>Пароль</span>
                </div>
              </div>
            )}

            {/* Alerts */}
            {errorMessage && (
              <div className="mb-4 p-3 rounded-xl bg-rose-500/15 border border-rose-500/30 text-rose-300 text-xs flex items-start gap-2 animate-fadeIn">
                <AlertCircle className="w-4 h-4 shrink-0 text-rose-400 mt-0.5" />
                <span>{errorMessage}</span>
              </div>
            )}
            {successMessage && (
              <div className="mb-4 p-3 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-xs flex items-start gap-2 animate-fadeIn">
                <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400 mt-0.5" />
                <span>{successMessage}</span>
              </div>
            )}

            {/* ================= MODE 1: LOGIN & REGISTRATION ================= */}
            {(authTab === 'login' || authTab === 'register') && (
              <form onSubmit={handleSubmit} className="space-y-4">
                
                {authTab === 'register' && (
                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                      Ваше имя или позывной
                    </label>
                    <div className="relative">
                      <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-500">
                        <UserIcon className="w-4 h-4" />
                      </div>
                      <input
                        type="text"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="Александр"
                        className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-[#06080C] border border-white/15 text-white placeholder-slate-500 text-sm focus:outline-hidden focus:border-[#F5BA31] focus:ring-2 focus:ring-[#F5BA31]/20 transition-all"
                      />
                    </div>
                  </div>
                )}

                {/* Email */}
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                    Электронная почта (Email)
                  </label>
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-500">
                      <Mail className="w-4 h-4" />
                    </div>
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="trader@mail.ru"
                      className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-[#06080C] border border-white/15 text-white placeholder-slate-500 text-sm focus:outline-hidden focus:border-[#F5BA31] focus:ring-2 focus:ring-[#F5BA31]/20 transition-all"
                    />
                  </div>

                  {/* Email quick domains */}
                  <div className="flex flex-wrap items-center gap-1.5 mt-2">
                    <span className="text-[10px] text-slate-500">Быстро:</span>
                    {emailDomains.map((d) => (
                      <button
                        key={d}
                        type="button"
                        onClick={() => handleDomainClick(d)}
                        className="px-2 py-0.5 rounded-md bg-white/5 hover:bg-yellow-500/20 border border-white/10 hover:border-yellow-500/30 text-[10px] text-slate-300 transition-colors cursor-pointer"
                      >
                        {d}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Password */}
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-xs font-semibold text-slate-300">
                      Пароль
                    </label>
                    {authTab === 'login' && (
                      <button
                        type="button"
                        onClick={() => {
                          setEmail('trader@botik.ru');
                          setPassword('demo1234');
                          setErrorMessage(null);
                        }}
                        className="text-[11px] text-[#F5BA31] hover:underline cursor-pointer font-medium"
                      >
                        Тестовые данные
                      </button>
                    )}
                  </div>
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-500">
                      <Lock className="w-4 h-4" />
                    </div>
                    <input
                      type={showPassword ? 'text' : 'password'}
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••••"
                      className="w-full pl-10 pr-10 py-2.5 rounded-xl bg-[#06080C] border border-white/15 text-white placeholder-slate-500 text-sm focus:outline-hidden focus:border-[#F5BA31] focus:ring-2 focus:ring-[#F5BA31]/20 transition-all"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-500 hover:text-slate-300 transition-colors cursor-pointer"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>

                  {authTab === 'register' && password.length > 0 && (
                    <div className="mt-2 space-y-1">
                      <div className="flex items-center justify-between text-[11px] text-slate-400">
                        <span>Надежность пароля:</span>
                        <span className="font-semibold text-slate-200">{strength.text}</span>
                      </div>
                      <div className="grid grid-cols-3 gap-1 h-1.5">
                        <div className={`rounded-full ${strength.level >= 1 ? strength.color : 'bg-gray-800'}`} />
                        <div className={`rounded-full ${strength.level >= 2 ? strength.color : 'bg-gray-800'}`} />
                        <div className={`rounded-full ${strength.level >= 3 ? strength.color : 'bg-gray-800'}`} />
                      </div>
                    </div>
                  )}
                </div>

                {/* Confirm Password (On Register) */}
                {authTab === 'register' && (
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="text-xs font-semibold text-slate-300">
                        Повторите пароль
                      </label>
                      {confirmPassword.length > 0 && (
                        <span className={`text-[11px] font-medium ${password === confirmPassword ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {password === confirmPassword ? '✓ Пароли совпадают' : '✕ Не совпадает'}
                        </span>
                      )}
                    </div>
                    <div className="relative">
                      <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-500">
                        <Lock className="w-4 h-4" />
                      </div>
                      <input
                        type={showConfirmPassword ? 'text' : 'password'}
                        required
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        placeholder="••••••••"
                        className={`w-full pl-10 pr-10 py-2.5 rounded-xl bg-[#06080C] border text-white placeholder-slate-500 text-sm focus:outline-hidden transition-all ${
                          confirmPassword.length > 0
                            ? password === confirmPassword
                              ? 'border-emerald-500/50 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20'
                              : 'border-rose-500/50 focus:border-rose-500 focus:ring-2 focus:ring-rose-500/20'
                            : 'border-white/15 focus:border-[#F5BA31] focus:ring-2 focus:ring-[#F5BA31]/20'
                        }`}
                      />
                      <button
                        type="button"
                        onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                        className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-500 hover:text-slate-300 transition-colors cursor-pointer"
                      >
                        {showConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>
                )}

                {/* Options: Remember Me & Forgot Password */}
                {authTab === 'login' ? (
                  <div className="flex items-center justify-between text-xs pt-1">
                    <label className="flex items-center gap-2 cursor-pointer text-slate-300 select-none">
                      <input
                        type="checkbox"
                        checked={rememberMe}
                        onChange={(e) => setRememberMe(e.target.checked)}
                        className="rounded border-gray-700 bg-slate-950 text-yellow-500 focus:ring-yellow-500 cursor-pointer"
                      />
                      <span>Запомнить вход</span>
                    </label>

                    <button
                      type="button"
                      onClick={() => {
                        setErrorMessage(null);
                        setSuccessMessage(null);
                        setAuthTab('forgot');
                      }}
                      className="text-xs text-yellow-400 hover:text-yellow-300 hover:underline cursor-pointer transition-colors"
                    >
                      Забыли пароль?
                    </button>
                  </div>
                ) : (
                  <div className="text-xs pt-1">
                    <label className="flex items-start gap-2 cursor-pointer text-slate-300 select-none">
                      <input
                        type="checkbox"
                        checked={agreeTerms}
                        onChange={(e) => setAgreeTerms(e.target.checked)}
                        className="rounded border-gray-700 bg-slate-950 text-yellow-500 focus:ring-yellow-500 mt-0.5 cursor-pointer"
                      />
                      <span className="text-[11px] text-slate-400">
                        Принимаю регламент работы алгоритмов на МосБирже через БКС API.
                      </span>
                    </label>
                  </div>
                )}

                {/* Submit Button */}
                <button
                  type="submit"
                  disabled={isLoading}
                  className="w-full py-3 px-4 rounded-xl font-bold text-sm text-black bg-[#F5BA31] hover:bg-[#ffc94d] shadow-lg shadow-yellow-500/25 active:scale-[0.98] transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  {isLoading ? (
                    <div className="w-5 h-5 border-2 border-black/30 border-t-black rounded-full animate-spin" />
                  ) : (
                    <>
                      <span>{authTab === 'login' ? 'Войти в панель' : 'Создать аккаунт'}</span>
                      <ArrowRight className="w-4 h-4" />
                    </>
                  )}
                </button>

              </form>
            )}

            {/* ================= MODE 2: FORGOT PASSWORD - STEP 1 (REQUEST CODE) ================= */}
            {authTab === 'forgot' && (
              <form onSubmit={handleSendResetCode} className="space-y-4">
                <div className="p-3.5 rounded-2xl bg-yellow-500/10 border border-yellow-500/20 text-xs text-yellow-300/90 flex items-start gap-3">
                  <Mail className="w-5 h-5 shrink-0 text-[#F5BA31] mt-0.5" />
                  <div>
                    <span className="font-semibold text-yellow-200 block mb-0.5">Подтверждение через Email</span>
                    Укажите ваш email. Мы вышлем 6-значный одноразовый проверочный код для безопасного подтверждения смены пароля.
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                    Email учетной записи
                  </label>
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-500">
                      <Mail className="w-4 h-4" />
                    </div>
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="trader@botik.ru"
                      className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-[#06080C] border border-white/15 text-white placeholder-slate-500 text-sm focus:outline-hidden focus:border-[#F5BA31] focus:ring-2 focus:ring-[#F5BA31]/20 transition-all"
                    />
                  </div>

                  {/* Quick test email button */}
                  <div className="flex items-center justify-between mt-2">
                    <button
                      type="button"
                      onClick={() => setEmail('trader@botik.ru')}
                      className="text-[11px] text-[#F5BA31] hover:underline cursor-pointer"
                    >
                      Подставить: trader@botik.ru
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={isLoading || !email.trim()}
                  className="w-full py-3 px-4 rounded-xl font-bold text-sm text-black bg-[#F5BA31] hover:bg-[#ffc94d] shadow-lg shadow-yellow-500/25 active:scale-[0.98] transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  {isLoading ? (
                    <div className="w-5 h-5 border-2 border-black/30 border-t-black rounded-full animate-spin" />
                  ) : (
                    <>
                      <Send className="w-4 h-4" />
                      <span>Отправить код на Email</span>
                    </>
                  )}
                </button>

                <div className="pt-2 text-center">
                  <button
                    type="button"
                    onClick={() => {
                      setErrorMessage(null);
                      setSuccessMessage(null);
                      setAuthTab('login');
                    }}
                    className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-white cursor-pointer transition-colors"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>Вернуться к авторизации</span>
                  </button>
                </div>
              </form>
            )}

            {/* ================= MODE 3: FORGOT PASSWORD - STEP 2 (VERIFY CODE) ================= */}
            {authTab === 'verify' && (
              <form onSubmit={handleVerifyResetCode} className="space-y-4">
                
                {/* Visual email dispatch box */}
                <div className="p-3.5 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 text-xs text-emerald-300">
                  <div className="flex items-center gap-2 font-semibold text-emerald-200 mb-1">
                    <Mail className="w-4 h-4 text-emerald-400" />
                    <span>Письмо отправлено на {email}</span>
                  </div>
                  <p className="text-[11px] text-emerald-400/80">
                    Введите 6-значный код из сообщения. Срок действия кода — 10 минут.
                  </p>

                  {/* Dev Sandbox Helper Button */}
                  {devCode && (
                    <div className="mt-3 pt-2.5 border-t border-emerald-500/20 flex items-center justify-between">
                      <span className="text-[11px] text-slate-300 font-mono">
                        Код: <strong className="text-yellow-400 tracking-wider text-xs">{devCode}</strong>
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setVerificationCode(devCode);
                          setErrorMessage(null);
                        }}
                        className="px-2.5 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 text-[10px] font-bold border border-emerald-500/30 transition-colors cursor-pointer"
                      >
                        Вставить код
                      </button>
                    </div>
                  )}
                </div>

                {/* 6-digit Code Input */}
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5 text-center">
                    6-значный код подтверждения
                  </label>
                  <div className="relative">
                    <input
                      type="text"
                      maxLength={6}
                      required
                      autoFocus
                      value={verificationCode}
                      onChange={(e) => setVerificationCode(e.target.value.replace(/\D/g, ''))}
                      placeholder="••••••"
                      className="w-full py-3 px-4 rounded-xl bg-[#06080C] border border-white/20 text-white text-center font-mono text-2xl tracking-[0.4em] placeholder-slate-600 focus:outline-hidden focus:border-[#F5BA31] focus:ring-2 focus:ring-[#F5BA31]/20 transition-all"
                    />
                  </div>
                </div>

                {/* Resend Code Button & Timer */}
                <div className="flex items-center justify-between text-xs pt-1">
                  <button
                    type="button"
                    onClick={() => setAuthTab('forgot')}
                    className="text-slate-400 hover:text-white transition-colors cursor-pointer"
                  >
                    Изменить email
                  </button>

                  <button
                    type="button"
                    disabled={resendTimer > 0 || isLoading}
                    onClick={() => handleSendResetCode()}
                    className="text-yellow-400 hover:text-yellow-300 disabled:text-slate-600 font-medium transition-colors cursor-pointer disabled:cursor-not-allowed flex items-center gap-1"
                  >
                    <RefreshCw className={`w-3 h-3 ${isLoading ? 'animate-spin' : ''}`} />
                    <span>
                      {resendTimer > 0 ? `Повторить через ${resendTimer}с` : 'Выслать код повторно'}
                    </span>
                  </button>
                </div>

                <button
                  type="submit"
                  disabled={isLoading || verificationCode.length < 4}
                  className="w-full py-3 px-4 rounded-xl font-bold text-sm text-black bg-[#F5BA31] hover:bg-[#ffc94d] shadow-lg shadow-yellow-500/25 active:scale-[0.98] transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  {isLoading ? (
                    <div className="w-5 h-5 border-2 border-black/30 border-t-black rounded-full animate-spin" />
                  ) : (
                    <>
                      <span>Подтвердить код</span>
                      <ArrowRight className="w-4 h-4" />
                    </>
                  )}
                </button>
              </form>
            )}

            {/* ================= MODE 4: FORGOT PASSWORD - STEP 3 (NEW PASSWORD) ================= */}
            {authTab === 'reset' && (
              <form onSubmit={handleSaveNewPassword} className="space-y-4">
                <div className="p-3.5 rounded-2xl bg-white/5 border border-white/10 text-xs text-slate-300 flex items-start gap-3">
                  <KeyRound className="w-5 h-5 shrink-0 text-[#F5BA31] mt-0.5" />
                  <div>
                    <span className="font-semibold text-white block mb-0.5">Установка нового пароля</span>
                    Email <strong>{email}</strong> подтвержден. Придумайте надежный новый пароль.
                  </div>
                </div>

                {/* New Password */}
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                    Новый пароль
                  </label>
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-500">
                      <Lock className="w-4 h-4" />
                    </div>
                    <input
                      type={showPassword ? 'text' : 'password'}
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••••"
                      className="w-full pl-10 pr-10 py-2.5 rounded-xl bg-[#06080C] border border-white/15 text-white placeholder-slate-500 text-sm focus:outline-hidden focus:border-[#F5BA31] focus:ring-2 focus:ring-[#F5BA31]/20 transition-all"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-500 hover:text-slate-300 transition-colors cursor-pointer"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>

                  {password.length > 0 && (
                    <div className="mt-2 space-y-1">
                      <div className="flex items-center justify-between text-[11px] text-slate-400">
                        <span>Надежность:</span>
                        <span className="font-semibold text-slate-200">{strength.text}</span>
                      </div>
                      <div className="grid grid-cols-3 gap-1 h-1.5">
                        <div className={`rounded-full ${strength.level >= 1 ? strength.color : 'bg-gray-800'}`} />
                        <div className={`rounded-full ${strength.level >= 2 ? strength.color : 'bg-gray-800'}`} />
                        <div className={`rounded-full ${strength.level >= 3 ? strength.color : 'bg-gray-800'}`} />
                      </div>
                    </div>
                  )}
                </div>

                {/* Repeat New Password */}
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-xs font-semibold text-slate-300">
                      Повторите новый пароль
                    </label>
                    {confirmPassword.length > 0 && (
                      <span className={`text-[11px] font-medium ${password === confirmPassword ? 'text-emerald-400' : 'text-rose-400'}`}>
                        {password === confirmPassword ? '✓ Пароли совпадают' : '✕ Не совпадает'}
                      </span>
                    )}
                  </div>
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-500">
                      <Lock className="w-4 h-4" />
                    </div>
                    <input
                      type={showConfirmPassword ? 'text' : 'password'}
                      required
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="••••••••"
                      className={`w-full pl-10 pr-10 py-2.5 rounded-xl bg-[#06080C] border text-white placeholder-slate-500 text-sm focus:outline-hidden transition-all ${
                        confirmPassword.length > 0
                          ? password === confirmPassword
                            ? 'border-emerald-500/50 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20'
                            : 'border-rose-500/50 focus:border-rose-500 focus:ring-2 focus:ring-rose-500/20'
                          : 'border-white/15 focus:border-[#F5BA31] focus:ring-2 focus:ring-[#F5BA31]/20'
                      }`}
                    />
                    <button
                      type="button"
                      onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                      className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-500 hover:text-slate-300 transition-colors cursor-pointer"
                    >
                      {showConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={isLoading || password.length < 5 || password !== confirmPassword}
                  className="w-full py-3 px-4 rounded-xl font-bold text-sm text-black bg-[#F5BA31] hover:bg-[#ffc94d] shadow-lg shadow-yellow-500/25 active:scale-[0.98] transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  {isLoading ? (
                    <div className="w-5 h-5 border-2 border-black/30 border-t-black rounded-full animate-spin" />
                  ) : (
                    <>
                      <Check className="w-4 h-4" />
                      <span>Сохранить пароль и войти</span>
                    </>
                  )}
                </button>
              </form>
            )}

            {/* ================= MODE 5: RESET SUCCESS ================= */}
            {authTab === 'reset_success' && (
              <div className="text-center py-6 space-y-4">
                <div className="w-16 h-16 rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 flex items-center justify-center mx-auto animate-bounce">
                  <CheckCircle2 className="w-10 h-10" />
                </div>
                <h3 className="text-lg font-bold text-white">Пароль успешно обновлен!</h3>
                <p className="text-xs text-slate-400 max-w-xs mx-auto">
                  Ваш новый пароль сохранен. Происходит перенаправление в терминал BOTIK...
                </p>
                <div className="pt-2">
                  <button
                    type="button"
                    onClick={() => setAuthTab('login')}
                    className="w-full py-2.5 px-4 rounded-xl font-bold text-xs text-black bg-[#F5BA31] hover:bg-[#ffc94d] transition-all cursor-pointer"
                  >
                    Перейти ко входу
                  </button>
                </div>
              </div>
            )}

            {/* Divider & Quick Demo (Only in login/register) */}
            {(authTab === 'login' || authTab === 'register') && (
              <>
                <div className="relative my-5">
                  <div className="absolute inset-0 flex items-center">
                    <div className="w-full border-t border-white/10" />
                  </div>
                  <div className="relative flex justify-center text-xs">
                    <span className="bg-[#0D111A] px-3 text-slate-500">или</span>
                  </div>
                </div>

                {/* Quick Demo Login */}
                <button
                  type="button"
                  onClick={handleQuickDemo}
                  className="w-full py-2.5 px-4 rounded-xl font-semibold text-xs text-slate-200 bg-white/5 hover:bg-white/10 border border-white/10 hover:border-yellow-500/40 transition-all flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Sparkles className="w-4 h-4 text-[#F5BA31]" />
                  <span>Быстрый Демо-вход (без регистрации)</span>
                </button>
              </>
            )}

          </div>
        </div>
      )}

      {/* ================= INTERACTIVE DEMO SIMULATION MODAL ================= */}
      {isDemoVideoOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-md">
          <div className="relative w-full max-w-3xl rounded-3xl bg-[#0D111A] border border-yellow-500/40 p-6 shadow-2xl text-left">
            <button
              onClick={() => setIsDemoVideoOpen(false)}
              className="absolute top-5 right-5 p-2 rounded-xl text-slate-400 hover:text-white bg-white/5 cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 mb-4">
              <div className="w-3 h-3 rounded-full bg-red-500 animate-ping" />
              <h3 className="text-lg font-bold text-white">Демонстрация работы BOTIK на МосБирже</h3>
            </div>
            <div className="rounded-2xl bg-[#06080C] border border-white/10 p-5 space-y-4 font-mono text-xs text-slate-300">
              <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400">
                [LIVE] Робот подключен к БКС API • Инструмент: SBER (Сбербанк) • Базовый лот: 10
              </div>
              <div className="space-y-1.5">
                <div className="text-slate-400">1. Первичная покупка 1 лота по цене 282.50 ₽ — исполнено</div>
                <div className="text-slate-400">2. Выставление лимитного тейк-профита на 284.76 ₽ (+0.80%)</div>
                <div className="text-amber-400">3. Рынок скорректировался на -1.0% (279.67 ₽) ➔ Сработал триггер усреднения</div>
                <div className="text-yellow-400">4. Докупка 2 лотов по 279.65 ₽ ➔ Средняя цена позиции снижена до 280.60 ₽</div>
                <div className="text-emerald-400 font-bold">5. Тейк-профит закрыт по 282.85 ₽ • Профит цикла: +67.50 ₽</div>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-3">
              <button
                onClick={() => setIsDemoVideoOpen(false)}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-400 hover:text-white"
              >
                Закрыть
              </button>
              <button
                onClick={() => {
                  setIsDemoVideoOpen(false);
                  openAuth('register');
                }}
                className="px-5 py-2 rounded-xl text-xs font-bold text-black bg-[#F5BA31] hover:bg-[#ffc94d]"
              >
                Запустить своего робота
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= INFO MODAL (Features, Pricing, Docs) ================= */}
      {activeModalInfo && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md">
          <div className="relative w-full max-w-2xl rounded-3xl bg-[#0D111A] border border-yellow-500/40 p-6 sm:p-8 shadow-2xl text-left">
            <button
              onClick={() => setActiveModalInfo(null)}
              className="absolute top-5 right-5 p-2 rounded-xl text-slate-400 hover:text-white bg-white/5 cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>

            {activeModalInfo === 'features' && (
              <div>
                <h3 className="text-xl font-black text-white mb-2">Возможности платформы BOTIK</h3>
                <p className="text-xs text-slate-400 mb-6">Комплексный инструментарий для алготрейдинга на МосБирже</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                  <div className="p-3.5 rounded-xl bg-white/5 border border-white/10">
                    <div className="font-bold text-white mb-1">Автономный Python-демон</div>
                    <div className="text-slate-400">Работает 24/7 на сервере независимо от статуса браузера.</div>
                  </div>
                  <div className="p-3.5 rounded-xl bg-white/5 border border-white/10">
                    <div className="font-bold text-white mb-1">Сетка Мартингейла</div>
                    <div className="text-slate-400">Усреднение позиций с математически выверенным шагом и мультипликатором.</div>
                  </div>
                  <div className="p-3.5 rounded-xl bg-white/5 border border-white/10">
                    <div className="font-bold text-white mb-1">Прямой коннектор к БКС API</div>
                    <div className="text-slate-400">Торговля акциями TQBR без промежуточных шлюзов и задержек.</div>
                  </div>
                  <div className="p-3.5 rounded-xl bg-white/5 border border-white/10">
                    <div className="font-bold text-white mb-1">Защита депозита (Кошелек E)</div>
                    <div className="text-slate-400">Фиксация максимального лимита капитала на один алгоритм.</div>
                  </div>
                </div>
              </div>
            )}

            {activeModalInfo === 'pricing' && (
              <div>
                <h3 className="text-xl font-black text-white mb-2">Тарифные планы BOTIK</h3>
                <p className="text-xs text-slate-400 mb-6">Прозрачные условия для начинающих и профессиональных алготрейдеров</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="p-4 rounded-2xl bg-white/5 border border-white/10">
                    <div className="text-xs font-bold text-[#F5BA31]">СТАРТОВЫЙ</div>
                    <div className="text-2xl font-black text-white my-1">0 ₽ / мес</div>
                    <div className="text-xs text-slate-400 mb-3">Для знакомства и симуляций</div>
                    <ul className="text-xs space-y-1.5 text-slate-300">
                      <li>✓ До 2 активных роботов</li>
                      <li>✓ Демо-режим и симулятор</li>
                      <li>✓ Базовые пресеты SBER, GAZP</li>
                    </ul>
                  </div>
                  <div className="p-4 rounded-2xl bg-yellow-500/10 border border-yellow-500/40">
                    <div className="text-xs font-bold text-[#F5BA31]">PRO TRADER</div>
                    <div className="text-2xl font-black text-white my-1">2 490 ₽ / мес</div>
                    <div className="text-xs text-slate-400 mb-3">Для реальных депозитов</div>
                    <ul className="text-xs space-y-1.5 text-slate-300">
                      <li>✓ Неограниченное число роботов</li>
                      <li>✓ Прямое подключение к БКС API</li>
                      <li>✓ Приоритетный Python-демон</li>
                    </ul>
                  </div>
                </div>
              </div>
            )}

            {activeModalInfo === 'docs' && (
              <div>
                <h3 className="text-xl font-black text-white mb-2">Документация и Руководство</h3>
                <p className="text-xs text-slate-400 mb-4">Инструкции по настройке и запуску торговых роботов</p>
                <div className="space-y-3 text-xs text-slate-300">
                  <div className="p-3 rounded-xl bg-white/5 border border-white/10">
                    <div className="font-bold text-white mb-1">1. Получение API токена БКС</div>
                    <p className="text-slate-400">В личном кабинете БКС Мир Инвестиций перейдите в «Настройки» → «API ключи» и сгенерируйте Refresh Token.</p>
                  </div>
                  <div className="p-3 rounded-xl bg-white/5 border border-white/10">
                    <div className="font-bold text-white mb-1">2. Выбор инструмента и параметров</div>
                    <p className="text-slate-400">Укажите тикер (например, SBER, LKOH, GAZP), размер стартового лота и шаг сетки усреднения $P$.</p>
                  </div>
                </div>
              </div>
            )}

            <div className="mt-6 flex justify-end">
              <button
                onClick={() => {
                  setActiveModalInfo(null);
                  openAuth('register');
                }}
                className="px-5 py-2.5 rounded-xl text-xs font-bold text-black bg-[#F5BA31] hover:bg-[#ffc94d]"
              >
                Попробовать сейчас
              </button>
            </div>

          </div>
        </div>
      )}

    </div>
  );
};

