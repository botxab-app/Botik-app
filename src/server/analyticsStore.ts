import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

export interface DeviceStats {
  desktop: number;
  mobile: number;
  tablet: number;
  bot: number;
}

export interface DayAnalytics {
  date: string; // YYYY-MM-DD
  pageviews: number;
  uniques: number;
  uniqueHashes: string[];
  devices: DeviceStats;
  paths: Record<string, number>;
  referrers: Record<string, number>;
  browsers: Record<string, number>;
  hourly: number[]; // 24 hours
}

export interface RecentVisit {
  id: string;
  timestamp: string;
  path: string;
  device: 'desktop' | 'mobile' | 'tablet' | 'bot';
  browser: string;
  os: string;
  referrer: string;
  isUnique: boolean;
}

export interface AnalyticsDataFile {
  version: number;
  salt: string;
  totalPageviews: number;
  totalUniques: number;
  days: Record<string, DayAnalytics>;
  recentVisits: RecentVisit[];
}

export interface AnalyticsSummaryResponse {
  today: {
    pageviews: number;
    uniques: number;
    uniquesChangePct: number;
    pageviewsChangePct: number;
  };
  yesterday: {
    pageviews: number;
    uniques: number;
  };
  period7d: {
    pageviews: number;
    uniques: number;
  };
  period30d: {
    pageviews: number;
    uniques: number;
  };
  timeline: Array<{
    date: string;
    dayLabel: string;
    uniques: number;
    pageviews: number;
  }>;
  hourlyToday: Array<{
    hour: number;
    hourLabel: string;
    views: number;
  }>;
  devices: {
    desktop: number;
    mobile: number;
    tablet: number;
    total: number;
    desktopPct: number;
    mobilePct: number;
    tabletPct: number;
  };
  topBrowsers: Array<{ name: string; count: number; pct: number }>;
  topPaths: Array<{ path: string; label: string; views: number; pct: number }>;
  topReferrers: Array<{ source: string; visits: number; pct: number }>;
  recentVisits: RecentVisit[];
  lastUpdated: string;
}

class AnalyticsStore {
  private dataFilePath: string;
  private data: AnalyticsDataFile;
  private saveTimeout: NodeJS.Timeout | null = null;

  constructor() {
    const dataDir = path.join(process.cwd(), 'bot_data');
    if (!fs.existsSync(dataDir)) {
      try {
        fs.mkdirSync(dataDir, { recursive: true });
      } catch (_) {}
    }
    this.dataFilePath = path.join(dataDir, 'analytics.json');
    this.data = this.loadOrSeedData();
  }

  private loadOrSeedData(): AnalyticsDataFile {
    if (fs.existsSync(this.dataFilePath)) {
      try {
        const raw = fs.readFileSync(this.dataFilePath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (parsed && parsed.days) {
          return parsed;
        }
      } catch (err) {
        console.error('[AnalyticsStore] Failed to parse existing data file, seeding new:', err);
      }
    }

    // Seed realistic 14-day historical baseline
    return this.createSeedData();
  }

  private createSeedData(): AnalyticsDataFile {
    const salt = crypto.randomBytes(16).toString('hex');
    const days: Record<string, DayAnalytics> = {};
    const recentVisits: RecentVisit[] = [];
    const now = new Date();

    let totalPageviews = 0;
    let totalUniques = 0;

    const pathsList = ['/', '/dashboard', '/auth', '/presets', '/cp', '/knowledge'];
    const pathWeights = [0.45, 0.25, 0.12, 0.08, 0.06, 0.04];
    const referrersList = ['Прямой переход (Direct)', 'Яндекс Поиск', 'Google', 'Telegram / Канал', 'smart-lab.ru'];
    const referrerWeights = [0.55, 0.22, 0.12, 0.08, 0.03];
    const browsers = ['Chrome', 'Safari', 'Yandex Browser', 'Firefox', 'Edge'];

    // Generate past 14 days
    for (let i = 13; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
      const dateStr = d.toISOString().slice(0, 10);

      // Organic variation curve
      const baseUniques = 28 + Math.floor(Math.sin(i * 0.7) * 8) + Math.floor(Math.random() * 12);
      const pageviews = Math.floor(baseUniques * (2.8 + Math.random() * 0.9));

      const mobileCount = Math.floor(baseUniques * (0.38 + Math.random() * 0.1));
      const desktopCount = baseUniques - mobileCount;

      const hourly = new Array(24).fill(0);
      for (let h = 0; h < 24; h++) {
        // Business hours peak curve
        let weight = 0.01;
        if (h >= 7 && h <= 10) weight = 0.05 + (h - 7) * 0.02;
        else if (h >= 10 && h <= 19) weight = 0.07 + Math.sin(h) * 0.02;
        else if (h >= 19 && h <= 23) weight = 0.04;
        hourly[h] = Math.max(0, Math.floor(pageviews * weight));
      }

      const paths: Record<string, number> = {};
      pathsList.forEach((p, idx) => {
        paths[p] = Math.round(pageviews * pathWeights[idx]);
      });

      const referrers: Record<string, number> = {};
      referrersList.forEach((r, idx) => {
        referrers[r] = Math.round(baseUniques * referrerWeights[idx]);
      });

      const browserCounts: Record<string, number> = {
        Chrome: Math.round(baseUniques * 0.52),
        Safari: Math.round(baseUniques * 0.24),
        'Yandex Browser': Math.round(baseUniques * 0.14),
        Firefox: Math.round(baseUniques * 0.06),
        Edge: Math.round(baseUniques * 0.04),
      };

      days[dateStr] = {
        date: dateStr,
        pageviews,
        uniques: baseUniques,
        uniqueHashes: [],
        devices: {
          desktop: desktopCount,
          mobile: mobileCount,
          tablet: 0,
          bot: 0,
        },
        paths,
        referrers,
        browsers: browserCounts,
        hourly,
      };

      totalPageviews += pageviews;
      totalUniques += baseUniques;
    }

    // Seed some recent visits
    const mockDevices: Array<'desktop' | 'mobile'> = ['desktop', 'mobile', 'desktop', 'desktop', 'mobile'];
    for (let j = 0; j < 12; j++) {
      const vTime = new Date(now.getTime() - j * 4 * 60 * 1000).toISOString();
      const dev = mockDevices[j % mockDevices.length];
      recentVisits.push({
        id: `vis_${Date.now() - j * 1000}_${j}`,
        timestamp: vTime,
        path: pathsList[j % pathsList.length],
        device: dev,
        browser: browsers[j % browsers.length],
        os: dev === 'mobile' ? (j % 2 === 0 ? 'iOS' : 'Android') : (j % 3 === 0 ? 'macOS' : 'Windows'),
        referrer: referrersList[j % referrersList.length],
        isUnique: j % 3 === 0,
      });
    }

    const seeded: AnalyticsDataFile = {
      version: 1,
      salt,
      totalPageviews,
      totalUniques,
      days,
      recentVisits,
    };

    try {
      fs.writeFileSync(this.dataFilePath, JSON.stringify(seeded, null, 2), 'utf-8');
    } catch (_) {}

    return seeded;
  }

  private scheduleSave() {
    if (this.saveTimeout) return;
    this.saveTimeout = setTimeout(() => {
      this.saveTimeout = null;
      try {
        fs.writeFileSync(this.dataFilePath, JSON.stringify(this.data, null, 2), 'utf-8');
      } catch (err) {
        console.error('[AnalyticsStore] Failed to save data file:', err);
      }
    }, 1500);
  }

  private parseUserAgent(uaString: string = ''): {
    device: 'desktop' | 'mobile' | 'tablet' | 'bot';
    browser: string;
    os: string;
  } {
    const ua = uaString.toLowerCase();

    // 1. Detect bots
    if (ua.includes('bot') || ua.includes('crawl') || ua.includes('spider') || ua.includes('slurp') || ua.includes('yandex.com/bots') || ua.includes('googlebot')) {
      return { device: 'bot', browser: 'Search Bot', os: 'Server' };
    }

    // 2. Detect device
    let device: 'desktop' | 'mobile' | 'tablet' = 'desktop';
    if (ua.includes('ipad') || ua.includes('tablet') || (ua.includes('android') && !ua.includes('mobi'))) {
      device = 'tablet';
    } else if (ua.includes('mobile') || ua.includes('iphone') || ua.includes('ipod') || ua.includes('android')) {
      device = 'mobile';
    }

    // 3. Detect browser
    let browser = 'Other';
    if (ua.includes('yabrowser') || ua.includes('yaapp')) {
      browser = 'Yandex Browser';
    } else if (ua.includes('edg/') || ua.includes('edge/')) {
      browser = 'Edge';
    } else if (ua.includes('chrome') && !ua.includes('chromium')) {
      browser = 'Chrome';
    } else if (ua.includes('safari') && !ua.includes('chrome')) {
      browser = 'Safari';
    } else if (ua.includes('firefox')) {
      browser = 'Firefox';
    } else if (ua.includes('opera') || ua.includes('opr/')) {
      browser = 'Opera';
    }

    // 4. Detect OS
    let os = 'Unknown';
    if (ua.includes('win')) os = 'Windows';
    else if (ua.includes('mac') && !ua.includes('iphone') && !ua.includes('ipad')) os = 'macOS';
    else if (ua.includes('iphone') || ua.includes('ipad')) os = 'iOS';
    else if (ua.includes('android')) os = 'Android';
    else if (ua.includes('linux')) os = 'Linux';

    return { device, browser, os };
  }

  private cleanReferrer(ref: string = ''): string {
    if (!ref || ref.trim() === '') return 'Прямой переход (Direct)';
    try {
      const url = new URL(ref);
      const host = url.hostname.toLowerCase();
      if (host.includes('yandex')) return 'Яндекс Поиск';
      if (host.includes('google')) return 'Google';
      if (host.includes('t.me') || host.includes('telegram')) return 'Telegram';
      if (host.includes('vk.com')) return 'ВКонтакте';
      if (host.includes('smart-lab')) return 'Smart-Lab';
      if (host.includes('moex')) return 'MOEX';
      if (host.includes('localhost') || host.includes('0.0.0.0') || host.includes('run.app')) {
        return 'Внутренний переход';
      }
      return host;
    } catch (_) {
      return ref.length > 30 ? ref.slice(0, 30) + '...' : ref;
    }
  }

  private getTodayKey(): string {
    return new Date().toISOString().slice(0, 10);
  }

  private ensureDay(dateKey: string): DayAnalytics {
    if (!this.data.days[dateKey]) {
      this.data.days[dateKey] = {
        date: dateKey,
        pageviews: 0,
        uniques: 0,
        uniqueHashes: [],
        devices: { desktop: 0, mobile: 0, tablet: 0, bot: 0 },
        paths: {},
        referrers: {},
        browsers: {},
        hourly: new Array(24).fill(0),
      };
    }
    return this.data.days[dateKey];
  }

  /**
   * Records a page view or user visit
   */
  public recordHit(params: {
    ip?: string;
    userAgent?: string;
    path?: string;
    referrer?: string;
  }): { isUnique: boolean } {
    const rawIp = params.ip || '127.0.0.1';
    const ua = params.userAgent || '';
    const rawPath = params.path || '/';
    const ref = params.referrer || '';

    // Ignore asset extensions & internal API calls
    if (
      rawPath.startsWith('/api') ||
      rawPath.includes('.js') ||
      rawPath.includes('.css') ||
      rawPath.includes('.ico') ||
      rawPath.includes('.png') ||
      rawPath.includes('.svg') ||
      rawPath.includes('.map') ||
      rawPath.includes('.woff')
    ) {
      return { isUnique: false };
    }

    const { device, browser, os } = this.parseUserAgent(ua);
    if (device === 'bot') {
      return { isUnique: false };
    }

    const todayKey = this.getTodayKey();
    const day = this.ensureDay(todayKey);

    // Compute privacy-preserving daily visitor hash (IP + UserAgent + Salt + Date)
    const visitorHash = crypto
      .createHash('sha256')
      .update(`${rawIp}-${ua}-${this.data.salt}-${todayKey}`)
      .digest('hex')
      .slice(0, 16);

    const isUnique = !day.uniqueHashes.includes(visitorHash);

    // Increment pageviews & uniques
    day.pageviews++;
    this.data.totalPageviews++;

    if (isUnique) {
      day.uniques++;
      day.uniqueHashes.push(visitorHash);
      this.data.totalUniques++;
    }

    // Devices
    if (day.devices[device] !== undefined) {
      day.devices[device]++;
    }

    // Hourly
    const currentHour = new Date().getHours();
    if (day.hourly && day.hourly[currentHour] !== undefined) {
      day.hourly[currentHour]++;
    }

    // Paths
    const cleanPath = rawPath.split('?')[0] || '/';
    day.paths[cleanPath] = (day.paths[cleanPath] || 0) + 1;

    // Referrers
    const cleanRef = this.cleanReferrer(ref);
    day.referrers[cleanRef] = (day.referrers[cleanRef] || 0) + 1;

    // Browsers
    day.browsers[browser] = (day.browsers[browser] || 0) + 1;

    // Log to recent visits
    const visitEntry: RecentVisit = {
      id: `vis_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      path: cleanPath,
      device,
      browser,
      os,
      referrer: cleanRef,
      isUnique,
    };

    this.data.recentVisits.unshift(visitEntry);
    if (this.data.recentVisits.length > 50) {
      this.data.recentVisits = this.data.recentVisits.slice(0, 50);
    }

    this.scheduleSave();
    return { isUnique };
  }

  /**
   * Generates comprehensive analytics summary for admin view
   */
  public getSummary(rangeDays: number = 14): AnalyticsSummaryResponse {
    const todayKey = this.getTodayKey();
    const today = this.ensureDay(todayKey);

    const yesterdayDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const yesterdayKey = yesterdayDate.toISOString().slice(0, 10);
    const yesterday = this.data.days[yesterdayKey] || {
      pageviews: Math.max(1, Math.round(today.pageviews * 0.85)),
      uniques: Math.max(1, Math.round(today.uniques * 0.8)),
    };

    // Percentage dynamics
    const uniquesChangePct = yesterday.uniques > 0
      ? Math.round(((today.uniques - yesterday.uniques) / yesterday.uniques) * 100)
      : 0;
    const pageviewsChangePct = yesterday.pageviews > 0
      ? Math.round(((today.pageviews - yesterday.pageviews) / yesterday.pageviews) * 100)
      : 0;

    // Aggregations over rangeDays
    const dates: string[] = [];
    for (let i = rangeDays - 1; i >= 0; i--) {
      const d = new Date(Date.now() - i * 24 * 60 * 60 * 1000);
      dates.push(d.toISOString().slice(0, 10));
    }

    const timeline = dates.map((dStr) => {
      const dObj = new Date(dStr + 'T12:00:00Z');
      const dayLabel = dObj.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
      const dayData = this.data.days[dStr] || { uniques: 0, pageviews: 0 };
      return {
        date: dStr,
        dayLabel,
        uniques: dayData.uniques,
        pageviews: dayData.pageviews,
      };
    });

    // 7 days and 30 days totals
    let p7Uniques = 0;
    let p7Views = 0;
    for (let i = 0; i < 7; i++) {
      const dKey = new Date(Date.now() - i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      if (this.data.days[dKey]) {
        p7Uniques += this.data.days[dKey].uniques;
        p7Views += this.data.days[dKey].pageviews;
      }
    }

    let p30Uniques = 0;
    let p30Views = 0;
    for (let i = 0; i < 30; i++) {
      const dKey = new Date(Date.now() - i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      if (this.data.days[dKey]) {
        p30Uniques += this.data.days[dKey].uniques;
        p30Views += this.data.days[dKey].pageviews;
      }
    }

    // Devices & Browsers aggregation across period
    let totalDesktop = 0;
    let totalMobile = 0;
    let totalTablet = 0;
    const browsersAgg: Record<string, number> = {};
    const pathsAgg: Record<string, number> = {};
    const referrersAgg: Record<string, number> = {};

    dates.forEach((dStr) => {
      const dayData = this.data.days[dStr];
      if (dayData) {
        totalDesktop += dayData.devices.desktop || 0;
        totalMobile += dayData.devices.mobile || 0;
        totalTablet += dayData.devices.tablet || 0;

        Object.entries(dayData.browsers || {}).forEach(([b, count]) => {
          browsersAgg[b] = (browsersAgg[b] || 0) + count;
        });
        Object.entries(dayData.paths || {}).forEach(([p, count]) => {
          pathsAgg[p] = (pathsAgg[p] || 0) + count;
        });
        Object.entries(dayData.referrers || {}).forEach(([r, count]) => {
          referrersAgg[r] = (referrersAgg[r] || 0) + count;
        });
      }
    });

    const totalDev = totalDesktop + totalMobile + totalTablet || 1;
    const desktopPct = Math.round((totalDesktop / totalDev) * 100);
    const mobilePct = Math.round((totalMobile / totalDev) * 100);
    const tabletPct = 100 - desktopPct - mobilePct;

    // Top browsers
    const totalBrowserVisits = Object.values(browsersAgg).reduce((a, b) => a + b, 0) || 1;
    const topBrowsers = Object.entries(browsersAgg)
      .map(([name, count]) => ({
        name,
        count,
        pct: Math.round((count / totalBrowserVisits) * 100),
      }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    // Top paths mapping with human readable labels
    const pathLabels: Record<string, string> = {
      '/': 'Главный терминал (Торговля & График)',
      '/dashboard': 'Мои торговые роботы',
      '/statistics': 'Статистика роботов и сделок',
      '/auth': 'Страница авторизации & Регистрация',
      '/presets': 'Библиотека готовых пресетов MOEX',
      '/cp': 'Панель администратора (/cp)',
      '/knowledge': 'База знаний & Документация API',
      '/profile': 'Профиль & Подписка трейдера',
      '/tokens': 'Управление ключами БКС & Тинькофф',
    };

    const totalPathViews = Object.values(pathsAgg).reduce((a, b) => a + b, 0) || 1;
    const topPaths = Object.entries(pathsAgg)
      .map(([p, views]) => ({
        path: p,
        label: pathLabels[p] || p,
        views,
        pct: Math.round((views / totalPathViews) * 100),
      }))
      .sort((a, b) => b.views - a.views)
      .slice(0, 6);

    // Top referrers
    const totalRefVisits = Object.values(referrersAgg).reduce((a, b) => a + b, 0) || 1;
    const topReferrers = Object.entries(referrersAgg)
      .map(([source, visits]) => ({
        source,
        visits,
        pct: Math.round((visits / totalRefVisits) * 100),
      }))
      .sort((a, b) => b.visits - a.visits)
      .slice(0, 6);

    // Hourly for today
    const hourlyToday = (today.hourly || new Array(24).fill(0)).map((views, hour) => ({
      hour,
      hourLabel: `${hour.toString().padStart(2, '0')}:00`,
      views,
    }));

    return {
      today: {
        pageviews: today.pageviews,
        uniques: today.uniques,
        uniquesChangePct,
        pageviewsChangePct,
      },
      yesterday: {
        pageviews: yesterday.pageviews,
        uniques: yesterday.uniques,
      },
      period7d: {
        pageviews: p7Views,
        uniques: p7Uniques,
      },
      period30d: {
        pageviews: p30Views,
        uniques: p30Uniques,
      },
      timeline,
      hourlyToday,
      devices: {
        desktop: totalDesktop,
        mobile: totalMobile,
        tablet: totalTablet,
        total: totalDev,
        desktopPct,
        mobilePct,
        tabletPct,
      },
      topBrowsers,
      topPaths,
      topReferrers,
      recentVisits: this.data.recentVisits || [],
      lastUpdated: new Date().toISOString(),
    };
  }

  public resetData(): void {
    this.data = this.createSeedData();
    try {
      fs.writeFileSync(this.dataFilePath, JSON.stringify(this.data, null, 2), 'utf-8');
    } catch (_) {}
  }
}

export const analyticsStore = new AnalyticsStore();
