import React, { useState, useEffect } from 'react';
import {
  Sparkles,
  Plus,
  Trash2,
  Save,
  Eye,
  EyeOff,
  Monitor,
  Smartphone,
  ExternalLink,
  Compass,
  MousePointerClick,
  ArrowUp,
  ArrowDown,
  RotateCcw,
  CheckCircle2,
  AlertCircle,
  Layers,
  Palette,
  Box,
  Type,
} from 'lucide-react';
import {
  PromoBannerItem,
  PromoBannersConfig,
  BannerColorTheme,
  BannerIllustrationType,
  BannerInternalTarget,
} from '../../types/banner';
import { adminApiService } from '../../services/adminApiService';
import { bannerApiService } from '../../services/bannerApiService';
import {
  PromoBannerCard,
  BANNER_THEME_PALETTES,
  Banner3DIllustration,
} from '../Banners/PromoBannerCarousel';

interface AdminBannersViewProps {
  adminUserId: string;
}

const COLOR_OPTIONS: Array<{
  id: BannerColorTheme;
  label: string;
  desc: string;
  swatchStyle: string;
}> = [
  {
    id: 'purple',
    label: 'Фиолетовый неон',
    desc: 'Оригинальный стиль Veles',
    swatchStyle: 'linear-gradient(135deg, #1b0638 0%, #4c1d95 55%, #a855f7 100%)',
  },
  {
    id: 'emerald',
    label: 'Изумрудный профит',
    desc: 'Кибер-зеленый градиент',
    swatchStyle: 'linear-gradient(135deg, #04241e 0%, #065f46 55%, #10b981 100%)',
  },
  {
    id: 'blue',
    label: 'Синий океан',
    desc: 'Глубокий сапфир и неон',
    swatchStyle: 'linear-gradient(135deg, #071636 0%, #1e40af 55%, #38bdf8 100%)',
  },
  {
    id: 'amber',
    label: 'Золотой турнир',
    desc: 'Премиальный янтарь и золото',
    swatchStyle: 'linear-gradient(135deg, #271104 0%, #92400e 55%, #f59e0b 100%)',
  },
];

const ILLUSTRATION_OPTIONS: Array<{
  id: BannerIllustrationType;
  label: string;
  desc: string;
}> = [
  {
    id: 'trophy',
    label: 'Кубок и монеты',
    desc: 'Для турниров, конкурсов и топов',
  },
  {
    id: 'rocket',
    label: 'Ракета и графики',
    desc: 'Для стратегий, роста P&L и анонсов',
  },
  {
    id: 'gift',
    label: 'Подарок и кристаллы',
    desc: 'Для бонусов, акций и наград',
  },
  {
    id: 'shield',
    label: 'Щит и Алмаз PRO',
    desc: 'Для тарифов PRO и безопасности',
  },
];

const INTERNAL_TARGETS: Array<{ id: BannerInternalTarget; label: string }> = [
  { id: 'presets', label: 'Раздел «Маркетплейс»' },
  { id: 'bonuses', label: 'Раздел «Бонусный кошелек»' },
  { id: 'wizard', label: 'Раздел «Мастер создания робота»' },
  { id: 'pro_modal', label: 'Окно «Тарифы Plus / PRO»' },
  { id: 'token', label: 'Раздел «Мои токены брокеров»' },
  { id: 'statistics', label: 'Раздел «Статистика торговли»' },
  { id: 'knowledge', label: 'Раздел «База знаний»' },
  { id: 'donate', label: 'Окно «Поддержать проект»' },
];

export const AdminBannersView: React.FC<AdminBannersViewProps> = ({ adminUserId }) => {
  const [config, setConfig] = useState<PromoBannersConfig>(() =>
    bannerApiService.getCachedConfig()
  );
  const [selectedBannerId, setSelectedBannerId] = useState<string>(() => {
    const cached = bannerApiService.getCachedConfig();
    return cached.banners[0]?.id || '';
  });
  const [previewDevice, setPreviewDevice] = useState<'desktop' | 'mobile'>('desktop');
  const [loading, setLoading] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(
    null
  );

  useEffect(() => {
    let mounted = true;
    setLoading(true);
    adminApiService
      .getBanners(adminUserId)
      .then((data) => {
        if (!mounted || !data) return;
        setConfig(data);
        if (data.banners.length > 0 && !data.banners.some((b) => b.id === selectedBannerId)) {
          setSelectedBannerId(data.banners[0].id);
        }
      })
      .catch((err: any) => {
        if (mounted) {
          setFeedback({
            type: 'error',
            message: err.message || 'Не удалось загрузить настройки баннеров',
          });
        }
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });

    return () => {
      mounted = false;
    };
  }, [adminUserId]);

  const selectedBanner =
    config.banners.find((b) => b.id === selectedBannerId) || config.banners[0] || null;

  const updateSelectedBanner = (patch: Partial<PromoBannerItem>) => {
    if (!selectedBanner) return;
    setConfig((prev) => ({
      ...prev,
      banners: prev.banners.map((b) =>
        b.id === selectedBanner.id ? { ...b, ...patch, updatedAt: new Date().toISOString() } : b
      ),
    }));
  };

  const handleToggleBannerEnabled = (bannerId: string) => {
    setConfig((prev) => ({
      ...prev,
      banners: prev.banners.map((b) =>
        b.id === bannerId ? { ...b, enabled: !b.enabled, updatedAt: new Date().toISOString() } : b
      ),
    }));
  };

  const handleAddBanner = () => {
    const now = new Date().toISOString();
    const newId = `banner-${Date.now()}`;
    const newBanner: PromoBannerItem = {
      id: newId,
      titleLine1: 'Присоединяйтесь к команде BOTIK в битве за',
      titleLine2: 'призовой фонд 500 000 ₽ и бонусы PRO',
      badgeText: '',
      buttonText: 'Подробнее',
      showButton: true,
      actionType: 'internal',
      actionUrl: 'https://t.me/botik_support',
      internalTarget: 'presets',
      colorTheme: 'purple',
      illustration: 'trophy',
      enabled: true,
      showOnDashboard: true,
      showOnPresets: true,
      allowDismiss: false,
      order: config.banners.length,
      clicksCount: 0,
      createdAt: now,
      updatedAt: now,
    };

    setConfig((prev) => ({
      ...prev,
      banners: [...prev.banners, newBanner],
    }));
    setSelectedBannerId(newId);
  };

  const handleDeleteBanner = (bannerId: string) => {
    if (config.banners.length <= 1) return;
    const remaining = config.banners.filter((b) => b.id !== bannerId);
    setConfig((prev) => ({
      ...prev,
      banners: remaining.map((b, i) => ({ ...b, order: i })),
    }));
    if (selectedBannerId === bannerId && remaining.length > 0) {
      setSelectedBannerId(remaining[0].id);
    }
  };

  const handleMoveBanner = (index: number, direction: 'up' | 'down') => {
    const targetIdx = direction === 'up' ? index - 1 : index + 1;
    if (targetIdx < 0 || targetIdx >= config.banners.length) return;
    const nextList = [...config.banners];
    const temp = nextList[index];
    nextList[index] = nextList[targetIdx];
    nextList[targetIdx] = temp;
    setConfig((prev) => ({
      ...prev,
      banners: nextList.map((b, i) => ({ ...b, order: i })),
    }));
  };

  const handleSaveAll = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const saved = await adminApiService.updateBanners(adminUserId, config);
      setConfig(saved);
      bannerApiService.clearDismissedBanners();
      setFeedback({
        type: 'success',
        message: 'Настройки карусели и баннеров успешно сохранены! Изменения сразу видны на сайте.',
      });
    } catch (err: any) {
      setFeedback({
        type: 'error',
        message: err.message || 'Ошибка сохранения настроек баннеров',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleResetDefaults = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const reset = await adminApiService.resetBanners(adminUserId);
      setConfig(reset);
      if (reset.banners[0]) {
        setSelectedBannerId(reset.banners[0].id);
      }
      bannerApiService.clearDismissedBanners();
      setFeedback({
        type: 'success',
        message: 'Баннеры восстановлены к стандартным настройкам.',
      });
    } catch (err: any) {
      setFeedback({
        type: 'error',
        message: err.message || 'Не удалось сбросить баннеры',
      });
    } finally {
      setSaving(false);
    }
  };

  const totalClicks = config.banners.reduce((acc, b) => acc + (b.clicksCount || 0), 0);
  const activeCount = config.banners.filter((b) => b.enabled).length;

  return (
    <div className="space-y-6">
      {/* TOP GLOBAL BAR */}
      <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-gray-200 dark:border-slate-800 shadow-xs flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2.5 flex-wrap">
            <h2 className="text-base sm:text-lg font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <Sparkles className="w-5 h-5 text-purple-500" />
              <span>Управление каруселью промо-баннеров</span>
            </h2>
            <span
              className={`px-2.5 py-0.5 rounded-full text-xs font-bold ${
                config.carouselEnabled
                  ? 'bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300'
                  : 'bg-gray-200 dark:bg-slate-800 text-gray-600 dark:text-slate-400'
              }`}
            >
              {config.carouselEnabled ? `Активно (${activeCount} слайдов)` : 'Карусель скрыта'}
            </span>
            <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-indigo-50 dark:bg-indigo-950/70 text-indigo-600 dark:text-indigo-300 inline-flex items-center gap-1">
              <MousePointerClick className="w-3.5 h-3.5" />
              <span>Всего переходов: {totalClicks}</span>
            </span>
          </div>
          <p className="text-xs text-gray-500 dark:text-slate-400">
            Настройте 4 цвета, 4 3D-иллюстрации, две строки текста и действие кнопки для разделов «Панель роботов» и «Маркетплейс»
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {/* Global Show/Hide Switch */}
          <button
            type="button"
            onClick={() =>
              setConfig((prev) => ({ ...prev, carouselEnabled: !prev.carouselEnabled }))
            }
            className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
              config.carouselEnabled
                ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/60'
                : 'bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400 border-gray-200 dark:border-slate-700'
            }`}
          >
            {config.carouselEnabled ? (
              <>
                <Eye className="w-4 h-4 text-emerald-500" />
                <span>Карусель включена</span>
              </>
            ) : (
              <>
                <EyeOff className="w-4 h-4 text-gray-400" />
                <span>Карусель скрыта</span>
              </>
            )}
          </button>

          {/* Autoplay Interval Selector */}
          <div className="flex items-center gap-1.5 bg-gray-100 dark:bg-slate-800 px-3 py-1.5 rounded-xl border border-gray-200 dark:border-slate-700">
            <span className="text-xs text-gray-500 dark:text-slate-400">Автосмена:</span>
            <select
              value={config.autoplaySeconds}
              onChange={(e) =>
                setConfig((prev) => ({ ...prev, autoplaySeconds: Number(e.target.value) }))
              }
              className="bg-transparent text-xs font-bold text-gray-900 dark:text-white focus:outline-none cursor-pointer"
            >
              <option value={0} className="bg-white dark:bg-slate-900">
                Выкл
              </option>
              <option value={4} className="bg-white dark:bg-slate-900">
                4 сек
              </option>
              <option value={6} className="bg-white dark:bg-slate-900">
                6 сек
              </option>
              <option value={8} className="bg-white dark:bg-slate-900">
                8 сек
              </option>
              <option value={10} className="bg-white dark:bg-slate-900">
                10 сек
              </option>
            </select>
          </div>

          <button
            type="button"
            onClick={handleResetDefaults}
            disabled={saving}
            title="Сбросить к стандартным баннерам"
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium text-gray-600 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 transition-colors cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Сбросить</span>
          </button>

          <button
            type="button"
            onClick={handleSaveAll}
            disabled={saving || loading}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 active:scale-95 text-white font-bold text-xs shadow-sm shadow-indigo-500/20 transition-all disabled:opacity-50 cursor-pointer"
          >
            <Save className="w-4 h-4" />
            <span>{saving ? 'Сохранение...' : 'Сохранить изменения'}</span>
          </button>
        </div>
      </div>

      {/* FEEDBACK ALERT */}
      {feedback && (
        <div
          className={`p-3.5 rounded-xl border flex items-center justify-between gap-3 text-xs font-medium ${
            feedback.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-200'
              : 'bg-rose-50 dark:bg-rose-950/50 border-rose-200 dark:border-rose-800/60 text-rose-800 dark:text-rose-200'
          }`}
        >
          <div className="flex items-center gap-2">
            {feedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 text-rose-500 shrink-0" />
            )}
            <span>{feedback.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="underline opacity-75 hover:opacity-100 cursor-pointer"
          >
            Закрыть
          </button>
        </div>
      )}

      {/* LIVE INTERACTIVE PREVIEW (DESKTOP & MOBILE) */}
      {selectedBanner && (
        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-gray-200 dark:border-slate-800 shadow-xs space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
              <h3 className="text-xs sm:text-sm font-bold text-gray-900 dark:text-white uppercase tracking-wider">
                Живой предпросмотр выбранного слайда
              </h3>
              {!selectedBanner.enabled && (
                <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300">
                  Слайд сейчас скрыт
                </span>
              )}
            </div>

            <div className="inline-flex items-center gap-1 bg-gray-100 dark:bg-slate-800 p-1 rounded-xl self-start sm:self-auto">
              <button
                type="button"
                onClick={() => setPreviewDevice('desktop')}
                className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  previewDevice === 'desktop'
                    ? 'bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-2xs'
                    : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
                }`}
              >
                <Monitor className="w-3.5 h-3.5" />
                <span>Десктоп</span>
              </button>
              <button
                type="button"
                onClick={() => setPreviewDevice('mobile')}
                className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  previewDevice === 'mobile'
                    ? 'bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-2xs'
                    : 'text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-white'
                }`}
              >
                <Smartphone className="w-3.5 h-3.5" />
                <span>Смартфон (375px)</span>
              </button>
            </div>
          </div>

          <div
            className={`mx-auto transition-all duration-300 ${
              previewDevice === 'mobile'
                ? 'max-w-[375px] p-3 rounded-3xl bg-slate-950 border-4 border-slate-800 shadow-xl'
                : 'w-full'
            }`}
          >
            <PromoBannerCard
              banner={selectedBanner}
              totalSlides={config.banners.filter((b) => b.enabled).length || 2}
              activeSlideIndex={Math.max(
                0,
                config.banners.findIndex((b) => b.id === selectedBanner.id)
              )}
              onSelectSlide={(idx) => {
                const target = config.banners[idx];
                if (target) setSelectedBannerId(target.id);
              }}
              isPreview={true}
            />
          </div>
        </div>
      )}

      {/* MAIN EDITOR GRID: LEFT = SLIDES LIST, RIGHT = SLIDE SETTINGS */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* LEFT COLUMN: SLIDES IN CAROUSEL */}
        <div className="lg:col-span-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <Layers className="w-4 h-4 text-indigo-500" />
              <span>Слайды карусели ({config.banners.length})</span>
            </h3>
            <button
              type="button"
              onClick={handleAddBanner}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 hover:bg-indigo-600 text-indigo-600 dark:text-indigo-300 hover:text-white text-xs font-bold transition-all cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Добавить слайд</span>
            </button>
          </div>

          <div className="space-y-2.5">
            {config.banners.map((item, idx) => {
              const isSelected = item.id === selectedBanner?.id;
              const palette = BANNER_THEME_PALETTES[item.colorTheme] || BANNER_THEME_PALETTES.purple;
              return (
                <div
                  key={item.id}
                  onClick={() => setSelectedBannerId(item.id)}
                  className={`p-3.5 rounded-2xl border transition-all cursor-pointer ${
                    isSelected
                      ? 'bg-indigo-50/50 dark:bg-indigo-950/30 border-indigo-500 ring-1 ring-indigo-500/40 shadow-xs'
                      : 'bg-white dark:bg-slate-900 border-gray-200 dark:border-slate-800 hover:border-gray-300 dark:hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      {/* Mini Color Dot */}
                      <span
                        className="w-4 h-4 rounded-full shrink-0 border border-white/30 shadow-2xs"
                        style={{ background: palette.bgGradient }}
                      />
                      <div className="min-w-0">
                        <div className="text-xs font-bold text-gray-900 dark:text-white truncate">
                          Слайд #{idx + 1}: {item.titleLine1 || 'Без заголовка'}
                        </div>
                        <div className="text-[11px] text-gray-500 dark:text-slate-400 truncate">
                          {item.titleLine2}
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleToggleBannerEnabled(item.id);
                      }}
                      title={item.enabled ? 'Слайд активен (нажмите, чтобы скрыть)' : 'Слайд скрыт (нажмите, чтобы показать)'}
                      className={`px-2 py-1 rounded-lg text-[10px] font-bold shrink-0 transition-colors cursor-pointer ${
                        item.enabled
                          ? 'bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300'
                          : 'bg-gray-100 dark:bg-slate-800 text-gray-500 dark:text-slate-400'
                      }`}
                    >
                      {item.enabled ? 'Показан' : 'Скрыт'}
                    </button>
                  </div>

                  <div className="mt-3 pt-2.5 border-t border-gray-100 dark:border-slate-800/80 flex items-center justify-between gap-2 text-[10px] text-gray-500 dark:text-slate-400">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {item.showOnDashboard && (
                        <span className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-slate-800 font-medium">
                          Панель роботов
                        </span>
                      )}
                      {item.showOnPresets && (
                        <span className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-slate-800 font-medium">
                          Маркетплейс
                        </span>
                      )}
                      <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 font-semibold">
                        Кликов: {item.clicksCount || 0}
                      </span>
                    </div>

                    <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        onClick={() => handleMoveBanner(idx, 'up')}
                        disabled={idx === 0}
                        className="p-1 rounded hover:bg-gray-200 dark:hover:bg-slate-800 disabled:opacity-30 cursor-pointer"
                        title="Переместить выше"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleMoveBanner(idx, 'down')}
                        disabled={idx === config.banners.length - 1}
                        className="p-1 rounded hover:bg-gray-200 dark:hover:bg-slate-800 disabled:opacity-30 cursor-pointer"
                        title="Переместить ниже"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                      {config.banners.length > 1 && (
                        <button
                          type="button"
                          onClick={() => handleDeleteBanner(item.id)}
                          className="p-1 rounded text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/50 cursor-pointer"
                          title="Удалить слайд"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* RIGHT COLUMN: SELECTED SLIDE CONFIGURATION */}
        {selectedBanner && (
          <div className="lg:col-span-8 bg-white dark:bg-slate-900 p-5 sm:p-6 rounded-2xl border border-gray-200 dark:border-slate-800 shadow-xs space-y-6">
            {/* Section 1: Visibility & Placements */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-gray-100 dark:border-slate-800">
              <div>
                <h3 className="text-sm font-bold text-gray-900 dark:text-white">
                  Настройка слайда #{config.banners.findIndex((b) => b.id === selectedBanner.id) + 1}
                </h3>
                <p className="text-xs text-gray-500 dark:text-slate-400">
                  Укажите, где отображать этот баннер и активен ли он
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <label className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-slate-700 text-xs font-medium cursor-pointer">
                  <input
                    type="checkbox"
                    checked={selectedBanner.enabled}
                    onChange={(e) => updateSelectedBanner({ enabled: e.target.checked })}
                    className="rounded text-indigo-600 focus:ring-indigo-500"
                  />
                  <span className="font-bold text-gray-900 dark:text-white">Показывать слайд</span>
                </label>

                <label className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-slate-700 text-xs font-medium cursor-pointer">
                  <input
                    type="checkbox"
                    checked={selectedBanner.showOnDashboard}
                    onChange={(e) => updateSelectedBanner({ showOnDashboard: e.target.checked })}
                    className="rounded text-indigo-600 focus:ring-indigo-500"
                  />
                  <span className="text-gray-700 dark:text-slate-200">В «Панели роботов»</span>
                </label>

                <label className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-gray-50 dark:bg-slate-800/80 border border-gray-200 dark:border-slate-700 text-xs font-medium cursor-pointer">
                  <input
                    type="checkbox"
                    checked={selectedBanner.showOnPresets}
                    onChange={(e) => updateSelectedBanner({ showOnPresets: e.target.checked })}
                    className="rounded text-indigo-600 focus:ring-indigo-500"
                  />
                  <span className="text-gray-700 dark:text-slate-200">В «Маркетплейсе»</span>
                </label>
              </div>
            </div>

            {/* Section 2: Two Lines of Text + Optional Badge */}
            <div className="space-y-4">
              <h4 className="text-xs font-bold uppercase tracking-wider text-gray-400 dark:text-slate-400 flex items-center gap-1.5">
                <Type className="w-3.5 h-3.5 text-indigo-500" />
                <span>Две строки текста на баннере</span>
              </h4>

              <div className="grid grid-cols-1 gap-3.5">
                <div>
                  <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300 mb-1">
                    Первая строка текста (Заголовок 1)
                  </label>
                  <input
                    type="text"
                    value={selectedBanner.titleLine1}
                    onChange={(e) => updateSelectedBanner({ titleLine1: e.target.value })}
                    placeholder="Например: Присоединяйтесь к команде BOTIK в битве за"
                    maxLength={120}
                    className="w-full px-3.5 py-2 rounded-xl bg-gray-50 dark:bg-slate-800/90 border border-gray-200 dark:border-slate-700 text-sm font-semibold text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300 mb-1">
                    Вторая строка текста (Заголовок 2 / Сумма / Оффер)
                  </label>
                  <input
                    type="text"
                    value={selectedBanner.titleLine2}
                    onChange={(e) => updateSelectedBanner({ titleLine2: e.target.value })}
                    placeholder="Например: призовой фонд 500 000 ₽ и бонусы PRO"
                    maxLength={120}
                    className="w-full px-3.5 py-2 rounded-xl bg-gray-50 dark:bg-slate-800/90 border border-gray-200 dark:border-slate-700 text-sm font-semibold text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300 mb-1">
                      Мини-плашка над текстом (необязательно)
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        value={selectedBanner.badgeText || ''}
                        onChange={(e) => updateSelectedBanner({ badgeText: e.target.value })}
                        placeholder="Оставьте пустым как на скрине или укажите 🔥 АКЦИЯ"
                        maxLength={35}
                        className="w-full px-3.5 py-2 rounded-xl bg-gray-50 dark:bg-slate-800/90 border border-gray-200 dark:border-slate-700 text-xs text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                      {selectedBanner.badgeText && (
                        <button
                          type="button"
                          onClick={() => updateSelectedBanner({ badgeText: '' })}
                          className="px-2.5 py-2 rounded-xl bg-gray-100 dark:bg-slate-800 text-xs text-gray-500 hover:text-gray-900 dark:hover:text-white cursor-pointer"
                        >
                          Очистить
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="flex items-end">
                    <label className="w-full flex items-center gap-2.5 px-3.5 py-2 rounded-xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200 dark:border-slate-700/80 text-xs cursor-pointer">
                      <input
                        type="checkbox"
                        checked={selectedBanner.allowDismiss}
                        onChange={(e) => updateSelectedBanner({ allowDismiss: e.target.checked })}
                        className="rounded text-indigo-600 focus:ring-indigo-500"
                      />
                      <span className="text-gray-700 dark:text-slate-300">
                        Разрешить пользователю скрыть баннер крестиком (✕)
                      </span>
                    </label>
                  </div>
                </div>
              </div>
            </div>

            {/* Section 3: Button Text & Action Target */}
            <div className="space-y-4 pt-2 border-t border-gray-100 dark:border-slate-800">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold uppercase tracking-wider text-gray-400 dark:text-slate-400 flex items-center gap-1.5">
                  <MousePointerClick className="w-3.5 h-3.5 text-indigo-500" />
                  <span>Кнопка и переход по клику</span>
                </h4>

                <label className="inline-flex items-center gap-2 text-xs font-medium cursor-pointer">
                  <input
                    type="checkbox"
                    checked={selectedBanner.showButton}
                    onChange={(e) => updateSelectedBanner({ showButton: e.target.checked })}
                    className="rounded text-indigo-600 focus:ring-indigo-500"
                  />
                  <span className="text-gray-700 dark:text-slate-300">Отображать кнопку</span>
                </label>
              </div>

              {selectedBanner.showButton && (
                <div className="grid grid-cols-1 sm:grid-cols-12 gap-3.5">
                  <div className="sm:col-span-4">
                    <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300 mb-1">
                      Название кнопки
                    </label>
                    <input
                      type="text"
                      value={selectedBanner.buttonText}
                      onChange={(e) => updateSelectedBanner({ buttonText: e.target.value })}
                      placeholder="Подробнее / Learn more"
                      maxLength={40}
                      className="w-full px-3.5 py-2 rounded-xl bg-gray-50 dark:bg-slate-800/90 border border-gray-200 dark:border-slate-700 text-xs font-bold text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    />
                  </div>

                  <div className="sm:col-span-4">
                    <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300 mb-1">
                      Куда ведет кнопка
                    </label>
                    <div className="grid grid-cols-2 gap-1.5 p-1 bg-gray-100 dark:bg-slate-800 rounded-xl">
                      <button
                        type="button"
                        onClick={() => updateSelectedBanner({ actionType: 'internal' })}
                        className={`flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                          selectedBanner.actionType === 'internal'
                            ? 'bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-2xs'
                            : 'text-gray-500 dark:text-slate-400'
                        }`}
                      >
                        <Compass className="w-3.5 h-3.5" />
                        <span>Раздел</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => updateSelectedBanner({ actionType: 'url' })}
                        className={`flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                          selectedBanner.actionType === 'url'
                            ? 'bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-2xs'
                            : 'text-gray-500 dark:text-slate-400'
                        }`}
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        <span>Ссылка</span>
                      </button>
                    </div>
                  </div>

                  <div className="sm:col-span-4">
                    {selectedBanner.actionType === 'internal' ? (
                      <div>
                        <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300 mb-1">
                          Внутренний раздел сайта
                        </label>
                        <select
                          value={selectedBanner.internalTarget}
                          onChange={(e) =>
                            updateSelectedBanner({
                              internalTarget: e.target.value as BannerInternalTarget,
                            })
                          }
                          className="w-full px-3 py-2 rounded-xl bg-gray-50 dark:bg-slate-800/90 border border-gray-200 dark:border-slate-700 text-xs font-semibold text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500 cursor-pointer"
                        >
                          {INTERNAL_TARGETS.map((t) => (
                            <option
                              key={t.id}
                              value={t.id}
                              className="bg-white dark:bg-slate-900"
                            >
                              {t.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    ) : (
                      <div>
                        <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300 mb-1">
                          URL ссылки (Telegram / Сайт)
                        </label>
                        <input
                          type="url"
                          value={selectedBanner.actionUrl}
                          onChange={(e) => updateSelectedBanner({ actionUrl: e.target.value })}
                          placeholder="https://t.me/..."
                          className="w-full px-3.5 py-2 rounded-xl bg-gray-50 dark:bg-slate-800/90 border border-gray-200 dark:border-slate-700 text-xs text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                        />
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Section 4: 4 Color Themes Selector */}
            <div className="space-y-3 pt-2 border-t border-gray-100 dark:border-slate-800">
              <h4 className="text-xs font-bold uppercase tracking-wider text-gray-400 dark:text-slate-400 flex items-center gap-1.5">
                <Palette className="w-3.5 h-3.5 text-indigo-500" />
                <span>Цвет баннера (4 варианта на выбор)</span>
              </h4>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                {COLOR_OPTIONS.map((c) => {
                  const isActive = selectedBanner.colorTheme === c.id;
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => updateSelectedBanner({ colorTheme: c.id })}
                      className={`p-3 rounded-2xl border text-left transition-all cursor-pointer ${
                        isActive
                          ? 'border-indigo-500 ring-2 ring-indigo-500/30 bg-indigo-50/40 dark:bg-indigo-950/30'
                          : 'border-gray-200 dark:border-slate-800 hover:border-gray-300 dark:hover:border-slate-700 bg-gray-50/50 dark:bg-slate-800/40'
                      }`}
                    >
                      <div
                        className="w-full h-9 rounded-xl mb-2 border border-white/20 shadow-inner"
                        style={{ background: c.swatchStyle }}
                      />
                      <div className="text-xs font-bold text-gray-900 dark:text-white">
                        {c.label}
                      </div>
                      <div className="text-[10px] text-gray-500 dark:text-slate-400 mt-0.5">
                        {c.desc}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Section 5: 4 3D Illustrations Selector */}
            <div className="space-y-3 pt-2 border-t border-gray-100 dark:border-slate-800">
              <h4 className="text-xs font-bold uppercase tracking-wider text-gray-400 dark:text-slate-400 flex items-center gap-1.5">
                <Box className="w-3.5 h-3.5 text-indigo-500" />
                <span>3D-иллюстрация справа (4 варианта на выбор)</span>
              </h4>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                {ILLUSTRATION_OPTIONS.map((ill) => {
                  const isActive = selectedBanner.illustration === ill.id;
                  const activePalette =
                    BANNER_THEME_PALETTES[selectedBanner.colorTheme] ||
                    BANNER_THEME_PALETTES.purple;
                  return (
                    <button
                      key={ill.id}
                      type="button"
                      onClick={() => updateSelectedBanner({ illustration: ill.id })}
                      className={`p-3 rounded-2xl border text-left transition-all cursor-pointer ${
                        isActive
                          ? 'border-indigo-500 ring-2 ring-indigo-500/30 bg-indigo-50/40 dark:bg-indigo-950/30'
                          : 'border-gray-200 dark:border-slate-800 hover:border-gray-300 dark:hover:border-slate-700 bg-gray-50/50 dark:bg-slate-800/40'
                      }`}
                    >
                      <div
                        className="w-full h-20 rounded-xl mb-2 overflow-hidden flex items-center justify-center p-1 border border-white/10"
                        style={{ background: activePalette.bgGradient }}
                      >
                        <Banner3DIllustration
                          type={ill.id}
                          palette={activePalette}
                          uid={`picker-${ill.id}-${selectedBanner.colorTheme}`}
                        />
                      </div>
                      <div className="text-xs font-bold text-gray-900 dark:text-white">
                        {ill.label}
                      </div>
                      <div className="text-[10px] text-gray-500 dark:text-slate-400 mt-0.5 leading-tight">
                        {ill.desc}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
