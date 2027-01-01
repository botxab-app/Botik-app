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
  AlertCircle,
  Bell,
  CheckSquare,
  MessageSquare,
  PieChart,
  BarChart3,
  Calendar,
  Share2,
  Settings,
  Workflow,
  Laptop,
  Smartphone,
  Flame,
  ArrowUpRight,
  Database,
  Terminal,
  ChevronDown,
  AlertTriangle,
  Fingerprint
} from 'lucide-react';
import confetti from 'canvas-confetti';
import { User, DevicePinStatus, TwoFactorLoginChallenge } from '../../types/auth';
import { authService } from '../../services/authService';
import { BrandLogo, BotikRobotMascot } from '../BrandLogo';
import { LegalModal } from '../Legal/LegalModal';
import { DonationModal } from '../Support/DonationModal';
import { PartnershipModal } from '../Partnership/PartnershipModal';
import { Heart } from 'lucide-react';

export interface SessionNotice {
  reason: 'idle' | 'expired';
  message: string;
}

interface AuthLandingPageProps {
  onLoginSuccess: (user: User) => void;
  onExploreDemo?: () => void;
  sessionNotice?: SessionNotice | null;
  onClearSessionNotice?: () => void;
}

type AuthTab = 'login' | 'two_factor' | 'register' | 'register_verify' | 'forgot' | 'verify' | 'reset' | 'reset_success';

export const AuthLandingPage: React.FC<AuthLandingPageProps> = ({
  onLoginSuccess,
  sessionNotice,
  onClearSessionNotice,
}) => {
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);
  const [authTab, setAuthTab] = useState<AuthTab>('login');
  const [isDemoVideoOpen, setIsDemoVideoOpen] = useState(false);
  const [activeModalInfo, setActiveModalInfo] = useState<'features' | 'how_it_works' | 'pricing' | 'docs' | null>(null);
  const [showLegalModal, setShowLegalModal] = useState(false);
  const [showDonateModal, setShowDonateModal] = useState(false);
  const [showPartnershipModal, setShowPartnershipModal] = useState(false);
  const [legalInitialTab, setLegalInitialTab] = useState<'risk' | 'terms' | 'privacy'>('risk');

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
  const [isPasskeyLoading, setIsPasskeyLoading] = useState(false);
  const [isPinLoading, setIsPinLoading] = useState(false);
  const [devicePin, setDevicePin] = useState('');
  const [trustedDeviceStatus, setTrustedDeviceStatus] = useState<DevicePinStatus>({ hasTrustedDevice: false });
  const [loginMethod, setLoginMethod] = useState<'password' | 'pin'>('password');
  const [resendTimer, setResendTimer] = useState(0);
  const [twoFactorChallenge, setTwoFactorChallenge] = useState<TwoFactorLoginChallenge | null>(null);
  const [twoFactorCode, setTwoFactorCode] = useState('');
  const [twoFactorUseRecovery, setTwoFactorUseRecovery] = useState(false);
  const [twoFactorCooldown, setTwoFactorCooldown] = useState(0);
  const [isTwoFactorLoading, setIsTwoFactorLoading] = useState(false);
  const [isTwoFactorResending, setIsTwoFactorResending] = useState(false);
  const isPasskeySupported = authService.isPasskeySupported();
  const [smtpStatus, setSmtpStatus] = useState<{
    tested: boolean;
    sent?: boolean;
    error?: string;
  } | null>(null);
  const [showSmtpGuide, setShowSmtpGuide] = useState(false);

  // Testimonials carousel index
  const [activeTestimonialIdx, setActiveTestimonialIdx] = useState(0);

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

  // 2FA OTP resend countdown timer
  useEffect(() => {
    if (twoFactorCooldown <= 0) return;
    const t = setInterval(() => {
      setTwoFactorCooldown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(t);
  }, [twoFactorCooldown]);

  // Testimonial auto-rotate
  useEffect(() => {
    const timer = setInterval(() => {
      setActiveTestimonialIdx((prev) => (prev + 1) % 4);
    }, 5000);
    return () => clearInterval(timer);
  }, []);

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
    if (pwd.length < 10) return { level: 1, text: 'Слабый (мин. 10)', color: 'bg-rose-500' };
    if (pwd.length < 14) return { level: 2, text: 'Хороший', color: 'bg-amber-500' };
    return { level: 3, text: 'Надежный', color: 'bg-emerald-500' };
  };

  const strength = getPasswordStrength(password);

  const openAuth = (tab: AuthTab = 'login') => {
    setAuthTab(tab);
    setErrorMessage(null);
    setSuccessMessage(null);
    setDevicePin('');
    setTwoFactorChallenge(null);
    setTwoFactorCode('');
    setTwoFactorUseRecovery(false);
    setTwoFactorCooldown(0);
    setIsAuthModalOpen(true);
    if (tab === 'login') {
      authService.getDevicePinStatus().then((status) => {
        setTrustedDeviceStatus(status);
        setLoginMethod(status.hasTrustedDevice ? 'pin' : 'password');
      });
    }
  };

  // Automatically open login modal (ready for Quick PIN / Passkey) after idle auto-logout or session expiration
  useEffect(() => {
    if (sessionNotice) {
      openAuth('login');
    }
  }, [sessionNotice]);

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
    const res = await authService.requestPasswordReset(cleanEmail);
    setIsLoading(false);

    if (res.success) {
      setSuccessMessage(res.message);
      if (res.devCode) setDevCode(res.devCode);
      setResendTimer(60);
      setAuthTab('verify');
    } else {
      setErrorMessage(res.message);
    }
  };

  // 2. Verify Code
  const handleVerifyCode = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);

    const cleanEmail = email.trim().toLowerCase();
    const cleanCode = verificationCode.trim();

    if (!cleanCode || cleanCode.length < 4) {
      setErrorMessage('Введите 6-значный код подтверждения');
      return;
    }

    setIsLoading(true);
    const res = await authService.verifyResetCode(cleanEmail, cleanCode);
    setIsLoading(false);

    if (res.success) {
      setSuccessMessage('Код подтвержден! Придумайте новый пароль.');
      setAuthTab('reset');
    } else {
      setErrorMessage(res.message);
    }
  };

  // 3. Reset Password
  const handleResetPassword = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);

    if (password.length < 10) {
      setErrorMessage('Пароль должен содержать минимум 10 символов');
      return;
    }

    if (password !== confirmPassword) {
      setErrorMessage('Введенные пароли не совпадают');
      return;
    }

    setIsLoading(true);
    const cleanEmail = email.trim().toLowerCase();
    const cleanCode = verificationCode.trim();
    const res = await authService.resetPassword(cleanEmail, cleanCode, password);
    setIsLoading(false);

    if (res.success) {
      confetti({ particleCount: 80, spread: 70, origin: { y: 0.6 } });
      setAuthTab('reset_success');
    } else {
      setErrorMessage(res.error || 'Не удалось обновить пароль');
    }
  };

  // 4. Handle Login Submit
  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);

    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail) {
      setErrorMessage('Введите адрес электронной почты');
      return;
    }
    if (!password) {
      setErrorMessage('Введите пароль');
      return;
    }

    setIsLoading(true);
    const res = await authService.login({ email: cleanEmail, password, rememberMe });
    setIsLoading(false);

    if (res.success && res.requires2FA && res.twoFactorChallenge) {
      setPassword('');
      setTwoFactorChallenge(res.twoFactorChallenge);
      setTwoFactorCode('');
      setTwoFactorUseRecovery(false);
      setTwoFactorCooldown(res.twoFactorChallenge.method === 'totp' ? 0 : 30);
      setErrorMessage(null);
      setSuccessMessage(null);
      setAuthTab('two_factor');
      return;
    }

    if (res.success && res.user) {
      confetti({ particleCount: 100, spread: 70, origin: { y: 0.6 } });
      setIsAuthModalOpen(false);
      onLoginSuccess(res.user);
    } else {
      setErrorMessage(res.error || 'Ошибка авторизации');
    }
  };

  // 4a. Handle 2FA Login Verification Submit
  const handleTwoFactorVerifySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!twoFactorChallenge) return;
    setErrorMessage(null);
    setSuccessMessage(null);

    const cleanCode = twoFactorCode.trim();
    if (!cleanCode) {
      setErrorMessage(twoFactorUseRecovery ? 'Введите резервный код' : 'Введите 6-значный код подтверждения');
      return;
    }

    setIsTwoFactorLoading(true);
    const res = await authService.verifyTwoFactorLogin(twoFactorChallenge.challengeToken, cleanCode);
    setIsTwoFactorLoading(false);

    if (res.success && res.user) {
      setTwoFactorChallenge(null);
      setTwoFactorCode('');
      setTwoFactorUseRecovery(false);
      confetti({ particleCount: 100, spread: 70, origin: { y: 0.6 } });
      setIsAuthModalOpen(false);
      onLoginSuccess(res.user);
      return;
    }

    if (res.code === 'CHALLENGE_EXPIRED' || res.code === 'TOO_MANY_ATTEMPTS') {
      setTwoFactorChallenge(null);
      setTwoFactorCode('');
      setAuthTab('login');
    }
    setErrorMessage(res.error || 'Неверный код подтверждения 2FA');
  };

  // 4a-2. Resend 2FA OTP during Login (Email / Telegram)
  const handleTwoFactorResend = async () => {
    if (!twoFactorChallenge || twoFactorCooldown > 0 || isTwoFactorResending) return;
    setErrorMessage(null);
    setSuccessMessage(null);
    setIsTwoFactorResending(true);
    const res = await authService.resendTwoFactorLoginCode(twoFactorChallenge.challengeToken);
    setIsTwoFactorResending(false);

    if (res.success) {
      setTwoFactorCooldown(30);
      setTwoFactorChallenge((prev) =>
        prev
          ? {
              ...prev,
              simulated: res.simulated ?? prev.simulated,
            }
          : prev
      );
      setSuccessMessage('Новый код подтверждения отправлен');
    } else {
      if (res.cooldownSeconds) setTwoFactorCooldown(res.cooldownSeconds);
      setErrorMessage(res.error || 'Не удалось повторно отправить код');
    }
  };

  // 4b. Handle Passkey / WebAuthn Passwordless Login
  const handlePasskeyLogin = async () => {
    setErrorMessage(null);
    setSuccessMessage(null);
    setIsPasskeyLoading(true);
    const res = await authService.loginWithPasskey(rememberMe);
    setIsPasskeyLoading(false);

    if (res.success && res.user) {
      confetti({ particleCount: 100, spread: 70, origin: { y: 0.6 } });
      setIsAuthModalOpen(false);
      onLoginSuccess(res.user);
    } else {
      setErrorMessage(res.error || 'Не удалось войти по Passkey');
    }
  };

  // 4c. Handle Trusted-Device PIN Login
  const handleDevicePinLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);

    const cleanPin = devicePin.trim();
    if (!/^\d{4,6}$/.test(cleanPin)) {
      setErrorMessage('Введите PIN-код из 4–6 цифр');
      return;
    }

    setIsPinLoading(true);
    const res = await authService.loginWithDevicePin(cleanPin, rememberMe);
    setIsPinLoading(false);

    if (res.success && res.user) {
      setDevicePin('');
      confetti({ particleCount: 100, spread: 70, origin: { y: 0.6 } });
      setIsAuthModalOpen(false);
      onLoginSuccess(res.user);
      return;
    }

    setDevicePin('');
    if (res.revoked) {
      setTrustedDeviceStatus({ hasTrustedDevice: false });
      setLoginMethod('password');
    } else if (typeof res.remainingAttempts === 'number') {
      setTrustedDeviceStatus((prev) => ({
        ...prev,
        remainingAttempts: res.remainingAttempts,
      }));
    }
    setErrorMessage(res.error || 'Неверный PIN-код');
  };

  // 5. Handle Register Submit (Stage 1: Request Confirmation Code via Exim SMTP)
  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);

    const cleanEmail = email.trim().toLowerCase();
    const cleanName = name.trim();

    if (!cleanName) {
      setErrorMessage('Введите ваше имя или псевдоним');
      return;
    }
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setErrorMessage('Введите корректный адрес электронной почты');
      return;
    }
    if (password.length < 10) {
      setErrorMessage('Пароль должен содержать минимум 10 символов');
      return;
    }
    if (password !== confirmPassword) {
      setErrorMessage('Пароли не совпадают');
      return;
    }
    if (!agreeTerms) {
      setErrorMessage('Необходимо принять условия использования');
      return;
    }

    setIsLoading(true);
    const res = await authService.requestRegistration({ email: cleanEmail, password, name: cleanName });
    setIsLoading(false);

    if (res.success) {
      setErrorMessage(null);
      setSuccessMessage(null);
      if (res.devCode) setDevCode(res.devCode);
      setSmtpStatus({
        tested: true,
        sent: Boolean(res.emailSent),
        error: res.smtpError,
      });
      setResendTimer(60);
      setVerificationCode('');
      setAuthTab('register_verify');
    } else {
      setErrorMessage(res.error || 'Ошибка при регистрации');
    }
  };

  // 5b. Handle Registration Code Verification (Stage 2: Activate Account)
  const handleVerifyRegistration = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);

    const cleanEmail = email.trim().toLowerCase();
    const cleanCode = verificationCode.trim();

    if (!cleanCode || cleanCode.length < 4) {
      setErrorMessage('Введите 6-значный проверочный код из письма');
      return;
    }

    setIsLoading(true);
    const res = await authService.verifyRegistration(cleanEmail, cleanCode);
    setIsLoading(false);

    if (res.success && res.user) {
      confetti({ particleCount: 120, spread: 80, origin: { y: 0.5 } });
      setIsAuthModalOpen(false);
      onLoginSuccess(res.user);
    } else {
      setErrorMessage(res.error || 'Неверный код подтверждения');
    }
  };

  // 5c. Resend Registration Confirmation Code via Exim
  const handleResendRegistrationCode = async () => {
    if (resendTimer > 0 || isLoading) return;
    setErrorMessage(null);
    setSuccessMessage(null);

    const cleanEmail = email.trim().toLowerCase();
    setIsLoading(true);
    const res = await authService.resendRegistrationCode(cleanEmail);
    setIsLoading(false);

    if (res.success) {
      setErrorMessage(null);
      setSuccessMessage('Новый код подтверждения отправлен на ваш email');
      if (res.devCode) setDevCode(res.devCode);
      setSmtpStatus({
        tested: true,
        sent: Boolean(res.emailSent),
        error: res.smtpError,
      });
      setResendTimer(60);
    } else {
      setErrorMessage(res.error || 'Не удалось отправить код повторно');
    }
  };

  // Quick Demo Access
  const handleQuickDemoAccess = async () => {
    setIsLoading(true);
    const demoUser = await authService.quickDemoLogin();
    setIsLoading(false);
    setIsAuthModalOpen(false);
    confetti({ particleCount: 80, spread: 60, origin: { y: 0.6 } });
    onLoginSuccess(demoUser);
  };

  const testimonials = [
    {
      id: 1,
      quote: "«BOTIK полностью изменил наш подход к автоматизации. Точность исполнения задач и скорость работы на космическом уровне!»",
      name: "Александр Белов",
      role: "Трейдер & Инвестор",
      avatar: "https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=150&auto=format&fit=crop&q=80"
    },
    {
      id: 2,
      quote: "«Автоматизированные сценарии и непрерывная автономная работа 24/7. Лучший торговый бот для трейдинга и инвестиций.»",
      name: "Максим Сидоров",
      role: "Руководитель проектов",
      avatar: "https://images.unsplash.com/photo-1570295999919-56ceb5ecca61?w=150&auto=format&fit=crop&q=80"
    },
    {
      id: 3,
      quote: "«Интеграция с нашим рабочим брокером БКС заняла считанные минуты. Экономит часы рутинной работы каждый день!»",
      name: "Анна Денисова",
      role: "Финтех-аналитик",
      avatar: "https://images.unsplash.com/photo-1580489944761-15a19d654956?w=150&auto=format&fit=crop&q=80"
    },
    {
      id: 4,
      quote: "«Антимартингейл превзошел все ожидания. Визуальная аналитика, точность и надежность пресетов на высшем уровне.»",
      name: "Дмитрий Морозов",
      role: "Product Owner & Алготрейдер",
      avatar: "https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=150&auto=format&fit=crop&q=80"
    }
  ];

  return (
    <div className="min-h-screen bg-[#030712] text-white font-sans selection:bg-[#EC4899]/30 selection:text-white relative overflow-x-hidden">
      
      {/* ================= BACKGROUND NEON AMBIENT GLOWS ================= */}
      <div className="fixed inset-0 pointer-events-none z-0 overflow-hidden">
        {/* Top-Right Vivid Magenta / Purple Glow */}
        <div className="absolute -top-32 -right-32 w-[650px] h-[650px] bg-gradient-to-br from-[#EC4899]/30 via-[#A855F7]/25 to-transparent rounded-full blur-[140px]" />
        
        {/* Top-Left Cyan Glow */}
        <div className="absolute top-10 -left-32 w-[550px] h-[550px] bg-gradient-to-br from-[#06B6D4]/20 via-[#3B82F6]/15 to-transparent rounded-full blur-[130px]" />
        
        {/* Center / Hero Under-Phone Blue Glow */}
        <div className="absolute top-[35%] right-[10%] w-[500px] h-[500px] bg-[#0284C7]/20 rounded-full blur-[150px]" />
        
        {/* Bottom Integration Cyan / Purple Ambient Glow */}
        <div className="absolute bottom-[20%] right-[-5%] w-[600px] h-[600px] bg-gradient-to-tl from-[#00E5FF]/20 via-[#8B5CF6]/15 to-transparent rounded-full blur-[140px]" />

        {/* Subtle Isometric Grid & Tech Lines */}
        <svg className="absolute inset-0 w-full h-full opacity-[0.06]" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <pattern id="grid-pattern" width="48" height="48" patternUnits="userSpaceOnUse">
              <path d="M 48 0 L 0 0 0 48" fill="none" stroke="#FFFFFF" strokeWidth="0.8" />
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill="url(#grid-pattern)" />
        </svg>
      </div>

      {/* ================= 1. HEADER / NAVIGATION BAR ================= */}
      <header className="relative z-30 max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-6 pb-4">
        <div className="flex items-center justify-between">
          
          {/* Logo on Left: "BOTIK" + Mascot on Right */}
          <div className="cursor-pointer" onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}>
            <BrandLogo size="md" variant="dark" />
          </div>

          {/* Center Nav Links */}
          <nav className="hidden lg:flex items-center gap-7 text-[13px] font-semibold tracking-wider uppercase text-slate-300">
            <button 
              onClick={() => setActiveModalInfo('features')}
              className="hover:text-white transition-colors cursor-pointer"
            >
              Возможности
            </button>
            <button 
              onClick={() => setActiveModalInfo('how_it_works')}
              className="hover:text-white transition-colors cursor-pointer"
            >
              Как это работает
            </button>
            <button 
              onClick={() => setActiveModalInfo('pricing')}
              className="hover:text-white transition-colors cursor-pointer"
            >
              Тарифы
            </button>
            <button 
              id="header-partnership-btn"
              onClick={() => setShowPartnershipModal(true)}
              className="hover:text-white transition-colors cursor-pointer"
            >
              Партнерство
            </button>
          </nav>

          {/* Right CTA Action Buttons: Login & Register (Always visible on mobile & desktop) */}
          <div className="flex items-center gap-2 sm:gap-3">
            <button
              id="header-login-btn"
              onClick={() => openAuth('login')}
              className="inline-flex items-center justify-center px-3 sm:px-4 py-1.5 sm:py-2 rounded-full text-xs font-semibold text-slate-200 hover:text-white bg-white/5 hover:bg-white/10 border border-white/10 active:scale-95 transition-all cursor-pointer whitespace-nowrap"
            >
              Войти
            </button>
            <button
              id="header-register-btn"
              onClick={() => openAuth('register')}
              className="inline-flex items-center justify-center px-3.5 sm:px-6 py-1.5 sm:py-2.5 rounded-full text-xs sm:text-sm font-bold tracking-wide uppercase text-white bg-gradient-to-r from-[#A855F7] via-[#EC4899] to-[#06B6D4] hover:opacity-95 shadow-[0_0_20px_rgba(236,72,153,0.4)] sm:shadow-[0_0_25px_rgba(236,72,153,0.5)] hover:shadow-[0_0_35px_rgba(236,72,153,0.7)] active:scale-95 transition-all cursor-pointer whitespace-nowrap"
            >
              <span className="hidden min-[380px]:inline">Начать работу</span>
              <span className="min-[380px]:hidden">Регистрация</span>
            </button>
          </div>

        </div>
      </header>

      {/* ================= 2. HERO SECTION ================= */}
      <section className="relative z-10 max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-8 sm:pt-14 pb-16 lg:pb-24">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 lg:gap-8 items-center">
          
          {/* LEFT COLUMN: HERO HEADLINE & ACTIONS (5 cols) */}
          <div className="lg:col-span-6 text-left">
            
            {/* Luminous 3D Metallic Gradient Heading */}
            <h1 className="text-4xl sm:text-6xl lg:text-[62px] font-black uppercase tracking-tight leading-[1.05] text-transparent bg-clip-text bg-gradient-to-br from-white via-[#F0FDF4] to-[#38BDF8] drop-shadow-[0_0_35px_rgba(56,189,248,0.35)]">
              Революция<br />
              В вашей<br />
              Автоматизации<br />
              <span className="text-transparent bg-clip-text bg-gradient-to-r from-[#38BDF8] via-[#818CF8] to-[#F472B6]">
                С BOTIK
              </span>
            </h1>

            {/* Subheading */}
            <p className="mt-6 text-base sm:text-lg text-slate-300 font-normal leading-relaxed max-w-xl">
              Запусти своего настоящего торгового бота за 5 минут. Торгуй,
              создавай свои настройки и управляйте множеством запущенных ботов одновременно.
            </p>

            {/* Action Buttons */}
            <div className="mt-8 flex flex-wrap items-center gap-4">
              {/* Primary Glow Magenta Pill */}
              <button
                onClick={() => openAuth('register')}
                className="px-7 py-3.5 rounded-full font-bold text-sm tracking-wide text-white bg-gradient-to-r from-[#A855F7] via-[#EC4899] to-[#06B6D4] shadow-[0_0_30px_rgba(236,72,153,0.55)] hover:shadow-[0_0_40px_rgba(236,72,153,0.75)] hover:scale-[1.02] active:scale-95 transition-all cursor-pointer"
              >
                Начать бесплатно
              </button>

              {/* Secondary Dark Outline Glass Pill */}
              <button
                onClick={() => setActiveModalInfo('how_it_works')}
                className="px-7 py-3.5 rounded-full font-semibold text-sm tracking-wide text-white bg-[#0A1128]/80 hover:bg-[#111C3D] border border-[#38BDF8]/40 hover:border-[#38BDF8] shadow-[0_0_20px_rgba(56,189,248,0.2)] hover:shadow-[0_0_25px_rgba(56,189,248,0.35)] transition-all cursor-pointer"
              >
                Узнать больше
              </button>
            </div>

            {/* Bottom-left Futuristic 3D Wireframe Graphics */}
            <div className="mt-14 relative hidden sm:block">
              <div className="flex items-center gap-3 text-xs text-slate-400">
                <span className="inline-block w-2 h-2 rounded-full bg-[#00F0FF] animate-ping" />
                <span className="font-mono text-[#00F0FF]">LIVE СИНХРОНИЗАЦИЯ С МОСБИРЖЕЙ И БКС API</span>
              </div>
              
              {/* Isometric 3D Neon Cubes & Matrix Line Artwork */}
              <div className="mt-3 relative w-72 h-20 opacity-80 pointer-events-none">
                <svg className="w-full h-full" viewBox="0 0 300 80" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <path d="M 10 50 L 60 20 L 110 50 L 60 80 Z" stroke="#38BDF8" strokeWidth="1.5" fill="rgba(56,189,248,0.08)" />
                  <path d="M 60 20 L 60 80" stroke="#38BDF8" strokeWidth="1.5" />
                  <path d="M 80 40 L 130 10 L 180 40 L 130 70 Z" stroke="#EC4899" strokeWidth="1.5" fill="rgba(236,72,153,0.08)" />
                  <path d="M 130 10 L 130 70" stroke="#EC4899" strokeWidth="1.5" />
                  <path d="M 110 50 H 260 L 290 20" stroke="#818CF8" strokeWidth="1.2" strokeDasharray="3 3" />
                  <circle cx="260" cy="50" r="3" fill="#00F0FF" />
                  <circle cx="290" cy="20" r="3" fill="#EC4899" />
                </svg>
              </div>
            </div>

          </div>

          {/* RIGHT COLUMN: 3D PHONE MOCKUP & HOLOGRAPHIC CARDS (6 cols) */}
          <div className="lg:col-span-6 relative flex items-center justify-center">
            
            {/* Ambient Back Glow for Phone */}
            <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[420px] h-[550px] bg-gradient-to-tr from-[#00F0FF]/25 via-[#A855F7]/30 to-[#EC4899]/30 rounded-full blur-[100px] pointer-events-none" />

            {/* FLOATING HOLOGRAPHIC CARDS AROUND PHONE */}
            
            {/* Card 1: Top-Left Analytics Widget */}
            <div className="absolute -top-4 -left-4 sm:top-2 sm:-left-8 z-20 p-3 sm:p-3.5 rounded-2xl bg-[#080E21]/80 backdrop-blur-xl border border-[#00F0FF]/30 shadow-[0_10px_30px_rgba(0,0,0,0.6)] hidden sm:block">
              <div className="flex items-center gap-2 mb-2">
                <span className="w-2 h-2 rounded-full bg-[#00F0FF]" />
                <span className="w-2 h-2 rounded-full bg-[#EC4899]" />
                <span className="text-[10px] font-mono text-slate-300">SYSTEM METRICS</span>
              </div>
              <div className="w-28 space-y-1.5">
                <div className="h-1.5 w-full bg-slate-800 rounded-full overflow-hidden">
                  <div className="h-full w-[78%] bg-gradient-to-r from-[#00F0FF] to-[#3B82F6]" />
                </div>
                <div className="h-1.5 w-full bg-slate-800 rounded-full overflow-hidden">
                  <div className="h-full w-[92%] bg-gradient-to-r from-[#A855F7] to-[#EC4899]" />
                </div>
              </div>
            </div>

            {/* Card 2: Top-Right Ascending Bar Chart */}
            <div className="absolute top-4 -right-2 sm:top-8 sm:-right-6 z-20 p-3.5 rounded-2xl bg-[#080E21]/85 backdrop-blur-xl border border-[#EC4899]/30 shadow-[0_10px_30px_rgba(0,0,0,0.6)] hidden sm:block">
              <div className="flex items-center justify-between gap-3 mb-2">
                <span className="text-[10px] font-bold text-white">Доходность</span>
                <span className="text-[10px] font-mono text-[#00F0FF] font-bold">+34.8%</span>
              </div>
              <div className="flex items-end gap-1.5 h-10 w-24 px-1">
                <div className="w-3 bg-[#38BDF8]/40 h-3 rounded-t-sm" />
                <div className="w-3 bg-[#38BDF8]/60 h-5 rounded-t-sm" />
                <div className="w-3 bg-[#818CF8] h-7 rounded-t-sm" />
                <div className="w-3 bg-[#C084FC] h-8 rounded-t-sm" />
                <div className="w-3 bg-gradient-to-t from-[#EC4899] to-[#00F0FF] h-10 rounded-t-sm shadow-[0_0_8px_rgba(236,72,153,0.6)]" />
              </div>
            </div>

            {/* Card 3: Bottom-Left Neon Gauges */}
            <div className="absolute bottom-6 -left-6 sm:bottom-12 sm:-left-12 z-20 p-3 sm:p-4 rounded-2xl bg-[#080E21]/85 backdrop-blur-xl border border-[#38BDF8]/30 shadow-2xl hidden sm:block">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-full border-2 border-[#00F0FF] border-t-transparent flex items-center justify-center text-[10px] font-mono font-bold text-[#00F0FF]">
                  89%
                </div>
                <div className="w-9 h-9 rounded-full border-2 border-[#EC4899] border-b-transparent flex items-center justify-center text-[10px] font-mono font-bold text-[#EC4899]">
                  100%
                </div>
              </div>
            </div>

            {/* Card 4: Bottom-Right Illustrated Trader / Business Desk */}
            <div className="absolute -bottom-6 -right-4 sm:-bottom-2 sm:-right-8 z-20 p-3 rounded-2xl bg-[#091126]/90 backdrop-blur-xl border border-white/15 shadow-2xl hidden sm:flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#06B6D4] to-[#8B5CF6] p-0.5 flex items-center justify-center">
                <div className="w-full h-full bg-[#070D1E] rounded-[10px] flex items-center justify-center">
                  <Laptop className="w-5 h-5 text-[#00F0FF]" />
                </div>
              </div>
              <div className="text-left">
                <div className="text-xs font-bold text-white">Sarah AI Workspace</div>
                <div className="text-[10px] text-slate-400">Авто-трейдинг активен</div>
              </div>
            </div>

            {/* 3D SLANTED SMARTPHONE CONTAINER */}
            <div className="relative z-10 w-[300px] sm:w-[340px] rounded-[44px] p-3.5 bg-gradient-to-b from-[#1E293B] via-[#0F172A] to-[#020617] border-2 border-white/20 shadow-[0_25px_80px_rgba(0,0,0,0.9),0_0_50px_rgba(6,182,212,0.3)] transform lg:rotate-[-2deg] hover:rotate-0 transition-transform duration-500">
              
              {/* Dynamic Island Pill & Speaker */}
              <div className="absolute top-6 left-1/2 -translate-x-1/2 w-24 h-5 bg-black rounded-full z-30 flex items-center justify-center">
                <div className="w-2.5 h-2.5 rounded-full bg-[#0F172A] ml-8" />
              </div>

              {/* PHONE SCREEN CANVAS */}
              <div className="relative rounded-[34px] bg-[#070D1E] overflow-hidden text-left p-4 pt-7 border border-white/10 shadow-inner">
                
                {/* Status Bar */}
                <div className="flex items-center justify-between text-[11px] text-slate-400 font-medium px-2 mb-3">
                  <span>9:41</span>
                  <div className="flex items-center gap-1.5">
                    <span className="text-[10px]">5G</span>
                    <div className="w-4 h-2 border border-slate-400 rounded-sm p-0.5">
                      <div className="w-full h-full bg-slate-300 rounded-[1px]" />
                    </div>
                  </div>
                </div>

                {/* In-App Header: Logo & User Greeting */}
                <div className="flex items-center justify-between px-1 mb-4">
                  <div>
                    <div className="text-[11px] font-mono tracking-widest text-[#00F0FF] uppercase font-bold">BOTIK</div>
                    <div className="text-base font-black text-white">Привет, Сара!</div>
                  </div>
                  <button className="w-8 h-8 rounded-full bg-white/5 border border-white/10 flex items-center justify-center text-slate-300 hover:text-white">
                    <Bell className="w-4 h-4" />
                  </button>
                </div>

                {/* Active Tasks Card */}
                <div className="p-3 rounded-2xl bg-white/[0.04] border border-white/10 mb-3">
                  <div className="flex items-center justify-between text-[11px] text-slate-300 mb-2">
                    <span className="font-bold text-white">Активные задачи</span>
                    <span className="text-[10px] text-[#00F0FF] flex items-center gap-1">
                      <span className="w-1.5 h-1.5 rounded-full bg-[#00F0FF] animate-pulse" />
                      Авто-режим
                    </span>
                  </div>
                  <div className="space-y-1.5 text-[11px]">
                    <div className="flex items-center gap-2 p-1.5 rounded-lg bg-white/5">
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      <span className="text-slate-200 truncate">Сетка SBER: Шаг 0.5% (E: 250k)</span>
                    </div>
                    <div className="flex items-center gap-2 p-1.5 rounded-lg bg-white/5">
                      <div className="w-3.5 h-3.5 rounded-full border border-slate-500 shrink-0" />
                      <span className="text-slate-400 truncate">Ребалансировка GAZP & LKOH</span>
                    </div>
                  </div>
                </div>

                {/* Chatbot Card with Avatar & Messages */}
                <div className="p-3 rounded-2xl bg-gradient-to-br from-[#0F172A] to-[#090E1F] border border-[#A855F7]/30 mb-3">
                  <div className="flex items-center gap-2 mb-2">
                    <div className="w-7 h-7 rounded-lg bg-gradient-to-tr from-[#00F0FF] to-[#EC4899] p-0.5">
                      <div className="w-full h-full bg-[#070D1E] rounded-[6px] flex items-center justify-center">
                        <Bot className="w-4 h-4 text-[#00F0FF]" />
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-bold text-white">AI-Помощник BOTIK</div>
                      <div className="text-[9px] text-slate-400">Только что</div>
                    </div>
                  </div>
                  
                  {/* Speech Bubbles */}
                  <div className="space-y-1.5 text-[10px]">
                    <div className="p-2 rounded-xl rounded-tl-sm bg-white/10 text-slate-200 leading-tight">
                      Привет! Я рассчитал оптимальные параметры для сегодняшней сессии на МосБирже.
                    </div>
                    <div className="p-2 rounded-xl rounded-tr-sm bg-gradient-to-r from-[#0284C7] to-[#06B6D4] text-white font-medium ml-auto max-w-[85%] leading-tight">
                      Отлично! Запускай автоматический тейк-профит 1.2% 🚀
                    </div>
                  </div>
                </div>

                {/* Project Progress Gauge & Analytics Bar Chart */}
                <div className="grid grid-cols-2 gap-2 mb-3">
                  {/* Gauge Card */}
                  <div className="p-2.5 rounded-2xl bg-white/[0.04] border border-white/10 text-center">
                    <div className="text-[9px] text-slate-400 mb-1">Прогресс цели</div>
                    <div className="relative w-14 h-14 mx-auto my-1 flex items-center justify-center">
                      <svg className="w-full h-full -rotate-90" viewBox="0 0 36 36">
                        <path
                          className="text-slate-800"
                          strokeWidth="3.5"
                          stroke="currentColor"
                          fill="none"
                          d="M18 2.0845 a 15.9155 15.9155 0 0 1 0 31.831 a 15.9155 15.9155 0 0 1 0 -31.831"
                        />
                        <path
                          className="text-[#00F0FF]"
                          strokeDasharray="50, 100"
                          strokeWidth="3.5"
                          strokeLinecap="round"
                          stroke="url(#screen-gauge-grad)"
                          fill="none"
                          d="M18 2.0845 a 15.9155 15.9155 0 0 1 0 31.831 a 15.9155 15.9155 0 0 1 0 -31.831"
                        />
                        <defs>
                          <linearGradient id="screen-gauge-grad" x1="0%" y1="0%" x2="100%" y2="100%">
                            <stop offset="0%" stopColor="#00F0FF" />
                            <stop offset="100%" stopColor="#EC4899" />
                          </linearGradient>
                        </defs>
                      </svg>
                      <span className="absolute text-xs font-black text-white">50%</span>
                    </div>
                  </div>

                  {/* Analytics Bars */}
                  <div className="p-2.5 rounded-2xl bg-white/[0.04] border border-white/10 flex flex-col justify-between">
                    <div className="text-[9px] text-slate-400">Аналитика</div>
                    <div className="flex items-end justify-between h-10 px-1">
                      <div className="w-2 bg-slate-700 h-4 rounded-t-sm" />
                      <div className="w-2 bg-[#38BDF8] h-6 rounded-t-sm" />
                      <div className="w-2 bg-[#818CF8] h-8 rounded-t-sm" />
                      <div className="w-2 bg-[#EC4899] h-10 rounded-t-sm" />
                    </div>
                  </div>
                </div>

                {/* In-App Bottom Navigation Dock */}
                <div className="pt-2 border-t border-white/10 flex items-center justify-around text-slate-400">
                  <div className="p-1 text-[#00F0FF]"><LayoutDashboard className="w-4 h-4" /></div>
                  <div className="p-1"><Workflow className="w-4 h-4" /></div>
                  <div className="p-1"><Bell className="w-4 h-4" /></div>
                  <div className="p-1"><Settings className="w-4 h-4" /></div>
                </div>

              </div>
            </div>

          </div>

        </div>
      </section>

      {/* ================= 3. THREE KEY FEATURE CARDS SECTION ================= */}
      <section className="relative z-10 max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-16">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6 sm:gap-8">
          
          {/* CARD 1: AI ASSISTANT */}
          <div className="group relative p-7 sm:p-8 rounded-3xl bg-gradient-to-b from-[#0B132B]/90 via-[#070D1E]/90 to-[#030712] border border-white/10 hover:border-[#00F0FF]/50 shadow-[0_15px_40px_rgba(0,0,0,0.6)] hover:shadow-[0_20px_50px_rgba(0,240,255,0.15)] transition-all duration-300 text-left">
            {/* Top Icon */}
            <div className="w-14 h-14 rounded-2xl bg-[#091126] border border-white/15 flex items-center justify-center mb-6 group-hover:scale-110 transition-transform duration-300">
              <BotikRobotMascot className="w-9 h-9" />
            </div>

            {/* Title */}
            <h3 className="text-xl font-black uppercase tracking-wide text-white mb-1">
              Торговый бот
            </h3>

            {/* Subtitle */}
            <div className="text-xs font-semibold text-[#00F0FF] mb-3">
              Бот для Moex
            </div>

            {/* Description */}
            <p className="text-sm text-slate-400 leading-relaxed font-normal">
              Простой и доступный бот для торговли на Московской бирже, настройка стратегий и выполнения торговых операций 24/7.
            </p>
          </div>

          {/* CARD 2: SMART WORKFLOWS */}
          <div className="group relative p-7 sm:p-8 rounded-3xl bg-gradient-to-b from-[#0B132B]/90 via-[#070D1E]/90 to-[#030712] border border-white/10 hover:border-[#A855F7]/50 shadow-[0_15px_40px_rgba(0,0,0,0.6)] hover:shadow-[0_20px_50px_rgba(168,85,247,0.15)] transition-all duration-300 text-left">
            {/* Top Icon: Node Workflow */}
            <div className="w-14 h-14 rounded-2xl bg-[#091126] border border-white/15 flex items-center justify-center mb-6 group-hover:scale-110 transition-transform duration-300">
              <svg className="w-8 h-8" viewBox="0 0 40 40" fill="none" xmlns="http://www.w3.org/2000/svg">
                <rect x="4" y="6" width="10" height="10" rx="3" fill="#00E5FF" />
                <rect x="26" y="6" width="10" height="10" rx="3" fill="#EC4899" />
                <rect x="15" y="24" width="10" height="10" rx="3" fill="#FBBF24" />
                <path d="M 14 11 H 26" stroke="#38BDF8" strokeWidth="2" />
                <path d="M 31 16 V 29 H 25" stroke="#EC4899" strokeWidth="2" />
                <path d="M 9 16 V 29 H 15" stroke="#00E5FF" strokeWidth="2" />
              </svg>
            </div>

            {/* Title */}
            <h3 className="text-xl font-black uppercase tracking-wide text-white mb-1">
              Умные настройки
            </h3>

            {/* Subtitle */}
            <div className="text-xs font-semibold text-[#EC4899] mb-3">
              Автоматизация и интеграции
            </div>

            {/* Description */}
            <p className="text-sm text-slate-400 leading-relaxed font-normal">
              Гибкая настройка триггеров, цепочек действий и автоматических правил усреднения без написания программного кода.
            </p>
          </div>

          {/* CARD 3: PROJECT TRACKING */}
          <div className="group relative p-7 sm:p-8 rounded-3xl bg-gradient-to-b from-[#0B132B]/90 via-[#070D1E]/90 to-[#030712] border border-white/10 hover:border-[#EC4899]/50 shadow-[0_15px_40px_rgba(0,0,0,0.6)] hover:shadow-[0_20px_50px_rgba(236,72,153,0.15)] transition-all duration-300 text-left">
            {/* Top Icon: Ascending Trend Bars */}
            <div className="w-14 h-14 rounded-2xl bg-[#091126] border border-white/15 flex items-center justify-center mb-6 group-hover:scale-110 transition-transform duration-300">
              <svg className="w-8 h-8" viewBox="0 0 40 40" fill="none" xmlns="http://www.w3.org/2000/svg">
                <rect x="6" y="22" width="6" height="14" rx="2" fill="#00E5FF" />
                <rect x="17" y="14" width="6" height="22" rx="2" fill="#818CF8" />
                <rect x="28" y="6" width="6" height="30" rx="2" fill="#EC4899" />
                <path d="M 6 18 L 18 10 L 32 4" stroke="#F43F5E" strokeWidth="2.5" strokeLinecap="round" />
                <path d="M 26 4 H 32 V 10" stroke="#F43F5E" strokeWidth="2.5" strokeLinecap="round" />
              </svg>
            </div>

            {/* Title */}
            <h3 className="text-xl font-black uppercase tracking-wide text-white mb-1">
              Контроль процесса
            </h3>

            {/* Subtitle */}
            <div className="text-xs font-semibold text-[#FBBF24] mb-3">
              Этапы и аналитика
            </div>

            {/* Description */}
            <p className="text-sm text-slate-400 leading-relaxed font-normal">
              Мониторинг прогресса в реальном времени, детализированная статистика сделок, учет доходности и моментальные отчеты.
            </p>
          </div>

        </div>
      </section>

      {/* ================= 4. INTEGRATION SECTION ("ИНТЕГРАЦИЯ С ВАШИМИ СЕРВИСАМИ") ================= */}
      <section className="relative z-10 max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-16 lg:py-24">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 items-center">
          
          {/* LEFT: TITLE & DESCRIPTION */}
          <div className="lg:col-span-6 text-left">
            <h2 className="text-3xl sm:text-5xl font-black uppercase tracking-tight text-white leading-tight">
              Интеграция с<br />
              Вашими брокерами
            </h2>
            <p className="mt-5 text-base text-slate-300 max-w-md font-normal leading-relaxed">
              Объедините все ваши любимые рабочие инструменты и API брокеров в единую экосистему BOTIK. Высокая скорость, точность и надежность.
            </p>
            <div className="mt-8">
              <button
                onClick={() => setActiveModalInfo('docs')}
                className="inline-flex items-center gap-2 px-7 py-3 rounded-full font-bold text-sm tracking-wide text-white bg-gradient-to-r from-[#A855F7] to-[#EC4899] shadow-[0_0_25px_rgba(236,72,153,0.4)] hover:shadow-[0_0_35px_rgba(236,72,153,0.6)] hover:scale-105 active:scale-95 transition-all cursor-pointer"
              >
                <span>Узнать больше</span>
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* RIGHT: CONNECTED NETWORK LATTICE GRAPH */}
          <div className="lg:col-span-6 relative flex items-center justify-center">
            
            {/* Ambient graph glow */}
            <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-80 h-80 bg-gradient-to-tr from-[#00E5FF]/20 via-[#EC4899]/25 to-[#8B5CF6]/20 rounded-full blur-[90px] pointer-events-none" />

            {/* Interactive Geometric Connected Graph */}
            <div className="relative w-full max-w-[420px] aspect-square flex items-center justify-center">
              
              {/* SVG Connecting Traces */}
              <svg className="absolute inset-0 w-full h-full" viewBox="0 0 400 400" fill="none" xmlns="http://www.w3.org/2000/svg">
                {/* Center Hub to Outer Nodes */}
                <line x1="200" y1="200" x2="110" y2="100" stroke="#00F0FF" strokeWidth="1.8" strokeDasharray="4 4" />
                <line x1="200" y1="200" x2="290" y2="100" stroke="#EC4899" strokeWidth="1.8" strokeDasharray="4 4" />
                <line x1="200" y1="200" x2="330" y2="200" stroke="#FBBF24" strokeWidth="1.8" strokeDasharray="4 4" />
                <line x1="200" y1="200" x2="290" y2="300" stroke="#FB923C" strokeWidth="1.8" strokeDasharray="4 4" />
                <line x1="200" y1="200" x2="110" y2="300" stroke="#38BDF8" strokeWidth="1.8" strokeDasharray="4 4" />
                <line x1="200" y1="200" x2="70" y2="200" stroke="#34D399" strokeWidth="1.8" strokeDasharray="4 4" />

                {/* Outer Ring Ring */}
                <circle cx="200" cy="200" r="140" stroke="#FFFFFF" strokeOpacity="0.1" strokeWidth="1.2" />
              </svg>

              {/* CENTER HUB: BOTIK / Trello Main Card */}
              <div className="relative z-20 w-20 h-20 rounded-3xl bg-gradient-to-br from-[#0284C7] to-[#00F0FF] p-1 shadow-[0_0_35px_rgba(0,240,255,0.6)]">
                <div className="w-full h-full bg-[#070D1E] rounded-[20px] flex items-center justify-center">
                  <LayoutDashboard className="w-9 h-9 text-[#00F0FF]" />
                </div>
              </div>

              {/* NODE 1: SLACK (Top-Left) */}
              <div className="absolute top-[10%] left-[15%] z-20 w-14 h-14 rounded-2xl bg-[#091126] border border-[#00F0FF]/40 shadow-[0_0_20px_rgba(0,240,255,0.3)] flex items-center justify-center hover:scale-110 transition-transform">
                <MessageSquare className="w-7 h-7 text-[#00F0FF]" />
              </div>

              {/* NODE 2: GOOGLE CALENDAR 31 (Top-Right) */}
              <div className="absolute top-[10%] right-[15%] z-20 w-14 h-14 rounded-2xl bg-[#091126] border border-[#EC4899]/40 shadow-[0_0_20px_rgba(236,72,153,0.3)] flex items-center justify-center hover:scale-110 transition-transform">
                <div className="text-center">
                  <div className="text-[9px] font-bold text-[#EC4899] leading-none">DAY</div>
                  <div className="text-base font-black text-white leading-none">31</div>
                </div>
              </div>

              {/* NODE 3: ZAPIER / STAR (Right) */}
              <div className="absolute top-[42%] right-[5%] z-20 w-14 h-14 rounded-2xl bg-[#091126] border border-[#FB923C]/40 shadow-[0_0_20px_rgba(251,146,60,0.3)] flex items-center justify-center hover:scale-110 transition-transform">
                <Zap className="w-7 h-7 text-[#FB923C]" />
              </div>

              {/* NODE 4: TRELLO / KANBAN (Bottom-Right) */}
              <div className="absolute bottom-[10%] right-[15%] z-20 w-14 h-14 rounded-2xl bg-[#091126] border border-[#FBBF24]/40 shadow-[0_0_20px_rgba(251,191,36,0.3)] flex items-center justify-center hover:scale-110 transition-transform">
                <Workflow className="w-7 h-7 text-[#FBBF24]" />
              </div>

              {/* NODE 5: WEBHOOK / CODE (Bottom-Left) */}
              <div className="absolute bottom-[10%] left-[15%] z-20 w-14 h-14 rounded-2xl bg-[#091126] border border-[#38BDF8]/40 shadow-[0_0_20px_rgba(56,189,248,0.3)] flex items-center justify-center hover:scale-110 transition-transform">
                <Code2 className="w-7 h-7 text-[#38BDF8]" />
              </div>

              {/* NODE 6: SECURITY / CHECKMARK (Left) */}
              <div className="absolute top-[42%] left-[5%] z-20 w-14 h-14 rounded-2xl bg-[#091126] border border-[#34D399]/40 shadow-[0_0_20px_rgba(52,211,153,0.3)] flex items-center justify-center hover:scale-110 transition-transform">
                <ShieldCheck className="w-7 h-7 text-[#34D399]" />
              </div>

            </div>

          </div>

        </div>
      </section>

      {/* ================= 6. FOOTER ================= */}
      <footer className="relative z-10 border-t border-white/10 mt-12 py-10 bg-[#020617]/80 backdrop-blur-md">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex flex-col md:flex-row items-center justify-between gap-6">
          
          {/* Left: Brand Logo & Tagline */}
          <div className="flex flex-col items-center md:items-start text-center md:text-left">
            <BrandLogo size="md" variant="dark" />
            <span className="text-xs text-slate-400 mt-2 text-center md:text-left">Платформа умной автоматизации и алготрейдинга</span>
          </div>

          {/* Center: Navigation Links */}
          <div className="flex flex-wrap items-center justify-center gap-6 text-xs font-medium text-slate-400">
            <button onClick={() => setActiveModalInfo('features')} className="hover:text-white transition-colors cursor-pointer">
              Возможности
            </button>
            <button onClick={() => setActiveModalInfo('how_it_works')} className="hover:text-white transition-colors cursor-pointer">
              Как это работает
            </button>
            <button onClick={() => setActiveModalInfo('pricing')} className="hover:text-white transition-colors cursor-pointer">
              Тарифы
            </button>
            <button 
              id="footer-partnership-btn"
              onClick={() => setShowPartnershipModal(true)} 
              className="hover:text-white transition-colors cursor-pointer"
            >
              Партнерство
            </button>
            <button onClick={() => openAuth('login')} className="hover:text-white transition-colors cursor-pointer">
              Войти
            </button>
          </div>

          {/* Right: Copyright & Legal */}
          <div className="text-xs text-slate-500 flex flex-wrap items-center justify-center gap-2.5">
            <span>© 2026 BOTIK Inc.</span>
            <span>•</span>
            <button
              onClick={() => setShowDonateModal(true)}
              className="inline-flex items-center gap-1.5 text-rose-400 hover:text-rose-300 font-medium transition-colors cursor-pointer group"
            >
              <Heart className="w-3.5 h-3.5 fill-rose-500/20 group-hover:scale-110 transition-transform text-rose-500" />
              <span>Поддержать</span>
            </button>
            <span>•</span>
            <button 
              onClick={() => {
                setLegalInitialTab('risk');
                setShowLegalModal(true);
              }} 
              className="text-[#00F0FF] hover:underline cursor-pointer"
            >
              Правовая информация
            </button>
          </div>

        </div>
      </footer>

      {/* ================= 7. AUTHENTICATION MODAL (Login / Register / Reset) ================= */}
      {isAuthModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/85 backdrop-blur-md animate-in fade-in duration-200">
          <div className="relative w-full max-w-md max-h-[92vh] flex flex-col rounded-3xl bg-gradient-to-b from-[#0D152D] to-[#070B18] border border-white/20 shadow-[0_25px_80px_rgba(0,0,0,0.9),0_0_40px_rgba(56,189,248,0.2)] text-left overflow-hidden">
            
            {/* Ambient Modal Glow */}
            <div className="absolute -top-20 -right-20 w-48 h-48 bg-[#EC4899]/30 rounded-full blur-[60px] pointer-events-none" />
            <div className="absolute -bottom-20 -left-20 w-48 h-48 bg-[#00F0FF]/30 rounded-full blur-[60px] pointer-events-none" />

            {/* Close Button */}
            <button
              type="button"
              aria-label="Закрыть окно входа"
              onClick={() => {
                setIsAuthModalOpen(false);
                onClearSessionNotice?.();
              }}
              className="absolute top-4 right-4 sm:top-5 sm:right-5 p-2 rounded-xl text-slate-400 hover:text-white bg-white/5 hover:bg-white/10 transition-colors cursor-pointer z-20"
            >
              <X className="w-5 h-5" />
            </button>

            {/* Scrollable Modal Body */}
            <div className="overflow-y-auto p-6 sm:p-8 overscroll-contain flex-1">
              {/* Header / Logo inside modal */}
              <div className="mb-6 text-center">
              <BrandLogo size="md" variant="dark" className="justify-center mb-3" />
              <h2 className="text-xl font-bold text-white">
                {authTab === 'login' && 'Вход в личный кабинет'}
                {authTab === 'two_factor' && 'Двухфакторная проверка (2FA)'}
                {authTab === 'register' && 'Регистрация в BOTIK'}
                {authTab === 'register_verify' && 'Подтверждение Email'}
                {authTab === 'forgot' && 'Восстановление доступа'}
                {authTab === 'verify' && 'Код подтверждения'}
                {authTab === 'reset' && 'Новый пароль'}
                {authTab === 'reset_success' && 'Успешно обновлено!'}
              </h2>
              <p className="text-xs text-slate-400 mt-1">
                {authTab === 'login' && 'Управляйте своими AI-роботами и стратегиями'}
                {authTab === 'two_factor' &&
                  (twoFactorChallenge?.method === 'totp'
                    ? 'Откройте приложение-аутентификатор и введите 6-значный код'
                    : twoFactorChallenge?.method === 'telegram'
                    ? `Мы отправили 6-значный код в Telegram (${twoFactorChallenge.maskedDestination || 'привязанный бот'})`
                    : `Мы отправили 6-значный код на ${twoFactorChallenge?.maskedDestination || email}`)}
                {authTab === 'register' && 'Создайте аккаунт и начните автоматизацию'}
                {authTab === 'register_verify' && `Мы отправили 6-значный код на ${email}`}
                {authTab === 'forgot' && 'Мы отправим код для сброса пароля'}
                {authTab === 'verify' && `Код отправлен на ${email}`}
                {authTab === 'reset' && 'Задайте новый надежный пароль'}
                {authTab === 'reset_success' && 'Теперь вы можете войти с новым паролем'}
              </p>
            </div>

            {/* Messages */}
            {sessionNotice && authTab === 'login' && !errorMessage && !successMessage && (
              <div
                role="status"
                className="mb-4 p-3 rounded-xl bg-amber-500/10 border border-amber-400/30 text-amber-200 text-xs flex items-start gap-2"
              >
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <span>{sessionNotice.message}</span>
              </div>
            )}
            {errorMessage && (
              <div className="mb-4 p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{errorMessage}</span>
              </div>
            )}
            {successMessage && (
              <div className="mb-4 p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{successMessage}</span>
              </div>
            )}

            {/* 1. LOGIN FORM (Trusted-Device PIN or Email + Password) */}
            {authTab === 'login' && loginMethod === 'pin' && trustedDeviceStatus.hasTrustedDevice && (
              <form onSubmit={handleDevicePinLogin} className="space-y-4">
                <div className="p-3.5 rounded-2xl bg-indigo-500/10 border border-indigo-400/25 flex items-center gap-3">
                  <div className="w-9 h-9 rounded-xl bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center shrink-0">
                    <KeyRound className="w-4 h-4 text-[#00F0FF]" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-white">
                      Быстрый вход по PIN
                    </div>
                    <div className="text-[11px] text-slate-300 truncate">
                      {trustedDeviceStatus.deviceName || 'Доверенное устройство'}
                    </div>
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label htmlFor="login-device-pin-input" className="text-xs font-semibold text-slate-300">
                      PIN-код устройства (4–6 цифр)
                    </label>
                    {typeof trustedDeviceStatus.remainingAttempts === 'number' &&
                      typeof trustedDeviceStatus.maxAttempts === 'number' && (
                        <span className="text-[11px] text-slate-400">
                          Попыток: {trustedDeviceStatus.remainingAttempts} из {trustedDeviceStatus.maxAttempts}
                        </span>
                      )}
                  </div>
                  <div className="relative">
                    <KeyRound className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                    <input
                      id="login-device-pin-input"
                      type="password"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      value={devicePin}
                      onChange={(e) => setDevicePin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      placeholder="••••••"
                      maxLength={6}
                      autoFocus
                      className="w-full pl-10 pr-4 py-3 rounded-xl bg-white/5 border border-white/15 text-white placeholder-slate-500 text-center font-mono tracking-[0.4em] text-lg font-bold focus:outline-none focus:border-[#00F0FF] transition-all"
                      required
                    />
                  </div>
                </div>

                <label className="flex items-center justify-between gap-2 pt-0.5 cursor-pointer select-none">
                  <span className="flex items-center gap-2 text-xs text-slate-300">
                    <input
                      type="checkbox"
                      checked={rememberMe}
                      onChange={(e) => setRememberMe(e.target.checked)}
                      className="w-3.5 h-3.5 rounded border-white/20 bg-white/5 accent-[#00F0FF] cursor-pointer"
                    />
                    <span>Запомнить меня</span>
                  </span>
                  <span className="text-[11px] text-slate-500">
                    {rememberMe ? 'Сессия на 7 дней' : 'До закрытия (8 ч)'}
                  </span>
                </label>

                <button
                  type="submit"
                  disabled={isPinLoading || isPasskeyLoading || devicePin.length < 4}
                  className="w-full py-3 rounded-xl font-bold text-xs uppercase tracking-wide text-white bg-gradient-to-r from-[#A855F7] via-[#EC4899] to-[#06B6D4] shadow-[0_0_20px_rgba(236,72,153,0.4)] hover:opacity-95 disabled:opacity-60 transition-all cursor-pointer mt-2"
                >
                  {isPinLoading ? 'Проверка PIN...' : 'Войти по PIN'}
                </button>

                <div className="flex flex-col gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setErrorMessage(null);
                      setLoginMethod('password');
                    }}
                    className="w-full py-2.5 px-4 rounded-xl font-semibold text-xs text-slate-200 hover:text-white bg-white/5 hover:bg-white/10 border border-white/10 transition-all cursor-pointer"
                  >
                    Войти по email и паролю
                  </button>

                  {isPasskeySupported && (
                    <button
                      type="button"
                      onClick={handlePasskeyLogin}
                      disabled={isPinLoading || isPasskeyLoading}
                      className="w-full py-2.5 px-4 rounded-xl font-semibold text-xs text-white bg-white/5 hover:bg-white/10 border border-white/15 hover:border-[#00F0FF]/50 disabled:opacity-60 transition-all cursor-pointer flex items-center justify-center gap-2"
                    >
                      {isPasskeyLoading ? (
                        <>
                          <RefreshCw className="w-4 h-4 text-[#00F0FF] animate-spin" />
                          <span>Подтвердите на устройстве...</span>
                        </>
                      ) : (
                        <>
                          <Fingerprint className="w-4 h-4 text-[#00F0FF]" />
                          <span>Войти по Passkey (Face ID / Touch ID)</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
              </form>
            )}

            {authTab === 'login' && (loginMethod === 'password' || !trustedDeviceStatus.hasTrustedDevice) && (
              <form onSubmit={handleLoginSubmit} className="space-y-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">Электронная почта</label>
                  <div className="relative">
                    <Mail className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                    <input
                      type="email"
                      autoComplete="username webauthn"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="trader@example.com"
                      className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-white/5 border border-white/10 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-[#00F0FF] transition-all"
                      required
                    />
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-xs font-semibold text-slate-300">Пароль</label>
                    <button
                      type="button"
                      onClick={() => setAuthTab('forgot')}
                      className="text-[11px] text-[#00F0FF] hover:underline"
                    >
                      Забыли пароль?
                    </button>
                  </div>
                  <div className="relative">
                    <Lock className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                    <input
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••••"
                      className="w-full pl-10 pr-10 py-2.5 rounded-xl bg-white/5 border border-white/10 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-[#00F0FF] transition-all"
                      required
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      aria-label={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
                      className="absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <label className="flex items-center justify-between gap-2 pt-0.5 cursor-pointer select-none">
                  <span className="flex items-center gap-2 text-xs text-slate-300">
                    <input
                      type="checkbox"
                      checked={rememberMe}
                      onChange={(e) => setRememberMe(e.target.checked)}
                      className="w-3.5 h-3.5 rounded border-white/20 bg-white/5 accent-[#00F0FF] cursor-pointer"
                    />
                    <span>Запомнить меня</span>
                  </span>
                  <span className="text-[11px] text-slate-500">
                    {rememberMe ? 'Сессия на 7 дней' : 'До закрытия (8 ч)'}
                  </span>
                </label>

                <button
                  type="submit"
                  disabled={isLoading || isPasskeyLoading}
                  className="w-full py-3 rounded-xl font-bold text-xs uppercase tracking-wide text-white bg-gradient-to-r from-[#A855F7] via-[#EC4899] to-[#06B6D4] shadow-[0_0_20px_rgba(236,72,153,0.4)] hover:opacity-95 disabled:opacity-60 transition-all cursor-pointer mt-2"
                >
                  {isLoading ? 'Авторизация...' : 'Войти в кабинет'}
                </button>

                {(trustedDeviceStatus.hasTrustedDevice || isPasskeySupported) && (
                  <>
                    <div className="relative flex items-center py-1">
                      <div className="flex-grow border-t border-white/10" />
                      <span className="shrink-0 mx-3 text-[11px] text-slate-500 uppercase tracking-wider">или</span>
                      <div className="flex-grow border-t border-white/10" />
                    </div>

                    <div className="space-y-2">
                      {trustedDeviceStatus.hasTrustedDevice && (
                        <button
                          type="button"
                          onClick={() => {
                            setErrorMessage(null);
                            setDevicePin('');
                            setLoginMethod('pin');
                          }}
                          disabled={isLoading || isPasskeyLoading}
                          className="w-full py-2.5 px-4 rounded-xl font-semibold text-xs text-white bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-400/35 disabled:opacity-60 transition-all cursor-pointer flex items-center justify-center gap-2"
                        >
                          <KeyRound className="w-4 h-4 text-[#00F0FF]" />
                          <span>Войти по PIN этого устройства</span>
                        </button>
                      )}

                      {isPasskeySupported && (
                        <button
                          type="button"
                          onClick={handlePasskeyLogin}
                          disabled={isLoading || isPasskeyLoading}
                          className="w-full py-2.5 px-4 rounded-xl font-semibold text-xs text-white bg-white/5 hover:bg-white/10 border border-white/15 hover:border-[#00F0FF]/50 disabled:opacity-60 transition-all cursor-pointer flex items-center justify-center gap-2"
                        >
                          {isPasskeyLoading ? (
                            <>
                              <RefreshCw className="w-4 h-4 text-[#00F0FF] animate-spin" />
                              <span>Подтвердите на устройстве...</span>
                            </>
                          ) : (
                            <>
                              <Fingerprint className="w-4 h-4 text-[#00F0FF]" />
                              <span>Войти по Passkey (Face ID / Touch ID)</span>
                            </>
                          )}
                        </button>
                      )}
                    </div>
                  </>
                )}

                <div className="pt-2 text-center text-xs text-slate-400">
                  Нет аккаунта?{' '}
                  <button
                    type="button"
                    onClick={() => setAuthTab('register')}
                    className="font-bold text-[#00F0FF] hover:underline"
                  >
                    Зарегистрироваться
                  </button>
                </div>
              </form>
            )}

            {/* 1b. TWO-FACTOR VERIFICATION STEP */}
            {authTab === 'two_factor' && twoFactorChallenge && (
              <form onSubmit={handleTwoFactorVerifySubmit} className="space-y-4">
                <div className="p-3.5 rounded-2xl bg-cyan-500/10 border border-cyan-400/25 flex items-center gap-3">
                  <div className="w-9 h-9 rounded-xl bg-cyan-500/20 border border-cyan-400/30 flex items-center justify-center shrink-0">
                    {twoFactorChallenge.method === 'totp' ? (
                      <Smartphone className="w-4 h-4 text-[#00F0FF]" />
                    ) : twoFactorChallenge.method === 'telegram' ? (
                      <Send className="w-4 h-4 text-[#00F0FF]" />
                    ) : (
                      <Mail className="w-4 h-4 text-[#00F0FF]" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-white">
                      {twoFactorChallenge.method === 'totp'
                        ? 'Приложение-аутентификатор (TOTP)'
                        : twoFactorChallenge.method === 'telegram'
                        ? 'Код подтверждения в Telegram'
                        : 'Код подтверждения на Email'}
                    </div>
                    <div className="text-[11px] text-slate-300 truncate">
                      {twoFactorChallenge.method === 'totp'
                        ? 'Код обновляется каждые 30 секунд'
                        : twoFactorChallenge.maskedDestination || 'Код действителен 5 минут'}
                    </div>
                  </div>
                </div>

                {twoFactorChallenge.simulated && twoFactorChallenge.method !== 'totp' && (
                  <div className="p-2.5 rounded-xl bg-amber-500/10 border border-amber-400/30 text-amber-200 text-[11px]">
                    Почтовый шлюз работает в локальном режиме — проверьте консоль сервера для получения OTP-кода.
                  </div>
                )}

                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label htmlFor="login-2fa-code-input" className="text-xs font-semibold text-slate-300">
                      {twoFactorUseRecovery ? 'Одноразовый резервный код' : '6-значный код подтверждения'}
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        setTwoFactorUseRecovery((prev) => !prev);
                        setTwoFactorCode('');
                        setErrorMessage(null);
                      }}
                      className="text-[11px] text-[#00F0FF] hover:underline cursor-pointer"
                    >
                      {twoFactorUseRecovery ? 'Ввести 6-значный код' : 'Использовать резервный код'}
                    </button>
                  </div>
                  <div className="relative">
                    {twoFactorUseRecovery ? (
                      <KeyRound className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                    ) : (
                      <ShieldCheck className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                    )}
                    <input
                      id="login-2fa-code-input"
                      type="text"
                      inputMode={twoFactorUseRecovery ? 'text' : 'numeric'}
                      autoComplete="one-time-code"
                      autoFocus
                      value={twoFactorCode}
                      onChange={(e) => {
                        if (twoFactorUseRecovery) {
                          setTwoFactorCode(e.target.value.toUpperCase().slice(0, 14));
                        } else {
                          setTwoFactorCode(e.target.value.replace(/\D/g, '').slice(0, 6));
                        }
                      }}
                      placeholder={twoFactorUseRecovery ? 'ABCD-EFGH' : '000000'}
                      className={`w-full pl-10 pr-4 py-3 rounded-xl bg-white/5 border border-white/15 text-white placeholder-slate-500 text-center font-mono font-bold focus:outline-none focus:border-[#00F0FF] transition-all ${
                        twoFactorUseRecovery ? 'tracking-[0.2em] text-base uppercase' : 'tracking-[0.35em] text-lg'
                      }`}
                      required
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={
                    isTwoFactorLoading ||
                    (twoFactorUseRecovery ? twoFactorCode.trim().length < 6 : twoFactorCode.length !== 6)
                  }
                  className="w-full py-3 rounded-xl font-bold text-xs uppercase tracking-wide text-white bg-gradient-to-r from-[#A855F7] via-[#EC4899] to-[#06B6D4] shadow-[0_0_20px_rgba(236,72,153,0.4)] hover:opacity-95 disabled:opacity-60 transition-all cursor-pointer flex items-center justify-center gap-2"
                >
                  {isTwoFactorLoading ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      <span>Проверка кода...</span>
                    </>
                  ) : (
                    <>
                      <ShieldCheck className="w-4 h-4" />
                      <span>Подтвердить и войти</span>
                    </>
                  )}
                </button>

                <div className="flex flex-col gap-2 pt-1">
                  {twoFactorChallenge.method !== 'totp' && !twoFactorUseRecovery && (
                    <button
                      type="button"
                      onClick={handleTwoFactorResend}
                      disabled={twoFactorCooldown > 0 || isTwoFactorResending}
                      className="w-full py-2.5 px-4 rounded-xl font-semibold text-xs text-slate-200 hover:text-white bg-white/5 hover:bg-white/10 border border-white/10 disabled:opacity-50 transition-all cursor-pointer flex items-center justify-center gap-1.5"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${isTwoFactorResending ? 'animate-spin' : ''}`} />
                      <span>
                        {twoFactorCooldown > 0
                          ? `Отправить код повторно (${twoFactorCooldown} с)`
                          : 'Отправить код повторно'}
                      </span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      setTwoFactorChallenge(null);
                      setTwoFactorCode('');
                      setTwoFactorUseRecovery(false);
                      setErrorMessage(null);
                      setSuccessMessage(null);
                      setAuthTab('login');
                    }}
                    className="w-full py-2 text-xs text-slate-400 hover:text-white transition-colors cursor-pointer flex items-center justify-center gap-1.5"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>Вернуться ко входу</span>
                  </button>
                </div>
              </form>
            )}

            {/* 2. REGISTER FORM */}
            {authTab === 'register' && (
              <form onSubmit={handleRegisterSubmit} className="space-y-3.5">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Ваше имя / Никнейм</label>
                  <div className="relative">
                    <UserIcon className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                    <input
                      type="text"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="Алексей"
                      className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-white/5 border border-white/10 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-[#00F0FF] transition-all"
                      required
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Электронная почта</label>
                  <div className="relative">
                    <Mail className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                    <input
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="trader@example.com"
                      className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-white/5 border border-white/10 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-[#00F0FF] transition-all"
                      required
                    />
                  </div>
                  {/* Quick Domain Buttons */}
                  <div className="flex gap-1.5 mt-1.5">
                    {emailDomains.map((d) => (
                      <button
                        key={d}
                        type="button"
                        onClick={() => handleDomainClick(d)}
                        className="px-2 py-0.5 rounded text-[10px] bg-white/5 hover:bg-white/10 text-slate-400 hover:text-white border border-white/5"
                      >
                        {d}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Пароль</label>
                  <div className="relative">
                    <Lock className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                    <input
                      type={showPassword ? 'text' : 'password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Минимум 10 символов"
                      className="w-full pl-10 pr-10 py-2.5 rounded-xl bg-white/5 border border-white/10 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-[#00F0FF] transition-all"
                      required
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Повторите пароль</label>
                  <div className="relative">
                    <Lock className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                    <input
                      type={showConfirmPassword ? 'text' : 'password'}
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="••••••••"
                      className="w-full pl-10 pr-10 py-2.5 rounded-xl bg-white/5 border border-white/10 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-[#00F0FF] transition-all"
                      required
                    />
                    <button
                      type="button"
                      onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                      className="absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white"
                    >
                      {showConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <div className="flex items-center gap-2 pt-1">
                  <input
                    type="checkbox"
                    id="terms"
                    checked={agreeTerms}
                    onChange={(e) => setAgreeTerms(e.target.checked)}
                    className="rounded border-slate-700 bg-slate-800 text-[#00F0FF]"
                  />
                  <label htmlFor="terms" className="text-[11px] text-slate-400">
                    Согласен с{' '}
                    <button
                      type="button"
                      onClick={() => {
                        setLegalInitialTab('terms');
                        setShowLegalModal(true);
                      }}
                      className="text-[#00F0FF] hover:underline cursor-pointer"
                    >
                      условиями сервиса
                    </button>{' '}
                    и{' '}
                    <button
                      type="button"
                      onClick={() => {
                        setLegalInitialTab('privacy');
                        setShowLegalModal(true);
                      }}
                      className="text-[#00F0FF] hover:underline cursor-pointer"
                    >
                      политикой конфиденциальности
                    </button>
                  </label>
                </div>

                <button
                  type="submit"
                  disabled={isLoading}
                  className="w-full py-3 rounded-xl font-bold text-xs uppercase tracking-wide text-white bg-gradient-to-r from-[#A855F7] via-[#EC4899] to-[#06B6D4] shadow-[0_0_20px_rgba(236,72,153,0.4)] hover:opacity-95 transition-all cursor-pointer mt-2 flex items-center justify-center gap-2"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{isLoading ? 'Отправка кода подтверждения...' : 'Зарегистрироваться и получить код'}</span>
                </button>

                <div className="pt-2 text-center text-xs text-slate-400">
                  Уже есть аккаунт?{' '}
                  <button
                    type="button"
                    onClick={() => setAuthTab('login')}
                    className="font-bold text-[#00F0FF] hover:underline"
                  >
                    Войти
                  </button>
                </div>
              </form>
            )}

            {/* 2b. REGISTER EMAIL VERIFICATION FORM (EXIM SMTP) */}
            {authTab === 'register_verify' && (
              <form onSubmit={handleVerifyRegistration} className="space-y-4">
                <div className="flex flex-col items-center justify-center p-3 rounded-2xl bg-[#00F0FF]/5 border border-[#00F0FF]/20 text-center">
                  <div className="w-10 h-10 rounded-xl bg-[#00F0FF]/10 flex items-center justify-center text-[#00F0FF] mb-2 border border-[#00F0FF]/30">
                    <Mail className="w-5 h-5" />
                  </div>
                  <p className="text-xs text-slate-300">
                    Код подтверждения отправлен на адрес:
                  </p>
                  <span className="font-mono text-xs text-[#00F0FF] font-bold mt-1 bg-white/5 px-3 py-1 rounded-lg border border-white/10">
                    {email}
                  </span>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5 text-center">
                    Введите 6-значный код
                  </label>
                  <div className="relative">
                    <KeyRound className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                    <input
                      type="text"
                      value={verificationCode}
                      onChange={(e) => setVerificationCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      placeholder="••••••"
                      maxLength={6}
                      autoFocus
                      className="w-full pl-10 pr-4 py-3 rounded-xl bg-white/5 border border-white/10 text-white placeholder-slate-500 text-center font-mono tracking-[0.35em] text-2xl font-bold focus:outline-none focus:border-[#00F0FF] transition-all"
                      required
                    />
                  </div>
                  <p className="text-[11px] text-slate-400 text-center mt-1.5">
                    Проверьте входящие сообщения или папку «Спам»
                  </p>
                </div>

                <button
                  type="submit"
                  disabled={isLoading || verificationCode.length < 4}
                  className="w-full py-3 rounded-xl font-bold text-xs uppercase tracking-wide text-white bg-gradient-to-r from-[#A855F7] via-[#EC4899] to-[#06B6D4] shadow-[0_0_20px_rgba(236,72,153,0.4)] hover:opacity-95 disabled:opacity-50 disabled:cursor-not-allowed transition-all cursor-pointer"
                >
                  {isLoading ? 'Проверка...' : 'Подтвердить и войти в терминал'}
                </button>

                <div className="flex items-center justify-between pt-1 text-xs">
                  <button
                    type="button"
                    onClick={handleResendRegistrationCode}
                    disabled={resendTimer > 0 || isLoading}
                    className="text-slate-400 hover:text-white disabled:text-slate-600 cursor-pointer flex items-center gap-1.5"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
                    <span>
                      {resendTimer > 0 ? `Отправить снова (${resendTimer}с)` : 'Отправить код повторно'}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setAuthTab('register')}
                    className="text-slate-400 hover:text-white flex items-center gap-1 cursor-pointer"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>Изменить email</span>
                  </button>
                </div>
              </form>
            )}

            {/* 3. FORGOT PASSWORD FORM */}
            {authTab === 'forgot' && (
              <form onSubmit={handleSendResetCode} className="space-y-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">Электронная почта</label>
                  <div className="relative">
                    <Mail className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                    <input
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="trader@example.com"
                      className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-white/5 border border-white/10 text-white placeholder-slate-500 text-xs focus:outline-none focus:border-[#00F0FF] transition-all"
                      required
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={isLoading}
                  className="w-full py-3 rounded-xl font-bold text-xs uppercase tracking-wide text-white bg-gradient-to-r from-[#A855F7] via-[#EC4899] to-[#06B6D4] shadow-lg hover:opacity-95 transition-all cursor-pointer"
                >
                  {isLoading ? 'Отправка...' : 'Отправить код восстановления'}
                </button>

                <div className="text-center">
                  <button
                    type="button"
                    onClick={() => setAuthTab('login')}
                    className="text-xs text-slate-400 hover:text-white flex items-center justify-center gap-1.5 mx-auto"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>Вернуться ко входу</span>
                  </button>
                </div>
              </form>
            )}

            {/* 4. VERIFY CODE FORM */}
            {authTab === 'verify' && (
              <form onSubmit={handleVerifyCode} className="space-y-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">6-значный код из письма</label>
                  <div className="relative">
                    <KeyRound className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                    <input
                      type="text"
                      value={verificationCode}
                      onChange={(e) => setVerificationCode(e.target.value)}
                      placeholder="123456"
                      maxLength={6}
                      className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-white/5 border border-white/10 text-white placeholder-slate-500 text-center font-mono tracking-widest text-base focus:outline-none focus:border-[#00F0FF] transition-all"
                      required
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={isLoading}
                  className="w-full py-3 rounded-xl font-bold text-xs uppercase tracking-wide text-white bg-gradient-to-r from-[#A855F7] via-[#EC4899] to-[#06B6D4] shadow-lg hover:opacity-95 transition-all cursor-pointer"
                >
                  {isLoading ? 'Проверка...' : 'Подтвердить код'}
                </button>

                <div className="text-center">
                  <button
                    type="button"
                    onClick={() => setAuthTab('forgot')}
                    className="text-xs text-slate-400 hover:text-white"
                  >
                    Изменить email
                  </button>
                </div>
              </form>
            )}

            {/* 5. RESET PASSWORD FORM */}
            {authTab === 'reset' && (
              <form onSubmit={handleResetPassword} className="space-y-3.5">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Новый пароль</label>
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Минимум 10 символов"
                    className="w-full px-4 py-2.5 rounded-xl bg-white/5 border border-white/10 text-white text-xs focus:outline-none focus:border-[#00F0FF]"
                    required
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Повторите новый пароль</label>
                  <input
                    type="password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="••••••••"
                    className="w-full px-4 py-2.5 rounded-xl bg-white/5 border border-white/10 text-white text-xs focus:outline-none focus:border-[#00F0FF]"
                    required
                  />
                </div>

                <button
                  type="submit"
                  disabled={isLoading}
                  className="w-full py-3 rounded-xl font-bold text-xs uppercase tracking-wide text-white bg-gradient-to-r from-[#A855F7] via-[#EC4899] to-[#06B6D4] shadow-lg hover:opacity-95 transition-all cursor-pointer"
                >
                  {isLoading ? 'Сохранение...' : 'Сохранить новый пароль'}
                </button>
              </form>
            )}

            {/* 6. RESET SUCCESS */}
            {authTab === 'reset_success' && (
              <div className="text-center py-4 space-y-4">
                <div className="w-16 h-16 rounded-full bg-emerald-500/20 border border-emerald-500/40 text-emerald-400 flex items-center justify-center mx-auto">
                  <CheckCircle2 className="w-8 h-8" />
                </div>
                <p className="text-sm text-slate-300">
                  Ваш пароль успешно изменен. Теперь вы можете войти в систему.
                </p>
                <button
                  type="button"
                  onClick={() => setAuthTab('login')}
                  className="w-full py-3 rounded-xl font-bold text-xs uppercase tracking-wide text-white bg-gradient-to-r from-[#A855F7] via-[#EC4899] to-[#06B6D4] shadow-lg hover:opacity-95 transition-all cursor-pointer"
                >
                  Войти в кабинет
                </button>
              </div>
            )}

            </div>
          </div>
        </div>
      )}

      {/* ================= 8. INFO MODALS (Features / How It Works / Pricing / Download / Docs) ================= */}
      {activeModalInfo && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md animate-in fade-in duration-200">
          <div className={`relative w-full ${activeModalInfo === 'pricing' ? 'max-w-4xl' : 'max-w-2xl'} rounded-3xl bg-[#0B132B] border border-white/20 p-6 sm:p-8 shadow-2xl text-left max-h-[90vh] overflow-y-auto`}>
            <button
              onClick={() => setActiveModalInfo(null)}
              className="absolute top-5 right-5 p-2 rounded-xl text-slate-400 hover:text-white bg-white/5 cursor-pointer z-10"
            >
              <X className="w-5 h-5" />
            </button>

            {activeModalInfo === 'features' && (
              <div>
                <h3 className="text-2xl font-black uppercase text-white mb-2">Возможности платформы BOTIK</h3>
                <p className="text-xs text-slate-400 mb-6">Полный арсенал инструментов для интеллектуальной автоматизации и торговли</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                  <div className="p-4 rounded-2xl bg-white/5 border border-white/10">
                    <div className="font-bold text-[#00F0FF] mb-1">🚀 Быстрый старт</div>
                    <div className="text-slate-300">Интуитивный помощник, помогающий подбирать оптимальные параметры даже если не разбираешься.</div>
                  </div>
                  <div className="p-4 rounded-2xl bg-white/5 border border-white/10">
                    <div className="font-bold text-[#EC4899] mb-1">⚡ Автономный демон 24/7</div>
                    <div className="text-slate-300">Серверное исполнение без необходимости держать открытым браузер.</div>
                  </div>
                  <div className="p-4 rounded-2xl bg-white/5 border border-white/10">
                    <div className="font-bold text-[#FBBF24] mb-1">📈 Сетки усреднения Martingale</div>
                    <div className="text-slate-300">Математически выверенная сетка ордеров с защитой депозита.</div>
                  </div>
                  <div className="p-4 rounded-2xl bg-white/5 border border-white/10">
                    <div className="font-bold text-[#34D399] mb-1">🔒 Прямое БКС API</div>
                    <div className="text-slate-300">Безопасная работа со всеми доступными акциями на Московской Бирже.</div>
                  </div>
                </div>
              </div>
            )}

            {activeModalInfo === 'how_it_works' && (
              <div>
                <h3 className="text-2xl font-black uppercase text-white mb-2">Как это работает</h3>
                <p className="text-xs text-slate-400 mb-6">3 простых шага к запуску автономного робота</p>
                <div className="space-y-3 text-xs">
                  <div className="p-3.5 rounded-2xl bg-white/5 border border-white/10 flex items-start gap-3">
                    <span className="w-6 h-6 rounded-full bg-[#00F0FF] text-black font-black flex items-center justify-center shrink-0">1</span>
                    <div>
                      <div className="font-bold text-white">Подключение API</div>
                      <div className="text-slate-300">Сгенерируйте токен в кабинете БКС Мир Инвестиций и укажите его в настройках.</div>
                    </div>
                  </div>
                  <div className="p-3.5 rounded-2xl bg-white/5 border border-white/10 flex items-start gap-3">
                    <span className="w-6 h-6 rounded-full bg-[#A855F7] text-white font-black flex items-center justify-center shrink-0">2</span>
                    <div>
                      <div className="font-bold text-white">Выбор готового пресета</div>
                      <div className="text-slate-300">Выберите стратегию (SBER, GAZP, LKOH) или настройте индивидуальный шаг сетки.</div>
                    </div>
                  </div>
                  <div className="p-3.5 rounded-2xl bg-white/5 border border-white/10 flex items-start gap-3">
                    <span className="w-6 h-6 rounded-full bg-[#EC4899] text-white font-black flex items-center justify-center shrink-0">3</span>
                    <div>
                      <div className="font-bold text-white">Старт и мониторинг</div>
                      <div className="text-slate-300">Робот начнет торговлю в автономном режиме с фиксацией прибыли.</div>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {activeModalInfo === 'pricing' && (
              <div>
                <h3 className="text-2xl font-black uppercase text-white mb-2">Тарифные планы</h3>
                <p className="text-xs text-slate-400 mb-6">Прозрачные условия для трейдеров любого уровня</p>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  {/* 1. Базовый */}
                  <div className="p-5 rounded-3xl bg-white/5 border border-white/10 flex flex-col justify-between">
                    <div>
                      <div className="text-xs font-bold text-[#00F0FF] uppercase">Базовый</div>
                      <div className="text-2xl font-black text-white my-1">0 ₽ <span className="text-xs font-normal text-slate-400">/ мес</span></div>
                      <div className="text-xs text-slate-400 mb-4">Для знакомства и симуляции</div>
                      <ul className="text-xs space-y-2 text-slate-300">
                        <li className="flex items-start gap-2">
                          <span className="text-[#00F0FF]">✓</span>
                          <span><strong>1 активный робот</strong></span>
                        </li>
                        <li className="flex items-start gap-2">
                          <span className="text-[#00F0FF]">✓</span>
                          <span>Демо-режим и симуляция</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <span className="text-[#00F0FF]">✓</span>
                          <span>Базовые пресеты акций MOEX</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <span className="text-[#00F0FF]">✓</span>
                          <span>Подключение БКС API</span>
                        </li>
                      </ul>
                    </div>
                    <button
                      onClick={() => {
                        setActiveModalInfo(null);
                        openAuth('register');
                      }}
                      className="mt-6 w-full py-2.5 rounded-xl bg-white/10 hover:bg-white/15 text-white text-xs font-bold transition-all cursor-pointer"
                    >
                      Начать бесплатно
                    </button>
                  </div>

                  {/* 2. Plus */}
                  <div className="p-5 rounded-3xl bg-gradient-to-b from-[#1E1B4B]/90 via-[#0F172A] to-[#0A0F1D] border-2 border-indigo-500/60 shadow-[0_0_25px_rgba(99,102,241,0.2)] flex flex-col justify-between relative">
                    <div className="absolute -top-3 left-1/2 -translate-x-1/2 px-3 py-0.5 rounded-full bg-gradient-to-r from-indigo-500 to-purple-600 text-[10px] font-bold uppercase tracking-wider text-white shadow-md">
                      Популярный выбор
                    </div>
                    <div>
                      <div className="text-xs font-bold text-indigo-400 uppercase">Plus</div>
                      <div className="text-2xl font-black text-white my-1">500 ₽ <span className="text-xs font-normal text-slate-400">/ мес</span></div>
                      <div className="text-xs text-slate-400 mb-4">Для торговли несколькими активами</div>
                      <ul className="text-xs space-y-2 text-slate-300">
                        <li className="flex items-start gap-2">
                          <span className="text-indigo-400">✓</span>
                          <span><strong>До 5 активных роботов</strong></span>
                        </li>
                        <li className="flex items-start gap-2">
                          <span className="text-indigo-400">✓</span>
                          <span>Параллельный запуск стратегий</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <span className="text-indigo-400">✓</span>
                          <span>Прямое БКС API & TQBR</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <span className="text-indigo-400">✓</span>
                          <span>Автономный серверный демон</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <span className="text-indigo-400">✓</span>
                          <span>Полный каталог пресетов</span>
                        </li>
                      </ul>
                    </div>
                    <button
                      onClick={() => {
                        setActiveModalInfo(null);
                        openAuth('register');
                      }}
                      className="mt-6 w-full py-2.5 rounded-xl bg-gradient-to-r from-indigo-500 to-purple-600 hover:opacity-95 text-white text-xs font-bold shadow-[0_0_15px_rgba(99,102,241,0.4)] transition-all cursor-pointer"
                    >
                      Выбрать Plus
                    </button>
                  </div>

                  {/* 3. PRO */}
                  <div className="p-5 rounded-3xl bg-gradient-to-b from-[#2E1065]/70 via-[#1E1B4B] to-[#0D152D] border border-[#EC4899]/50 flex flex-col justify-between">
                    <div>
                      <div className="text-xs font-bold text-[#EC4899] uppercase">PRO</div>
                      <div className="text-2xl font-black text-white my-1">2 490 ₽ <span className="text-xs font-normal text-slate-400">/ мес</span></div>
                      <div className="text-xs text-slate-400 mb-4">Максимальная мощность без ограничений</div>
                      <ul className="text-xs space-y-2 text-slate-300">
                        <li className="flex items-start gap-2">
                          <span className="text-[#EC4899]">✓</span>
                          <span><strong>Неограниченно роботов</strong></span>
                        </li>
                        <li className="flex items-start gap-2">
                          <span className="text-[#EC4899]">✓</span>
                          <span>Прямое БКС API & TQBR</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <span className="text-[#EC4899]">✓</span>
                          <span>Приоритетный серверный демон</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <span className="text-[#EC4899]">✓</span>
                          <span>Индивидуальные сетки и риск-контроль</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <span className="text-[#EC4899]">✓</span>
                          <span>Приоритетная поддержка</span>
                        </li>
                      </ul>
                    </div>
                    <button
                      onClick={() => {
                        setActiveModalInfo(null);
                        openAuth('register');
                      }}
                      className="mt-6 w-full py-2.5 rounded-xl bg-gradient-to-r from-[#A855F7] via-[#EC4899] to-[#06B6D4] hover:opacity-95 text-white text-xs font-bold shadow-[0_0_15px_rgba(236,72,153,0.4)] transition-all cursor-pointer"
                    >
                      Выбрать PRO
                    </button>
                  </div>
                </div>
              </div>
            )}

            {activeModalInfo === 'docs' && (
              <div>
                <h3 className="text-2xl font-black uppercase text-white mb-2">Документация и API</h3>
                <p className="text-xs text-slate-400 mb-4">Инструкция по подключению брокерского счета БКС</p>
                <div className="space-y-3 text-xs text-slate-300">
                  <div className="p-3.5 rounded-xl bg-white/5 border border-white/10">
                    <div className="font-bold text-white mb-1">1. Получение токена БКС</div>
                    <div className="text-slate-400">В личном кабинете «БКС Мир Инвестиций» перейдите в раздел API и скопируйте Refresh Token.</div>
                  </div>
                  <div className="p-3.5 rounded-xl bg-white/5 border border-white/10">
                    <div className="font-bold text-white mb-1">2. Безопасность ключей</div>
                    <div className="text-slate-400">Токен сохраняется локально и передается только по зашифрованному протоколу SSL.</div>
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
                className="px-6 py-2.5 rounded-full text-xs font-bold uppercase tracking-wide text-white bg-gradient-to-r from-[#A855F7] via-[#EC4899] to-[#06B6D4]"
              >
                Попробовать сейчас
              </button>
            </div>

          </div>
        </div>
      )}

      {/* PARTNERSHIP MODAL */}
      <PartnershipModal
        isOpen={showPartnershipModal}
        onClose={() => setShowPartnershipModal(false)}
      />

      {/* LEGAL & REGULATORY MODAL */}
      <LegalModal
        isOpen={showLegalModal}
        onClose={() => setShowLegalModal(false)}
        initialTab={legalInitialTab}
      />

      {/* DONATION MODAL */}
      <DonationModal
        isOpen={showDonateModal}
        onClose={() => setShowDonateModal(false)}
      />

    </div>
  );
};
