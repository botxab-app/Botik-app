import React, { useState, useRef, useEffect } from 'react';
import { 
  User as UserIcon, 
  Shield, 
  KeyRound, 
  Zap, 
  Upload, 
  Trash2, 
  Check, 
  AlertCircle, 
  Activity, 
  RefreshCw, 
  ExternalLink, 
  Calendar, 
  Mail, 
  Lock, 
  CheckCircle2, 
  Sparkles,
  LogOut,
  Camera,
  Cpu,
  Info,
  ShieldCheck,
  Bell
} from 'lucide-react';
import { User } from '../../types/auth';
import { authService } from '../../services/authService';
import { BotConfig, BrokerType, SUPPORTED_BROKERS } from '../../types/bot';
import { getTariffByRole, getUserRoleBadge, getDaysRemaining, formatPlanExpiresDate } from '../../types/tariff';
import { ChangePlanModal } from './ChangePlanModal';
import { loadBrokerTokens } from '../../services/botStorage';
import { NotificationSettingsTab } from './NotificationSettingsTab';
import { BonusWalletTab } from './BonusWalletTab';
import { PasskeysManager } from './PasskeysManager';
import { DevicePinManager } from './DevicePinManager';
import { TwoFactorManager } from './TwoFactorManager';
import { ThemeToggle } from '../ThemeToggle';

interface UserProfilePageProps {
  currentUser: User | null;
  onUserUpdate: (updatedUser: User) => void;
  onLogout: () => void;
  bots: BotConfig[];
  globalRefreshToken: string;
  onNavigateToToken: () => void;
  onNavigateToCp?: () => void;
  initialTab?: ProfileTab;
  onNavigateToPresets?: () => void;
  onNavigateToDashboard?: () => void;
}

type ProfileTab = 'general' | 'bonuses' | 'notifications' | 'security' | 'bcs_api' | 'subscription';

export const UserProfilePage: React.FC<UserProfilePageProps> = ({
  currentUser,
  onUserUpdate,
  onLogout,
  bots,
  globalRefreshToken,
  onNavigateToToken,
  onNavigateToCp,
  initialTab,
  onNavigateToPresets,
  onNavigateToDashboard
}) => {
  const [activeTab, setActiveTab] = useState<ProfileTab>(initialTab || 'general');

  useEffect(() => {
    if (initialTab) {
      setActiveTab(initialTab);
    }
  }, [initialTab]);

  // General profile edit states
  const [name, setName] = useState(currentUser?.name || '');
  const [avatarPreview, setAvatarPreview] = useState<string | null>(currentUser?.avatar || null);
  const [isSavingProfile, setIsSavingProfile] = useState(false);
  const [profileSuccessMsg, setProfileSuccessMsg] = useState<string | null>(null);
  const [profileErrorMsg, setProfileErrorMsg] = useState<string | null>(null);

  // Security password change states
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [isChangingPassword, setIsChangingPassword] = useState(false);
  const [passwordSuccessMsg, setPasswordSuccessMsg] = useState<string | null>(null);
  const [passwordErrorMsg, setPasswordErrorMsg] = useState<string | null>(null);

  // Change Tariff Plan modal state
  const [isChangePlanOpen, setIsChangePlanOpen] = useState(false);

  // BCS Gateway Ping
  const [isCheckingPing, setIsCheckingPing] = useState(false);
  const [bcsPingResult, setBcsPingResult] = useState<{ online: boolean; latencyMs: number } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (currentUser) {
      setName(currentUser.name);
      setAvatarPreview(currentUser.avatar || null);
    }
  }, [currentUser]);

  // Helper to optimize and square-crop avatar to crisp lightweight JPEG
  const resizeImageToAvatarBase64 = (file: File, maxDim = 320): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Не удалось прочитать файл'));
      reader.onload = (e) => {
        const rawBase64 = e.target?.result as string;
        const img = new Image();
        img.onerror = () => reject(new Error('Не удалось декодировать изображение'));
        img.onload = () => {
          try {
            const canvas = document.createElement('canvas');
            const { width, height } = img;

            // Square center-crop so the avatar looks perfect in rounded containers
            const minSide = Math.min(width, height);
            const startX = (width - minSide) / 2;
            const startY = (height - minSide) / 2;

            const targetSize = Math.min(minSide, maxDim);
            canvas.width = targetSize;
            canvas.height = targetSize;

            const ctx = canvas.getContext('2d');
            if (!ctx) {
              resolve(rawBase64);
              return;
            }

            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(img, startX, startY, minSide, minSide, 0, 0, targetSize, targetSize);

            const compressedBase64 = canvas.toDataURL('image/jpeg', 0.88);
            resolve(compressedBase64);
          } catch (_) {
            resolve(rawBase64);
          }
        };
        img.src = rawBase64;
      };
      reader.readAsDataURL(file);
    });
  };

  // Handle avatar upload via file dialog with automatic compression
  const handleAvatarUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      setProfileErrorMsg('Пожалуйста, выберите файл изображения (PNG, JPG, WebP, GIF)');
      return;
    }

    if (file.size > 10 * 1024 * 1024) {
      setProfileErrorMsg('Размер изображения не должен превышать 10 МБ');
      return;
    }

    try {
      setProfileErrorMsg(null);
      const base64 = await resizeImageToAvatarBase64(file, 320);
      setAvatarPreview(base64);
      setProfileSuccessMsg('Изображение выбрано. Нажмите «Сохранить изменения» для применения.');
    } catch (err: any) {
      setProfileErrorMsg(err.message || 'Ошибка обработки изображения');
    }
  };

  const handleRemoveAvatar = () => {
    setAvatarPreview(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    setProfileSuccessMsg('Аватар сброшен к стандартному. Нажмите «Сохранить изменения».');
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setProfileErrorMsg('Имя пользователя не может быть пустым');
      return;
    }

    setIsSavingProfile(true);
    setProfileSuccessMsg(null);
    setProfileErrorMsg(null);

    try {
      const res = await authService.updateProfile({
        name: name.trim(),
        avatar: avatarPreview || ''
      });

      if (res.success && res.user) {
        onUserUpdate(res.user);
        setProfileSuccessMsg('Профиль и аватар успешно сохранены!');
        setTimeout(() => setProfileSuccessMsg(null), 4000);
      } else {
        setProfileErrorMsg(res.error || 'Не удалось сохранить профиль');
      }
    } catch (err: any) {
      setProfileErrorMsg(err.message || 'Ошибка сети при сохранении');
    } finally {
      setIsSavingProfile(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordSuccessMsg(null);
    setPasswordErrorMsg(null);

    if (newPassword.length < 10) {
      setPasswordErrorMsg('Новый пароль должен содержать минимум 10 символов');
      return;
    }

    if (newPassword !== confirmPassword) {
      setPasswordErrorMsg('Новый пароль и подтверждение не совпадают');
      return;
    }

    setIsChangingPassword(true);
    try {
      const res = await authService.changePassword(currentPassword, newPassword);
      if (res.success) {
        setPasswordSuccessMsg('Пароль успешно изменен!');
        setCurrentPassword('');
        setNewPassword('');
        setConfirmPassword('');
        setTimeout(() => setPasswordSuccessMsg(null), 4000);
      } else {
        setPasswordErrorMsg(res.error || 'Не удалось изменить пароль');
      }
    } catch (err: any) {
      setPasswordErrorMsg(err.message || 'Ошибка при изменении пароля');
    } finally {
      setIsChangingPassword(false);
    }
  };

  const checkBcsGateway = async () => {
    setIsCheckingPing(true);
    try {
      const res = await fetch('/api/bcs/ping');
      const data = await res.json();
      setBcsPingResult({
        online: data.online,
        latencyMs: data.latencyMs || 45
      });
    } catch (e) {
      setBcsPingResult({ online: false, latencyMs: 0 });
    } finally {
      setIsCheckingPing(false);
    }
  };

  const activeBotsCount = bots.length;
  const brokerTokens = loadBrokerTokens(currentUser?.id);
  if (globalRefreshToken && !brokerTokens.bcs) {
    brokerTokens.bcs = globalRefreshToken;
  }
  const isBcsConnected = Boolean(currentUser?.hasToken || currentUser?.bcsConnected || (globalRefreshToken && globalRefreshToken.length > 5));
  const configuredBrokersCount = Object.keys(brokerTokens).filter((k) => Boolean(brokerTokens[k as BrokerType]?.trim())).length;
  const userRoleBadge = getUserRoleBadge(currentUser?.role);

  // Initials for avatar fallback
  const getInitials = (n: string) => {
    if (!n) return 'BT';
    const parts = n.trim().split(' ');
    if (parts.length >= 2) {
      return (parts[0][0] + parts[1][0]).toUpperCase();
    }
    return n.slice(0, 2).toUpperCase();
  };

  const registrationDate = currentUser?.createdAt
    ? new Date(currentUser.createdAt).toLocaleDateString('ru-RU', {
        day: 'numeric',
        month: 'long',
        year: 'numeric'
      })
    : '8 сентября 2026 г.';

  const tabsConfig = [
    { id: 'general', title: 'Общие данные', icon: UserIcon },
    { id: 'bonuses', title: 'Бонусы и кошелек', icon: Sparkles },
    { id: 'notifications', title: 'Уведомления', icon: Bell },
    { id: 'security', title: 'Безопасность', icon: Shield },
    { id: 'bcs_api', title: 'Мои токены', icon: KeyRound },
    { id: 'subscription', title: 'Тариф и лимиты', icon: Zap }
  ] as const;

  return (
    <div className="max-w-4xl mx-auto py-6 px-4 sm:px-6">
      
      {/* 1. HEADER PROFILE OVERVIEW (Styled exactly like StepWizard progress header) */}
      <div className="mb-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-4">
          <div className="flex items-center gap-4">
            
            {/* User Avatar with subtle hover trigger */}
            <div 
              className="relative group cursor-pointer shrink-0" 
              onClick={() => fileInputRef.current?.click()}
              title="Нажмите, чтобы изменить фото"
            >
              <div className="w-14 h-14 sm:w-16 sm:h-16 rounded-2xl bg-gradient-to-tr from-cyan-600 via-blue-600 to-indigo-600 p-0.5 shadow-xs flex items-center justify-center overflow-hidden">
                {avatarPreview ? (
                  <img 
                    src={avatarPreview} 
                    alt={currentUser?.name || 'Аватар'} 
                    className="w-full h-full object-cover rounded-[14px]"
                  />
                ) : (
                  <div className="w-full h-full bg-slate-900 rounded-[14px] flex items-center justify-center text-white font-black text-xl tracking-wider">
                    {getInitials(currentUser?.name || 'Трейдер')}
                  </div>
                )}
              </div>

              <div className="absolute inset-0 bg-black/60 rounded-2xl opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-white">
                <Camera className="w-4 h-4 text-cyan-400" />
              </div>
            </div>

            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="text-2xl font-bold text-gray-900 dark:text-white">
                  {currentUser?.name || 'Трейдер'}
                </h1>
                <span className={`px-2.5 py-0.5 rounded-full text-xs font-bold uppercase tracking-wider border ${userRoleBadge.badgeClass}`}>
                  {userRoleBadge.label}
                </span>
              </div>
              <p className="text-xs sm:text-sm text-gray-500 dark:text-slate-400 mt-1 flex flex-wrap items-center gap-3">
                <span className="flex items-center gap-1">
                  <Mail className="w-3.5 h-3.5 text-cyan-500" />
                  {currentUser?.email || 'info@ralys.ru'}
                </span>
                <span className="text-gray-300 dark:text-slate-600">•</span>
                <span className="flex items-center gap-1">
                  <Calendar className="w-3.5 h-3.5 text-blue-500" />
                  На платформе с {registrationDate}
                </span>
              </p>
            </div>
          </div>

          {/* Quick Info Badges + Logout */}
          <div className="flex items-center gap-2.5 self-start sm:self-center shrink-0">
            <button
              type="button"
              onClick={() => setActiveTab('bcs_api')}
              className="px-3 py-1.5 rounded-xl bg-gray-50/70 hover:bg-gray-100/80 dark:bg-slate-800/60 dark:hover:bg-slate-800 border border-gray-200 dark:border-transparent text-left transition-colors cursor-pointer group"
              title="Перейти к разделу токенов брокеров"
            >
              <div className="text-[10px] text-gray-500 dark:text-slate-400 font-medium">Мои токены</div>
              <div className="flex items-center gap-1.5 mt-0.5">
                <span className={`w-2 h-2 rounded-full ${configuredBrokersCount > 0 ? 'bg-emerald-500' : 'bg-amber-500'}`} />
                <span className="text-xs font-bold text-gray-900 dark:text-white group-hover:text-cyan-600 dark:group-hover:text-cyan-400 transition-colors">
                  {configuredBrokersCount > 0 ? `Подключено (${configuredBrokersCount})` : 'Токен не задан'}
                </span>
              </div>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('bonuses')}
              className="px-3 py-1.5 rounded-xl bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 text-left transition-colors cursor-pointer group"
              title="Перейти к бонусному кошельку"
            >
              <div className="text-[10px] text-amber-700 dark:text-amber-400 font-medium flex items-center gap-1">
                <Sparkles className="w-3 h-3 text-amber-500 group-hover:rotate-12 transition-transform" />
                <span>Кошелек</span>
              </div>
              <div className="flex items-center gap-1.5 mt-0.5">
                <span className="text-xs font-black text-amber-800 dark:text-amber-300">
                  {(currentUser?.bonusBalance || 0).toLocaleString('ru-RU')}
                </span>
              </div>
            </button>

            <button
              type="button"
              onClick={() => onNavigateToDashboard?.()}
              className="px-3 py-1.5 rounded-xl bg-gray-50/70 hover:bg-gray-100/80 dark:bg-slate-800/60 dark:hover:bg-slate-800 border border-gray-200 dark:border-transparent text-left transition-colors cursor-pointer group"
              title="Перейти к управлению роботами в дашборде"
            >
              <div className="text-[10px] text-gray-500 dark:text-slate-400 font-medium">Роботов в системе</div>
              <div className="flex items-center gap-1 mt-0.5">
                <Cpu className="w-3 h-3 text-cyan-500 group-hover:scale-110 transition-transform" />
                <span className="text-xs font-bold text-gray-900 dark:text-white group-hover:text-cyan-600 dark:group-hover:text-cyan-400 transition-colors">
                  {activeBotsCount}
                </span>
              </div>
            </button>
          </div>
        </div>

        {/* 2. STEPPER BAR (Horizontal Navigation Menu) */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 p-2 bg-white dark:bg-slate-900 rounded-2xl border border-gray-200 dark:border-transparent shadow-xs transition-colors">
          {tabsConfig.map((tab) => {
            const isActive = activeTab === tab.id;
            const Icon = tab.icon;
            const isBonuses = tab.id === 'bonuses';
            return (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`flex items-center gap-2 p-2.5 rounded-xl transition-all text-left cursor-pointer ${
                  isActive
                    ? isBonuses
                      ? 'bg-amber-50 dark:bg-amber-950/70 border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200'
                      : 'bg-cyan-50 dark:bg-cyan-950/70 border border-cyan-200 dark:border-transparent text-cyan-900 dark:text-cyan-200'
                    : 'bg-gray-50 dark:bg-slate-800/60 text-gray-700 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800'
                }`}
              >
                <div
                  className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${
                    isActive
                      ? isBonuses
                        ? 'bg-amber-500 text-white shadow-xs'
                        : 'bg-cyan-600 text-white shadow-xs'
                      : isBonuses
                      ? 'bg-amber-100 dark:bg-amber-950 text-amber-600 dark:text-amber-400'
                      : 'bg-gray-100 dark:bg-slate-800 text-gray-500 dark:text-slate-400'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                </div>
                <span className="font-semibold text-xs truncate">
                  {tab.title}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* 3. WORKING AREA (Styled exactly like StepWizard's step container) */}
      <div className="bg-white dark:bg-slate-900 border border-gray-200/90 dark:border-transparent rounded-3xl p-6 sm:p-8 shadow-xs relative overflow-hidden transition-colors">
        
        {/* ================= TAB 0: КОШЕЛЕК И БОНУСЫ (250 БАЛЛОВ) ================= */}
        {activeTab === 'bonuses' && (
          <BonusWalletTab
            currentUser={currentUser}
            onUserUpdate={onUserUpdate}
            onNavigateTab={(t) => setActiveTab(t)}
            onNavigateToPresets={onNavigateToPresets}
            onNavigateToDashboard={onNavigateToDashboard}
            onOpenChangePlanModal={() => setIsChangePlanOpen(true)}
          />
        )}
        
        {/* ================= TAB 1: ОБЩИЕ ДАННЫЕ & ЗАГРУЗКА АВАТАРА ================= */}
        {activeTab === 'general' && (
          <div className="space-y-6 animate-fadeIn">
            <div>
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-cyan-50 dark:bg-cyan-950/70 text-cyan-700 dark:text-cyan-300 border border-cyan-100 dark:border-cyan-800/80 text-xs font-medium mb-2">
                Раздел 1: Профиль
              </div>
              <h2 className="text-xl font-bold text-gray-900 dark:text-white">
                Общие данные профиля
              </h2>
              <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
                Настройте отображаемое имя в торговом терминале и персонализируйте свой аватар
              </p>
            </div>

            {/* Notification messages */}
            {profileSuccessMsg && (
              <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 text-xs flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{profileSuccessMsg}</span>
              </div>
            )}
            {profileErrorMsg && (
              <div className="p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{profileErrorMsg}</span>
              </div>
            )}

            {/* Avatar Section - Proportional & Clean Spacing */}
            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-2">
                Фотография профиля (Аватар):
              </label>

              <div className="p-4 sm:p-5 rounded-2xl bg-gray-50/70 dark:bg-slate-800/60 border border-gray-200 dark:border-transparent">
                <div className="flex flex-col sm:flex-row items-center gap-5">
                  
                  {/* Avatar Preview */}
                  <div className="w-16 h-16 rounded-2xl bg-gradient-to-tr from-cyan-600 via-blue-600 to-indigo-600 p-0.5 shadow-xs flex items-center justify-center shrink-0">
                    {avatarPreview ? (
                      <img 
                        src={avatarPreview} 
                        alt="Предпросмотр аватара" 
                        className="w-full h-full object-cover rounded-[14px]"
                      />
                    ) : (
                      <div className="w-full h-full bg-slate-900 rounded-[14px] flex items-center justify-center text-white font-black text-xl tracking-wider">
                        {getInitials(name || 'Трейдер')}
                      </div>
                    )}
                  </div>

                  {/* Upload Controls */}
                  <div className="space-y-2 text-center sm:text-left flex-1">
                    <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2.5">
                      <input 
                        ref={fileInputRef}
                        type="file" 
                        accept="image/png, image/jpeg, image/webp, image/gif" 
                        onChange={handleAvatarUpload}
                        className="hidden"
                      />

                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        className="px-4 py-2 bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold rounded-xl shadow-xs transition-colors flex items-center gap-2 cursor-pointer"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        <span>Загрузить новый аватар</span>
                      </button>

                      {avatarPreview && (
                        <button
                          type="button"
                          onClick={handleRemoveAvatar}
                          className="px-3.5 py-2 text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50/70 dark:hover:bg-rose-950/30 border border-rose-200 dark:border-transparent rounded-xl transition-colors flex items-center gap-1.5 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>Удалить</span>
                        </button>
                      )}
                    </div>

                    <p className="text-xs text-gray-500 dark:text-slate-400">
                      Поддерживаются PNG, JPG, WebP. Максимальный размер файла — до 3 МБ.
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {/* Profile Edit Form */}
            <form onSubmit={handleSaveProfile} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-2">
                  Отображаемое имя / Никнейм:
                </label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Ваше имя"
                  className="w-full px-4 py-2.5 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-transparent rounded-xl text-gray-900 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-cyan-500 focus:bg-white dark:focus:bg-slate-800 transition-all placeholder:text-gray-400 dark:placeholder:text-slate-500"
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-2">
                  Электронная почта (логин):
                </label>
                <div className="relative">
                  <input
                    type="email"
                    value={currentUser?.email || ''}
                    disabled
                    className="w-full px-4 py-2.5 bg-gray-100 dark:bg-slate-800/50 border border-gray-200 dark:border-transparent rounded-xl text-gray-500 dark:text-slate-400 text-sm cursor-not-allowed font-mono"
                  />
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 flex items-center gap-1 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                    <Check className="w-3.5 h-3.5" />
                    <span>Подтвержден</span>
                  </span>
                </div>
                <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
                  Email используется для входа и отправки сервисных уведомлений.
                </p>
              </div>

              <div className="pt-2">
                <button
                  type="submit"
                  disabled={isSavingProfile}
                  className="px-6 py-2.5 bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white font-semibold text-sm rounded-xl shadow-xs transition-all cursor-pointer flex items-center gap-2"
                >
                  {isSavingProfile ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      <span>Сохранение...</span>
                    </>
                  ) : (
                    <>
                      <Check className="w-3.5 h-3.5" />
                      <span>Сохранить изменения</span>
                    </>
                  )}
                </button>
              </div>
            </form>

            {/* Preferences (Theme & Session) */}
            <div className="pt-6 border-t border-gray-100 dark:border-slate-800 space-y-4">
              <h3 className="text-sm font-bold text-gray-900 dark:text-white">
                Настройки интерфейса и сессии
              </h3>
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-2xl bg-gray-50/70 dark:bg-slate-800/40 border border-gray-200/80 dark:border-slate-700/80">
                <div>
                  <div className="text-xs font-bold text-gray-900 dark:text-white">Тема оформления</div>
                  <div className="text-[11px] text-gray-500 dark:text-slate-400 mt-0.5">Выберите светлую, тёмную или системную тему</div>
                </div>
                <ThemeToggle variant="pill" />
              </div>

              {onLogout && (
                <div className="flex items-center justify-between p-4 rounded-2xl bg-rose-50/50 dark:bg-rose-950/20 border border-rose-200/60 dark:border-rose-900/40">
                  <div>
                    <div className="text-xs font-bold text-rose-900 dark:text-rose-200">Выход из аккаунта</div>
                    <div className="text-[11px] text-rose-700/80 dark:text-rose-300/80 mt-0.5">Безопасно завершить текущий рабочий сеанс</div>
                  </div>
                  <button
                    type="button"
                    onClick={onLogout}
                    className="px-4 py-2 rounded-xl bg-white dark:bg-slate-800 border border-rose-200 dark:border-rose-900 text-rose-600 dark:text-rose-400 hover:bg-rose-50 font-bold text-xs flex items-center gap-1.5 shadow-2xs transition-colors cursor-pointer"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>Выйти</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {/* ================= TAB 2: БЕЗОПАСНОСТЬ ================= */}
        {activeTab === 'security' && (
          <div className="space-y-6 animate-fadeIn">
            <div>
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-cyan-50 dark:bg-cyan-950/70 text-cyan-700 dark:text-cyan-300 border border-cyan-100 dark:border-cyan-800/80 text-xs font-medium mb-2">
                Раздел 2: Защита
              </div>
              <h2 className="text-xl font-bold text-gray-900 dark:text-white">
                Безопасность учетной записи
              </h2>
              <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
                Управление двухфакторной аутентификацией (2FA), ключами Passkeys, быстрым PIN устройства и паролем
              </p>
            </div>

            {/* Two-Factor Authentication (TOTP / Email OTP / Telegram OTP) */}
            <TwoFactorManager
              onUserUpdate={onUserUpdate}
              onNavigateToNotifications={() => setActiveTab('notifications')}
            />

            {/* Passkeys / WebAuthn Management */}
            <PasskeysManager />

            {/* Trusted-Device PIN Management */}
            <DevicePinManager />

            <div className="border-t border-gray-200/80 dark:border-slate-800 pt-6 space-y-4">
              <h3 className="text-base font-bold text-gray-900 dark:text-white">
                Смена пароля
              </h3>

            {passwordSuccessMsg && (
              <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 text-xs flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{passwordSuccessMsg}</span>
              </div>
            )}
            {passwordErrorMsg && (
              <div className="p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{passwordErrorMsg}</span>
              </div>
            )}

            {/* Change Password Form */}
            <form onSubmit={handleChangePassword} className="space-y-4 max-w-lg">
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-2">
                  Текущий пароль:
                </label>
                <input
                  type="password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full px-4 py-2.5 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-transparent rounded-xl text-gray-900 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-cyan-500 focus:bg-white dark:focus:bg-slate-800 transition-all placeholder:text-gray-400 dark:placeholder:text-slate-500"
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-2">
                  Новый пароль:
                </label>
                <input
                  type="password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="Минимум 10 символов"
                  className="w-full px-4 py-2.5 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-transparent rounded-xl text-gray-900 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-cyan-500 focus:bg-white dark:focus:bg-slate-800 transition-all placeholder:text-gray-400 dark:placeholder:text-slate-500"
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-2">
                  Подтвердите новый пароль:
                </label>
                <input
                  type="password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full px-4 py-2.5 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-transparent rounded-xl text-gray-900 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-cyan-500 focus:bg-white dark:focus:bg-slate-800 transition-all placeholder:text-gray-400 dark:placeholder:text-slate-500"
                  required
                />
              </div>

              <div className="pt-2">
                <button
                  type="submit"
                  disabled={isChangingPassword}
                  className="px-6 py-2.5 bg-cyan-600 hover:bg-cyan-500 text-white font-semibold text-sm rounded-xl shadow-xs transition-all cursor-pointer flex items-center gap-2"
                >
                  {isChangingPassword ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      <span>Обновление...</span>
                    </>
                  ) : (
                    <>
                      <Lock className="w-3.5 h-3.5" />
                      <span>Обновить пароль</span>
                    </>
                  )}
                </button>
              </div>
            </form>
            </div>

            <div className="p-3.5 rounded-xl bg-blue-50/70 dark:bg-blue-950/40 border border-blue-100 dark:border-transparent text-xs text-blue-900 dark:text-blue-200 flex items-start gap-2.5">
              <Info className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5" />
              <div>
                <strong>Безопасность сессии:</strong> Соединение защищено шифрованием TLS/SSL. После 60 минут бездействия сессия завершается автоматически (быстрый повторный вход доступен по PIN устройства или Passkey). Секреты 2FA и API-токены брокеров шифруются алгоритмом AES-256-GCM, резервные коды, пароли и PIN-коды хранятся только в виде криптографических хэшей, а при активной 2FA любое изменение брокерских токенов требует дополнительного подтверждения.
              </div>
            </div>
          </div>
        )}

        {/* ================= TAB 3: МОИ ТОКЕНЫ ================= */}
        {activeTab === 'bcs_api' && (
          <div className="space-y-6 animate-fadeIn">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-cyan-50 dark:bg-cyan-950/70 text-cyan-700 dark:text-cyan-300 border border-cyan-100 dark:border-transparent text-xs font-medium mb-2">
                  Раздел 3: Мои токены
                </div>
                <h2 className="text-xl font-bold text-gray-900 dark:text-white">
                  Мои токены
                </h2>
                <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
                  Статус подключения и ключи торговых шлюзов брокеров (БКС, Т-Банк, Финам, Алор)
                </p>
              </div>

              <div className="flex items-center gap-2 self-start">
                <button
                  onClick={onNavigateToToken}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold rounded-xl shadow-xs transition-colors flex items-center gap-2 cursor-pointer"
                >
                  <KeyRound className="w-3.5 h-3.5" />
                  <span>Управление токенами</span>
                </button>

                <button
                  onClick={checkBcsGateway}
                  disabled={isCheckingPing}
                  className="px-3.5 py-2 rounded-xl text-xs font-semibold bg-white dark:bg-slate-800 hover:bg-gray-50 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-200 border border-gray-200 dark:border-transparent shadow-2xs transition-colors flex items-center gap-1.5 cursor-pointer"
                  title="Проверить сетевой отклик торгового шлюза"
                >
                  <Activity className={`w-3.5 h-3.5 text-cyan-500 ${isCheckingPing ? 'animate-spin' : ''}`} />
                  <span>Пинг шлюза</span>
                </button>
              </div>
            </div>

            {/* List of brokers and their token status */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              {(['bcs', 'tinkoff', 'finam', 'alor'] as BrokerType[]).map((bKey) => {
                const bInfo = SUPPORTED_BROKERS[bKey];
                const tokenVal = (brokerTokens[bKey] || (bKey === 'bcs' ? globalRefreshToken : '') || '').trim();
                const isConfigured = Boolean(tokenVal && tokenVal.length > 10);

                return (
                  <div
                    key={bKey}
                    className="p-4 rounded-2xl bg-gray-50/70 dark:bg-slate-800/60 border border-gray-200 dark:border-transparent flex flex-col justify-between space-y-3"
                  >
                    <div>
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-sm text-gray-900 dark:text-white">
                          {bInfo.name}
                        </span>
                        <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                          isConfigured
                            ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800'
                            : 'bg-amber-50 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400 border-amber-200 dark:border-amber-800'
                        }`}>
                          {isConfigured ? 'Подключен' : 'Не настроен'}
                        </span>
                      </div>
                      <p className="text-xs text-gray-500 dark:text-slate-400 mt-1 line-clamp-1">
                        {bInfo.description}
                      </p>
                    </div>

                    <div className="pt-2 border-t border-gray-200 dark:border-slate-700/60">
                      <div className="text-[11px] font-semibold text-gray-600 dark:text-slate-300 mb-1">
                        Текущий ключ:
                      </div>
                      <div className="font-mono text-[11px] p-2 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-transparent text-gray-600 dark:text-slate-400 truncate">
                        {isConfigured
                          ? `${tokenVal.slice(0, 10)}••••••••••••••••••••${tokenVal.slice(-6)}`
                          : 'Токен отсутствует'}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Quick Helper Banner */}
            <div className="p-4 rounded-2xl bg-blue-50/70 dark:bg-blue-950/40 border border-blue-100 dark:border-transparent text-xs text-blue-900 dark:text-blue-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <Sparkles className="w-4 h-4 text-cyan-500 shrink-0 mt-0.5" />
                <div>
                  <strong>Где добавить или обновить токены?</strong> Перейдите во вкладку «Мои токены» в верхнем меню для добавления ключей к БКС, Т-Банку, Финаму или Алору.
                </div>
              </div>
              <button
                onClick={onNavigateToToken}
                className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold rounded-xl shrink-0 cursor-pointer self-start sm:self-auto transition-colors"
              >
                Открыть «Мои токены»
              </button>
            </div>
          </div>
        )}

        {/* ================= TAB 4: ТАРИФ И ЛИМИТЫ ================= */}
        {activeTab === 'subscription' && (() => {
          const currentTariff = getTariffByRole(currentUser?.role);
          return (
            <div className="space-y-6 animate-fadeIn">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-cyan-50 dark:bg-cyan-950/70 text-cyan-700 dark:text-cyan-300 border border-cyan-100 dark:border-transparent text-xs font-medium mb-2">
                    Раздел 4: Тариф
                  </div>
                  <h2 className="text-xl font-bold text-gray-900 dark:text-white">
                    Тарифный план и лимиты
                  </h2>
                  <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
                    Параметры вашей подписки и доступные ресурсы автоматизации
                  </p>
                </div>

                <button
                  id="open-change-plan-modal-top-btn"
                  onClick={() => setIsChangePlanOpen(true)}
                  className="px-4 py-2.5 bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white text-xs font-bold rounded-xl shadow-xs transition-all flex items-center gap-2 self-start sm:self-auto cursor-pointer"
                >
                  <Zap className="w-3.5 h-3.5" />
                  <span>Сменить тариф</span>
                </button>
              </div>

              {/* Current Plan Card */}
              <div className="p-5 rounded-2xl bg-gray-50/70 dark:bg-slate-800/60 border border-gray-200 dark:border-transparent space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] uppercase tracking-wider font-bold text-cyan-600 dark:text-cyan-400">
                        Текущий тариф
                      </span>
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-cyan-500/10 text-cyan-600 dark:text-cyan-400 border border-cyan-500/20 font-mono">
                        {currentTariff.priceLabel}
                      </span>
                    </div>
                    <h3 className="text-lg font-bold text-gray-900 dark:text-white mt-0.5">
                      {currentTariff.name}
                    </h3>
                    <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5">
                      {currentTariff.description}
                    </p>
                    {currentUser?.planExpiresAt && (currentUser.role === 'plus' || currentUser.role === 'pro') && (
                      <div className="mt-2.5 flex items-center gap-2 flex-wrap text-xs">
                        <span className="text-gray-500 dark:text-slate-400">Срок действия:</span>
                        <span className="font-semibold text-gray-900 dark:text-white">
                          до {formatPlanExpiresDate(currentUser.planExpiresAt)}
                        </span>
                        {getDaysRemaining(currentUser.planExpiresAt) !== null && (
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                            getDaysRemaining(currentUser.planExpiresAt)! <= 3
                              ? 'bg-amber-100 dark:bg-amber-950/80 text-amber-700 dark:text-amber-300'
                              : 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300'
                          }`}>
                            {getDaysRemaining(currentUser.planExpiresAt) === 0
                              ? 'Истекает сегодня'
                              : `осталось ${getDaysRemaining(currentUser.planExpiresAt)} дн.`}
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-2.5 self-start sm:self-auto shrink-0 flex-wrap">
                    <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
                      Активен
                    </span>
                    {(currentUser?.role === 'plus' || currentUser?.role === 'pro') && (
                      <button
                        type="button"
                        onClick={() => setIsChangePlanOpen(true)}
                        className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold rounded-xl shadow-2xs transition-colors flex items-center gap-1.5 cursor-pointer"
                        title="Продлить текущий тариф еще на 30 дней"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>Продлить (+30 дн.)</span>
                      </button>
                    )}
                    <button
                      id="open-change-plan-modal-card-btn"
                      onClick={() => setIsChangePlanOpen(true)}
                      className="px-3.5 py-1.5 bg-white dark:bg-slate-800 hover:bg-gray-100 dark:hover:bg-slate-700 text-gray-800 dark:text-slate-200 border border-gray-200 dark:border-slate-700 text-xs font-semibold rounded-xl shadow-2xs transition-colors flex items-center gap-1.5 cursor-pointer"
                    >
                      <Zap className="w-3.5 h-3.5 text-cyan-500" />
                      <span>{currentUser?.role === 'trader' ? 'Улучшить тариф' : 'Сменить тариф'}</span>
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-3 border-t border-gray-200 dark:border-slate-700/60 text-xs">
                  <div>
                    <div className="text-gray-500 dark:text-slate-400 text-[11px]">Активных роботов:</div>
                    <div className="text-base font-bold text-gray-900 dark:text-white mt-0.5 font-mono">
                      {activeBotsCount} / {currentTariff.maxBotsLabel}
                    </div>
                  </div>
                  <div>
                    <div className="text-gray-500 dark:text-slate-400 text-[11px]">Демон 24/7:</div>
                    <div className="text-base font-bold text-emerald-600 dark:text-emerald-400 mt-0.5">
                      Включен
                    </div>
                  </div>
                  <div>
                    <div className="text-gray-500 dark:text-slate-400 text-[11px]">Частота котировок MOEX:</div>
                    <div className="text-base font-bold text-cyan-600 dark:text-cyan-400 mt-0.5">
                      Реальное время
                    </div>
                  </div>
                </div>
              </div>

              {/* Plan features grid */}
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-2">
                  Включенные возможности:
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                  {currentTariff.features.map((feature, idx) => (
                    <div key={idx} className="p-3 rounded-xl bg-gray-50/70 dark:bg-slate-800/60 border border-gray-200 dark:border-transparent flex items-center gap-2.5">
                      <Check className="w-4 h-4 text-emerald-500 shrink-0" />
                      <span className="text-gray-700 dark:text-slate-300">{feature}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          );
        })()}

        {/* Tab 5: Multi-Channel Notifications Settings */}
        {activeTab === 'notifications' && <NotificationSettingsTab />}

      </div>

      {/* Change Tariff Plan Modal */}
      <ChangePlanModal
        isOpen={isChangePlanOpen}
        onClose={() => setIsChangePlanOpen(false)}
        currentUser={currentUser}
        onPlanUpdated={onUserUpdate}
        onNavigateToBonusWallet={() => {
          setIsChangePlanOpen(false);
          setActiveTab('bonuses');
        }}
      />
    </div>
  );
};
