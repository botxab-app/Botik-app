import express, { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { botProcessManager } from './botProcessManager';
import { shardHostManager, verifyInternalApiSecret } from './shardHostManager';
import { userStore, BotIdValidationError, MIN_PASSWORD_LENGTH, hashPassword } from './userStore';
import { passkeyService, PasskeyError, resolveWebAuthnContext } from './passkeyService';
import {
  devicePinService,
  DevicePinError,
  DEVICE_PIN_COOKIE_NAME,
  DEVICE_PIN_TTL_SECONDS,
  extractDeviceTokenFromCookieHeader,
  hashDeviceToken,
} from './devicePinService';
import {
  twoFactorService,
  TwoFactorError,
  getTwoFactorMethodLabel,
  isValidTwoFactorMethod,
  isValidActionPurpose,
  maskEmailFor2FA,
  TwoFactorMethod,
  TwoFactorActionPurpose,
} from './twoFactorService';
import { emailService } from './emailService';
import { analyticsStore } from './analyticsStore';
import { signSessionToken, verifySessionToken, getSessionTtlSeconds, SHORT_SESSION_TTL_MS, encryptSensitive, decryptSensitive, maskToken } from './cryptoService';
import { notificationDispatcher } from './notifications/notificationDispatcher';
import { telegramService } from './notifications/telegramService';
import { bonusService } from './bonusService';
import { dailyDigestService } from './notifications/dailyDigestService';
import { marketplaceService } from './marketplaceService';
import { presetFavoritesService } from './presetFavoritesService';
import { statisticsService } from './statisticsService';
import { bannerService } from './bannerService';
import { robokassaService } from './robokassaService';
import { backtestService, BacktestHttpError } from './backtestService';
import { backtestStore } from './backtestStore';
import { auditLogService } from './auditLogService';
import { isSameBroker, resolveMergedBrokerAccountId } from '../utils/brokerAccountHelpers';
import { createRateLimitMiddleware } from './securityMiddleware';
import {
  safeMaskedTokenForClient,
  sanitizeBotActionResponseForClient,
  sanitizeBotConfigForClient,
  sanitizeBotConfigsForClient,
  sanitizeBotProcessStatusForClient,
  sanitizeBotStateForClient,
  sanitizePublicBannersConfig,
  sanitizePublicLogBlock,
  sanitizePublicLogLine,
} from './responseSanitizer';

export const apiRouter = express.Router();

// Security: prevent browser/proxy/dump caching of private API responses by default
apiRouter.use((_req: Request, res: Response, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

// Route-specific large payload parsers (base64 banners, avatars, saved backtest snapshots)
apiRouter.use('/admin/banners', express.json({ limit: '15mb' }));
apiRouter.use('/banners', express.json({ limit: '15mb' }));
apiRouter.use('/user/profile', express.json({ limit: '10mb' }));
apiRouter.use('/backtests', express.json({ limit: '15mb' }));

// Global conservative default body limit for all remaining API endpoints
apiRouter.use(express.json({ limit: '512kb' }));
apiRouter.use(express.urlencoded({ extended: true, limit: '512kb' }));

// --- Security: In-memory Rate Limiting for Auth Endpoints ---
const authRateLimitMap = new Map<string, { count: number; resetAt: number }>();

/**
 * IP клиента для лимитов и журналов.
 *
 * Раньше брался ПЕРВЫЙ адрес из X-Forwarded-For — его задаёт сам клиент, поэтому любой обходил лимит
 * попыток входа, подставляя случайный заголовок. Nginx (`proxy_add_x_forwarded_for`) ДОПИСЫВАЕТ реальный
 * адрес клиента в КОНЕЦ списка, поэтому доверяем только последним TRUST_PROXY_HOPS адресам (по умолчанию 1)
 * и только если соединение пришло от самого прокси (loopback / частная сеть). Прямое соединение из
 * интернета — только адрес сокета, заголовок игнорируется.
 */
function isTrustedProxyAddress(addr: string): boolean {
  const a = (addr || '').replace(/^::ffff:/, '');
  return (
    a === '127.0.0.1' ||
    a === '::1' ||
    a.startsWith('10.') ||
    a.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(a)
  );
}

export function getClientIp(req: Request): string {
  const socketAddr = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  if (!isTrustedProxyAddress(socketAddr)) {
    return socketAddr || 'unknown';
  }
  const hops = Math.max(1, parseInt(process.env.TRUST_PROXY_HOPS || '1', 10) || 1);
  const xff = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (xff.length === 0) {
    const realIp = String(req.headers['x-real-ip'] || '').trim();
    return realIp || socketAddr || 'unknown';
  }
  // Последний адрес добавлен ближайшим доверенным прокси; при цепочке из N прокси — N-й с конца
  return xff[Math.max(0, xff.length - hops)] || socketAddr || 'unknown';
}

const MAX_INMEM_RATE_ENTRIES = 50_000;

function enforceBoundedMapSize<T extends { resetAt: number }>(map: Map<string, T>, now: number): void {
  if (map.size < MAX_INMEM_RATE_ENTRIES) return;
  for (const [k, v] of map.entries()) {
    if (now > v.resetAt) map.delete(k);
  }
  while (map.size >= MAX_INMEM_RATE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Лимит по произвольному ключу (email, действие и т.п.) — дополняет лимит по IP, чтобы перебор
 * с разных адресов по одному аккаунту тоже упирался в ограничение.
 */
const keyRateLimitMap = new Map<string, { count: number; resetAt: number }>();
function checkKeyRateLimit(key: string, maxAttempts: number, windowMs: number): boolean {
  const now = Date.now();
  const record = keyRateLimitMap.get(key);
  if (!record || now > record.resetAt) {
    if (!record) enforceBoundedMapSize(keyRateLimitMap, now);
    keyRateLimitMap.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (record.count >= maxAttempts) return false;
  record.count += 1;
  return true;
}

const KNOWN_DEFAULT_PASSWORDS = new Set(['admin1234', 'demo1234', 'plus1234', 'bcs1234']);
function isKnownDefaultPassword(password: string): boolean {
  if ((process.env.ALLOW_DEFAULT_PASSWORDS || '').trim().toLowerCase() === 'true') return false;
  return KNOWN_DEFAULT_PASSWORDS.has(String(password || ''));
}

function checkAuthRateLimit(req: Request, res: Response, maxAttempts = 10, windowMs = 60000, bucket = 'auth'): boolean {
  const ip = getClientIp(req);
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  const record = authRateLimitMap.get(key);

  if (!record || now > record.resetAt) {
    if (!record) enforceBoundedMapSize(authRateLimitMap, now);
    authRateLimitMap.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }

  if (record.count >= maxAttempts) {
    res.status(429).json({
      success: false,
      error: 'Слишком много попыток входа или запросов кода. Пожалуйста, подождите минуту перед следующей попыткой.'
    });
    return false;
  }

  record.count += 1;
  return true;
}

// Cleanup stale rate limit items every 5 minutes
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of authRateLimitMap.entries()) {
    if (now > v.resetAt) authRateLimitMap.delete(k);
  }
  for (const [k, v] of keyRateLimitMap.entries()) {
    if (now > v.resetAt) keyRateLimitMap.delete(k);
  }
}, 300000);
if (typeof cleanupTimer.unref === 'function') {
  cleanupTimer.unref();
}

/**
 * Extracts and verifies caller identity strictly from Authorization Bearer header, x-session-token header, or HttpOnly cookie.
 * Query-string sessionToken is intentionally rejected to prevent token leakage into server access logs and browser history.
 */
function resolveCallerUser(req: Request): { user: any | null; isCryptographicallyVerified: boolean } {
  const authHeader = req.headers['authorization'];
  let sessionToken = (authHeader && authHeader.startsWith('Bearer '))
    ? authHeader.slice(7).trim()
    : (req.headers['x-session-token'] as string) || '';

  if (!sessionToken && req.headers.cookie) {
    const match = req.headers.cookie.match(/(?:^|;\s*)botik_session=([^;]+)/);
    if (match) {
      try {
        sessionToken = decodeURIComponent(match[1]);
      } catch (_) {
        sessionToken = match[1];
      }
    }
  }

  if (sessionToken) {
    const verified = verifySessionToken(sessionToken);
    if (verified && verified.userId) {
      const u = userStore.findById(verified.userId) || userStore.findByEmail(verified.email);
      if (u) {
        // Instant session revocation: verify token version matches stored user's tokenVersion
        const userTokenVersion = u.tokenVersion || 0;
        const sessionTokenVersion = verified.tokenVersion || 0;
        if (sessionTokenVersion === userTokenVersion) {
          // Lazy subscription expiration check: auto-downgrade if 30-day period ended
          if (u.role !== 'admin' && u.role !== 'trader' && u.planExpiresAt) {
            const exp = new Date(u.planExpiresAt).getTime();
            if (!isNaN(exp) && exp < Date.now()) {
              userStore.downgradeExpiredUser(u.id);
            }
          }
          return { user: u, isCryptographicallyVerified: true };
        }
      }
    }
  }

  // Security: Unverified header/query spoofing is rejected. Only cryptographically verified callers are accepted.
  return { user: null, isCryptographicallyVerified: false };
}

/**
 * Sets cryptographically signed session in HttpOnly, SameSite cookie.
 * When persistent=true (default, "Remember me"): sets Max-Age to SESSION_TTL_HOURS (7 days).
 * When persistent=false: omits Max-Age so browser expires cookie on close (token inside expires in 8 hours).
 */
function setSessionCookie(res: Response, sessionToken: string, options?: { persistent?: boolean }): void {
  const isProd = process.env.NODE_ENV === 'production';
  const secureFlag = isProd ? '; Secure' : '';
  const persistent = options?.persistent !== false;
  const maxAgePart = persistent ? `; Max-Age=${getSessionTtlSeconds()}` : '';
  res.append('Set-Cookie', `botik_session=${encodeURIComponent(sessionToken)}; Path=/; HttpOnly; SameSite=Lax${maxAgePart}${secureFlag}`);
}

function clearSessionCookie(res: Response): void {
  const isProd = process.env.NODE_ENV === 'production';
  const secureFlag = isProd ? '; Secure' : '';
  res.append('Set-Cookie', `botik_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`);
}

function setDeviceCookie(res: Response, rawDeviceToken: string): void {
  const isProd = process.env.NODE_ENV === 'production';
  const secureFlag = isProd ? '; Secure' : '';
  res.append(
    'Set-Cookie',
    `${DEVICE_PIN_COOKIE_NAME}=${encodeURIComponent(rawDeviceToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${DEVICE_PIN_TTL_SECONDS}${secureFlag}`
  );
}

function clearDeviceCookie(res: Response): void {
  const isProd = process.env.NODE_ENV === 'production';
  const secureFlag = isProd ? '; Secure' : '';
  res.append(
    'Set-Cookie',
    `${DEVICE_PIN_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`
  );
}

// OWASP Security headers for all API routes
apiRouter.use((req: Request, res: Response, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  const isHttps =
    process.env.NODE_ENV === 'production' ||
    req.secure ||
    String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
  if (isHttps) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

const CSRF_EXEMPT_PATHS = new Set([
  '/notifications/telegram/webhook',
  '/robokassa/result',
  '/robokassa/success',
  '/robokassa/fail',
]);

function buildAllowedCsrfHosts(req: Request): Set<string> {
  const hostHeader = String(req.headers['host'] || '').split(',')[0].trim().toLowerCase();
  const socketAddr = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  // Trust X-Forwarded-Host strictly when the TCP connection comes from a trusted reverse proxy
  const forwardedHostHeader = isTrustedProxyAddress(socketAddr)
    ? String(req.headers['x-forwarded-host'] || '').split(',')[0].trim().toLowerCase()
    : '';

  const allowedHosts = new Set(
    [
      hostHeader,
      hostHeader.split(':')[0],
      forwardedHostHeader,
      forwardedHostHeader.split(':')[0],
    ].filter(Boolean)
  );

  if (allowedHosts.has('localhost') || allowedHosts.has('127.0.0.1') || allowedHosts.has('0.0.0.0')) {
    allowedHosts.add('localhost');
    allowedHosts.add('127.0.0.1');
  }

  return allowedHosts;
}

// --- OWASP CSRF Protection: Strict Same-Origin Guard (Sec-Fetch-Site, Origin & Referer validation) ---
// Protects all mutating endpoints (POST, PUT, DELETE, PATCH) including trading operations from CSRF attacks.
apiRouter.use((req: Request, res: Response, next) => {
  const method = req.method.toUpperCase();
  // Safe read-only HTTP methods, internal daemon calls, Telegram webhook, and Robokassa server/redirect callbacks are exempt
  if (
    ['GET', 'HEAD', 'OPTIONS'].includes(method) ||
    req.path.startsWith('/internal/') ||
    CSRF_EXEMPT_PATHS.has(req.path)
  ) {
    return next();
  }

  // 1. Check Sec-Fetch-Site (W3C Fetch Metadata):
  // Modern browsers set this header automatically and untamperably by client JS.
  // Reject both 'cross-site' AND 'same-site' (sibling subdomains could otherwise mount CSRF).
  const secFetchSiteRaw = req.headers['sec-fetch-site'];
  const secFetchSite = typeof secFetchSiteRaw === 'string' ? secFetchSiteRaw.toLowerCase().trim() : '';
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return res.status(403).json({
      success: false,
      error: 'Доступ заблокирован (CSRF / Cross-Origin Request Forbidden): запрос с внешнего или стороннего поддомена отклонен.'
    });
  }

  // 2. Check Origin header if present:
  const originRaw = req.headers['origin'];
  const originHeader = typeof originRaw === 'string' ? originRaw.trim() : '';
  if (originHeader) {
    try {
      const originUrl = new URL(originHeader);
      const originHost = originUrl.host.toLowerCase();
      const originHostname = originUrl.hostname.toLowerCase();
      const allowedHosts = buildAllowedCsrfHosts(req);

      if (!allowedHosts.has(originHost) && !allowedHosts.has(originHostname)) {
        return res.status(403).json({
          success: false,
          error: 'Доступ заблокирован (CSRF / Origin Mismatch): источник запроса не совпадает с доменом платформы.'
        });
      }
    } catch {
      return res.status(403).json({
        success: false,
        error: 'Доступ заблокирован: некорректный заголовок Origin.'
      });
    }
  }

  // 3. Fallback: If Origin is not present, check Referer header if available
  const refererRaw = req.headers['referer'];
  const refererHeader = typeof refererRaw === 'string' ? refererRaw.trim() : '';
  if (!originHeader && refererHeader) {
    try {
      const refererUrl = new URL(refererHeader);
      const refererHost = refererUrl.host.toLowerCase();
      const refererHostname = refererUrl.hostname.toLowerCase();
      const allowedHosts = buildAllowedCsrfHosts(req);

      if (!allowedHosts.has(refererHost) && !allowedHosts.has(refererHostname)) {
        return res.status(403).json({
          success: false,
          error: 'Доступ заблокирован (CSRF / Referer Mismatch): источник запроса не совпадает с доменом платформы.'
        });
      }
    } catch {
      return res.status(403).json({
        success: false,
        error: 'Доступ заблокирован: некорректный заголовок Referer.'
      });
    }
  }

  // 4. Fail-closed for cookie-authenticated mutating requests:
  // If authenticated via HttpOnly session cookie (without explicit Bearer/x-session-token header),
  // require at least one browser origin signal (Origin, Referer, or Sec-Fetch-Site: same-origin/none).
  const hasSessionCookie =
    typeof req.headers.cookie === 'string' &&
    /(?:^|;\s*)(?:botik_session|botik_device)=/.test(req.headers.cookie);
  const hasExplicitTokenHeader =
    (typeof req.headers['authorization'] === 'string' && req.headers['authorization'].startsWith('Bearer ')) ||
    Boolean(req.headers['x-session-token']);

  if (hasSessionCookie && !hasExplicitTokenHeader && !secFetchSite && !originHeader && !refererHeader) {
    return res.status(403).json({
      success: false,
      error: 'Доступ заблокирован (CSRF): для сессионных cookie-запросов требуется заголовок Origin, Referer или Sec-Fetch-Site.'
    });
  }

  next();
});

// Global API Rate Limiter (protects all public & authenticated API routes against scraping/abuse)
const globalApiLimiter = createRateLimitMiddleware({
  windowMs: 60_000,
  maxRequests: Number(process.env.API_RATE_LIMIT_PER_MIN || 300) || 300,
  keyGenerator: (req) => `api:${getClientIp(req)}`,
  skip: (req) =>
    req.path === '/health' ||
    req.path.startsWith('/internal/') ||
    req.path === '/notifications/stream' ||
    req.path.endsWith('/stream'),
  message: 'Превышен лимит запросов к API. Пожалуйста, подождите минуту.',
});
apiRouter.use(globalApiLimiter.middleware);

// 0. Lightweight liveness probe (no internal host or runtime details)
apiRouter.get('/health', (_req: Request, res: Response) => {
  res.json({ success: true, ok: true });
});

// 1. System info & status (authenticated; full host/shard details restricted to admin)
apiRouter.get('/system', (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация' });
    }

    const info = botProcessManager.getSystemInfo();
    if (caller.user.role !== 'admin') {
      return res.json({
        success: true,
        data: {
          activeProcessesCount: info.activeProcessesCount,
          serverUptime: info.serverUptime,
          hasPythonScript: true,
          hasConfigFile: true
        }
      });
    }

    res.json({
      success: true,
      data: {
        ...info,
        hasPythonScript: fs.existsSync(path.join(process.cwd(), 'martingale_v3.py')),
        hasConfigFile: fs.existsSync(path.join(process.cwd(), 'long_bot_config.json'))
      }
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

function isFortsClassCode(classCode?: string): boolean {
  const cc = (classCode || '').trim().toUpperCase();
  return cc === 'SPBFUT' || cc === 'RFUD' || cc === 'FORTS' || cc === 'FUT';
}

function getTodayMskIsoDate(): string {
  const now = new Date(Date.now() + 3 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}

function sanitizeMoexTicker(ticker: string): string {
  return String(ticker || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_.-]/g, '');
}

const FORTS_ASSET_LABELS: Record<string, string> = {
  SI: 'USD/RUB',
  CR: 'CNY/RUB',
  CNYRUBF: 'CNY/RUB (вечн.)',
  USDRUBF: 'USD/RUB (вечн.)',
  EURRUBF: 'EUR/RUB (вечн.)',
  IMOEXF: 'Индекс МосБиржи (вечн.)',
  GLDRUBF: 'Золото RUB (вечн.)',
  BR: 'Нефть Brent',
  NG: 'Природный газ',
  GD: 'Золото',
  SV: 'Серебро',
  PT: 'Платина',
  PD: 'Палладий',
  RI: 'Индекс РТС',
  MIX: 'Индекс МосБиржи',
  MXI: 'Мини МосБиржа',
  SR: 'Сбербанк (фьюч.)',
  GZ: 'Газпром (фьюч.)',
  LK: 'Лукойл (фьюч.)',
  EU: 'EUR/RUB',
  ED: 'EUR/USD',
  VB: 'ВТБ (фьюч.)',
  GK: 'Норникель (фьюч.)',
  YN: 'Яндекс (фьюч.)',
};

function parseFortsRowToSecurity(
  secCols: string[],
  secRow: any[],
  mktCols?: string[],
  mktRow?: any[]
) {
  const getSec = (name: string) => {
    const idx = secCols.indexOf(name);
    return idx !== -1 ? secRow[idx] : undefined;
  };
  const getMkt = (name: string) => {
    if (!mktCols || !mktRow) return undefined;
    const idx = mktCols.indexOf(name);
    return idx !== -1 ? mktRow[idx] : undefined;
  };

  const ticker = sanitizeMoexTicker(String(getSec('SECID') || ''));
  if (!ticker) return null;

  const shortName = getSec('SHORTNAME') ? String(getSec('SHORTNAME')) : ticker;
  const fullName = getSec('SECNAME') ? String(getSec('SECNAME')) : shortName;
  const minStepRaw = Number(getSec('MINSTEP'));
  const priceStep = Number.isFinite(minStepRaw) && minStepRaw > 0 ? minStepRaw : 1;
  const stepPriceRaw = Number(getSec('STEPPRICE'));
  const stepPrice = Number.isFinite(stepPriceRaw) && stepPriceRaw > 0 ? stepPriceRaw : undefined;
  const initMarginRaw = Number(getSec('INITIALMARGIN'));
  const initialMargin = Number.isFinite(initMarginRaw) && initMarginRaw > 0 ? initMarginRaw : undefined;
  const decimalsRaw = getSec('DECIMALS');
  const decimals = decimalsRaw !== undefined && decimalsRaw !== null ? Number(decimalsRaw) : undefined;
  const lastTradeDateRaw = getSec('LASTTRADEDATE') || getSec('MATDATE');
  const expirationDate = lastTradeDateRaw ? String(lastTradeDateRaw).slice(0, 10) : undefined;
  const basicAsset = getSec('ASSETCODE') ? String(getSec('ASSETCODE')).trim() : undefined;
  const prevSettleRaw = Number(getSec('PREVSETTLEPRICE') ?? getSec('PREVPRICE'));
  const prevPrice = Number.isFinite(prevSettleRaw) && prevSettleRaw > 0 ? prevSettleRaw : 0;

  let lastPrice = prevPrice > 0 ? prevPrice : 0;
  let changePct = 0;
  let highPrice = lastPrice > 0 ? lastPrice * 1.02 : 0;
  let lowPrice = lastPrice > 0 ? lastPrice * 0.98 : 0;
  let volume = 0;

  if (mktRow && mktCols) {
    for (const field of ['LAST', 'LCURRENTPRICE', 'SETTLEPRICE', 'MARKETPRICE', 'OPEN']) {
      const val = Number(getMkt(field));
      if (Number.isFinite(val) && val > 0) {
        lastPrice = val;
        break;
      }
    }

    const changeRaw = getMkt('LASTTOPREVPRICE');
    if (changeRaw !== undefined && changeRaw !== null && Number.isFinite(Number(changeRaw))) {
      changePct = Number(changeRaw);
    } else if (prevPrice > 0 && lastPrice > 0) {
      changePct = Number((((lastPrice - prevPrice) / prevPrice) * 100).toFixed(2));
    }

    const highRaw = Number(getMkt('HIGH'));
    const lowRaw = Number(getMkt('LOW'));
    const valTodayRaw = Number(getMkt('VALTODAY'));
    const volTodayRaw = Number(getMkt('VOLTODAY'));
    const openPosRaw = Number(getMkt('OPENPOSITION'));

    if (Number.isFinite(highRaw) && highRaw > 0) highPrice = highRaw;
    if (Number.isFinite(lowRaw) && lowRaw > 0) lowPrice = lowRaw;
    if (Number.isFinite(valTodayRaw) && valTodayRaw > 0) {
      volume = valTodayRaw;
    } else if (Number.isFinite(volTodayRaw) && volTodayRaw > 0) {
      volume = volTodayRaw;
    } else if (Number.isFinite(openPosRaw) && openPosRaw > 0) {
      volume = openPosRaw;
    }
  }

  const sector = (basicAsset && FORTS_ASSET_LABELS[basicAsset.toUpperCase()]) || basicAsset || 'FORTS';

  return {
    ticker,
    shortName,
    fullName,
    lotSize: 1,
    priceStep,
    scale: decimals,
    decimals,
    lastPrice,
    changePct,
    highPrice,
    lowPrice,
    volume,
    boardId: 'RFUD',
    classCode: 'SPBFUT',
    stepPrice,
    initialMargin,
    expirationDate,
    basicAsset,
    sector,
    isFutures: true,
    _openPosition: Number(getMkt('OPENPOSITION') || 0) || 0,
    _volToday: Number(getMkt('VOLTODAY') || 0) || 0,
  };
}

let fortsCatalogCache: { expiresAt: number; items: any[] } | null = null;

async function fetchMoexFortsCatalog(): Promise<any[]> {
  const now = Date.now();
  if (fortsCatalogCache && fortsCatalogCache.expiresAt > now && fortsCatalogCache.items.length > 0) {
    return fortsCatalogCache.items;
  }

  const url = 'https://iss.moex.com/iss/engines/futures/markets/forts/boards/rfud/securities.json?iss.meta=off&iss.only=securities,marketdata';
  const response = await fetch(url, {
    headers: { 'User-Agent': 'Botik-Martingale/3.0' },
    signal: AbortSignal.timeout(8000)
  });

  if (!response.ok) {
    throw new Error(`MOEX ISS FORTS returned status ${response.status}`);
  }

  const data: any = await response.json();
  const secData = data.securities;
  const mktData = data.marketdata;
  if (!secData?.columns || !Array.isArray(secData.data)) {
    return [];
  }

  const secCols = secData.columns as string[];
  const mktCols = (mktData?.columns || []) as string[];
  const mktByTicker = new Map<string, any[]>();

  if (mktData && Array.isArray(mktData.data)) {
    const mktSecIdIdx = mktCols.indexOf('SECID');
    for (const row of mktData.data) {
      const t = mktSecIdIdx !== -1 && row[mktSecIdIdx] ? String(row[mktSecIdIdx]).trim().toUpperCase() : '';
      if (t) mktByTicker.set(t, row);
    }
  }

  const todayIso = getTodayMskIsoDate();
  const secIdIdx = secCols.indexOf('SECID');
  const parsed: any[] = [];

  for (const row of secData.data) {
    const t = secIdIdx !== -1 && row[secIdIdx] ? String(row[secIdIdx]).trim().toUpperCase() : '';
    if (!t) continue;
    const sec = parseFortsRowToSecurity(secCols, row, mktCols, mktByTicker.get(t));
    if (!sec) continue;
    // Исключаем уже истекшие контракты (для вечных контрактов expirationDate обычно 2099/2100 или пусто)
    if (sec.expirationDate && sec.expirationDate < todayIso) continue;
    if (!sec.lastPrice || sec.lastPrice <= 0) continue;
    parsed.push(sec);
  }

  // Сортируем по реальной ликвидности FORTS (оборот VALTODAY, затем открытый интерес / объем контрактов)
  parsed.sort((a, b) => {
    const volDiff = (b.volume || 0) - (a.volume || 0);
    if (volDiff !== 0) return volDiff;
    const oiDiff = (b._openPosition || 0) - (a._openPosition || 0);
    if (oiDiff !== 0) return oiDiff;
    return (b._volToday || 0) - (a._volToday || 0);
  });

  const cleaned = parsed.map(({ _openPosition, _volToday, ...rest }) => rest);
  if (cleaned.length > 0) {
    fortsCatalogCache = {
      expiresAt: now + 60 * 1000,
      items: cleaned
    };
  }
  return cleaned;
}

async function fetchMoexFortsDirect(ticker: string) {
  const cleanTicker = sanitizeMoexTicker(ticker);
  if (!cleanTicker) return null;

  const url = `https://iss.moex.com/iss/engines/futures/markets/forts/boards/rfud/securities/${cleanTicker}.json?iss.meta=off`;
  const response = await fetch(url, {
    headers: { 'User-Agent': 'Botik-Martingale/3.0' },
    signal: AbortSignal.timeout(6000)
  });

  if (!response.ok) {
    throw new Error(`MOEX ISS FORTS returned status ${response.status}`);
  }

  const data: any = await response.json();
  const secData = data.securities;
  const mktData = data.marketdata;

  if (!secData || !secData.data || secData.data.length === 0) {
    return null;
  }

  const secCols = secData.columns as string[];
  const secRow = secData.data[0];
  const mktCols = (mktData?.columns || []) as string[];
  const mktRow = mktData?.data?.[0];

  const parsed = parseFortsRowToSecurity(secCols, secRow, mktCols, mktRow);
  if (!parsed) return null;
  const { _openPosition, _volToday, ...rest } = parsed;
  return rest;
}

// Helper function to fetch MOEX ISS security data (TQBR stocks or SPBFUT futures)
async function fetchMoexTickerDirect(ticker: string, classCode?: string) {
  const cleanTicker = sanitizeMoexTicker(ticker);
  if (!cleanTicker) return null;

  if (isFortsClassCode(classCode)) {
    return await fetchMoexFortsDirect(cleanTicker);
  }

  const url = `https://iss.moex.com/iss/engines/stock/markets/shares/boards/tqbr/securities/${cleanTicker}.json?iss.meta=off`;
  const response = await fetch(url, {
    headers: { 'User-Agent': 'Botik-Martingale/3.0' },
    signal: AbortSignal.timeout(6000)
  });

  if (!response.ok) {
    throw new Error(`MOEX ISS returned status ${response.status}`);
  }

  const data: any = await response.json();
  const secData = data.securities;
  const mktData = data.marketdata;

  if (!secData || !secData.data || secData.data.length === 0) {
    // Если класс не задан явно как TQBR, пробуем поискать контракт на срочном рынке FORTS
    if (!classCode || classCode.trim().toUpperCase() !== 'TQBR') {
      try {
        return await fetchMoexFortsDirect(cleanTicker);
      } catch (_) {
        return null;
      }
    }
    return null;
  }

  const secCols = secData.columns as string[];
  const secRow = secData.data[0];

  const lotSizeIdx = secCols.indexOf('LOTSIZE');
  const shortNameIdx = secCols.indexOf('SHORTNAME');
  const secNameIdx = secCols.indexOf('SECNAME');
  const minStepIdx = secCols.indexOf('MINSTEP');
  const decimalsIdx = secCols.indexOf('DECIMALS');
  const prevPriceIdx = secCols.indexOf('PREVPRICE');

  const prevPrice = prevPriceIdx !== -1 && secRow[prevPriceIdx] ? Number(secRow[prevPriceIdx]) : 0;
  let lastPrice = prevPrice > 0 ? prevPrice : 100;
  let changePct = 0;
  let highPrice = lastPrice * 1.02;
  let lowPrice = lastPrice * 0.98;
  let volume = 500000000;

  if (mktData && mktData.data && mktData.data.length > 0) {
    const mktCols = mktData.columns as string[];
    const mktRow = mktData.data[0];

    // Priority price candidates: LAST -> LCURRENTPRICE -> LCLOSEPRICE -> WAPRICE -> OPEN
    for (const field of ['LAST', 'LCURRENTPRICE', 'LCLOSEPRICE', 'WAPRICE', 'MARKETPRICE2', 'MARKETPRICETODAY', 'MARKETPRICE', 'OPEN']) {
      const idx = mktCols.indexOf(field);
      if (idx !== -1 && mktRow[idx] !== null && mktRow[idx] !== undefined && Number(mktRow[idx]) > 0) {
        lastPrice = Number(mktRow[idx]);
        break;
      }
    }

    const changeIdx = mktCols.indexOf('LASTTOPREVPRICE');
    const highIdx = mktCols.indexOf('HIGH');
    const lowIdx = mktCols.indexOf('LOW');
    const volIdx = mktCols.indexOf('VALTODAY');

    if (changeIdx !== -1 && mktRow[changeIdx] !== null && mktRow[changeIdx] !== undefined) {
      changePct = Number(mktRow[changeIdx]);
    } else if (prevPrice > 0 && lastPrice > 0) {
      changePct = Number((((lastPrice - prevPrice) / prevPrice) * 100).toFixed(2));
    }

    if (highIdx !== -1 && mktRow[highIdx]) highPrice = Number(mktRow[highIdx]);
    if (lowIdx !== -1 && mktRow[lowIdx]) lowPrice = Number(mktRow[lowIdx]);
    if (volIdx !== -1 && mktRow[volIdx]) volume = Number(mktRow[volIdx]);
  }

  const lotSize = lotSizeIdx !== -1 && secRow[lotSizeIdx] ? Number(secRow[lotSizeIdx]) : 1;
  const priceStep = minStepIdx !== -1 && secRow[minStepIdx] ? Number(secRow[minStepIdx]) : 0.01;
  const decimals = decimalsIdx !== -1 && secRow[decimalsIdx] ? Number(secRow[decimalsIdx]) : undefined;
  const shortName = shortNameIdx !== -1 && secRow[shortNameIdx] ? String(secRow[shortNameIdx]) : cleanTicker;
  const fullName = secNameIdx !== -1 && secRow[secNameIdx] ? String(secRow[secNameIdx]) : cleanTicker;

  return {
    ticker: cleanTicker,
    shortName,
    fullName,
    lotSize,
    priceStep,
    scale: decimals,
    decimals,
    lastPrice,
    changePct,
    highPrice,
    lowPrice,
    volume,
    boardId: 'TQBR',
    classCode: 'TQBR',
    isFutures: false,
  };
}

// MOEX: Live active FORTS futures catalog (RFUD / SPBFUT), sorted by liquidity
apiRouter.get('/moex/futures', async (req: Request, res: Response) => {
  try {
    const q = String(req.query.q || '').trim();
    const limitRaw = Number(req.query.limit || 24);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(100, limitRaw) : 24;

    const catalog = await fetchMoexFortsCatalog();
    let filtered = catalog;

    if (q) {
      const upperQ = q.toUpperCase();
      const lowerQ = q.toLowerCase();
      filtered = catalog.filter((item) =>
        item.ticker.toUpperCase().includes(upperQ) ||
        String(item.shortName || '').toLowerCase().includes(lowerQ) ||
        String(item.fullName || '').toLowerCase().includes(lowerQ) ||
        String(item.basicAsset || '').toUpperCase().includes(upperQ) ||
        String(item.sector || '').toLowerCase().includes(lowerQ)
      );
      filtered.sort((a, b) => {
        if (a.ticker === upperQ) return -1;
        if (b.ticker === upperQ) return 1;
        if (a.ticker.startsWith(upperQ) && !b.ticker.startsWith(upperQ)) return -1;
        if (!a.ticker.startsWith(upperQ) && b.ticker.startsWith(upperQ)) return 1;
        return (b.volume || 0) - (a.volume || 0);
      });
    }

    res.json({ success: true, data: filtered.slice(0, limit) });
  } catch (err: any) {
    console.warn('[MOEX Futures Catalog] Error:', err.message);
    res.json({ success: true, data: [] });
  }
});

// MOEX: Search securities by query (ticker or company name, optional market=forts / classCode=SPBFUT)
apiRouter.get('/moex/search', async (req: Request, res: Response) => {
  try {
    const q = (req.query.q as string || '').trim();
    const market = String(req.query.market || '').trim().toLowerCase();
    const classCode = String(req.query.classCode || '').trim().toUpperCase();
    const fortsOnly = market === 'forts' || isFortsClassCode(classCode);

    if (!q || q.length < 1) {
      return res.json({ success: true, data: [] });
    }

    if (fortsOnly) {
      const catalog = await fetchMoexFortsCatalog();
      const upperQ = q.toUpperCase();
      const lowerQ = q.toLowerCase();
      const matches = catalog
        .filter((item) =>
          item.ticker.toUpperCase().includes(upperQ) ||
          String(item.shortName || '').toLowerCase().includes(lowerQ) ||
          String(item.fullName || '').toLowerCase().includes(lowerQ) ||
          String(item.basicAsset || '').toUpperCase().includes(upperQ) ||
          String(item.sector || '').toLowerCase().includes(lowerQ)
        )
        .sort((a, b) => {
          if (a.ticker === upperQ) return -1;
          if (b.ticker === upperQ) return 1;
          if (a.ticker.startsWith(upperQ) && !b.ticker.startsWith(upperQ)) return -1;
          if (!a.ticker.startsWith(upperQ) && b.ticker.startsWith(upperQ)) return 1;
          return (b.volume || 0) - (a.volume || 0);
        })
        .slice(0, 15)
        .map((item) => ({
          ticker: item.ticker,
          shortName: item.shortName,
          fullName: item.fullName,
          boardId: 'RFUD',
          classCode: 'SPBFUT',
          group: 'futures_forts',
          stepPrice: item.stepPrice,
          initialMargin: item.initialMargin,
          expirationDate: item.expirationDate,
          basicAsset: item.basicAsset,
          lastPrice: item.lastPrice,
          isFutures: true,
        }));

      return res.json({ success: true, data: matches });
    }

    const url = `https://iss.moex.com/iss/securities.json?q=${encodeURIComponent(q)}&engine=stock&market=shares&iss.meta=off`;
    const response = await fetch(url, {
      headers: { 'User-Agent': 'Botik-Martingale/3.0' },
      signal: AbortSignal.timeout(5000)
    });

    if (!response.ok) {
      return res.json({ success: true, data: [] });
    }

    const data: any = await response.json();
    const secData = data.securities;
    if (!secData || !secData.data || !Array.isArray(secData.data)) {
      return res.json({ success: true, data: [] });
    }

    const cols = secData.columns as string[];
    const secIdIdx = cols.indexOf('secid');
    const shortNameIdx = cols.indexOf('shortname');
    const nameIdx = cols.indexOf('name');
    const isTradedIdx = cols.indexOf('is_traded');
    const boardIdx = cols.indexOf('primary_boardid');
    const groupIdx = cols.indexOf('group');

    const results: Array<{
      ticker: string;
      shortName: string;
      fullName: string;
      boardId: string;
      group: string;
      classCode?: string;
    }> = [];

    const seenTickers = new Set<string>();

    for (const row of secData.data) {
      const ticker = secIdIdx !== -1 && row[secIdIdx] ? String(row[secIdIdx]).toUpperCase().trim() : '';
      if (!ticker || seenTickers.has(ticker)) continue;

      const isTraded = isTradedIdx !== -1 ? Number(row[isTradedIdx]) : 1;
      // Skip inactive securities
      if (isTraded === 0) continue;

      const boardId = boardIdx !== -1 && row[boardIdx] ? String(row[boardIdx]).toUpperCase().trim() : '';
      // Strictly keep only TQBR board for stock robots (Antigeil / Multik)
      if (boardId !== 'TQBR') continue;

      const shortName = shortNameIdx !== -1 && row[shortNameIdx] ? String(row[shortNameIdx]) : ticker;
      const fullName = nameIdx !== -1 && row[nameIdx] ? String(row[nameIdx]) : shortName;
      const group = groupIdx !== -1 && row[groupIdx] ? String(row[groupIdx]) : 'stock_shares';

      seenTickers.add(ticker);
      results.push({
        ticker,
        shortName,
        fullName,
        boardId: 'TQBR',
        classCode: 'TQBR',
        group
      });
    }

    // Sort: exact matches first, then ticker prefix matches, then others
    const upperQ = q.toUpperCase();
    results.sort((a, b) => {
      if (a.ticker === upperQ && b.ticker !== upperQ) return -1;
      if (b.ticker === upperQ && a.ticker !== upperQ) return 1;
      if (a.ticker.startsWith(upperQ) && !b.ticker.startsWith(upperQ)) return -1;
      if (!a.ticker.startsWith(upperQ) && b.ticker.startsWith(upperQ)) return 1;
      return 0;
    });

    res.json({ success: true, data: results.slice(0, 12) });
  } catch (err: any) {
    console.warn('[MOEX Search] Error:', err.message);
    res.json({ success: true, data: [] });
  }
});

// MOEX: Single ticker quote (?classCode=TQBR|SPBFUT)
apiRouter.get('/moex/ticker/:ticker', async (req: Request, res: Response) => {
  try {
    const ticker = req.params.ticker;
    const classCode = typeof req.query.classCode === 'string' ? req.query.classCode.trim().toUpperCase() : undefined;
    const info = await fetchMoexTickerDirect(ticker, classCode);
    if (!info) {
      return res.status(404).json({
        success: false,
        message: `Тикер ${ticker} не найден на MOEX${classCode ? ` (${classCode})` : ''}`
      });
    }
    res.json({ success: true, data: info });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// MOEX: Batch quotes for multiple tickers (?tickers=SBER,SiM6&classCodes=SBER:TQBR,SiM6:SPBFUT)
const MAX_MOEX_QUOTES_TICKERS = 30;
apiRouter.get('/moex/quotes', async (req: Request, res: Response) => {
  const clientIp = getClientIp(req);
  if (!checkKeyRateLimit(`moex_quotes:${clientIp}`, 60, 60000)) {
    return res.status(429).json({
      success: false,
      error: 'Превышен лимит запросов котировок MOEX. Повторите попытку через минуту.'
    });
  }
  try {
    const tickersParam = req.query.tickers as string;
    if (!tickersParam) {
      return res.json({ success: true, data: {} });
    }

    const rawTickers = Array.from(
      new Set(
        tickersParam
          .split(',')
          .map((t) => sanitizeMoexTicker(t))
          .filter((t) => Boolean(t) && /^[A-Z0-9._-]{1,20}$/.test(t))
      )
    );
    if (rawTickers.length > MAX_MOEX_QUOTES_TICKERS) {
      return res.status(400).json({
        success: false,
        error: `Слишком много тикеров в одном запросе (максимум ${MAX_MOEX_QUOTES_TICKERS}).`
      });
    }

    const classCodeByTicker: Record<string, string> = {};
    const classCodesParam = typeof req.query.classCodes === 'string' ? req.query.classCodes : '';
    if (classCodesParam) {
      for (const pair of classCodesParam.split(',').slice(0, MAX_MOEX_QUOTES_TICKERS)) {
        const [rawT, rawCc] = pair.split(':');
        const t = sanitizeMoexTicker(rawT || '');
        const cc = String(rawCc || '').trim().toUpperCase();
        if (t && cc && /^[A-Z0-9_]{2,16}$/.test(cc)) {
          classCodeByTicker[t] = cc;
        }
      }
    }

    const results: Record<string, any> = {};

    await Promise.all(
      rawTickers.map(async (t) => {
        try {
          const info = await fetchMoexTickerDirect(t, classCodeByTicker[t]);
          if (info) {
            results[t] = info;
          }
        } catch (_) {}
      })
    );

    res.json({ success: true, data: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Кэш сканирования живых «осиротевших» процессов в bot_data/*/bot.pid (раз в 15 с вместо каждого GET /api/bots)
interface OrphanBotEntry {
  id: string;
  ticker: string;
  name: string;
  userId?: string;
  userEmail?: string;
  rawConfig?: any;
}
const ORPHAN_SCAN_TTL_MS = 15_000;
let orphanScanCache: { ts: number; entries: OrphanBotEntry[] } = { ts: 0, entries: [] };

function getAliveOrphanBotEntries(): OrphanBotEntry[] {
  const now = Date.now();
  if (now - orphanScanCache.ts < ORPHAN_SCAN_TTL_MS) {
    return orphanScanCache.entries;
  }

  const entries: OrphanBotEntry[] = [];
  const botDataDir = path.join(process.cwd(), 'bot_data');
  if (fs.existsSync(botDataDir)) {
    try {
      const dirs = fs.readdirSync(botDataDir);
      for (const d of dirs) {
        const pidPath = path.join(botDataDir, d, 'bot.pid');
        if (!fs.existsSync(pidPath)) continue;
        let isAlive = false;
        try {
          const p = parseInt(fs.readFileSync(pidPath, 'utf-8').trim(), 10);
          if (p && botProcessManager.isPidAlive(p)) isAlive = true;
        } catch (_) {}

        if (!isAlive) continue;

        let ticker = 'TQBR';
        let name = `Робот ${d}`;
        let userId: string | undefined;
        let userEmail: string | undefined;
        let rawConfig: any;
        const cfgPath = path.join(botDataDir, d, 'config.json');
        if (fs.existsSync(cfgPath)) {
          try {
            const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
            rawConfig = cfg;
            if (cfg.ticker) ticker = cfg.ticker;
            if (cfg.name) name = cfg.name;
            if (cfg.userId) userId = String(cfg.userId);
            if (cfg.userEmail) userEmail = String(cfg.userEmail);
          } catch (_) {}
        }
        entries.push({ id: d, ticker, name, userId, userEmail, rawConfig });
      }
    } catch (_) {}
  }

  orphanScanCache = { ts: now, entries };
  return entries;
}

const managedOwnerCache = new Map<
  string,
  { ts: number; ticker: string; name: string; userId?: string; userEmail?: string; rawConfig?: any }
>();

function getCachedManagedBotOwner(managedId: string): {
  ticker: string;
  name: string;
  userId?: string;
  userEmail?: string;
  rawConfig?: any;
} | null {
  const now = Date.now();
  const cached = managedOwnerCache.get(managedId);
  if (cached && now - cached.ts < ORPHAN_SCAN_TTL_MS) {
    return cached;
  }

  const cfgPath = path.join(process.cwd(), 'bot_data', managedId, 'config.json');
  if (!fs.existsSync(cfgPath)) {
    managedOwnerCache.set(managedId, {
      ts: now,
      ticker: 'TQBR',
      name: `Робот ${managedId}`,
    });
    return null;
  }
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
    const entry = {
      ts: now,
      ticker: cfg.ticker || 'TQBR',
      name: cfg.name || `Робот ${managedId}`,
      userId: cfg.userId ? String(cfg.userId) : undefined,
      userEmail: cfg.userEmail ? String(cfg.userEmail) : undefined,
      rawConfig: cfg,
    };
    managedOwnerCache.set(managedId, entry);
    if (managedOwnerCache.size > 2000) {
      for (const [k, v] of managedOwnerCache.entries()) {
        if (now - v.ts >= ORPHAN_SCAN_TTL_MS) {
          managedOwnerCache.delete(k);
        }
      }
    }
    return entry;
  } catch (_) {
    return null;
  }
}

// 2. Get status for caller's bots only (Admin Fleet uses /api/admin/fleet)
apiRouter.get('/bots', (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.json({ success: true, data: [] });
    }

    const callerId = caller.user.id;
    const callerEmailLower = caller.user.email?.toLowerCase();

    const userBotMap = new Map<string, { id: string; ticker: string; name: string }>();
    const profileBots = Array.isArray(caller.user.bots) ? caller.user.bots : [];
    for (const b of profileBots) {
      if (b && b.id) {
        userBotMap.set(b.id, {
          id: b.id,
          ticker: b.ticker || 'TQBR',
          name: b.name || `Робот ${b.id}`,
        });
      }
    }

    // Проверяем активные процессы менеджера (с кэшированием владельца на 15 с — без чтения диска по чужим роботам)
    for (const managedId of botProcessManager.getManagedBotIds()) {
      if (userBotMap.has(managedId)) continue;
      const meta = getCachedManagedBotOwner(managedId);
      if (!meta) continue;
      const isOwned =
        meta.userId === callerId ||
        (callerEmailLower && meta.userEmail?.toLowerCase() === callerEmailLower);
      if (isOwned) {
        userBotMap.set(managedId, {
          id: managedId,
          ticker: meta.ticker,
          name: meta.name,
        });
        if (meta.rawConfig) {
          userStore.addOrUpdateBot(callerId, meta.rawConfig);
        }
      }
    }

    // Проверяем кэшированный (15 с) скан живых процессов bot_data/*/bot.pid для автоподхвата роботов владельца
    for (const orphan of getAliveOrphanBotEntries()) {
      if (userBotMap.has(orphan.id)) continue;
      const isOwned =
        orphan.userId === callerId ||
        (callerEmailLower && orphan.userEmail?.toLowerCase() === callerEmailLower);
      if (isOwned) {
        userBotMap.set(orphan.id, {
          id: orphan.id,
          ticker: orphan.ticker,
          name: orphan.name,
        });
        if (orphan.rawConfig) {
          userStore.addOrUpdateBot(callerId, orphan.rawConfig);
        }
      }
    }

    const isAdminCaller = caller.user.role === 'admin';
    const statuses = Array.from(userBotMap.values()).map((c) =>
      sanitizeBotProcessStatusForClient(
        botProcessManager.getBotProcessStatusCached(c.id, c.ticker, c.name),
        { isAdmin: isAdminCaller }
      )
    );

    res.json({ success: true, data: statuses });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2.1 Internal bot state sync (Python -> PostgreSQL)
/**
 * Внутренние маршруты Node <-> Python. Только по общему секрету X-Internal-Secret.
 * Доверять адресу 127.0.0.1 нельзя: за Nginx на том же сервере ВСЕ внешние запросы приходят с loopback,
 * а X-Forwarded-For подделывается клиентом.
 */
function requireInternalSecret(req: Request, res: Response): boolean {
  if (verifyInternalApiSecret(req.headers['x-internal-secret'])) return true;
  res.status(403).json({ success: false, error: 'Forbidden: internal API only' });
  return false;
}

apiRouter.post('/internal/bots/:id/state', async (req: Request, res: Response) => {
  try {
    if (!requireInternalSecret(req, res)) return;
    const botId = req.params.id;
    const state = req.body;
    if (!botId || !state || typeof state !== 'object') {
      return res.status(400).json({ success: false, error: 'Invalid payload' });
    }

    if (
      state.bot_type !== 'futures' &&
      state.position_open &&
      typeof state.current_quantity === 'number' &&
      state.current_quantity > 1 &&
      typeof state.average_price === 'number' &&
      state.average_price > 0 &&
      typeof state.last_price === 'number' &&
      state.last_price > 0
    ) {
      const dev = Math.abs(state.average_price - state.last_price) / state.last_price;
      if (dev > 0.25 && Math.abs(state.average_price * state.current_quantity - state.last_price) / state.last_price <= 0.15) {
        const fixedAvg = Number((state.average_price * state.current_quantity).toFixed(4));
        state.average_price = fixedAvg;
        state.last_trade_price = fixedAvg;
        state.current_invested = Number((state.current_quantity * fixedAvg).toFixed(2));
      }
    }

    await userStore.updateBotStateInPostgres(botId, state);

    // Also mirror to isolated workdir state.json as local buffer
    let workdir = '';
    try {
      workdir = botProcessManager.getBotWorkdir(botId);
    } catch (_) {
      workdir = '';
    }
    if (workdir && fs.existsSync(workdir)) {
      try {
        fs.writeFileSync(path.join(workdir, 'state.json'), JSON.stringify(state, null, 2), 'utf-8');
      } catch (_) {}
    }

    return res.json({ success: true, persisted: 'postgresql' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

apiRouter.get('/internal/bots/:id/state', async (req: Request, res: Response) => {
  try {
    if (!requireInternalSecret(req, res)) return;
    const botId = req.params.id;
    const state = await userStore.getBotStateFromPostgres(botId);
    if (state) {
      return res.json({ success: true, state });
    }
    return res.status(404).json({ success: false, error: 'State not found in database' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 3. Start bot process
apiRouter.post('/bots/:id/start', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({
        success: false,
        message: 'Требуется авторизация для запуска торгового робота'
      });
    }

    const botId = req.params.id;
    const body = req.body || {};
    const user = (caller.user.role === 'admin' && (body.userId || req.headers['x-user-id']))
      ? (userStore.findByEmailOrId(body.userId || (req.headers['x-user-id'] as string)) || caller.user)
      : caller.user;

    // BOLA / IDOR Verification: ensure caller owns this bot or is admin
    if (caller.user.role !== 'admin') {
      const ownsBot = Array.isArray(caller.user.bots) && caller.user.bots.some(b => b.id === botId);
      if (!ownsBot) {
        return res.status(403).json({
          success: false,
          message: 'Доступ запрещен: вы можете запускать только собственных роботов (BOLA/IDOR protection).'
        });
      }
    }

    // Determine bot type
    let botType = body.botType;
    if (!botType && user && Array.isArray(user.bots)) {
      const userBot = user.bots.find(b => b.id === botId);
      if (userBot?.botType) botType = userBot.botType;
    }
    if (!botType) {
      const botCfgPath = path.join(botProcessManager.getBotWorkdir(botId), 'config.json');
      if (fs.existsSync(botCfgPath)) {
        try {
          const cfg = JSON.parse(fs.readFileSync(botCfgPath, 'utf-8'));
          if (cfg.botType) botType = cfg.botType;
        } catch (_) {}
      }
    }

    // Role verification: Multik and Futures robots can ONLY be started by 'pro' or 'admin' users
    if (botType === 'multik' || botType === 'futures') {
      const userRole = user?.role || 'trader';
      const isAllowed = userRole === 'pro' || userRole === 'admin';
      if (!isAllowed) {
        const label = botType === 'futures' ? '«Futures» (фьючерсы FORTS)' : '«Multik» (мультистратегия)';
        return res.status(403).json({
          success: false,
          message: `Запуск робота ${label} доступен только для пользователей тарифа PRO и Администратор. Ваш текущий тариф — «${userRole === 'plus' ? 'Plus' : 'Базовый'}». Перейдите на тариф PRO для запуска.`
        });
      }
    }

    if (user) {
      let maxRunning = 1;
      if (user.role === 'pro' || user.role === 'admin') {
        maxRunning = Infinity;
      } else if (user.role === 'plus') {
        maxRunning = 5;
      }

      if (maxRunning !== Infinity) {
        const userBotIds = new Set(Array.isArray(user.bots) ? user.bots.map(b => b.id) : []);
        userBotIds.add(botId);

        const fleet = botProcessManager.getAllFleetProcesses();
        const currentRunningUserBots = fleet.filter(
          p => userBotIds.has(p.botId) && p.botId !== botId
        ).length;

        if (currentRunningUserBots >= maxRunning) {
          return res.status(403).json({
            success: false,
            message: `Превышен лимит одновременного запуска роботов (${maxRunning} шт.) для тарифа «${user.role === 'plus' ? 'Plus (Расширенный)' : 'Трейдер'}». Перейдите на тариф Plus (до 5 ботов) или PRO для снятия ограничений.`
          });
        }
      }
    }

    const savedBot = Array.isArray(user?.bots) ? user.bots.find((b: any) => b.id === botId) : undefined;
    const resolvedTicker = body.ticker || savedBot?.ticker || 'SBER';
    const resolvedName = body.name || savedBot?.name || `Робот ${resolvedTicker}`;

    if (user?.id) {
      try {
        const saveRes = userStore.addOrUpdateBot(user.id, {
          id: botId,
          ...body,
          userId: user.id,
          userEmail: user.email,
          ticker: resolvedTicker,
          name: resolvedName
        });
        if (saveRes.settingsChanged) {
          botProcessManager.clearLogs(botId);
        }
      } catch (_) {}
    }

    const resolvedBroker = body.broker || savedBot?.broker;
    const hasIncomingBrokerAccountId = Object.prototype.hasOwnProperty.call(body, 'brokerAccountId');
    const resolvedBrokerAccountId = resolveMergedBrokerAccountId({
      incomingBroker: body.broker,
      savedBroker: savedBot?.broker,
      incomingAccountId: body.brokerAccountId,
      hasIncomingAccountId: hasIncomingBrokerAccountId,
      savedAccountId: savedBot?.brokerAccountId,
    });
    const brokerChanged = Boolean(
      body.broker && savedBot?.broker && !isSameBroker(body.broker, savedBot.broker)
    );
    const hasIncomingKeyId = Object.prototype.hasOwnProperty.call(body, 'keyId');
    const resolvedKeyId = hasIncomingKeyId
      ? (body.keyId || '')
      : (brokerChanged ? '' : savedBot?.keyId);

    const result = await botProcessManager.startBot({
      id: botId,
      ...savedBot,
      ...body,
      userId: user?.id,
      userEmail: user?.email,
      ticker: resolvedTicker,
      name: resolvedName,
      E: body.E !== undefined ? body.E : savedBot?.E,
      P: body.P !== undefined ? body.P : savedBot?.P,
      Z: body.Z !== undefined ? body.Z : savedBot?.Z,
      C: body.C !== undefined ? body.C : savedBot?.C,
      riskMode: body.riskMode !== undefined ? body.riskMode : savedBot?.riskMode,
      orderType: body.orderType || savedBot?.orderType,
      broker: resolvedBroker,
      keyId: resolvedKeyId,
      brokerAccountId: resolvedBrokerAccountId,
      token: body.refreshToken || body.token
    });
    if (result.success && user?.id) {
      bonusService.awardActivity(user.id, 'FIRST_BOT_LAUNCH').catch(() => {});
      auditLogService.record({
        action: 'bot.started',
        actorUserId: user.id,
        actorEmail: user.email,
        targetId: botId,
        ip: getClientIp(req),
        outcome: 'success',
        metadata: { ticker: resolvedTicker, broker: body.broker || savedBot?.broker || 'bcs' },
      });
    }
    res.json(sanitizeBotActionResponseForClient(result, { isAdmin: caller.user.role === 'admin' }));
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 4. Stop bot process
apiRouter.post('/bots/:id/stop', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({
        success: false,
        message: 'Требуется авторизация для остановки робота'
      });
    }

    const botId = req.params.id;

    // BOLA / IDOR check on bot stopping
    if (caller.user.role !== 'admin') {
      const ownsBot = Array.isArray(caller.user.bots) && caller.user.bots.some(b => b.id === botId);
      if (!ownsBot) {
        return res.status(403).json({
          success: false,
          message: 'Доступ запрещен: вы можете останавливать только собственных роботов (BOLA/IDOR protection).'
        });
      }
    }

    const result = await botProcessManager.stopBot(botId);
    auditLogService.record({
      action: 'bot.stopped',
      actorUserId: caller.user.id,
      actorEmail: caller.user.email,
      targetId: botId,
      ip: getClientIp(req),
      outcome: result.success ? 'success' : 'failure',
    });
    res.json(sanitizeBotActionResponseForClient(result, { isAdmin: caller.user.role === 'admin' }));
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 5. Start all bots
apiRouter.post('/bots/start-all', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({
        success: false,
        message: 'Требуется авторизация для запуска группы роботов'
      });
    }

    const incomingBots = req.body.bots || [];
    const user = (caller.user.role === 'admin' && (req.headers['x-user-id'] || req.body.userId))
      ? (userStore.findByEmailOrId((req.headers['x-user-id'] as string) || req.body.userId) || caller.user)
      : caller.user;

    // BOLA / IDOR protection: non-admins can only start bots belonging to their own account
    let bots = incomingBots;
    if (caller.user.role !== 'admin') {
      const callerBotIds = new Set(Array.isArray(caller.user.bots) ? caller.user.bots.map((b: any) => b.id) : []);
      bots = incomingBots.filter((b: any) => callerBotIds.has(b.id));
    }

    let maxRunning = 1;
    if (user) {
      if (user.role === 'pro' || user.role === 'admin') {
        maxRunning = Infinity;
      } else if (user.role === 'plus') {
        maxRunning = 5;
      }
    }

    const fleet = botProcessManager.getAllFleetProcesses();
    const userBotIds = new Set(user && Array.isArray(user.bots) ? user.bots.map(b => b.id) : bots.map((b: any) => b.id));
    let runningCount = fleet.filter(p => userBotIds.has(p.botId)).length;

    const results: any[] = [];
    let skippedDueToLimit = 0;
    let skippedDueToMultikPro = 0;
    const isProOrAdmin = user && (user.role === 'pro' || user.role === 'admin');

    for (const b of bots) {
      // Check Multik / Futures restriction: only PRO and Admin users can run Multik / Futures
      if ((b.botType === 'multik' || b.botType === 'futures') && !isProOrAdmin) {
        skippedDueToMultikPro++;
        const label = b.botType === 'futures' ? '«Futures»' : '«Multik»';
        results.push({
          id: b.id,
          success: false,
          message: `Пропущен: робот ${label} (${b.name || b.ticker}) доступен для запуска только на тарифах PRO и Администратор`
        });
        continue;
      }

      const alreadyRunning = fleet.some(p => p.botId === b.id);
      if (alreadyRunning) {
        results.push({ id: b.id, success: true, message: 'Уже запущен' });
        continue;
      }

      if (runningCount >= maxRunning) {
        skippedDueToLimit++;
        results.push({
          id: b.id,
          success: false,
          message: `Пропущен: достигнут лимит в ${maxRunning} одновременно работающих роботов для тарифа «${user?.role === 'plus' ? 'Plus' : 'Трейдер'}»`
        });
        continue;
      }

      const resStart = await botProcessManager.startBot({
        ...b,
        id: b.id,
        userId: user?.id,
        userEmail: user?.email,
        token: b.keyId ? undefined : (b.refreshToken || b.token || req.body.token),
      });
      if (resStart.success) {
        runningCount++;
        if (user?.id) {
          bonusService.awardActivity(user.id, 'FIRST_BOT_LAUNCH').catch(() => {});
        }
      }
      results.push({
        id: b.id,
        ...sanitizeBotActionResponseForClient(resStart, { isAdmin: caller.user.role === 'admin' }),
      });
    }

    let message = `Запущено процессов: ${results.filter(r => r.success).length}`;
    if (skippedDueToLimit > 0) {
      message += `. Пропущено из-за лимита тарифа (${maxRunning} шт.): ${skippedDueToLimit}`;
    }
    if (skippedDueToMultikPro > 0) {
      message += `. Пропущено Multik / Futures (требуется PRO): ${skippedDueToMultikPro}`;
    }

    res.json({ success: true, results, message, skippedDueToLimit, skippedDueToMultikPro });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 6. Stop all bots (scoped to caller unless admin)
apiRouter.post('/bots/stop-all', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация для управления процессами роботов' });
    }

    if (caller.user.role === 'admin') {
      const result = await botProcessManager.stopAll();
      return res.json({ success: true, ...result, message: `[Администратор] Остановлено ${result.count} процессов роботов.` });
    }

    const userBots = Array.isArray(caller.user.bots) ? caller.user.bots : [];
    let count = 0;
    for (const b of userBots) {
      if (b && b.id) {
        const stopped = await botProcessManager.stopBot(b.id);
        if (stopped?.success) count++;
      }
    }
    res.json({ success: true, count, message: `Остановлено ваших роботов: ${count}.` });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 7. Get logs for specific bot
apiRouter.get('/bots/:id/logs', (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация для просмотра логов' });
    }
    const botId = req.params.id;

    // BOLA / IDOR protection: only owner or admin can read bot logs
    if (caller.user.role !== 'admin') {
      const ownsBot = Array.isArray(caller.user.bots) && caller.user.bots.some(b => b.id === botId);
      if (!ownsBot) {
        return res.status(403).json({ success: false, error: 'Доступ к логам чужого робота запрещен (BOLA/IDOR protection)' });
      }
    }

    const limit = parseInt(req.query.limit as string) || 100;
    const rawLogs = botProcessManager.getLogs(botId, limit);
    const logs = caller.user.role === 'admin'
      ? rawLogs
      : rawLogs.map((entry: any) => ({
          ...entry,
          message: sanitizePublicLogLine(entry?.message),
        }));
    res.json({ success: true, data: logs });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 7b. Download full log file for specific bot
apiRouter.get('/bots/:id/logs/download', (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация для скачивания логов' });
    }
    const botId = req.params.id;

    // BOLA / IDOR protection
    if (caller.user.role !== 'admin') {
      const ownsBot = Array.isArray(caller.user.bots) && caller.user.bots.some(b => b.id === botId);
      if (!ownsBot) {
        return res.status(403).json({ success: false, error: 'Доступ к логам чужого робота запрещен (BOLA/IDOR protection)' });
      }
    }

    const rawContent = botProcessManager.getFullLogContent(botId);
    const safeContent = caller.user.role === 'admin'
      ? rawContent
      : sanitizePublicLogBlock(rawContent);
    const filename = `bot_${String(botId).replace(/[^a-zA-Z0-9._-]/g, '_')}_full.log`;

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(safeContent || `[${new Date().toISOString()}] Журнал выполнения робота ${botId} пуст.`);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 8. Clear logs
apiRouter.post('/bots/:id/clear-logs', (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация для очистки логов' });
    }
    const botId = req.params.id;

    // BOLA / IDOR protection
    if (caller.user.role !== 'admin') {
      const ownsBot = Array.isArray(caller.user.bots) && caller.user.bots.some(b => b.id === botId);
      if (!ownsBot) {
        return res.status(403).json({ success: false, error: 'Запрещено очищать логи чужого робота (BOLA/IDOR protection)' });
      }
    }

    botProcessManager.clearLogs(botId);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Helper to write config files with strict chmod 600 permissions
function writeSecureJsonSync(filePath: string, data: any): void {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch (_) {}
}

// 9. Sync/Save long_bot_config.json
apiRouter.post('/config/sync', (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация' });
    }

    const configData = req.body;
    const configPath = path.join(process.cwd(), 'long_bot_config.json');
    // Общий long_bot_config.json (наследие однопользовательской версии) пишет только администратор:
    // иначе любой пользователь перезаписывал его своими роботами и токеном, а /config/read отдавал его всем.
    if (caller.user && caller.user.role === 'admin') {
      writeSecureJsonSync(configPath, configData);
    }
    
    // Also if userId is attached, save to that user (strictly scoped to caller unless admin)
    const targetUserId = (caller.user.role === 'admin' && configData && configData.userId)
      ? configData.userId
      : caller.user.id;

    if (configData) {
      userStore.saveUserData(
        targetUserId,
        {
          bots: configData.bots,
          globalRefreshToken: configData.refresh_token
        },
        {
          onBotSettingsChanged: (changedBotId) => {
            botProcessManager.clearLogs(changedBotId);
          }
        }
      );
    }

    res.json({ success: true, message: 'Файл long_bot_config.json сохранен на диске' });
  } catch (err: any) {
    res.status(err instanceof BotIdValidationError ? 400 : 500).json({ success: false, error: err.message });
  }
});

// 9b. Get user data (bots, token, presets) - Cross-device sync
apiRouter.get('/user/data', (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Только зарегистрированный пользователь имеет доступ к настройкам' });
    }

    const requestedId = (req.query.userId as string) || (req.headers['x-user-id'] as string) || (req.query.email as string);
    // BOLA / IDOR protection: non-admin cannot read other users' configurations
    if (caller.user.role !== 'admin' && requestedId && requestedId !== caller.user.id && requestedId.toLowerCase() !== caller.user.email.toLowerCase()) {
      return res.status(403).json({ success: false, error: 'Доступ к чужим настройкам запрещен (BOLA/IDOR protection)' });
    }

    const userId = (caller.user.role === 'admin' && requestedId) ? requestedId : caller.user.id;

    const userData = userStore.getUserData(userId);
    if (!userData) {
      return res.status(404).json({ success: false, error: 'Пользователь не найден' });
    }

    // Auto-heal: Ensure all active running processes belonging to this user are present in bots array
    // and enrich any missing parameters from workdir config.json / state.json
    const userBots = (userData.bots || []).map((b: any) =>
      b && b.id ? userStore.mergeBotConfigPreservingDefined({}, b, b.id) : b
    );
    const fleet = botProcessManager.getAllFleetProcesses();
    for (const fp of fleet) {
      if (!userBots.some((b: any) => b.id === fp.botId)) {
        const cfgPath = path.join(process.cwd(), 'bot_data', fp.botId, 'config.json');
        if (fs.existsSync(cfgPath)) {
          try {
            const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
            // Strict ownership matching: only add if explicitly owned by this user
            const isOwner =
              (cfg.userId && cfg.userId === userId) ||
              (cfg.userEmail && cfg.userEmail.toLowerCase() === caller.user.email.toLowerCase());

            if (isOwner) {
              const fullCfg = userStore.mergeBotConfigPreservingDefined({}, cfg, fp.botId);
              userBots.push(fullCfg);
              userStore.addOrUpdateBot(userId, fullCfg);
            }
          } catch (_) {}
        }
      }
    }

    res.json({
      success: true,
      bots: userBots,
      // For security against XSS: return safe status and masked token ••••••••abcd
      hasToken: userData.hasToken,
      maskedToken: userData.maskedToken,
      globalRefreshToken: userData.maskedToken,
      maskedBrokerTokens: userData.maskedBrokerTokens,
      brokerKeys: userData.brokerKeys,
      customPresets: userData.customPresets || [],
      user: userData.user
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 9c. Save user data (bots, token, presets) - Cross-device sync
apiRouter.post('/user/data', (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Только зарегистрированный пользователь может изменять настройки' });
    }

    const { userId, email, bots, globalRefreshToken, customPresets } = req.body || {};
    const target = userId || email;

    // BOLA / IDOR protection: cannot modify another user's profile
    if (caller.user.role !== 'admin' && target && target !== caller.user.id && target.toLowerCase() !== caller.user.email.toLowerCase()) {
      return res.status(403).json({ success: false, error: 'Запрещено изменять настройки другого пользователя (BOLA/IDOR protection)' });
    }

    const identifier = (caller.user.role === 'admin' && target) ? target : caller.user.id;

    const updated = userStore.saveUserData(
      identifier,
      {
        bots,
        globalRefreshToken,
        customPresets
      },
      {
        onBotSettingsChanged: (changedBotId) => {
          botProcessManager.clearLogs(changedBotId);
        }
      }
    );

    if (!updated) {
      return res.status(401).json({ success: false, error: 'Пользователь не найден. Пожалуйста, выполните вход' });
    }

    if (Array.isArray(customPresets)) {
      if (customPresets.length > 0) {
        bonusService.awardActivity(updated.id, 'CREATE_PRESET').catch(() => {});
        marketplaceService.syncUserMarketplacePresets(updated.id);
      }
      const validCustomIds = new Set<string>(
        customPresets
          .map((p: any) => (p && typeof p.id === 'string' ? p.id.trim() : ''))
          .filter(Boolean)
      );
      presetFavoritesService.pruneUserCustomFavorites(updated.id, validCustomIds).catch(() => {});
    }

    // Sync to long_bot_config.json for active Python runners (with AES-256-GCM encrypted token & 0600 permissions)
    if (updated.bots && Array.isArray(updated.bots)) {
      const configPath = path.join(process.cwd(), 'long_bot_config.json');
      const rawToken = userStore.getDecryptedToken(updated.id);
      const encryptedToken = encryptSensitive(rawToken);
      const payload = {
        refresh_token: encryptedToken,
        userId: updated.id,
        userEmail: updated.email,
        bots: updated.bots.map((c: any) => ({
          ...c,
          id: c.id,
          name: c.name,
          ticker: c.ticker,
          classCode: 'TQBR',
          token: encryptedToken
        }))
      };
      // Общий long_bot_config.json (наследие однопользовательской версии) пишет только администратор:
      // иначе любой пользователь перезаписывал его своими роботами и токеном, а /config/read отдавал его всем.
      if (caller.user && caller.user.role === 'admin') {
        writeSecureJsonSync(configPath, payload);
      }
    }

    const decryptedGlobal = userStore.getDecryptedToken(updated.id);
    const safeMasked = safeMaskedTokenForClient(decryptedGlobal, maskToken);
    res.json({
      success: true,
      message: 'Конфигурация роботов успешно сохранена в базе данных',
      bots: sanitizeBotConfigsForClient(updated.bots),
      hasToken: Boolean(decryptedGlobal && decryptedGlobal.length > 10),
      maskedToken: safeMasked,
      globalRefreshToken: safeMasked,
      user: userStore.sanitize(updated)
    });
  } catch (err: any) {
    res.status(err instanceof BotIdValidationError ? 400 : 500).json({ success: false, error: err.message });
  }
});

// 9d. Create or Update single Bot for Registered User
apiRouter.post('/user/bots', (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Только зарегистрированный пользователь может создавать или изменять настройки роботов' });
    }

    const target = req.body?.userId || req.body?.email;
    // BOLA / IDOR protection
    if (caller.user.role !== 'admin' && target && target !== caller.user.id && target.toLowerCase() !== caller.user.email.toLowerCase()) {
      return res.status(403).json({ success: false, error: 'Запрещено создавать или изменять роботов другого пользователя (BOLA/IDOR protection)' });
    }

    const userId = (caller.user.role === 'admin' && target) ? target : caller.user.id;

    const botConfig = req.body?.bot || req.body;
    const result = userStore.addOrUpdateBot(userId, botConfig);
    if (!result.success) {
      return res.status(400).json(result);
    }
    if (result.settingsChanged && result.bot?.id) {
      botProcessManager.clearLogs(String(result.bot.id));
    }

    // Sync to long_bot_config.json
    const user = userStore.findByEmailOrId(userId);
    if (user) {
      const configPath = path.join(process.cwd(), 'long_bot_config.json');
      const rawToken = userStore.getDecryptedToken(user.id);
      const encryptedToken = encryptSensitive(rawToken);
      const payload = {
        refresh_token: encryptedToken,
        userId: user.id,
        userEmail: user.email,
        bots: (user.bots || []).map((c: any) => ({
          ...c,
          id: c.id,
          name: c.name,
          ticker: c.ticker,
          classCode: 'TQBR',
          token: encryptedToken
        }))
      };
      // Общий long_bot_config.json (наследие однопользовательской версии) пишет только администратор:
      // иначе любой пользователь перезаписывал его своими роботами и токеном, а /config/read отдавал его всем.
      if (caller.user && caller.user.role === 'admin') {
        writeSecureJsonSync(configPath, payload);
      }
    }

    res.json({
      success: true,
      message: 'Настройка робота успешно сохранена в базе данных',
      bot: sanitizeBotConfigForClient(result.bot),
      bots: sanitizeBotConfigsForClient(result.bots)
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 9e. Delete single Bot for Registered User
apiRouter.delete('/user/bots/:id', async (req: Request, res: Response) => {
  try {
    const botId = req.params.id;
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Только зарегистрированный пользователь может удалять настройки роботов' });
    }

    const target = req.query?.userId || req.body?.userId;
    if (caller.user.role !== 'admin' && target && target !== caller.user.id) {
      return res.status(403).json({ success: false, error: 'Запрещено удалять роботов другого пользователя (BOLA/IDOR protection)' });
    }

    const userId = (caller.user.role === 'admin' && target) ? String(target) : caller.user.id;

    const user = userStore.findByEmailOrId(userId);
    if (!user) {
      return res.status(404).json({ success: false, error: 'Пользователь не найден' });
    }

    // BOLA / IDOR protection: verify ownership of the bot
    const ownsBot = Array.isArray(user.bots) && user.bots.some((b) => b.id === botId);
    if (!ownsBot && caller.user.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'У вас нет прав на удаление этого робота (BOLA/IDOR protection)' });
    }

    // Stop background process if active and remove isolated bot secrets
    await botProcessManager.stopBot(botId);
    botProcessManager.deleteBotData(botId);

    const result = userStore.deleteBot(userId, botId);
    if (!result.success) {
      return res.status(400).json(result);
    }

    // Sync to long_bot_config.json
    const rawToken = userStore.getDecryptedToken(user.id);
    const encryptedToken = encryptSensitive(rawToken);
    const configPath = path.join(process.cwd(), 'long_bot_config.json');
    const payload = {
      refresh_token: encryptedToken,
      userId: user.id,
      userEmail: user.email,
      bots: (result.bots || []).map((c: any) => ({
        id: c.id,
        name: c.name,
        ticker: c.ticker,
        classCode: 'TQBR',
        E: c.E,
        P: c.P,
        Z: c.Z,
        C: c.C,
        orderType: c.orderType,
        token: encryptedToken
      }))
    };
    // Общий long_bot_config.json (наследие однопользовательской версии) пишет только администратор:
    // иначе любой пользователь перезаписывал его своими роботами и токеном, а /config/read отдавал его всем.
    if (caller.user && caller.user.role === 'admin') {
      writeSecureJsonSync(configPath, payload);
    }

    res.json({
      success: true,
      message: 'Робот успешно удален из базы данных',
      bots: sanitizeBotConfigsForClient(result.bots)
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 9f. Get broker tokens (masked) for authenticated user
apiRouter.get('/user/broker-tokens', (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация' });
    }

    const requestedId = req.query.userId as string;
    if (caller.user.role !== 'admin' && requestedId && requestedId !== caller.user.id) {
      return res.status(403).json({ success: false, error: 'Доступ к токенам другого пользователя запрещен (BOLA/IDOR protection)' });
    }

    const userId = (caller.user.role === 'admin' && requestedId) ? requestedId : caller.user.id;
    const tokens = userStore.getMaskedBrokerTokens(userId);
    res.json({ success: true, data: tokens });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 9f2. Get multiple named broker keys (masked) for authenticated user
apiRouter.get('/user/broker-keys', (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация' });
    }

    const requestedId = req.query.userId as string;
    if (caller.user.role !== 'admin' && requestedId && requestedId !== caller.user.id) {
      return res.status(403).json({ success: false, error: 'Доступ к ключам другого пользователя запрещен (BOLA/IDOR protection)' });
    }

    const userId = (caller.user.role === 'admin' && requestedId) ? requestedId : caller.user.id;
    const keys = userStore.getUserBrokerKeys(userId);
    res.json({ success: true, data: keys });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Helper: deliver 6-digit OTP via Email or Telegram for 2FA
async function deliverTwoFactorOtp(
  user: { id: string; email: string; name?: string; telegramChatId?: string },
  method: TwoFactorMethod,
  code: string,
  purpose: 'login' | 'setup' | 'broker_token' | 'disable_2fa' | 'regenerate_recovery'
): Promise<{ delivered: boolean; simulated: boolean; rateLimited?: boolean; error?: string }> {
  if (method === 'email') {
    const emailRes = await emailService.sendTwoFactorCode(user.email, code, purpose, user.name);
    if (emailRes.rateLimited) {
      return { delivered: false, simulated: true, rateLimited: true, error: emailRes.error };
    }
    return { delivered: !emailRes.simulated, simulated: Boolean(emailRes.simulated) };
  }
  if (method === 'telegram') {
    if (!user.telegramChatId) {
      return { delivered: false, simulated: true, error: 'Telegram не привязан к аккаунту' };
    }
    const tgRes = await telegramService.sendTwoFactorCode(user.telegramChatId, code, purpose);
    return { delivered: tgRes.delivered, simulated: tgRes.simulated };
  }
  return { delivered: true, simulated: false };
}

// Helper: enforce 2FA step-up when modifying broker API keys / tokens if the user has 2FA enabled
async function enforceBrokerTokenTwoFactor(
  req: Request,
  res: Response,
  callerUser: { id: string; email: string; role: string }
): Promise<boolean> {
  if (!twoFactorService.isEnabled(callerUser.id)) {
    return true;
  }

  const method = twoFactorService.getEnabledMethod(callerUser.id);
  const headerStepUp = typeof req.headers['x-2fa-step-up-token'] === 'string' ? req.headers['x-2fa-step-up-token'].trim() : '';
  const bodyStepUp = typeof req.body?.stepUpToken === 'string' ? req.body.stepUpToken.trim() : '';
  const stepUpToken = bodyStepUp || headerStepUp;

  if (stepUpToken && twoFactorService.validateStepUpToken({ userId: callerUser.id, purpose: 'broker_token', stepUpToken })) {
    return true;
  }

  const headerCode = typeof req.headers['x-2fa-code'] === 'string' ? req.headers['x-2fa-code'].trim() : '';
  const bodyCode = typeof req.body?.twoFactorCode === 'string' ? req.body.twoFactorCode.trim() : '';
  const twoFactorCode = bodyCode || headerCode;

  const headerChallengeId = typeof req.headers['x-2fa-challenge-id'] === 'string' ? req.headers['x-2fa-challenge-id'].trim() : '';
  const bodyChallengeId = typeof req.body?.twoFactorChallengeId === 'string' ? req.body.twoFactorChallengeId.trim() : '';
  const challengeId = bodyChallengeId || headerChallengeId || undefined;

  if (!twoFactorCode) {
    res.status(403).json({
      success: false,
      requires2FA: true,
      twoFactorMethod: method,
      code: 'TWO_FACTOR_REQUIRED',
      error: 'Для добавления, изменения или удаления брокерских API-токенов требуется подтверждение 2FA.',
    });
    return false;
  }

  if (!checkKeyRateLimit(`2fa_broker:${callerUser.id}`, 10, 15 * 60 * 1000)) {
    res.status(429).json({
      success: false,
      requires2FA: true,
      twoFactorMethod: method,
      code: 'RATE_LIMITED',
      error: 'Слишком много попыток подтверждения 2FA. Подождите 15 минут.',
    });
    return false;
  }

  try {
    const verified = await twoFactorService.verifyActionCode({
      userId: callerUser.id,
      purpose: 'broker_token',
      code: twoFactorCode,
      challengeId,
    });
    auditLogService.record({
      action: 'auth.2fa.broker_token.verified',
      actorUserId: callerUser.id,
      actorEmail: callerUser.email,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { method, usedRecoveryCode: verified.usedRecoveryCode },
    });
    return true;
  } catch (err: any) {
    auditLogService.record({
      action: 'auth.2fa.broker_token.failed',
      actorUserId: callerUser.id,
      actorEmail: callerUser.email,
      ip: getClientIp(req),
      outcome: 'failure',
      metadata: { method, reason: err instanceof TwoFactorError ? err.code : 'UNKNOWN' },
    });
    const status = err instanceof TwoFactorError ? err.status : 403;
    res.status(status).json({
      success: false,
      requires2FA: true,
      twoFactorMethod: method,
      code: err instanceof TwoFactorError ? err.code : 'TWO_FACTOR_INVALID',
      remainingAttempts: err instanceof TwoFactorError ? err.remainingAttempts : undefined,
      error: err?.message || 'Неверный код подтверждения 2FA.',
    });
    return false;
  }
}

// 9f3. Save or update named broker key (AES-256-GCM encrypted on server; 2FA step-up enforced when enabled)
apiRouter.post('/user/broker-keys', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация' });
    }

    const { id, broker, name, token, accountId, isDefault, userId: targetId } = req.body || {};
    if (caller.user.role !== 'admin' && targetId && targetId !== caller.user.id) {
      return res.status(403).json({ success: false, error: 'Запрещено изменять ключи другого пользователя (BOLA/IDOR protection)' });
    }

    const userId = (caller.user.role === 'admin' && targetId) ? targetId : caller.user.id;
    if (!broker || typeof broker !== 'string') {
      return res.status(400).json({ success: false, error: 'Укажите наименование брокера' });
    }

    if (!(await enforceBrokerTokenTwoFactor(req, res, caller.user))) {
      return;
    }

    const result = userStore.saveBrokerKey(userId, {
      id,
      broker: broker.toLowerCase() as any,
      name: name || `Ключ ${broker.toUpperCase()}`,
      token,
      accountId,
      isDefault
    });

    if (!result.success) {
      return res.status(400).json(result);
    }

    bonusService.awardActivity(userId, 'CONNECT_BROKER').catch(() => {});
    auditLogService.record({
      action: 'broker.key.saved',
      actorUserId: caller.user.id,
      actorEmail: caller.user.email,
      targetId: result.key?.id || userId,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { broker: broker.toLowerCase(), targetUserId: userId },
    });

    res.json({
      success: true,
      message: `Ключ «${result.key?.name}» успешно сохранен в защищенном хранилище`,
      key: result.key,
      data: result.keys
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 9f4. Delete named broker key (2FA step-up enforced when enabled)
apiRouter.delete('/user/broker-keys/:id', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация' });
    }

    const keyId = req.params.id;
    const requestedId = req.query.userId as string;
    if (caller.user.role !== 'admin' && requestedId && requestedId !== caller.user.id) {
      return res.status(403).json({ success: false, error: 'Запрещено удалять ключи другого пользователя' });
    }

    if (!(await enforceBrokerTokenTwoFactor(req, res, caller.user))) {
      return;
    }

    const userId = (caller.user.role === 'admin' && requestedId) ? requestedId : caller.user.id;
    const result = userStore.deleteBrokerKey(userId, keyId);

    if (!result.success) {
      return res.status(400).json(result);
    }

    auditLogService.record({
      action: 'broker.key.deleted',
      actorUserId: caller.user.id,
      actorEmail: caller.user.email,
      targetId: keyId,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { targetUserId: userId },
    });

    res.json({
      success: true,
      message: 'Ключ брокера успешно удален',
      data: result.keys
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 9f5. Set key as default for its broker (2FA step-up enforced when enabled)
apiRouter.post('/user/broker-keys/:id/default', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация' });
    }

    const keyId = req.params.id;
    const { userId: targetId } = req.body || {};
    if (caller.user.role !== 'admin' && targetId && targetId !== caller.user.id) {
      return res.status(403).json({ success: false, error: 'Запрещено изменять настройки другого пользователя' });
    }

    if (!(await enforceBrokerTokenTwoFactor(req, res, caller.user))) {
      return;
    }

    const userId = (caller.user.role === 'admin' && targetId) ? targetId : caller.user.id;
    const result = userStore.setDefaultBrokerKey(userId, keyId);

    if (!result.success) {
      return res.status(400).json(result);
    }

    res.json({
      success: true,
      message: 'Ключ назначен основным по умолчанию',
      data: result.keys
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 9g. Save broker token (AES-256-GCM encrypted on server; 2FA step-up enforced when enabled)
apiRouter.post('/user/broker-tokens', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация' });
    }

    const { broker, token, userId: targetId } = req.body || {};
    if (caller.user.role !== 'admin' && targetId && targetId !== caller.user.id) {
      return res.status(403).json({ success: false, error: 'Запрещено изменять токены другого пользователя (BOLA/IDOR protection)' });
    }

    const userId = (caller.user.role === 'admin' && targetId) ? targetId : caller.user.id;
    if (!broker || typeof broker !== 'string') {
      return res.status(400).json({ success: false, error: 'Укажите наименование брокера' });
    }

    if (!(await enforceBrokerTokenTwoFactor(req, res, caller.user))) {
      return;
    }

    const saved = userStore.saveBrokerToken(userId, broker, token || '');
    if (!saved) {
      return res.status(404).json({ success: false, error: 'Пользователь не найден' });
    }

    const tokens = userStore.getMaskedBrokerTokens(userId);
    res.json({
      success: true,
      message: `Токен для брокера ${broker} успешно сохранен в защищенном хранилище`,
      data: tokens
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 10. Read long_bot_config.json (sanitized with masked tokens)
apiRouter.get('/config/read', (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация' });
    }

    // Общий файл мог быть записан ДРУГИМ пользователем (его роботы, счета, email). Обычному пользователю
    // отдаём только его собственные данные; содержимое общего файла видит лишь администратор.
    if (caller.user.role !== 'admin') {
      const own = userStore.findById(caller.user.id) || caller.user;
      const ownMasked = maskToken(userStore.getDecryptedToken(own.id) || '');
      return res.json({
        success: true,
        data: {
          refresh_token: ownMasked,
          userId: own.id,
          userEmail: own.email,
          bots: sanitizeBotConfigsForClient(own.bots).map((b: any) => ({
            ...b,
            token: ownMasked
          }))
        }
      });
    }

    const configPath = path.join(process.cwd(), 'long_bot_config.json');
    if (fs.existsSync(configPath)) {
      const data = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      const rawToken = decryptSensitive(data.refresh_token || '') || data.refresh_token || '';
      const safeData = {
        ...data,
        refresh_token: safeMaskedTokenForClient(rawToken, maskToken),
        bots: Array.isArray(data.bots) ? data.bots.map((b: any) => {
          const cleanBot = sanitizeBotConfigForClient(b) || {};
          const rawBotTok = decryptSensitive(b?.token || '') || b?.token || '';
          return {
            ...cleanBot,
            token: safeMaskedTokenForClient(rawBotTok, maskToken)
          };
        }) : []
      };
      res.json({ success: true, data: safeData });
    } else {
      res.json({ success: false, message: 'Конфигурация еще не создана' });
    }
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 11. Verify BCS Token (authenticated)
apiRouter.post('/token/verify', (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ valid: false, message: 'Требуется авторизация' });
    }
    const token = req.body.token;
    if (!token || typeof token !== 'string' || token.trim().length < 20) {
      return res.json({
        valid: false,
        message: 'Токен должен содержать не менее 20 символов.'
      });
    }

    const hasJwtParts = token.split('.').length >= 2;
    res.json({
      valid: true,
      message: hasJwtParts
        ? 'Формат токена (JWT / OAuth2) корректен. Готов к аутентификации в БКС.'
        : 'Токен принят. Готов к использованию роботами.'
    });
  } catch (err: any) {
    res.status(500).json({ valid: false, message: err.message });
  }
});

// ================= AUTHENTICATION & USER MANAGEMENT =================

// 12. Register new user - Stage 1: Request Registration & Send Confirmation Email via Exim SMTP
apiRouter.post('/auth/register-request', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 5, 60000)) return;
  try {
    const { email, password, name } = req.body || {};

    if (!email || typeof email !== 'string' || !email.includes('@')) {
      return res.status(400).json({ success: false, error: 'Введите корректный адрес электронной почты' });
    }
    if (!password || typeof password !== 'string' || password.trim().length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ success: false, error: `Пароль должен быть не менее ${MIN_PASSWORD_LENGTH} символов` });
    }

    const cleanEmail = email.trim().toLowerCase();
    if (!checkKeyRateLimit(`reg_req:${cleanEmail}`, 5, 15 * 60000)) {
      return res.status(429).json({
        success: false,
        error: 'Слишком много запросов регистрации для этого email. Подождите 15 минут.'
      });
    }
    const existing = userStore.findByEmail(cleanEmail);
    if (existing) {
      return res.status(409).json({
        success: false,
        error: 'Пользователь с таким email уже зарегистрирован. Выполните вход.'
      });
    }

    const cleanName = (name && typeof name === 'string') ? name.trim() : cleanEmail.split('@')[0];

    // Stage pending registration in store & generate 6-digit code (async bcrypt prevents event loop blocking)
    const { code } = await userStore.createPendingRegistrationAsync({
      email: cleanEmail,
      name: cleanName,
      password: password.trim(),
    });

    // Send email via Exim / configured SMTP server
    const emailResult = await emailService.sendVerificationCode(cleanEmail, code, cleanName);
    if (emailResult.rateLimited) {
      return res.status(429).json({
        success: false,
        error: emailResult.error || 'Почтовый сервис временно перегружен. Повторите попытку через минуту.',
      });
    }

    res.json({
      success: true,
      email: cleanEmail,
      message: `Код подтверждения отправлен на почту ${cleanEmail}`,
      expiresMinutes: 15,
      simulated: emailResult.simulated,
      emailSent: !emailResult.simulated,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка при оформлении заявки на регистрацию' });
  }
});

// 12b. Register new user - Stage 2: Verify Code and Activate Account
apiRouter.post('/auth/register-verify', (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 10, 60000)) return;
  try {
    const { email, code } = req.body || {};

    if (!email || typeof email !== 'string') {
      return res.status(400).json({ success: false, error: 'Укажите email адрес' });
    }
    if (!code || typeof code !== 'string' || code.trim().length < 4) {
      return res.status(400).json({ success: false, error: 'Введите 6-значный код подтверждения из письма' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanCode = code.trim();

    const createdUser = userStore.verifyPendingRegistration(cleanEmail, cleanCode);
    const userData = userStore.getUserData(createdUser.id);
    const sessionToken = signSessionToken(createdUser.id, createdUser.email, createdUser.role, createdUser.tokenVersion || 0);
    setSessionCookie(res, sessionToken);

    bonusService.awardActivity(createdUser.id, 'VERIFY_EMAIL').catch(() => {});

    res.json({
      success: true,
      user: userStore.sanitize(createdUser),
      bots: userData?.bots || [],
      globalRefreshToken: userData?.globalRefreshToken || '',
      hasToken: userData?.hasToken || false,
      maskedToken: userData?.maskedToken || '',
      message: 'Email успешно подтвержден! Ваш аккаунт в BOTIK активирован.'
    });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message || 'Не удалось подтвердить регистрацию' });
  }
});

// 12c. Resend Registration Confirmation Code
apiRouter.post('/auth/resend-code', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 5, 60000)) return;
  try {
    const { email } = req.body || {};
    if (!email || typeof email !== 'string') {
      return res.status(400).json({ success: false, error: 'Укажите email адрес' });
    }

    const cleanEmail = email.trim().toLowerCase();
    if (!checkKeyRateLimit(`resend_code:${cleanEmail}`, 3, 15 * 60000)) {
      return res.status(429).json({
        success: false,
        error: 'Письмо уже отправлялось несколько раз. Подождите 15 минут перед повторной отправкой.'
      });
    }
    const resent = userStore.resendRegistrationCode(cleanEmail);

    if (!resent) {
      return res.status(404).json({
        success: false,
        error: 'Активная заявка на регистрацию для данного email не найдена. Пожалуйста, заполните форму заново.'
      });
    }

    const emailResult = await emailService.sendVerificationCode(cleanEmail, resent.code, resent.name);
    if (emailResult.rateLimited) {
      return res.status(429).json({
        success: false,
        error: emailResult.error || 'Почтовый сервис временно перегружен. Повторите попытку через минуту.',
      });
    }

    res.json({
      success: true,
      email: cleanEmail,
      message: `Новый код подтверждения отправлен на ${cleanEmail}`,
      expiresMinutes: 15,
      simulated: emailResult.simulated,
      emailSent: !emailResult.simulated,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка при повторной отправке кода' });
  }
});

// 12d. Direct Register fallback (disabled in production & by default — use /auth/register-request + /auth/register-verify)
apiRouter.post('/auth/register', (req: Request, res: Response) => {
  const directRegisterAllowed =
    process.env.NODE_ENV !== 'production' &&
    (process.env.ALLOW_DIRECT_REGISTER || '').trim().toLowerCase() === 'true';
  if (!directRegisterAllowed) {
    return res.status(403).json({
      success: false,
      error: 'Прямая регистрация без подтверждения email отключена. Используйте пошаговую регистрацию с кодом подтверждения.'
    });
  }
  if (!checkAuthRateLimit(req, res, 5, 60000)) return;
  try {
    const { email, password, name } = req.body || {};

    if (!email || typeof email !== 'string' || !email.includes('@')) {
      return res.status(400).json({ success: false, error: 'Введите корректный адрес электронной почты' });
    }
    if (!password || typeof password !== 'string' || password.trim().length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ success: false, error: `Пароль должен быть не менее ${MIN_PASSWORD_LENGTH} символов` });
    }

    const existing = userStore.findByEmail(email);
    if (existing) {
      return res.status(409).json({ success: false, error: 'Пользователь с таким email уже зарегистрирован. Выполните вход.' });
    }

    const created = userStore.createUser({
      email,
      name: name || email.split('@')[0],
      password: password.trim(),
    });

    const userData = userStore.getUserData(created.id);
    const sessionToken = signSessionToken(created.id, created.email, created.role, created.tokenVersion || 0);
    setSessionCookie(res, sessionToken);

    res.json({
      success: true,
      user: userStore.sanitize(created),
      bots: userData?.bots || [],
      globalRefreshToken: userData?.globalRefreshToken || '',
      hasToken: userData?.hasToken || false,
      maskedToken: userData?.maskedToken || '',
      message: 'Регистрация успешно завершена'
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка сервера при регистрации' });
  }
});

// 13. Login user
apiRouter.post('/auth/login', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 8, 60000, 'login')) return;
  try {
    const { email, password } = req.body || {};

    if (!email || typeof email !== 'string') {
      return res.status(400).json({ success: false, error: 'Укажите email' });
    }
    if (!password || typeof password !== 'string') {
      return res.status(400).json({ success: false, error: 'Введите пароль' });
    }

    const emailKey = `login:${email.trim().toLowerCase()}`;
    // Лимит на аккаунт: перебор пароля с разных IP тоже упирается в ограничение
    if (!checkKeyRateLimit(emailKey, 10, 15 * 60 * 1000)) {
      return res.status(429).json({
        success: false,
        error: 'Слишком много попыток входа в этот аккаунт. Подождите 15 минут или восстановите пароль.'
      });
    }

    const user = userStore.findByEmail(email);
    // Одинаковый ответ для «нет такого email» и «неверный пароль» — иначе по ответу можно выяснить,
    // какие email зарегистрированы на платформе. Async bcrypt не блокирует event loop при переборе.
    const passwordMatches = user ? await userStore.verifyPasswordAsync(password.trim(), user.passwordHash) : false;
    if (!user || !passwordMatches) {
      auditLogService.record({
        action: 'auth.login.failed',
        actorUserId: user?.id,
        actorEmail: email.trim().toLowerCase(),
        ip: getClientIp(req),
        outcome: 'failure',
      });
      return res.status(401).json({
        success: false,
        error: 'Неверный email или пароль.'
      });
    }

    // Встроенные пароли из исходного кода (admin1234 и т.п.) известны всем, у кого есть код.
    // Вход с ними запрещён — пароль нужно сменить через «Забыли пароль».
    if (isKnownDefaultPassword(password.trim())) {
      auditLogService.record({
        action: 'auth.login.default_password_blocked',
        actorUserId: user.id,
        actorEmail: user.email,
        ip: getClientIp(req),
        outcome: 'denied',
      });
      return res.status(403).json({
        success: false,
        error: 'Для этого аккаунта установлен стандартный пароль из поставки. Вход с ним запрещён: восстановите пароль через «Забыли пароль».'
      });
    }

    const rememberMe = req.body?.rememberMe !== false;
    const freshUser = userStore.findById(user.id) || user;

    // 2FA enforcement: if user enabled 2FA, hold back HttpOnly session cookie and return a short-lived challenge
    if (twoFactorService.isEnabled(freshUser.id)) {
      const challenge = twoFactorService.beginLoginChallenge({
        userId: freshUser.id,
        email: freshUser.email,
        rememberMe,
        hasTelegram: Boolean(freshUser.telegramChatId),
        telegramUsername: freshUser.telegramUsername,
      });

      let simulated = false;
      if (challenge.otpCodeToSend) {
        const delivery = await deliverTwoFactorOtp(freshUser, challenge.method, challenge.otpCodeToSend, 'login');
        if (delivery.rateLimited) {
          return res.status(429).json({
            success: false,
            error: delivery.error || 'Почтовый сервис временно перегружен. Повторите попытку через минуту.',
          });
        }
        simulated = delivery.simulated;
      }

      auditLogService.record({
        action: 'auth.login.2fa_required',
        actorUserId: freshUser.id,
        actorEmail: freshUser.email,
        ip: getClientIp(req),
        outcome: 'success',
        metadata: { method: challenge.method },
      });

      return res.json({
        success: true,
        requires2FA: true,
        challengeToken: challenge.challengeToken,
        method: challenge.method,
        maskedDestination: challenge.maskedDestination,
        expiresInSeconds: challenge.expiresInSeconds,
        simulated,
      });
    }

    const userData = userStore.getUserData(freshUser.id);
    const sessionToken = signSessionToken(
      freshUser.id,
      freshUser.email,
      freshUser.role,
      freshUser.tokenVersion || 0,
      rememberMe ? undefined : { ttlMs: SHORT_SESSION_TTL_MS }
    );
    setSessionCookie(res, sessionToken, { persistent: rememberMe });

    auditLogService.record({
      action: 'auth.login.success',
      actorUserId: freshUser.id,
      actorEmail: freshUser.email,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { role: freshUser.role, rememberMe },
    });

    res.json({
      success: true,
      user: userStore.sanitize(freshUser),
      bots: userData?.bots || [],
      globalRefreshToken: userData?.globalRefreshToken || '',
      hasToken: userData?.hasToken || false,
      maskedToken: userData?.maskedToken || '',
      customPresets: userData?.customPresets || []
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка сервера при авторизации' });
  }
});

// 13a1. Two-Factor Authentication (2FA): Verify login challenge & issue HttpOnly session cookie
apiRouter.post('/auth/2fa/verify', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 10, 60000, '2fa_login_verify')) return;
  try {
    const { challengeToken, code } = req.body || {};
    if (!challengeToken || typeof challengeToken !== 'string') {
      return res.status(400).json({ success: false, error: 'Отсутствует токен сессии 2FA. Выполните вход заново.' });
    }
    if (!code || typeof code !== 'string' || !code.trim()) {
      return res.status(400).json({ success: false, error: 'Введите код подтверждения 2FA или резервный код.' });
    }

    const challengeKey = `2fa_login:${challengeToken.slice(0, 24)}`;
    if (!checkKeyRateLimit(challengeKey, 8, 15 * 60 * 1000)) {
      return res.status(429).json({
        success: false,
        error: 'Слишком много попыток ввода кода 2FA. Выполните вход заново.',
      });
    }

    const verified = await twoFactorService.verifyLoginChallenge({
      challengeToken: challengeToken.trim(),
      code: code.trim(),
    });

    const freshUser = userStore.findById(verified.userId);
    if (!freshUser) {
      return res.status(401).json({ success: false, error: 'Пользователь не найден.' });
    }

    const userData = userStore.getUserData(freshUser.id);
    const sessionToken = signSessionToken(
      freshUser.id,
      freshUser.email,
      freshUser.role,
      freshUser.tokenVersion || 0,
      verified.rememberMe ? undefined : { ttlMs: SHORT_SESSION_TTL_MS }
    );
    setSessionCookie(res, sessionToken, { persistent: verified.rememberMe });

    auditLogService.record({
      action: 'auth.login.2fa.success',
      actorUserId: freshUser.id,
      actorEmail: freshUser.email,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: {
        method: verified.method,
        usedRecoveryCode: verified.usedRecoveryCode,
        recoveryCodesRemaining: verified.recoveryCodesRemaining,
      },
    });

    return res.json({
      success: true,
      user: userStore.sanitize(freshUser),
      bots: userData?.bots || [],
      globalRefreshToken: userData?.globalRefreshToken || '',
      hasToken: userData?.hasToken || false,
      maskedToken: userData?.maskedToken || '',
      customPresets: userData?.customPresets || [],
      usedRecoveryCode: verified.usedRecoveryCode,
      recoveryCodesRemaining: verified.recoveryCodesRemaining,
    });
  } catch (err: any) {
    auditLogService.record({
      action: 'auth.login.2fa.failed',
      ip: getClientIp(req),
      outcome: 'failure',
      metadata: { reason: err instanceof TwoFactorError ? err.code : 'UNKNOWN' },
    });
    const status = err instanceof TwoFactorError ? err.status : 400;
    return res.status(status).json({
      success: false,
      code: err instanceof TwoFactorError ? err.code : undefined,
      remainingAttempts: err instanceof TwoFactorError ? err.remainingAttempts : undefined,
      error: err?.message || 'Не удалось проверить код 2FA.',
    });
  }
});

// 13a2. Two-Factor Authentication (2FA): Resend Email/Telegram OTP during login
apiRouter.post('/auth/2fa/resend', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 6, 60000, '2fa_login_resend')) return;
  try {
    const { challengeToken } = req.body || {};
    if (!challengeToken || typeof challengeToken !== 'string') {
      return res.status(400).json({ success: false, error: 'Отсутствует токен сессии 2FA.' });
    }

    const resent = twoFactorService.resendLoginChallenge({ challengeToken: challengeToken.trim() });
    const freshUser = userStore.findById(resent.userId);
    if (!freshUser) {
      return res.status(401).json({ success: false, error: 'Пользователь не найден.' });
    }

    const delivery = await deliverTwoFactorOtp(freshUser, resent.method, resent.otpCodeToSend, 'login');
    if (delivery.rateLimited) {
      return res.status(429).json({
        success: false,
        error: delivery.error || 'Почтовый сервис временно перегружен. Повторите попытку позже.',
      });
    }

    return res.json({
      success: true,
      method: resent.method,
      maskedDestination: resent.maskedDestination,
      cooldownSeconds: resent.cooldownSeconds,
      simulated: delivery.simulated,
      message: resent.method === 'telegram' ? 'Новый код отправлен в Telegram.' : `Новый код отправлен на ${resent.maskedDestination}.`,
    });
  } catch (err: any) {
    const status = err instanceof TwoFactorError ? err.status : 400;
    return res.status(status).json({
      success: false,
      code: err instanceof TwoFactorError ? err.code : undefined,
      cooldownSeconds: err instanceof TwoFactorError ? err.cooldownSeconds : undefined,
      error: err?.message || 'Не удалось повторно отправить код 2FA.',
    });
  }
});

// 13a3. Two-Factor Authentication (2FA): Get current user's 2FA status (authenticated)
apiRouter.get('/auth/2fa/status', (req: Request, res: Response) => {
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }
  const status = twoFactorService.getStatus(caller.user.id);
  return res.json({
    success: true,
    status: {
      ...status,
      hasTelegram: Boolean(caller.user.telegramChatId && caller.user.telegramChatId.trim().length > 0),
      telegramUsername: caller.user.telegramUsername || '',
      emailMasked: maskEmailFor2FA(caller.user.email),
    },
  });
});

// 13a4. Two-Factor Authentication (2FA): Start setup (requires current password)
apiRouter.post('/auth/2fa/setup/start', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 10, 60000, '2fa_setup_start')) return;
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация для настройки 2FA' });
  }

  try {
    const { method, currentPassword } = req.body || {};
    if (!isValidTwoFactorMethod(method)) {
      return res.status(400).json({ success: false, error: 'Выберите метод 2FA: приложение-аутентификатор (TOTP), Email или Telegram.' });
    }
    if (!currentPassword || typeof currentPassword !== 'string') {
      return res.status(400).json({ success: false, error: 'Введите текущий пароль для подтверждения подключения 2FA.' });
    }

    const passwordOk = await userStore.verifyPasswordAsync(currentPassword.trim(), caller.user.passwordHash);
    if (!passwordOk) {
      return res.status(401).json({ success: false, error: 'Неверный текущий пароль.' });
    }

    const setup = await twoFactorService.beginSetup({
      userId: caller.user.id,
      email: caller.user.email,
      method,
      hasTelegram: Boolean(caller.user.telegramChatId && caller.user.telegramChatId.trim().length > 0),
      telegramUsername: caller.user.telegramUsername,
    });

    let simulated = false;
    if (setup.otpCodeToSend) {
      const delivery = await deliverTwoFactorOtp(caller.user, setup.method, setup.otpCodeToSend, 'setup');
      if (delivery.rateLimited) {
        return res.status(429).json({
          success: false,
          error: delivery.error || 'Почтовый сервис временно перегружен. Повторите попытку позже.',
        });
      }
      simulated = delivery.simulated;
    }

    return res.json({
      success: true,
      setupToken: setup.setupToken,
      method: setup.method,
      manualSecret: setup.manualSecret,
      otpauthUri: setup.otpauthUri,
      qrDataUrl: setup.qrDataUrl,
      maskedDestination: setup.maskedDestination,
      expiresInSeconds: setup.expiresInSeconds,
      simulated,
    });
  } catch (err: any) {
    const status = err instanceof TwoFactorError ? err.status : 500;
    return res.status(status).json({
      success: false,
      code: err instanceof TwoFactorError ? err.code : undefined,
      error: err?.message || 'Не удалось начать настройку 2FA.',
    });
  }
});

// 13a5. Two-Factor Authentication (2FA): Resend OTP during setup
apiRouter.post('/auth/2fa/setup/resend', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 6, 60000, '2fa_setup_resend')) return;
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }

  try {
    const { setupToken } = req.body || {};
    if (!setupToken || typeof setupToken !== 'string') {
      return res.status(400).json({ success: false, error: 'Отсутствует токен настройки 2FA.' });
    }

    const resent = twoFactorService.resendSetupCode({
      userId: caller.user.id,
      setupToken: setupToken.trim(),
    });
    const delivery = await deliverTwoFactorOtp(caller.user, resent.method, resent.otpCodeToSend, 'setup');
    if (delivery.rateLimited) {
      return res.status(429).json({
        success: false,
        error: delivery.error || 'Почтовый сервис временно перегружен.',
      });
    }

    return res.json({
      success: true,
      cooldownSeconds: resent.cooldownSeconds,
      maskedDestination: resent.maskedDestination,
      simulated: delivery.simulated,
    });
  } catch (err: any) {
    const status = err instanceof TwoFactorError ? err.status : 400;
    return res.status(status).json({
      success: false,
      code: err instanceof TwoFactorError ? err.code : undefined,
      cooldownSeconds: err instanceof TwoFactorError ? err.cooldownSeconds : undefined,
      error: err?.message || 'Не удалось повторно отправить код.',
    });
  }
});

// 13a6. Two-Factor Authentication (2FA): Confirm setup & activate 2FA
apiRouter.post('/auth/2fa/setup/confirm', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 10, 60000, '2fa_setup_confirm')) return;
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }

  try {
    const { setupToken, code } = req.body || {};
    if (!setupToken || typeof setupToken !== 'string') {
      return res.status(400).json({ success: false, error: 'Отсутствует токен настройки 2FA.' });
    }
    if (!code || typeof code !== 'string' || !code.trim()) {
      return res.status(400).json({ success: false, error: 'Введите 6-значный код подтверждения.' });
    }

    const result = await twoFactorService.confirmSetup({
      userId: caller.user.id,
      setupToken: setupToken.trim(),
      code: code.trim(),
    });

    // Rotate session tokenVersion to invalidate other sessions while keeping current browser authenticated
    const nextVersion = userStore.incrementTokenVersion(caller.user.id);
    const freshUser = userStore.findById(caller.user.id) || caller.user;
    const newSessionToken = signSessionToken(freshUser.id, freshUser.email, freshUser.role, nextVersion);
    setSessionCookie(res, newSessionToken);

    auditLogService.record({
      action: 'auth.2fa.enabled',
      actorUserId: freshUser.id,
      actorEmail: freshUser.email,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { method: result.status.method },
    });

    emailService
      .sendTwoFactorSecurityNotice(freshUser.email, 'enabled', getTwoFactorMethodLabel(result.status.method), freshUser.name)
      .catch(() => {});

    return res.json({
      success: true,
      status: {
        ...result.status,
        hasTelegram: Boolean(freshUser.telegramChatId && freshUser.telegramChatId.trim().length > 0),
        telegramUsername: freshUser.telegramUsername || '',
        emailMasked: maskEmailFor2FA(freshUser.email),
      },
      recoveryCodes: result.recoveryCodes,
      user: userStore.sanitize(freshUser),
      message: `Двухфакторная аутентификация (${getTwoFactorMethodLabel(result.status.method)}) успешно включена!`,
    });
  } catch (err: any) {
    const status = err instanceof TwoFactorError ? err.status : 400;
    return res.status(status).json({
      success: false,
      code: err instanceof TwoFactorError ? err.code : undefined,
      remainingAttempts: err instanceof TwoFactorError ? err.remainingAttempts : undefined,
      error: err?.message || 'Не удалось подтвердить подключение 2FA.',
    });
  }
});

// 13a7. Two-Factor Authentication (2FA): Issue step-up challenge for sensitive actions (broker tokens, disable, recovery regen)
apiRouter.post('/auth/2fa/action-challenge', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 10, 60000, '2fa_action_challenge')) return;
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }

  try {
    const purposeRaw = req.body?.purpose || 'broker_token';
    if (!isValidActionPurpose(purposeRaw)) {
      return res.status(400).json({ success: false, error: 'Некорректное назначение подтверждения 2FA.' });
    }

    const challenge = twoFactorService.beginActionChallenge({
      userId: caller.user.id,
      email: caller.user.email,
      purpose: purposeRaw,
      telegramUsername: caller.user.telegramUsername,
    });

    let simulated = false;
    if (challenge.otpCodeToSend) {
      const delivery = await deliverTwoFactorOtp(caller.user, challenge.method, challenge.otpCodeToSend, purposeRaw);
      if (delivery.rateLimited) {
        return res.status(429).json({
          success: false,
          error: delivery.error || 'Почтовый сервис временно перегружен. Повторите попытку позже.',
        });
      }
      simulated = delivery.simulated;
    }

    return res.json({
      success: true,
      challengeId: challenge.challengeId,
      method: challenge.method,
      purpose: challenge.purpose,
      maskedDestination: challenge.maskedDestination,
      expiresInSeconds: challenge.expiresInSeconds,
      simulated,
    });
  } catch (err: any) {
    const status = err instanceof TwoFactorError ? err.status : 400;
    return res.status(status).json({
      success: false,
      code: err instanceof TwoFactorError ? err.code : undefined,
      cooldownSeconds: err instanceof TwoFactorError ? err.cooldownSeconds : undefined,
      error: err?.message || 'Не удалось создать запрос подтверждения 2FA.',
    });
  }
});

// 13a8. Two-Factor Authentication (2FA): Verify step-up code and issue short-lived action token
apiRouter.post('/auth/2fa/action-verify', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 12, 60000, '2fa_action_verify')) return;
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }

  try {
    const { purpose = 'broker_token', code, challengeId } = req.body || {};
    if (!isValidActionPurpose(purpose)) {
      return res.status(400).json({ success: false, error: 'Некорректное назначение подтверждения 2FA.' });
    }
    if (!code || typeof code !== 'string' || !code.trim()) {
      return res.status(400).json({ success: false, error: 'Введите код подтверждения 2FA.' });
    }

    const result = await twoFactorService.verifyActionCode({
      userId: caller.user.id,
      purpose,
      code: code.trim(),
      challengeId: typeof challengeId === 'string' ? challengeId.trim() : undefined,
      issueStepUpToken: true,
    });

    auditLogService.record({
      action: 'auth.2fa.step_up.verified',
      actorUserId: caller.user.id,
      actorEmail: caller.user.email,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { purpose, usedRecoveryCode: result.usedRecoveryCode },
    });

    return res.json({
      success: true,
      stepUpToken: result.stepUpToken,
      expiresInSeconds: result.expiresInSeconds,
      usedRecoveryCode: result.usedRecoveryCode,
    });
  } catch (err: any) {
    const status = err instanceof TwoFactorError ? err.status : 403;
    return res.status(status).json({
      success: false,
      code: err instanceof TwoFactorError ? err.code : 'TWO_FACTOR_INVALID',
      remainingAttempts: err instanceof TwoFactorError ? err.remainingAttempts : undefined,
      error: err?.message || 'Неверный код подтверждения 2FA.',
    });
  }
});

// 13a9. Two-Factor Authentication (2FA): Disable 2FA (requires current password + active 2FA/recovery code)
apiRouter.post('/auth/2fa/disable', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 8, 60000, '2fa_disable')) return;
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }

  try {
    const { currentPassword, code, challengeId } = req.body || {};
    if (!currentPassword || typeof currentPassword !== 'string') {
      return res.status(400).json({ success: false, error: 'Введите текущий пароль для отключения 2FA.' });
    }
    if (!code || typeof code !== 'string' || !code.trim()) {
      return res.status(400).json({ success: false, error: 'Введите код подтверждения 2FA или резервный код.' });
    }

    const passwordOk = await userStore.verifyPasswordAsync(currentPassword.trim(), caller.user.passwordHash);
    if (!passwordOk) {
      return res.status(401).json({ success: false, error: 'Неверный текущий пароль.' });
    }

    const { previousMethod } = await twoFactorService.disableTwoFactor({
      userId: caller.user.id,
      code: code.trim(),
      challengeId: typeof challengeId === 'string' ? challengeId.trim() : undefined,
    });

    const freshUser = userStore.findById(caller.user.id) || caller.user;
    auditLogService.record({
      action: 'auth.2fa.disabled',
      actorUserId: freshUser.id,
      actorEmail: freshUser.email,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { previousMethod },
    });

    emailService
      .sendTwoFactorSecurityNotice(freshUser.email, 'disabled', getTwoFactorMethodLabel(previousMethod), freshUser.name)
      .catch(() => {});

    return res.json({
      success: true,
      status: {
        ...twoFactorService.getStatus(freshUser.id),
        hasTelegram: Boolean(freshUser.telegramChatId && freshUser.telegramChatId.trim().length > 0),
        telegramUsername: freshUser.telegramUsername || '',
        emailMasked: maskEmailFor2FA(freshUser.email),
      },
      user: userStore.sanitize(freshUser),
      message: 'Двухфакторная аутентификация отключена.',
    });
  } catch (err: any) {
    const status = err instanceof TwoFactorError ? err.status : 400;
    return res.status(status).json({
      success: false,
      code: err instanceof TwoFactorError ? err.code : undefined,
      remainingAttempts: err instanceof TwoFactorError ? err.remainingAttempts : undefined,
      error: err?.message || 'Не удалось отключить 2FA.',
    });
  }
});

// 13a10. Two-Factor Authentication (2FA): Regenerate recovery codes (requires current password + 2FA code)
apiRouter.post('/auth/2fa/recovery-codes/regenerate', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 6, 60000, '2fa_recovery_regen')) return;
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }

  try {
    const { currentPassword, code, challengeId } = req.body || {};
    if (!currentPassword || typeof currentPassword !== 'string') {
      return res.status(400).json({ success: false, error: 'Введите текущий пароль.' });
    }
    if (!code || typeof code !== 'string' || !code.trim()) {
      return res.status(400).json({ success: false, error: 'Введите код подтверждения 2FA.' });
    }

    const passwordOk = await userStore.verifyPasswordAsync(currentPassword.trim(), caller.user.passwordHash);
    if (!passwordOk) {
      return res.status(401).json({ success: false, error: 'Неверный текущий пароль.' });
    }

    const result = await twoFactorService.regenerateRecoveryCodes({
      userId: caller.user.id,
      code: code.trim(),
      challengeId: typeof challengeId === 'string' ? challengeId.trim() : undefined,
    });

    auditLogService.record({
      action: 'auth.2fa.recovery_regenerated',
      actorUserId: caller.user.id,
      actorEmail: caller.user.email,
      ip: getClientIp(req),
      outcome: 'success',
    });

    return res.json({
      success: true,
      recoveryCodes: result.recoveryCodes,
      status: {
        ...result.status,
        hasTelegram: Boolean(caller.user.telegramChatId && caller.user.telegramChatId.trim().length > 0),
        telegramUsername: caller.user.telegramUsername || '',
        emailMasked: maskEmailFor2FA(caller.user.email),
      },
      message: 'Выпущен новый набор резервных кодов. Предыдущие коды аннулированы.',
    });
  } catch (err: any) {
    const status = err instanceof TwoFactorError ? err.status : 400;
    return res.status(status).json({
      success: false,
      code: err instanceof TwoFactorError ? err.code : undefined,
      error: err?.message || 'Не удалось обновить резервные коды.',
    });
  }
});

// 13b. Passkeys / WebAuthn: List current user's passkeys
apiRouter.get('/auth/passkey/list', (req: Request, res: Response) => {
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }
  try {
    const passkeys = passkeyService.listForUser(caller.user.id);
    return res.json({ success: true, passkeys });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Не удалось загрузить ключи доступа' });
  }
});

// 13c. Passkeys / WebAuthn: Begin Passkey Registration (authenticated user only)
apiRouter.post('/auth/passkey/register/options', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 10, 60000, 'passkey_reg')) return;
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация для добавления Passkey' });
  }
  try {
    const context = resolveWebAuthnContext(req);
    const { challengeId, options } = await passkeyService.beginRegistration({
      user: { id: caller.user.id, email: caller.user.email, name: caller.user.name },
      context,
    });
    return res.json({ success: true, challengeId, options });
  } catch (err: any) {
    const status = err instanceof PasskeyError ? err.status : 500;
    return res.status(status).json({
      success: false,
      code: err instanceof PasskeyError ? err.code : undefined,
      error: err?.message || 'Не удалось подготовить регистрацию Passkey',
    });
  }
});

// 13d. Passkeys / WebAuthn: Complete Passkey Registration
apiRouter.post('/auth/passkey/register/verify', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 10, 60000, 'passkey_reg_verify')) return;
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация для добавления Passkey' });
  }
  try {
    const { challengeId, response, deviceName } = req.body || {};
    if (!challengeId || typeof challengeId !== 'string') {
      return res.status(400).json({ success: false, error: 'Отсутствует идентификатор запроса регистрации.' });
    }
    const passkey = await passkeyService.finishRegistration({
      user: { id: caller.user.id, email: caller.user.email },
      challengeId,
      response,
      deviceName: typeof deviceName === 'string' ? deviceName : undefined,
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
    });

    auditLogService.record({
      action: 'auth.passkey.register.success',
      actorUserId: caller.user.id,
      actorEmail: caller.user.email,
      targetId: passkey.id.slice(0, 64),
      ip: getClientIp(req),
      outcome: 'success',
      metadata: {
        deviceName: passkey.name,
        deviceType: passkey.deviceType,
        backedUp: passkey.backedUp,
      },
    });

    return res.json({ success: true, passkey });
  } catch (err: any) {
    auditLogService.record({
      action: 'auth.passkey.register.failed',
      actorUserId: caller.user.id,
      actorEmail: caller.user.email,
      ip: getClientIp(req),
      outcome: 'failure',
      metadata: { reason: err instanceof PasskeyError ? err.code : 'UNKNOWN' },
    });
    const status = err instanceof PasskeyError ? err.status : 500;
    return res.status(status).json({
      success: false,
      code: err instanceof PasskeyError ? err.code : undefined,
      error: err?.message || 'Ошибка при сохранении Passkey',
    });
  }
});

// 13e. Passkeys / WebAuthn: Rename Passkey (strict ownership check)
apiRouter.patch('/auth/passkey/:id', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 20, 60000, 'passkey_manage')) return;
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }
  try {
    const credentialId = String(req.params.id || '').trim();
    const { name } = req.body || {};
    if (!credentialId || credentialId.length > 512) {
      return res.status(400).json({ success: false, error: 'Некорректный идентификатор ключа доступа.' });
    }
    const updated = await passkeyService.renamePasskey(caller.user.id, credentialId, typeof name === 'string' ? name : '');
    auditLogService.record({
      action: 'auth.passkey.renamed',
      actorUserId: caller.user.id,
      actorEmail: caller.user.email,
      targetId: credentialId.slice(0, 64),
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { deviceName: updated.name },
    });
    return res.json({ success: true, passkey: updated });
  } catch (err: any) {
    const status = err instanceof PasskeyError ? err.status : 500;
    return res.status(status).json({
      success: false,
      error: err?.message || 'Не удалось переименовать ключ доступа',
    });
  }
});

// 13f. Passkeys / WebAuthn: Delete Passkey (strict ownership check)
apiRouter.delete('/auth/passkey/:id', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 20, 60000, 'passkey_manage')) return;
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }
  try {
    const credentialId = String(req.params.id || '').trim();
    if (!credentialId || credentialId.length > 512) {
      return res.status(400).json({ success: false, error: 'Некорректный идентификатор ключа доступа.' });
    }
    const removed = await passkeyService.deletePasskey(caller.user.id, credentialId);
    auditLogService.record({
      action: 'auth.passkey.deleted',
      actorUserId: caller.user.id,
      actorEmail: caller.user.email,
      targetId: credentialId.slice(0, 64),
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { deviceName: removed.name },
    });
    return res.json({ success: true, deletedId: removed.id });
  } catch (err: any) {
    const status = err instanceof PasskeyError ? err.status : 500;
    return res.status(status).json({
      success: false,
      error: err?.message || 'Не удалось удалить ключ доступа',
    });
  }
});

// 13g. Passkeys / WebAuthn: Begin Discoverable Passwordless Login (zero email enumeration)
apiRouter.post('/auth/passkey/login/options', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 12, 60000, 'passkey_login_opts')) return;
  try {
    const context = resolveWebAuthnContext(req);
    const { challengeId, options } = await passkeyService.beginAuthentication({ context });
    return res.json({ success: true, challengeId, options });
  } catch (err: any) {
    const status = err instanceof PasskeyError ? err.status : 500;
    return res.status(status).json({
      success: false,
      error: err?.message || 'Не удалось инициализировать вход по Passkey',
    });
  }
});

// 13h. Passkeys / WebAuthn: Verify Passkey Assertion & Issue HttpOnly Session Cookie
apiRouter.post('/auth/passkey/login/verify', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 10, 60000, 'passkey_login_verify')) return;
  try {
    const { challengeId, response } = req.body || {};
    if (!challengeId || typeof challengeId !== 'string') {
      return res.status(400).json({ success: false, error: 'Отсутствует идентификатор сессии Passkey.' });
    }
    const credId = typeof response?.id === 'string' ? response.id.slice(0, 128) : 'unknown';
    if (!checkKeyRateLimit(`passkey_login:${credId}`, 10, 15 * 60 * 1000)) {
      return res.status(429).json({
        success: false,
        error: 'Слишком много попыток входа с этим ключом доступа. Подождите 15 минут или войдите по паролю.',
      });
    }

    const verified = await passkeyService.finishAuthentication({ challengeId, response });
    const freshUser = userStore.findById(verified.userId);
    if (!freshUser) {
      auditLogService.record({
        action: 'auth.passkey.login.failed',
        targetId: verified.credentialId.slice(0, 64),
        ip: getClientIp(req),
        outcome: 'failure',
        metadata: { reason: 'USER_NOT_FOUND' },
      });
      return res.status(401).json({ success: false, error: 'Аккаунт, связанный с этим Passkey, не найден.' });
    }

    const rememberMe = req.body?.rememberMe !== false;
    const userData = userStore.getUserData(freshUser.id);
    const sessionToken = signSessionToken(
      freshUser.id,
      freshUser.email,
      freshUser.role,
      freshUser.tokenVersion || 0,
      rememberMe ? undefined : { ttlMs: SHORT_SESSION_TTL_MS }
    );
    setSessionCookie(res, sessionToken, { persistent: rememberMe });

    auditLogService.record({
      action: 'auth.passkey.login.success',
      actorUserId: freshUser.id,
      actorEmail: freshUser.email,
      targetId: verified.credentialId.slice(0, 64),
      ip: getClientIp(req),
      outcome: 'success',
      metadata: {
        role: freshUser.role,
        rememberMe,
        deviceName: verified.deviceName,
        deviceType: verified.deviceType,
      },
    });

    return res.json({
      success: true,
      user: userStore.sanitize(freshUser),
      bots: userData?.bots || [],
      globalRefreshToken: userData?.globalRefreshToken || '',
      hasToken: userData?.hasToken || false,
      maskedToken: userData?.maskedToken || '',
      customPresets: userData?.customPresets || [],
    });
  } catch (err: any) {
    auditLogService.record({
      action: 'auth.passkey.login.failed',
      ip: getClientIp(req),
      outcome: 'failure',
      metadata: { reason: err instanceof PasskeyError ? err.code : 'UNKNOWN' },
    });
    const status = err instanceof PasskeyError ? err.status : 500;
    return res.status(status).json({
      success: false,
      code: err instanceof PasskeyError ? err.code : undefined,
      error: err?.message || 'Ошибка входа по Passkey',
    });
  }
});

// 13i. Trusted-Device PIN: Check whether current browser has an active trusted device cookie (zero PII / anti-enumeration)
apiRouter.get('/auth/pin/status', async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    const rawDeviceToken = extractDeviceTokenFromCookieHeader(req.headers.cookie);
    const status = await devicePinService.getDeviceStatus(rawDeviceToken);
    if (status.shouldClearCookie) {
      clearDeviceCookie(res);
    }
    return res.json({
      success: true,
      hasTrustedDevice: status.hasTrustedDevice,
      ...(status.hasTrustedDevice
        ? {
            deviceName: status.deviceName,
            remainingAttempts: status.remainingAttempts,
            maxAttempts: status.maxAttempts,
            expiresAt: status.expiresAt,
          }
        : {}),
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, hasTrustedDevice: false, error: err?.message || 'Не удалось проверить статус устройства' });
  }
});

// 13j. Trusted-Device PIN: List current user's trusted devices (authenticated)
apiRouter.get('/auth/pin/devices', (req: Request, res: Response) => {
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }
  try {
    const rawDeviceToken = extractDeviceTokenFromCookieHeader(req.headers.cookie);
    const devices = devicePinService.listForUser(caller.user.id, rawDeviceToken);
    return res.json({ success: true, devices });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Не удалось загрузить список доверенных устройств' });
  }
});

// 13k. Trusted-Device PIN: Enable or update PIN for current browser (authenticated)
apiRouter.post('/auth/pin/setup', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 10, 60000, 'pin_setup')) return;
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация для настройки PIN' });
  }
  try {
    const { pin, deviceName } = req.body || {};
    const existingDeviceToken = extractDeviceTokenFromCookieHeader(req.headers.cookie);
    const { device, rawDeviceToken, replacedExisting } = await devicePinService.setupDevicePin({
      userId: caller.user.id,
      pin: typeof pin === 'string' ? pin : '',
      deviceName: typeof deviceName === 'string' ? deviceName : undefined,
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
      existingDeviceToken,
    });

    setDeviceCookie(res, rawDeviceToken);

    auditLogService.record({
      action: replacedExisting ? 'auth.pin.updated' : 'auth.pin.setup.success',
      actorUserId: caller.user.id,
      actorEmail: caller.user.email,
      targetId: device.id,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: {
        deviceName: device.deviceName,
        replacedExisting,
      },
    });

    return res.json({ success: true, device, replacedExisting });
  } catch (err: any) {
    const status = err instanceof DevicePinError ? err.status : 500;
    return res.status(status).json({
      success: false,
      code: err instanceof DevicePinError ? err.code : undefined,
      error: err?.message || 'Не удалось настроить быстрый PIN',
    });
  }
});

// 13l. Trusted-Device PIN: Login using HttpOnly botik_device cookie + 4-6 digit PIN (PoW + persistent lockout)
apiRouter.post('/auth/pin/login', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 10, 60000, 'pin_login')) return;
  try {
    const rawDeviceToken = extractDeviceTokenFromCookieHeader(req.headers.cookie);
    const { pin } = req.body || {};

    if (!rawDeviceToken) {
      clearDeviceCookie(res);
      return res.status(401).json({
        success: false,
        code: 'DEVICE_NOT_TRUSTED',
        error: 'Это устройство не привязано для входа по PIN. Войдите по email и паролю.',
      });
    }

    const tokenKey = `pin_login:${hashDeviceToken(rawDeviceToken).slice(0, 24)}`;
    if (!checkKeyRateLimit(tokenKey, 10, 15 * 60 * 1000)) {
      return res.status(429).json({
        success: false,
        error: 'Слишком много попыток входа по PIN. Подождите 15 минут или войдите по паролю.',
      });
    }

    const verified = await devicePinService.verifyDevicePinLogin({
      rawDeviceToken,
      pin: typeof pin === 'string' ? pin : '',
    });

    const freshUser = userStore.findById(verified.userId);
    if (!freshUser) {
      await devicePinService.revokeDevice(verified.userId, verified.deviceId).catch(() => {});
      clearDeviceCookie(res);
      return res.status(401).json({
        success: false,
        code: 'USER_NOT_FOUND',
        error: 'Аккаунт, связанный с этим устройством, не найден.',
      });
    }

    const rememberMe = req.body?.rememberMe !== false;
    const userData = userStore.getUserData(freshUser.id);
    const sessionToken = signSessionToken(
      freshUser.id,
      freshUser.email,
      freshUser.role,
      freshUser.tokenVersion || 0,
      rememberMe ? undefined : { ttlMs: SHORT_SESSION_TTL_MS }
    );
    setSessionCookie(res, sessionToken, { persistent: rememberMe });

    auditLogService.record({
      action: 'auth.pin.login.success',
      actorUserId: freshUser.id,
      actorEmail: freshUser.email,
      targetId: verified.deviceId,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: {
        role: freshUser.role,
        rememberMe,
        deviceName: verified.deviceName,
      },
    });

    return res.json({
      success: true,
      user: userStore.sanitize(freshUser),
      bots: userData?.bots || [],
      globalRefreshToken: userData?.globalRefreshToken || '',
      hasToken: userData?.hasToken || false,
      maskedToken: userData?.maskedToken || '',
      customPresets: userData?.customPresets || [],
    });
  } catch (err: any) {
    if (err instanceof DevicePinError && err.shouldClearCookie) {
      clearDeviceCookie(res);
    }
    auditLogService.record({
      action: 'auth.pin.login.failed',
      ip: getClientIp(req),
      outcome: 'failure',
      metadata: {
        reason: err instanceof DevicePinError ? err.code : 'UNKNOWN',
        remainingAttempts: err instanceof DevicePinError ? err.remainingAttempts : undefined,
      },
    });
    const status = err instanceof DevicePinError ? err.status : 500;
    return res.status(status).json({
      success: false,
      code: err instanceof DevicePinError ? err.code : undefined,
      remainingAttempts: err instanceof DevicePinError ? err.remainingAttempts : undefined,
      revoked: err instanceof DevicePinError ? Boolean(err.shouldClearCookie) : false,
      error: err?.message || 'Ошибка входа по PIN',
    });
  }
});

// 13m. Trusted-Device PIN: Revoke a single trusted device (strict ownership check)
apiRouter.delete('/auth/pin/devices/:id', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 20, 60000, 'pin_manage')) return;
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }
  try {
    const deviceId = String(req.params.id || '').trim();
    if (!deviceId || deviceId.length > 128) {
      return res.status(400).json({ success: false, error: 'Некорректный идентификатор устройства.' });
    }
    const rawDeviceToken = extractDeviceTokenFromCookieHeader(req.headers.cookie);
    const { removed, wasCurrentDevice } = await devicePinService.revokeDevice(
      caller.user.id,
      deviceId,
      rawDeviceToken
    );
    if (wasCurrentDevice) {
      clearDeviceCookie(res);
    }
    auditLogService.record({
      action: 'auth.pin.device.revoked',
      actorUserId: caller.user.id,
      actorEmail: caller.user.email,
      targetId: removed.id,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { deviceName: removed.deviceName, wasCurrentDevice },
    });
    return res.json({ success: true, deletedId: removed.id, wasCurrentDevice });
  } catch (err: any) {
    const status = err instanceof DevicePinError ? err.status : 500;
    return res.status(status).json({
      success: false,
      error: err?.message || 'Не удалось отозвать доверенное устройство',
    });
  }
});

// 13n. Trusted-Device PIN: Revoke ALL trusted devices for current user
apiRouter.delete('/auth/pin/devices', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 10, 60000, 'pin_manage')) return;
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }
  try {
    const revokedCount = await devicePinService.revokeAllForUser(caller.user.id);
    clearDeviceCookie(res);
    auditLogService.record({
      action: 'auth.pin.devices.revoked_all',
      actorUserId: caller.user.id,
      actorEmail: caller.user.email,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { revokedCount },
    });
    return res.json({ success: true, revokedCount });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: err?.message || 'Не удалось отозвать доверенные устройства',
    });
  }
});

// 14. Quick Demo User
apiRouter.post('/auth/demo', (req: Request, res: Response) => {
  // Демо-вход выдаёт ЛЮБОМУ посетителю сессию одного общего аккаунта с тарифом PRO: каждый может
  // добавить туда ключ брокера, запускать роботов, менять пароль и видеть действия других посетителей.
  // В production выключен, пока владелец явно не включит ENABLE_DEMO_LOGIN=true.
  const demoEnabled =
    process.env.NODE_ENV !== 'production' ||
    (process.env.ENABLE_DEMO_LOGIN || '').trim().toLowerCase() === 'true';
  if (!demoEnabled) {
    return res.status(403).json({ success: false, error: 'Демо-доступ отключён администратором платформы.' });
  }
  if (!checkAuthRateLimit(req, res, 10, 60000)) return;
  try {
    let demoUser = userStore.findByEmail('trader@botik.ru');
    if (!demoUser) {
      demoUser = userStore.createUser({
        email: 'trader@botik.ru',
        name: 'Александр Трейдер',
        passwordHash: hashPassword('demo1234')
      });
    }

    const freshDemo = userStore.findById(demoUser.id) || demoUser;
    const userData = userStore.getUserData(freshDemo.id);
    const sessionToken = signSessionToken(freshDemo.id, freshDemo.email, freshDemo.role, freshDemo.tokenVersion || 0);
    setSessionCookie(res, sessionToken);

    res.json({
      success: true,
      user: userStore.sanitize(freshDemo),
      bots: userData?.bots || [],
      globalRefreshToken: userData?.globalRefreshToken || '',
      hasToken: userData?.hasToken || false,
      maskedToken: userData?.maskedToken || '',
      customPresets: userData?.customPresets || []
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 14b. Logout user (manual logout revokes all sessions via tokenVersion; idle_timeout clears current browser session cookie only while keeping trusted-device cookie for fast PIN re-entry)
apiRouter.post('/auth/logout', (req: Request, res: Response) => {
  const reason = req.body?.reason === 'idle_timeout' ? 'idle_timeout' : 'manual';
  try {
    const caller = resolveCallerUser(req);
    if (caller.user) {
      if (reason === 'manual') {
        userStore.incrementTokenVersion(caller.user.id);
      }
      auditLogService.record({
        action: reason === 'idle_timeout' ? 'auth.idle_logout' : 'auth.logout',
        actorUserId: caller.user.id,
        actorEmail: caller.user.email,
        ip: getClientIp(req),
        outcome: 'success',
        metadata: { reason },
      });
    }
  } catch (_) {}
  clearSessionCookie(res);
  res.json({
    success: true,
    reason,
    message: reason === 'idle_timeout'
      ? 'Сессия завершена из-за отсутствия активности'
      : 'Сессия успешно завершена',
  });
});

// 14b2. Explicit Panic Revocation: Logout from ALL devices immediately
apiRouter.post('/auth/logout-all', async (req: Request, res: Response) => {
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }
  const nextVersion = userStore.incrementTokenVersion(caller.user.id);
  const revokedDevices = await devicePinService.revokeAllForUser(caller.user.id).catch(() => 0);
  clearSessionCookie(res);
  clearDeviceCookie(res);
  auditLogService.record({
    action: 'auth.logout_all',
    actorUserId: caller.user.id,
    actorEmail: caller.user.email,
    ip: getClientIp(req),
    outcome: 'success',
    metadata: { tokenVersion: nextVersion, revokedDevices },
  });
  res.json({
    success: true,
    message: 'Все активные сессии и доверенные устройства отозваны'
  });
});

// 14c. Current Authenticated User (validated via HttpOnly cookie or signed token)
apiRouter.get('/auth/me', (req: Request, res: Response) => {
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({ success: false, error: 'Сессия не найдена или истекла' });
  }

  const userData = userStore.getUserData(caller.user.id);
  res.json({
    success: true,
    user: userStore.sanitize(caller.user),
    bots: userData?.bots || [],
    hasToken: userData?.hasToken || false,
    maskedToken: userData?.maskedToken || '',
    maskedBrokerTokens: userData?.maskedBrokerTokens || {},
    customPresets: userData?.customPresets || []
  });
});

// 15. Check all users (protected: admin only)
apiRouter.get('/auth/users', (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;
  try {
    const users = userStore.getUsers().map((u) => userStore.sanitize(u));
    res.json({ success: true, count: users.length, users });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 16. Request Email Confirmation Code for Password Reset
apiRouter.post('/auth/forgot-password', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 5, 60000)) return;
  try {
    const { email } = req.body || {};
    if (!email || typeof email !== 'string' || !email.includes('@')) {
      return res.status(400).json({ success: false, error: 'Укажите корректный email адрес' });
    }

    const cleanEmail = email.trim().toLowerCase();
    if (!checkKeyRateLimit(`reset:${cleanEmail}`, 3, 15 * 60 * 1000)) {
      return res.status(429).json({ success: false, error: 'Код уже отправлялся несколько раз. Подождите 15 минут.' });
    }
    const user = userStore.findByEmail(cleanEmail);
    if (!user) {
      // Тот же ответ, что и для существующего email: не раскрываем, кто зарегистрирован
      return res.json({
        success: true,
        email: cleanEmail,
        message: `Если аккаунт с адресом ${cleanEmail} существует, код подтверждения отправлен на него`,
        expiresMinutes: 10,
        simulated: false,
        emailSent: true,
      });
    }

    const { code, expiresAt } = userStore.createVerificationCode(cleanEmail, 'reset_password');

    // Send email via Exim / SMTP
    const emailResult = await emailService.sendPasswordResetCode(cleanEmail, code);
    if (emailResult.rateLimited) {
      return res.status(429).json({
        success: false,
        error: emailResult.error || 'Почтовый сервис временно перегружен. Повторите попытку через минуту.',
      });
    }

    res.json({
      success: true,
      email: cleanEmail,
      message: emailResult.simulated
        ? `Внимание: почтовый сервер не смог отправить письмо. Попробуйте позже или обратитесь в поддержку.`
        : `Код подтверждения отправлен на ${cleanEmail}`,
      expiresMinutes: 10,
      simulated: emailResult.simulated,
      emailSent: !emailResult.simulated,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка отправки кода подтверждения' });
  }
});

// 17. Verify Email Confirmation Code
apiRouter.post('/auth/verify-code', (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 10, 60000)) return;
  try {
    const { email, code, type = 'reset_password' } = req.body || {};

    if (!email || typeof email !== 'string') {
      return res.status(400).json({ success: false, error: 'Укажите email' });
    }
    if (!code || typeof code !== 'string') {
      return res.status(400).json({ success: false, error: 'Введите 6-значный код подтверждения' });
    }

    const cleanEmail = email.trim().toLowerCase();
    if (!checkKeyRateLimit(`verify_code:${cleanEmail}`, 10, 15 * 60000)) {
      return res.status(429).json({
        success: false,
        error: 'Слишком много попыток проверки кода для этого email. Подождите 15 минут.'
      });
    }
    const isValid = userStore.verifyCode(cleanEmail, code.trim(), type);

    if (!isValid) {
      return res.status(400).json({
        success: false,
        error: 'Неверный или истекший код подтверждения. Пожалуйста, проверьте код или запросите новый.'
      });
    }

    res.json({
      success: true,
      message: 'Код подтверждения успешно проверен',
      email: cleanEmail,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка проверки кода' });
  }
});

// 18. Reset Password with Verified Code
apiRouter.post('/auth/reset-password', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 5, 60000, 'reset')) return;
  try {
    const { email, code, newPassword } = req.body || {};

    if (!email || typeof email !== 'string') {
      return res.status(400).json({ success: false, error: 'Укажите email' });
    }
    if (!code || typeof code !== 'string') {
      return res.status(400).json({ success: false, error: 'Введите код подтверждения' });
    }
    if (!newPassword || typeof newPassword !== 'string' || newPassword.trim().length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ success: false, error: `Новый пароль должен содержать минимум ${MIN_PASSWORD_LENGTH} символов` });
    }

    const cleanEmail = email.trim().toLowerCase();
    if (!checkKeyRateLimit(`reset_password:${cleanEmail}`, 6, 15 * 60000)) {
      return res.status(429).json({
        success: false,
        error: 'Слишком много попыток сброса пароля для этого email. Подождите 15 минут.'
      });
    }
    const isValid = userStore.consumeCode(cleanEmail, code.trim(), 'reset_password');

    if (!isValid) {
      return res.status(400).json({
        success: false,
        error: 'Неверный или истекший код подтверждения. Пожалуйста, запросите код повторно.'
      });
    }

    const updatedUser = await userStore.updatePasswordAsync(cleanEmail, newPassword.trim());
    const revokedDevices = await devicePinService.revokeAllForUser(updatedUser.id).catch(() => 0);
    clearDeviceCookie(res);
    auditLogService.record({
      action: 'auth.password.reset',
      actorUserId: updatedUser.id,
      actorEmail: updatedUser.email,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { revokedDevices },
    });

    res.json({
      success: true,
      message: 'Пароль успешно изменен! Вы можете войти в терминал с новым паролем.',
      user: userStore.sanitize(updatedUser),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка сброса пароля' });
  }
});

// 19. Send Email Verification Code (Locked to authenticated user in production to prevent open SMTP relay abuse)
apiRouter.post('/auth/send-verification-email', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 5, 60000, 'verify_email')) return;
  try {
    const isProd = process.env.NODE_ENV === 'production';
    const caller = resolveCallerUser(req);
    if (isProd && !caller.user) {
      return res.status(401).json({
        success: false,
        error: 'Для отправки кода подтверждения требуется авторизация.'
      });
    }

    const { email, name } = req.body || {};
    if (!email || typeof email !== 'string' || !email.includes('@')) {
      return res.status(400).json({ success: false, error: 'Укажите корректный email' });
    }

    const cleanEmail = email.trim().toLowerCase();
    if (isProd && caller.user && caller.user.role !== 'admin' && caller.user.email.toLowerCase() !== cleanEmail) {
      return res.status(403).json({
        success: false,
        error: 'Нельзя отправлять код подтверждения на чужой email.'
      });
    }

    if (!checkKeyRateLimit(`verify:${cleanEmail}`, 3, 15 * 60 * 1000)) {
      return res.status(429).json({ success: false, error: 'Код уже отправлялся несколько раз. Подождите 15 минут.' });
    }
    const { code } = userStore.createVerificationCode(cleanEmail, 'verify_email');

    const emailResult = await emailService.sendVerificationCode(cleanEmail, code, name);
    if (emailResult.rateLimited) {
      return res.status(429).json({
        success: false,
        error: emailResult.error || 'Почтовый сервис временно перегружен. Повторите попытку через минуту.',
      });
    }

    res.json({
      success: true,
      message: emailResult.simulated
        ? `Внимание: почтовый сервер не смог отправить письмо. Попробуйте позже или обратитесь в поддержку.`
        : `Код подтверждения отправлен на ${cleanEmail}`,
      simulated: emailResult.simulated,
      emailSent: !emailResult.simulated,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 20. Email / SMTP Service Status & Diagnostics
apiRouter.get('/email/config', async (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;
  const checkConnection = req.query.verify === 'true';
  const cfg = emailService.getConfig();

  if (checkConnection) {
    const check = await emailService.verifyConnection();
    return res.json({
      success: true,
      engine: 'Exim / SMTP',
      connected: check.success,
      error: check.error,
      config: {
        host: cfg.host,
        port: cfg.port,
        secure: cfg.secure,
        from: cfg.from,
        authConfigured: Boolean(cfg.user && cfg.pass),
        authUser: cfg.user ? `${cfg.user.substring(0, 3)}***` : '',
      },
    });
  }

  res.json({
    success: true,
    engine: 'Exim / SMTP',
    config: {
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      from: cfg.from,
      authConfigured: Boolean(cfg.user && cfg.pass),
      authUser: cfg.user ? `${cfg.user.substring(0, 3)}***` : '',
    },
  });
});

// 21. Email Direct Test Endpoint (to test real email delivery)
apiRouter.post('/email/test-send', async (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;
  try {
    const { to } = req.body || {};
    if (!to || typeof to !== 'string' || !to.includes('@')) {
      return res.status(400).json({ success: false, error: 'Укажите email адрес получателя' });
    }

    const testCode = crypto.randomInt(100000, 1000000).toString();
    const result = await emailService.sendVerificationCode(to.trim(), testCode, 'Тестовый получатель');

    res.json({
      success: true,
      deliveredToSMTP: !result.simulated,
      diagnosis: result.error || null,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка отправки тестового письма' });
  }
});

// 22. User Feedback / Support Request (dispatched to info@ralys.ru with direct user Reply-To)
apiRouter.post('/feedback', async (req: Request, res: Response) => {
  if (!checkAuthRateLimit(req, res, 3, 10 * 60 * 1000, 'feedback')) return;
  try {
    const { email, name, category, subject, message, systemDiagnostics } = req.body || {};

    if (!email || typeof email !== 'string' || !email.includes('@')) {
      return res.status(400).json({ success: false, error: 'Укажите корректный email для обратной связи' });
    }
    if (!message || typeof message !== 'string' || message.trim().length < 5) {
      return res.status(400).json({ success: false, error: 'Текст обращения должен содержать не менее 5 символов' });
    }
    if (message.trim().length > 5000) {
      return res.status(400).json({ success: false, error: 'Текст обращения не должен превышать 5000 символов' });
    }

    const cleanEmail = email.trim().toLowerCase();
    if (!checkKeyRateLimit(`feedback_email:${cleanEmail}`, 3, 15 * 60 * 1000)) {
      return res.status(429).json({
        success: false,
        error: 'С этого адреса уже отправлено несколько обращений. Подождите 15 минут.'
      });
    }

    const result = await emailService.sendFeedbackEmail({
      userEmail: cleanEmail,
      userName: name,
      category,
      subject,
      message: message.trim(),
      systemDiagnostics,
    });
    if (result.rateLimited) {
      return res.status(429).json({
        success: false,
        error: result.error || 'Почтовый сервис временно перегружен. Повторите попытку через минуту.',
      });
    }

    res.json({
      success: true,
      deliveredTo: 'info@ralys.ru',
      message: result.simulated
        ? 'Ваше обращение принято и сохранено на сервере (почтовый шлюз работает в автономном режиме)'
        : 'Ваше обращение успешно отправлено в службу поддержки на info@ralys.ru!',
      simulated: result.simulated,
      emailSent: !result.simulated,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка отправки обращения' });
  }
});

// 23. Update User Profile (Name, Avatar)
apiRouter.post('/user/profile', (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация' });
    }

    const { userId, name, avatar } = req.body || {};
    if (caller.user.role !== 'admin' && userId && userId !== caller.user.id) {
      return res.status(403).json({ success: false, error: 'Запрещено изменять профиль другого пользователя (BOLA/IDOR protection)' });
    }

    const targetUserId = (caller.user.role === 'admin' && userId) ? userId : caller.user.id;

    const updated = userStore.updateProfile(targetUserId, { name, avatar });
    if (updated.avatar && updated.avatar.length > 50 && updated.name) {
      bonusService.awardActivity(targetUserId, 'COMPLETE_PROFILE').catch(() => {});
    }
    res.json({
      success: true,
      user: userStore.sanitize(updated),
      message: 'Профиль успешно сохранен'
    });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message || 'Ошибка обновления профиля' });
  }
});

// 24. Change User Password
apiRouter.post('/user/change-password', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация' });
    }

    const { userId, currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ success: false, error: 'Заполните все обязательные поля' });
    }
    if (caller.user.role !== 'admin' && userId && userId !== caller.user.id) {
      return res.status(403).json({ success: false, error: 'Запрещено менять пароль другого пользователя (BOLA/IDOR protection)' });
    }

    const targetUserId = (caller.user.role === 'admin' && userId) ? userId : caller.user.id;

    const updatedUser = await userStore.changePasswordAsync(targetUserId, currentPassword, newPassword);
    const revokedDevices = await devicePinService.revokeAllForUser(targetUserId).catch(() => 0);

    // If caller changed their own password, reissue session cookie with the new tokenVersion so the current session stays authenticated
    if (targetUserId === caller.user.id) {
      const newSessionToken = signSessionToken(updatedUser.id, updatedUser.email, updatedUser.role, updatedUser.tokenVersion || 0);
      setSessionCookie(res, newSessionToken);
      clearDeviceCookie(res);
    }
    auditLogService.record({
      action: 'auth.password.changed',
      actorUserId: caller.user.id,
      actorEmail: caller.user.email,
      targetId: targetUserId,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { revokedDevices },
    });

    res.json({
      success: true,
      message: 'Пароль успешно изменен'
    });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message || 'Ошибка смены пароля' });
  }
});

// 25. BCS Gateway Ping Check
apiRouter.get('/bcs/ping', async (req: Request, res: Response) => {
  const clientIp = getClientIp(req);
  if (!checkKeyRateLimit(`bcs_ping:${clientIp}`, 20, 60000)) {
    return res.status(429).json({
      success: false,
      error: 'Слишком много запросов проверки шлюза БКС. Повторите через минуту.'
    });
  }
  const startTime = Date.now();
  try {
    const bcsUrl = 'https://be.broker.ru';
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);

    const bcsRes = await fetch(bcsUrl, {
      method: 'HEAD',
      signal: controller.signal
    }).catch(() => null);
    clearTimeout(timeout);

    const latencyMs = Date.now() - startTime;
    res.json({
      success: true,
      online: true,
      latencyMs,
      gateway: bcsUrl,
      timestamp: new Date().toISOString()
    });
  } catch (err: any) {
    res.json({
      success: true,
      online: false,
      latencyMs: Date.now() - startTime,
      error: err.message || 'Таймаут соединения с сервером БКС'
    });
  }
});

// ==========================================
// ADMIN CONTROL PANEL (/cp) API ROUTES
// ==========================================

// Helper: check admin permissions (strictly requiring cryptographically verified HMAC session)
function verifyAdminAuth(req: Request, res: Response): boolean {
  const resolved = resolveCallerUser(req);
  if (resolved.user && resolved.user.role === 'admin' && resolved.isCryptographicallyVerified) {
    return true;
  }

  res.status(403).json({
    success: false,
    error: 'Доступ запрещен: требуются права администратора платформы и действующая криптографически подписанная сессия (role: admin)'
  });
  return false;
}

// Directory size calculation helper
function getDirSizeSync(dirPath: string): number {
  let size = 0;
  if (!fs.existsSync(dirPath)) return 0;
  try {
    const files = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const file of files) {
      const p = path.join(dirPath, file.name);
      if (file.isDirectory()) {
        size += getDirSizeSync(p);
      } else {
        try {
          size += fs.statSync(p).size;
        } catch (_) {}
      }
    }
  } catch (_) {}
  return size;
}

// 26. Admin Overview: Platform KPIs & Quick Telemetry
apiRouter.get('/admin/overview', (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;

  try {
    const users = userStore.getAllUsers();
    const fleet = botProcessManager.getAllFleetProcesses();
    const fleetResourceUsage = botProcessManager.getFleetResourceUsage();
    const allBotsCount = users.reduce((acc, u) => acc + (u.botsCount || 0), 0);

    const memUsage = process.memoryUsage();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;

    res.json({
      success: true,
      data: {
        users: {
          total: users.length,
          traders: users.filter((u) => u.role === 'trader').length,
          plus: users.filter((u) => u.role === 'plus').length,
          pro: users.filter((u) => u.role === 'pro').length,
          admins: users.filter((u) => u.role === 'admin').length,
          withBcsToken: users.filter((u) => u.hasToken).length,
        },
        bots: {
          totalConfigured: allBotsCount,
          activeProcesses: fleet.length,
          totalCpuPercent: fleetResourceUsage.totalCpuPercent,
          totalRamMb: fleetResourceUsage.totalRamMb,
        },
        shards: shardHostManager.getShardsSummary(),
        system: {
          osType: os.type(),
          platform: os.platform(),
          release: os.release(),
          cpuCount: os.cpus().length,
          loadAvg: os.loadavg(),
          totalMemMb: Math.round(totalMem / (1024 * 1024)),
          usedMemMb: Math.round(usedMem / (1024 * 1024)),
          freeMemMb: Math.round(freeMem / (1024 * 1024)),
          processRssMb: Math.round(memUsage.rss / (1024 * 1024)),
          processHeapMb: Math.round(memUsage.heapUsed / (1024 * 1024)),
          uptimeSeconds: Math.floor(process.uptime()),
          nodeVersion: process.version,
        },
        storage: {
          botDataMb: (getDirSizeSync(path.join(process.cwd(), 'bot_data')) / (1024 * 1024)).toFixed(2),
          logsMb: (getDirSizeSync(path.join(process.cwd(), 'logs')) / (1024 * 1024)).toFixed(2),
          stateMb: (getDirSizeSync(path.join(process.cwd(), 'state')) / (1024 * 1024)).toFixed(2),
        },
        timestamp: new Date().toISOString()
      }
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 27. Admin Fleet: All bots across all users with process details
apiRouter.get('/admin/fleet', (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;

  try {
    const rawUsers = userStore.getUsers();
    const activeFleetMap = new Map<string, any>();
    botProcessManager.getAllFleetProcesses().forEach((item) => {
      activeFleetMap.set(item.botId, item);
    });

    const allFleetItems: any[] = [];

    for (const u of rawUsers) {
      const bots = Array.isArray(u.bots) ? u.bots : [];
      for (const bot of bots) {
        const live = activeFleetMap.get(bot.id) || botProcessManager.getBotProcessStatus(bot.id, bot.ticker, bot.name);
        const isRunning = Boolean(
          activeFleetMap.has(bot.id) ||
          live.isRunning ||
          live.status === 'running' ||
          (live.pid && !shardHostManager.isShardPid(live.pid) && botProcessManager.isPidAlive(live.pid))
        );

        const resources = isRunning && live.pid
          ? (live.cpuPercent !== undefined ? { cpuPercent: live.cpuPercent, memoryRssMb: live.memoryRssMb } : botProcessManager.getProcessResourceUsage(live.pid))
          : { cpuPercent: null, memoryRssMb: null };

        const botType = bot.botType || live.config?.botType || (live.state?.futures_state ? 'futures' : (bot.strategies || live.config?.strategies ? 'multik' : 'antigeil'));

        allFleetItems.push({
          botId: bot.id,
          userId: u.id,
          userEmail: u.email,
          userName: u.name,
          name: bot.name || `Робот ${bot.ticker}`,
          ticker: bot.ticker,
          botType,
          tradeMode: bot.tradeMode || live.config?.tradeMode,
          timeframe: bot.timeframe || live.config?.timeframe,
          strategies: bot.strategies || live.config?.strategies,
          maxPositionPercent: bot.maxPositionPercent ?? live.config?.maxPositionPercent,
          dailyLossLimit: bot.dailyLossLimit ?? live.config?.dailyLossLimit,
          E: bot.E ?? 0,
          P: bot.P ?? 0,
          Z: bot.Z ?? 0,
          C: bot.C ?? 0,
          orderType: bot.orderType || 'market',
          isRunning: !!isRunning,
          pid: live.pid || null,
          uptimeSeconds: live.uptimeSeconds || 0,
          startedAt: live.startedAt || null,
          lastLog: live.lastLog || '',
          cpuPercent: resources.cpuPercent,
          memoryRssMb: resources.memoryRssMb,
          state: sanitizeBotStateForClient(live.state)
        });
      }
    }

    // Include active processes and auto-adopt them to their registered owners if unmapped
    const mappedBotIds = new Set(allFleetItems.map((item) => item.botId));
    for (const [activeBotId, live] of activeFleetMap.entries()) {
      if (!mappedBotIds.has(activeBotId)) {
        let ownerId = live.config?.userId;
        let ownerEmail = live.config?.userEmail;
        let botConfig = live.config;

        const workdir = path.join(process.cwd(), 'bot_data', activeBotId);
        const cfgPath = path.join(workdir, 'config.json');
        let diskCfg: any = {};
        if (fs.existsSync(cfgPath)) {
          try {
            diskCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) || {};
            if (!ownerId && diskCfg.userId) ownerId = diskCfg.userId;
            if (!ownerEmail && diskCfg.userEmail) ownerEmail = diskCfg.userEmail;
          } catch (_) {}
        }
        botConfig = userStore.mergeBotConfigPreservingDefined(diskCfg, botConfig || {}, activeBotId);

        // Check if this bot belongs to a registered user
        let matchedUser = rawUsers.find(
          (u) => (ownerId && u.id === ownerId) || (ownerEmail && u.email.toLowerCase() === ownerEmail.toLowerCase())
        );

        if (!matchedUser) {
          // Check if activeBotId is present in any registered user's bots list
          matchedUser = rawUsers.find((u) => Array.isArray(u.bots) && u.bots.some((b: any) => b.id === activeBotId));
        }

        const realTicker = live.ticker && live.ticker !== 'UNKNOWN'
          ? live.ticker
          : botConfig?.ticker || live.ticker || 'UNKNOWN';
        const realName = live.name
          ? live.name
          : botConfig?.name || `Робот ${realTicker}`;

        if (matchedUser) {
          // AUTO-ADOPT: Restore bot into userStore and PostgreSQL
          const restoredBot = userStore.mergeBotConfigPreservingDefined(botConfig || {}, {
            id: activeBotId,
            userId: matchedUser.id,
            userEmail: matchedUser.email,
            ticker: realTicker,
            name: realName,
            botType: live.config?.botType || botConfig?.botType || (live.state?.futures_state ? 'futures' : (botConfig?.strategies ? 'multik' : 'antigeil')),
            isRunning: true,
            pid: live.pid,
            updatedAt: new Date().toISOString()
          }, activeBotId);

          try {
            userStore.addOrUpdateBot(matchedUser.id, restoredBot);
          } catch (_) {}

          allFleetItems.push({
            botId: activeBotId,
            userId: matchedUser.id,
            userEmail: matchedUser.email,
            userName: matchedUser.name,
            name: realName,
            ticker: realTicker,
            botType: restoredBot.botType,
            tradeMode: restoredBot.tradeMode,
            timeframe: restoredBot.timeframe,
            strategies: restoredBot.strategies,
            maxPositionPercent: restoredBot.maxPositionPercent,
            dailyLossLimit: restoredBot.dailyLossLimit,
            E: restoredBot.E ?? 0,
            P: restoredBot.P ?? 0,
            Z: restoredBot.Z ?? 0,
            C: restoredBot.C ?? 0,
            orderType: restoredBot.orderType || 'market',
            isRunning: true,
            pid: live.pid || null,
            uptimeSeconds: live.uptimeSeconds || 0,
            startedAt: live.startedAt || null,
            lastLog: live.lastLog || '',
            cpuPercent: live.cpuPercent || 0,
            memoryRssMb: live.memoryRssMb || 0,
            state: sanitizeBotStateForClient(live.state)
          });
        } else {
          // Unassigned orphan
          const orphanBotType = live.config?.botType || botConfig?.botType || (live.state?.futures_state ? 'futures' : (live.config?.strategies ? 'multik' : 'antigeil'));
          allFleetItems.unshift({
            botId: activeBotId,
            userId: 'system-orphan',
            userEmail: 'Активный процесс ОС (сирота)',
            userName: 'Фоновый процесс Python',
            name: realName,
            ticker: realTicker,
            botType: orphanBotType,
            tradeMode: live.config?.tradeMode || botConfig?.tradeMode,
            timeframe: live.config?.timeframe || botConfig?.timeframe,
            strategies: live.config?.strategies || botConfig?.strategies,
            maxPositionPercent: live.config?.maxPositionPercent || botConfig?.maxPositionPercent,
            dailyLossLimit: live.config?.dailyLossLimit || botConfig?.dailyLossLimit,
            E: live.config?.E ?? botConfig?.E ?? 0,
            P: live.config?.P ?? botConfig?.P ?? 0,
            Z: live.config?.Z ?? botConfig?.Z ?? 0,
            C: live.config?.C ?? botConfig?.C ?? 0,
            orderType: live.config?.orderType || botConfig?.orderType || 'market',
            isRunning: true,
            pid: live.pid || null,
            uptimeSeconds: live.uptimeSeconds || 0,
            startedAt: live.startedAt || null,
            lastLog: live.lastLog || '',
            cpuPercent: live.cpuPercent || 0,
            memoryRssMb: live.memoryRssMb || 0,
            state: sanitizeBotStateForClient(live.state)
          });
        }
      }
    }

    res.json({ success: true, data: allFleetItems });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 28. Admin: Stop specific bot
apiRouter.post('/admin/fleet/:id/stop', async (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;

  try {
    const botId = req.params.id;
    const result = await botProcessManager.stopBot(botId);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 28b. Admin: Clean Ghost Bots
apiRouter.post('/admin/fleet/clean-ghosts', async (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;

  try {
    const result = await userStore.cleanGhostBots();
    res.json({
      success: true,
      message: `Успешно очищено ${result.deletedCount} призрачных/неактивных ботов`,
      deletedCount: result.deletedCount,
      deletedIds: result.deletedIds
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 29. Admin: Restart specific bot
apiRouter.post('/admin/fleet/:id/start', async (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;

  try {
    const botId = req.params.id;
    const rawUsers = userStore.getUsers();
    let foundBot: any = null;
    let foundToken = '';

    for (const u of rawUsers) {
      const b = (u.bots || []).find((b: any) => b.id === botId);
      if (b) {
        foundBot = b;
        foundToken = u.globalRefreshToken || '';
        break;
      }
    }

    if (!foundBot) {
      return res.status(404).json({ success: false, error: 'Конфигурация робота не найдена' });
    }

    const result = await botProcessManager.startBot({
      ...foundBot,
      token: foundToken
    });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 30. Admin: Emergency Stop ALL running bots
apiRouter.post('/admin/fleet/emergency-stop', async (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;

  try {
    const result = await botProcessManager.stopAll();
    res.json({
      success: true,
      message: `Аварийная остановка выполнена. Остановлено процессов: ${result.count}`,
      stoppedCount: result.count
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 31. Admin: Users List
apiRouter.get('/admin/users', (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;

  try {
    const users = userStore.getAllUsers();
    res.json({ success: true, data: users });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 32. Admin: Update User Role (with 30-day default subscription duration for plus/pro)
apiRouter.post('/admin/users/:id/role', (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;

  try {
    const userId = req.params.id;
    const { role, durationDays = 30 } = req.body || {};
    if (!['trader', 'plus', 'pro', 'admin'].includes(role)) {
      return res.status(400).json({ success: false, error: 'Недопустимая роль. Доступны: trader, plus, pro, admin' });
    }
    const days = typeof durationDays === 'number' && durationDays > 0 ? durationDays : 30;
    const updated = userStore.updateUserRole(userId, role, days);
    const adminCaller = resolveCallerUser(req).user;
    auditLogService.record({
      action: 'admin.user_role_updated',
      actorUserId: adminCaller?.id,
      actorEmail: adminCaller?.email,
      targetId: userId,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { role, durationDays: days },
    });
    res.json({ success: true, user: updated });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// 32b. Admin: Extend or Activate Subscription by Days
apiRouter.post('/admin/users/:id/subscription', (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;

  try {
    const userId = req.params.id;
    const { days = 30, role } = req.body || {};
    const user = userStore.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, error: 'Пользователь не найден' });
    }

    const targetRole = role || (user.role === 'trader' ? 'plus' : user.role);
    if (targetRole !== 'plus' && targetRole !== 'pro') {
      return res.status(400).json({ success: false, error: 'Подписка активируется для тарифов Plus и PRO' });
    }

    const numDays = Math.max(1, Number(days) || 30);
    const updated = userStore.activateOrExtendSubscription(userId, targetRole, numDays);
    const adminCaller = resolveCallerUser(req).user;
    auditLogService.record({
      action: 'admin.user_subscription_updated',
      actorUserId: adminCaller?.id,
      actorEmail: adminCaller?.email,
      targetId: userId,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { role: targetRole, days: numDays },
    });
    res.json({
      success: true,
      user: userStore.sanitize(updated),
      message: `Подписка «${targetRole.toUpperCase()}» успешно продлена на ${numDays} дн. (до ${new Date(updated.planExpiresAt!).toLocaleDateString('ru-RU')})`
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 33. Admin: Update User Balance
apiRouter.post('/admin/users/:id/balance', (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;

  try {
    const userId = req.params.id;
    const { balance } = req.body || {};
    const num = Number(balance);
    if (isNaN(num) || num < 0) {
      return res.status(400).json({ success: false, error: 'Укажите корректный баланс' });
    }
    const updated = userStore.updateUserBalance(userId, num);
    const adminCaller = resolveCallerUser(req).user;
    auditLogService.record({
      action: 'admin.user_balance_updated',
      actorUserId: adminCaller?.id,
      actorEmail: adminCaller?.email,
      targetId: userId,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { balance: num },
    });
    res.json({ success: true, user: updated });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// 33b. Admin: Emergency Reset User 2FA
apiRouter.post('/admin/users/:id/reset-2fa', async (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;

  try {
    const userId = req.params.id;
    const targetUser = userStore.findById(userId);
    if (!targetUser) {
      return res.status(404).json({ success: false, error: 'Пользователь не найден' });
    }

    const result = await twoFactorService.adminResetTwoFactor(targetUser.id);
    userStore.incrementTokenVersion(targetUser.id);

    const adminCaller = resolveCallerUser(req).user;
    auditLogService.record({
      action: 'admin.user.2fa_reset',
      actorUserId: adminCaller?.id,
      actorEmail: adminCaller?.email,
      targetId: targetUser.id,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { targetEmail: targetUser.email, wasEnabled: result.wasEnabled, previousMethod: result.previousMethod },
    });

    if (result.wasEnabled) {
      emailService.sendTwoFactorSecurityNotice(targetUser.email, 'reset_by_admin', undefined, targetUser.name).catch(() => {});
    }

    res.json({
      success: true,
      wasEnabled: result.wasEnabled,
      user: userStore.sanitize(targetUser),
      message: result.wasEnabled
        ? `2FA для пользователя ${targetUser.email} сброшена, активные сессии завершены.`
        : `У пользователя ${targetUser.email} 2FA не была активна.`,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || 'Ошибка сброса 2FA' });
  }
});

// 34. Admin: Delete User
apiRouter.delete('/admin/users/:id', async (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;

  try {
    const userId = req.params.id;
    // Also stop all bots belonging to this user and clean their workdirs
    const user = userStore.findById(userId);
    if (user && Array.isArray(user.bots)) {
      for (const b of user.bots) {
        if (b && b.id) {
          await botProcessManager.stopBot(b.id);
          botProcessManager.deleteBotData(b.id);
        }
      }
    }

    const deleted = await userStore.deleteUser(userId);
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Пользователь не найден' });
    }
    const adminCaller = resolveCallerUser(req).user;
    auditLogService.record({
      action: 'admin.user_deleted',
      actorUserId: adminCaller?.id,
      actorEmail: adminCaller?.email,
      targetId: userId,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { deletedEmail: user?.email || '' },
    });
    res.json({ success: true, message: 'Пользователь успешно удален' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 34b. Admin: Read Tamper-Evident Security & FinTech Audit Logs (+ optional HMAC chain verification)
apiRouter.get('/admin/audit-logs', (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;
  try {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const action = typeof req.query.action === 'string' ? req.query.action : undefined;
    const actorUserId = typeof req.query.actorUserId === 'string' ? req.query.actorUserId : undefined;
    const verify = String(req.query.verify || '').toLowerCase() === '1' || String(req.query.verify || '').toLowerCase() === 'true';

    const logs = auditLogService.getRecentLogs({ limit, action, actorUserId });
    const integrity = verify ? auditLogService.verifyChain() : undefined;

    res.json({
      success: true,
      count: logs.length,
      integrity,
      logs,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 35. Admin: Get Logs for Bot or System
apiRouter.get('/admin/logs', (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;

  try {
    const botId = req.query.botId as string;
    const limit = Math.min(500, parseInt(req.query.limit as string || '100', 10));

    if (botId) {
      const logs = botProcessManager.getLogs(botId, limit);
      return res.json({ success: true, data: logs });
    }

    // Return aggregated system logs from state/active_bots.json and processes
    const activeProcesses = botProcessManager.getAllFleetProcesses();
    res.json({
      success: true,
      data: {
        activeProcesses,
        timestamp: new Date().toISOString()
      }
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 35b. Admin: Download Full Logs File for Bot
apiRouter.get('/admin/logs/download', (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;

  try {
    const botId = (req.query.botId as string) || '';
    if (!botId) {
      return res.status(400).json({ success: false, error: 'Параметр botId обязателен' });
    }

    const content = botProcessManager.getFullLogContent(botId);
    const filename = `bot_${String(botId).replace(/[^a-zA-Z0-9._-]/g, '_')}_full.log`;

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(content || `[${new Date().toISOString()}] Журнал выполнения робота ${botId} пуст.`);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Helper for broadcast campaigns history storage
function getBroadcastHistoryPath(): string {
  const stateDir = path.join(process.cwd(), 'state');
  if (!fs.existsSync(stateDir)) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  }
  return path.join(stateDir, 'broadcast_campaigns.json');
}

function loadBroadcastHistory(): any[] {
  try {
    const file = getBroadcastHistoryPath();
    if (fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, 'utf-8'));
    }
  } catch (_) {}
  return [];
}

function saveBroadcastCampaign(campaign: any) {
  try {
    const file = getBroadcastHistoryPath();
    const history = loadBroadcastHistory();
    history.unshift(campaign);
    // Keep last 100 campaigns
    fs.writeFileSync(file, JSON.stringify(history.slice(0, 100), null, 2), { encoding: 'utf-8', mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch (_) {}
  } catch (err) {
    console.error('[Broadcast] Failed to save campaign:', err);
  }
}

// 36. Admin: Get Broadcast History
apiRouter.get('/admin/broadcast/history', (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;
  try {
    const history = loadBroadcastHistory();
    res.json({ success: true, data: history });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 37. Admin: Send Broadcast Emails
apiRouter.post('/admin/broadcast/send', async (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;

  try {
    const { 
      audience = 'all', // 'all' | 'pro' | 'trader' | 'active_bots' | 'custom'
      customEmails = [], 
      subject, 
      messageText, 
      actionUrl, 
      actionText,
      testRecipient
    } = req.body || {};

    if (!subject || !subject.trim()) {
      return res.status(400).json({ success: false, error: 'Укажите тему письма' });
    }
    if (!messageText || !messageText.trim()) {
      return res.status(400).json({ success: false, error: 'Текст письма не может быть пустым' });
    }

    const allUsers = userStore.getAllUsers();
    let recipients: Array<{ email: string; name: string }> = [];

    if (testRecipient) {
      // Test sending mode to single admin email
      recipients = [{ email: testRecipient.trim().toLowerCase(), name: 'Администратор' }];
    } else {
      switch (audience) {
        case 'pro':
          recipients = allUsers
            .filter(u => u.role === 'pro')
            .map(u => ({ email: u.email, name: u.name || 'Трейдер' }));
          break;
        case 'plus':
          recipients = allUsers
            .filter(u => u.role === 'plus')
            .map(u => ({ email: u.email, name: u.name || 'Трейдер' }));
          break;
        case 'trader':
          recipients = allUsers
            .filter(u => u.role === 'trader')
            .map(u => ({ email: u.email, name: u.name || 'Трейдер' }));
          break;
        case 'active_bots': {
          const fleet = botProcessManager.getAllFleetProcesses();
          const activeBotUserIds = new Set<string>();
          for (const p of fleet) {
            for (const u of allUsers) {
              const uData = userStore.getUserData(u.id);
              const hasBot = uData && Array.isArray(uData.bots) && uData.bots.some((b: any) => b.id === p.botId);
              if (hasBot) activeBotUserIds.add(u.id);
            }
          }
          recipients = allUsers
            .filter(u => activeBotUserIds.has(u.id))
            .map(u => ({ email: u.email, name: u.name || 'Трейдер' }));
          break;
        }
        case 'custom': {
          const emailList: string[] = Array.isArray(customEmails) ? customEmails.map((e: any) => String(e).trim().toLowerCase()) : [];
          const targetEmails = new Set<string>(emailList);
          recipients = allUsers
            .filter(u => targetEmails.has(u.email.toLowerCase()))
            .map(u => ({ email: u.email, name: u.name || 'Трейдер' }));
          // Also allow arbitrary custom emails if passed
          for (const em of Array.from(targetEmails)) {
            if (!recipients.some(r => r.email === em)) {
              recipients.push({ email: em, name: 'Трейдер' });
            }
          }
          break;
        }
        case 'all':
        default:
          recipients = allUsers.map(u => ({ email: u.email, name: u.name || 'Трейдер' }));
          break;
      }
    }

    // Filter valid emails & deduplicate
    const seen = new Set<string>();
    const uniqueRecipients = recipients.filter(r => {
      const email = r.email.toLowerCase();
      if (!email || !email.includes('@') || seen.has(email)) return false;
      seen.add(email);
      return true;
    });

    if (uniqueRecipients.length === 0) {
      return res.status(400).json({ success: false, error: 'Не найдено ни одного получателя по заданным критериям' });
    }

    // Send emails with pacing to respect SMTP rates
    const results: Array<{ email: string; success: boolean; simulated?: boolean; error?: string }> = [];
    let sentCount = 0;
    let failedCount = 0;

    for (const recipient of uniqueRecipients) {
      // Personalize message text with user variables
      const personalizedMessage = messageText
        .replace(/{name}/g, recipient.name)
        .replace(/{email}/g, recipient.email);

      const sendResult = await emailService.sendBroadcastEmail({
        to: recipient.email,
        userName: recipient.name,
        subject: subject.trim(),
        messageText: personalizedMessage,
        actionUrl: actionUrl?.trim() || undefined,
        actionText: actionText?.trim() || undefined,
      });

      if (sendResult.success && !sendResult.simulated) {
        sentCount++;
        results.push({ email: recipient.email, success: true });
      } else if (sendResult.simulated) {
        results.push({ email: recipient.email, success: true, simulated: true, error: sendResult.error });
      } else {
        failedCount++;
        results.push({ email: recipient.email, success: false, error: sendResult.error || 'Ошибка доставки' });
      }

      // Small pacing delay between sends if multiple recipients
      if (uniqueRecipients.length > 1) {
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    }

    const campaignRecord = {
      id: `camp_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      createdAt: new Date().toISOString(),
      audience,
      subject: subject.trim(),
      messageText: messageText.trim(),
      actionUrl: actionUrl?.trim() || null,
      totalRecipients: uniqueRecipients.length,
      sentCount,
      failedCount,
      simulated: results.some(r => r.simulated),
      isTest: Boolean(testRecipient),
      testRecipient: testRecipient || null,
    };

    saveBroadcastCampaign(campaignRecord);

    res.json({
      success: true,
      message: `Рассылка завершена. Обработано получателей: ${uniqueRecipients.length}`,
      data: {
        campaign: campaignRecord,
        recipientsCount: uniqueRecipients.length,
        sentCount,
        failedCount,
        results
      }
    });
  } catch (err: any) {
    console.error('[Broadcast] Error:', err);
    res.status(500).json({ success: false, error: err.message || 'Ошибка выполнения рассылки' });
  }
});

// 32. Visitor Analytics: Public beacon tracking endpoint
apiRouter.post('/analytics/track', (req: Request, res: Response) => {
  try {
    const rawIp = getClientIp(req);
    const userAgent = req.headers['user-agent'] || '';
    const { path: visitPath, referrer } = req.body || {};

    const result = analyticsStore.recordHit({
      ip: rawIp,
      userAgent,
      path: typeof visitPath === 'string' ? visitPath : '/',
      referrer: typeof referrer === 'string' ? referrer : '',
    });

    res.json({ success: true, isUnique: result.isUnique });
  } catch (err: any) {
    // Non-blocking for analytics
    res.json({ success: false, error: err.message });
  }
});

// 33. Visitor Analytics: Admin summary & telemetry metrics
apiRouter.get('/admin/analytics', (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;

  try {
    const rangeParam = req.query.range as string;
    let days = 14;
    if (rangeParam === '7d') days = 7;
    else if (rangeParam === '30d') days = 30;
    else if (rangeParam === '14d') days = 14;

    const summary = analyticsStore.getSummary(days);
    res.json({ success: true, data: summary });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка загрузки аналитики' });
  }
});

// 34. Visitor Analytics: Reset stats (admin only)
apiRouter.post('/admin/analytics/reset', (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;

  try {
    analyticsStore.resetData();
    const summary = analyticsStore.getSummary(14);
    res.json({ success: true, message: 'Статистика посещаемости сброшена и пересчитана', data: summary });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// --- 35. MULTI-CHANNEL NOTIFICATIONS API ---
// ==========================================

// Get user notification preferences & Telegram status
apiRouter.get('/notifications/settings', (req: Request, res: Response) => {
  const { user } = resolveCallerUser(req);
  if (!user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }

  try {
    const settings = userStore.getUserNotificationPreferences(user.id);
    const hasTelegram = Boolean(user.telegramChatId && user.telegramChatId.trim().length > 0);
    const telegramUsername = user.telegramUsername || null;
    const botInfo = telegramService.getBotInfo();

    res.json({
      success: true,
      data: {
        settings,
        hasTelegram,
        telegramUsername,
        botInfo,
      }
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Update user notification preferences
apiRouter.post('/notifications/settings', (req: Request, res: Response) => {
  const { user } = resolveCallerUser(req);
  if (!user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }

  try {
    const updated = userStore.updateUserNotificationPreferences(user.id, req.body);
    res.json({ success: true, settings: updated });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Generate 15-minute single-use Deep Link token for Telegram binding
apiRouter.post('/notifications/telegram/bind-token', (req: Request, res: Response) => {
  const { user } = resolveCallerUser(req);
  if (!user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }

  try {
    const result = telegramService.generateBindToken(user.id);
    res.json({
      success: true,
      token: result.token,
      deepLink: result.deepLink,
      tgLink: result.tgLink,
      command: result.command,
      expiresAt: result.expiresAt,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Unbind Telegram from user account
apiRouter.post('/notifications/telegram/unbind', (req: Request, res: Response) => {
  const { user } = resolveCallerUser(req);
  if (!user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }

  try {
    if (twoFactorService.getEnabledMethod(user.id) === 'telegram') {
      return res.status(400).json({
        success: false,
        code: 'TELEGRAM_2FA_ACTIVE',
        error: 'Telegram используется для двухфакторной аутентификации (2FA). Сначала отключите 2FA или переключите её на другой способ в разделе «Безопасность».',
      });
    }
    userStore.unbindTelegram(user.id);
    res.json({ success: true, message: 'Telegram-аккаунт успешно отвязан' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Mock bind for development and interactive testing without real bot token
apiRouter.post('/notifications/telegram/mock-bind', (req: Request, res: Response) => {
  const { user } = resolveCallerUser(req);
  if (!user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }
  const allowMockBind =
    process.env.NODE_ENV !== 'production' &&
    (user.role === 'admin' || (process.env.ALLOW_TELEGRAM_MOCK_BIND || '').trim().toLowerCase() === 'true');
  if (!allowMockBind) {
    return res.status(403).json({ success: false, error: 'Тестовая привязка Telegram отключена в текущем окружении' });
  }

  try {
    const username = req.body.username ? (req.body.username.startsWith('@') ? req.body.username : `@${req.body.username}`) : '@trader_demo';
    const fakeChatId = `mock_${crypto.randomInt(10000000, 99999999)}`;
    userStore.bindTelegramToUser(user.id, fakeChatId, username);
    bonusService.awardActivity(user.id, 'LINK_TELEGRAM').catch(() => {});
    res.json({ success: true, message: 'Telegram подключен в тестовом режиме', username });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Incoming webhook for Telegram Bot updates (/start bind_...) (maintained for fallback)
apiRouter.post('/notifications/telegram/webhook', (req: Request, res: Response) => {
  // Fail-closed: require TELEGRAM_WEBHOOK_SECRET unless explicitly disabled in non-production dev mode.
  const expectedWebhookSecret = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
  const allowUnverifiedDev =
    process.env.NODE_ENV !== 'production' &&
    (process.env.ALLOW_UNVERIFIED_TELEGRAM_WEBHOOK || '').trim().toLowerCase() === 'true';

  if (!expectedWebhookSecret) {
    if (!allowUnverifiedDev) {
      return res.status(403).json({ ok: false, error: 'Webhook secret not configured' });
    }
  } else {
    const got = String(req.headers['x-telegram-bot-api-secret-token'] || '');
    const a = Buffer.from(got, 'utf-8');
    const b = Buffer.from(expectedWebhookSecret, 'utf-8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(403).json({ ok: false });
    }
  }
  // CRITICAL: Respond to Telegram immediately with 200 OK to prevent connection timeouts
  res.status(200).json({ ok: true });

  const update = req.body;
  if (update && typeof update === 'object') {
    setImmediate(async () => {
      try {
        await telegramService.handleWebhookUpdate(update);
      } catch (err: any) {
        console.warn('[TelegramWebhook] Background update processing warning:', err?.message || err);
      }
    });
  }
});

// Explicitly start Long Polling (getUpdates)
apiRouter.post('/notifications/telegram/start-polling', async (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;
  try {
    await telegramService.startPolling();
    res.json({
      success: true,
      message: 'Long Polling (getUpdates) запущен и готов к получению обновлений',
      info: telegramService.getBotInfo()
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Delete webhook on Telegram servers to clear blocked pending webhooks
apiRouter.post('/notifications/telegram/delete-webhook', async (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;
  try {
    const dropPending = req.body.dropPending === true;
    const ok = await telegramService.deleteWebhook(dropPending);
    res.json({
      success: ok,
      message: ok ? 'Вебхук успешно удален в Telegram Bot API' : 'Не удалось удалить вебхук или токен не задан'
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Get current Telegram bot status and polling mode
apiRouter.get('/notifications/telegram/status', (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;
  res.json({
    success: true,
    data: telegramService.getBotInfo()
  });
});

// Send interactive test alert across chosen channel
apiRouter.post('/notifications/test', async (req: Request, res: Response) => {
  const { user } = resolveCallerUser(req);
  if (!user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }

  const { channel = 'in_app' } = req.body;

  try {
    if (channel === 'telegram') {
      if (!user.telegramChatId) {
        return res.status(400).json({ success: false, error: 'Telegram не привязан к вашей учетной записи' });
      }
      const tgRes = await telegramService.sendTestAlert(user.telegramChatId);
      return res.json({ 
        success: tgRes.success, 
        error: tgRes.error, 
        message: tgRes.success ? 'Тестовое оповещение отправлено в Telegram' : (tgRes.error || 'Ошибка отправки в Telegram') 
      });
    }

    if (channel === 'email') {
      const emailRes = await emailService.sendTradingAlertEmail({
        to: user.email,
        recipientName: user.name,
        title: 'Тестовое уведомление BOTIK Platform',
        message: 'Это проверочное сообщение для подтверждения доставки важных торговых и системных оповещений на вашу электронную почту.',
        severity: 'info',
        details: {
          'Канал': 'Email (SMTP)',
          'Статус': 'Активен',
          'Сервер': 'botik.online',
        }
      });
      return res.json({
        success: emailRes.success,
        error: emailRes.error,
        simulated: emailRes.simulated,
        message: emailRes.success
          ? (emailRes.simulated ? 'Тестовое письмо отправлено в режиме эмуляции (проверьте настройки SMTP на сервере)' : 'Тестовое письмо успешно отправлено')
          : (emailRes.error || 'Ошибка отправки почты')
      });
    }

    // Default: In-App notification
    await notificationDispatcher.emitEvent({
      botId: 'test-bot',
      userId: user.id,
      category: 'system',
      severity: 'info',
      title: '🔔 Тестовое уведомление системы',
      message: 'Канал внутрисистемных уведомлений и звуковых алертов функционирует безупречно.',
      details: {
        'Платформа': 'BOTIK Terminal',
        'Время': new Date().toLocaleTimeString('ru-RU'),
      }
    });

    res.json({ success: true, message: 'Тестовое In-App уведомление создано' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Trigger daily digest manually on demand (for testing or immediate portfolio summary)
apiRouter.post('/notifications/daily-digest/trigger', async (req: Request, res: Response) => {
  const { user } = resolveCallerUser(req);
  if (!user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }

  try {
    const today = new Date().toISOString().substring(0, 10);
    const sent = await dailyDigestService.generateDigestForUser(user.id, 'manual', today);
    if (sent) {
      res.json({ success: true, message: 'Сводка портфеля успешно сформирована и отправлена в Telegram / In-App' });
    } else {
      res.status(400).json({ success: false, message: 'У пользователя отсутствуют настроенные роботы для сводки' });
    }
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Get user notification history
apiRouter.get('/notifications/history', (req: Request, res: Response) => {
  const { user } = resolveCallerUser(req);
  if (!user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }

  try {
    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 50;
    const history = notificationDispatcher.getUserNotifications(user.id, limit);
    res.json({ success: true, data: history });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Mark notifications as read
apiRouter.post('/notifications/read', (req: Request, res: Response) => {
  const { user } = resolveCallerUser(req);
  if (!user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }

  try {
    const ids = Array.isArray(req.body.ids) ? req.body.ids : undefined;
    const result = notificationDispatcher.markAsRead(user.id, ids);
    res.json({ success: true, unreadCount: result.unreadCount });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Server-Sent Events (SSE) stream for live In-App notifications
apiRouter.get('/notifications/stream', (req: Request, res: Response) => {
  const { user } = resolveCallerUser(req);
  if (!user) {
    return res.status(401).json({ success: false, error: 'Требуется авторизация' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  notificationDispatcher.registerSseClient(user.id, res);
});

// --- Bonus Program API Endpoints ---

// Get current user bonus wallet status, activities and transaction history
apiRouter.get('/bonus/status', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация для доступа к кошельку' });
    }

    const status = await bonusService.getUserBonusStatus(caller.user.id);
    const recentOrders = await robokassaService.getUserOrders(caller.user.id, 10);
    const rkCfg = robokassaService.getRuntimeConfig();

    res.json({
      success: true,
      data: {
        ...status,
        recentOrders,
        robokassaConfig: {
          configured: rkCfg.configured,
          merchantLogin: rkCfg.merchantLogin,
          isTest: rkCfg.isTest,
          hashAlgo: rkCfg.hashAlgo,
          tax: rkCfg.tax
        }
      }
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка загрузки бонусного баланса' });
  }
});

// Mark knowledge base guide as read and award bonus
apiRouter.post('/bonus/read-guide', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация' });
    }

    const result = await bonusService.awardActivity(caller.user.id, 'READ_GUIDE');
    const status = await bonusService.getUserBonusStatus(caller.user.id);
    const updatedUser = userStore.findById(caller.user.id);

    res.json({
      success: true,
      result,
      data: status,
      user: updatedUser ? userStore.sanitize(updatedUser) : undefined
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка обработки активности' });
  }
});

// Redeem bonus points for subscription tariff activation / discount
apiRouter.post('/bonus/redeem-tariff', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация' });
    }

    const { planId, points } = req.body || {};
    if (planId !== 'plus' && planId !== 'pro') {
      return res.status(400).json({ success: false, error: 'Бонусами можно оплатить тариф Plus или PRO' });
    }

    const numPoints = points !== undefined ? Number(points) : undefined;
    const result = await bonusService.redeemTariff(caller.user.id, planId, numPoints);
    if (!result.success) {
      return res.status(400).json(result);
    }

    const updatedUser = userStore.findById(caller.user.id);
    const status = await bonusService.getUserBonusStatus(caller.user.id);
    auditLogService.record({
      action: 'bonus.redeem_tariff',
      actorUserId: caller.user.id,
      actorEmail: caller.user.email,
      targetId: planId,
      ip: getClientIp(req),
      outcome: 'success',
      metadata: { planId, requiredPoints: result.requiredPoints, balanceAfter: result.balanceAfter },
    });

    res.json({
      success: true,
      message: result.message,
      newRole: result.newRole,
      balanceAfter: result.balanceAfter,
      user: updatedUser ? userStore.sanitize(updatedUser) : undefined,
      walletStatus: status
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка списания бонусов' });
  }
});

// Create a Robokassa top-up order for the user's bonus wallet
apiRouter.post('/bonus/topup', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация для пополнения баланса' });
    }

    const { amountRub, targetPlan } = req.body || {};
    const numAmount = Number(amountRub);
    if (!Number.isFinite(numAmount) || numAmount < 1) {
      return res.status(400).json({ success: false, error: 'Укажите корректную сумму пополнения (от 1 ₽)' });
    }

    const validTargetPlan = targetPlan === 'plus' || targetPlan === 'pro' ? targetPlan : null;
    const result = await robokassaService.createTopUpOrder({
      userId: caller.user.id,
      amountRub: numAmount,
      targetPlan: validTargetPlan
    });

    if (!result.success) {
      return res.status(400).json(result);
    }

    res.json({
      success: true,
      order: result.order,
      paymentUrl: result.paymentUrl
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка формирования счёта Робокассы' });
  }
});

// Verify a Robokassa order status (polls OpStateExt or confirms test order in test mode)
apiRouter.post('/bonus/verify-order', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация' });
    }

    const { invId, simulateTestConfirm } = req.body || {};
    const numInvId = Number(invId);
    if (!Number.isFinite(numInvId) || numInvId <= 0) {
      return res.status(400).json({ success: false, error: 'Некорректный номер счёта (InvId)' });
    }

    const order = await robokassaService.getOrderByInvId(numInvId);
    if (!order || (order.userId !== caller.user.id && caller.user.role !== 'admin')) {
      return res.status(404).json({ success: false, error: 'Счёт не найден' });
    }

    const rkCfg = robokassaService.getRuntimeConfig();

    // First check real status via Robokassa OpStateExt XML WebService
    const verifyRes = await robokassaService.verifyOrderWithRobokassaApi(numInvId);

    // Test confirmation is strictly restricted to non-production admin sessions when test mode is explicitly enabled
    if (simulateTestConfirm) {
      const canSimulateTestConfirm =
        process.env.NODE_ENV !== 'production' &&
        caller.user.role === 'admin' &&
        rkCfg.isTest &&
        order.isTest;
      if (!canSimulateTestConfirm) {
        return res.status(403).json({
          success: false,
          error: 'Тестовое самоподтверждение оплаты запрещено в текущем окружении'
        });
      }
      if (!verifyRes.paid) {
        const fulfilled = await robokassaService.fulfillPaidOrder(order);
        const updatedUser = userStore.findById(caller.user.id);
        const status = await bonusService.getUserBonusStatus(caller.user.id);
        const recentOrders = await robokassaService.getUserOrders(caller.user.id, 10);

        return res.json({
          success: true,
          paid: true,
          order: fulfilled.order,
          planActivated: fulfilled.planActivated,
          activatedPlanName: fulfilled.activatedPlanName,
          message: fulfilled.planActivated
            ? `Тестовая оплата счёта №${order.invId} подтверждена! Начислено +${order.pointsToCredit} баллов и подключен тариф «${fulfilled.activatedPlanName}».`
            : `Тестовая оплата счёта №${order.invId} подтверждена! Начислено +${order.pointsToCredit} баллов.`,
          user: updatedUser ? userStore.sanitize(updatedUser) : undefined,
          walletStatus: { ...status, recentOrders }
        });
      }
    }

    const updatedUser = userStore.findById(caller.user.id);
    const status = await bonusService.getUserBonusStatus(caller.user.id);
    const recentOrders = await robokassaService.getUserOrders(caller.user.id, 10);

    res.json({
      success: true,
      paid: verifyRes.paid,
      stateCode: verifyRes.stateCode,
      order: verifyRes.order,
      planActivated: verifyRes.planActivated,
      activatedPlanName: verifyRes.activatedPlanName,
      message: verifyRes.paid
        ? verifyRes.planActivated
          ? `Оплата по счёту №${order.invId} получена! Начислено +${order.pointsToCredit} баллов и активирован тариф «${verifyRes.activatedPlanName}».`
          : `Оплата по счёту №${order.invId} успешно подтверждена! Начислено +${order.pointsToCredit} баллов.`
        : 'Оплата по данному счёту ещё ожидает подтверждения от Робокассы.',
      user: updatedUser ? userStore.sanitize(updatedUser) : undefined,
      walletStatus: { ...status, recentOrders }
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка проверки статуса оплаты' });
  }
});

// --- Robokassa ResultURL / SuccessURL / FailURL Endpoints ---

const handleRobokassaResult = async (req: Request, res: Response) => {
  try {
    const payload = { ...(req.query as Record<string, any>), ...(req.body as Record<string, any>) };
    const result = await robokassaService.handleResultUrlWebhook(payload);
    res.status(result.httpStatus).type('text/plain').send(result.responseBody);
  } catch (err: any) {
    console.error('[Robokassa ResultURL Error]:', err?.message || err);
    res.status(400).type('text/plain').send('Error processing ResultURL');
  }
};

apiRouter.post('/robokassa/result', handleRobokassaResult);
apiRouter.get('/robokassa/result', handleRobokassaResult);

const handleRobokassaSuccessReturn = async (req: Request, res: Response) => {
  const payload = { ...(req.query as Record<string, any>), ...(req.body as Record<string, any>) };
  const invId = String(payload.InvId ?? payload.inv_id ?? '').trim();
  const outSum = String(payload.OutSum ?? payload.out_sum ?? '').trim();
  const numInvId = parseInt(invId, 10);
  if (Number.isFinite(numInvId) && numInvId > 0) {
    await robokassaService.verifyOrderWithRobokassaApi(numInvId).catch(() => {});
  }
  res.redirect(`/profile?tab=bonuses&payment=success&invId=${encodeURIComponent(invId)}&outSum=${encodeURIComponent(outSum)}`);
};

apiRouter.get('/robokassa/success', handleRobokassaSuccessReturn);
apiRouter.post('/robokassa/success', handleRobokassaSuccessReturn);

const handleRobokassaFailReturn = async (req: Request, res: Response) => {
  const payload = { ...(req.query as Record<string, any>), ...(req.body as Record<string, any>) };
  const invId = String(payload.InvId ?? payload.inv_id ?? '').trim();
  res.redirect(`/profile?tab=bonuses&payment=fail&invId=${encodeURIComponent(invId)}`);
};

apiRouter.get('/robokassa/fail', handleRobokassaFailReturn);
apiRouter.post('/robokassa/fail', handleRobokassaFailReturn);

// Internal endpoint: called by autonomous Python bots to dispatch events safely
apiRouter.post('/internal/bot-event', async (req: Request, res: Response) => {
  try {
    // Раньше запрос «с localhost» пропускался без секрета: адрес брался из X-Forwarded-For (подделывается)
    // или был loopback за Nginx — любой мог слать пользователям поддельные уведомления от имени роботов.
    if (!requireInternalSecret(req, res)) return;

    const event = req.body;
    if (!event || !event.botId || !event.category) {
      return res.status(400).json({ success: false, error: 'Invalid event payload' });
    }

    // Record trade event in unified trade ledger before notification burst throttling
    statisticsService.recordFromSystemEvent(event);

    await notificationDispatcher.emitEvent(event);
    res.json({ success: true });
  } catch (err: any) {
    console.warn('[InternalBotEvent] Error:', err?.message || err);
    res.status(500).json({ success: false, error: err?.message || 'Internal error' });
  }
});

// --- Trading & Robot Statistics API Endpoints ---

apiRouter.get('/statistics', (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация для просмотра статистики' });
    }

    const requestedUserId = req.query.userId as string | undefined;
    if (caller.user.role !== 'admin' && requestedUserId && requestedUserId !== caller.user.id) {
      return res.status(403).json({ success: false, error: 'Доступ к статистике другого пользователя запрещен' });
    }

    const targetUserId = (caller.user.role === 'admin' && requestedUserId) ? requestedUserId : caller.user.id;
    const bundle = statisticsService.getStatisticsBundle(targetUserId, {
      period: (req.query.period as any) || 'all',
      broker: (req.query.broker as string) || 'all',
      botType: (req.query.botType as string) || 'all',
      botId: (req.query.botId as string) || 'all',
      ticker: (req.query.ticker as string) || 'all',
      tradeType: (req.query.tradeType as string) || 'all',
    });

    res.json({ success: true, data: bundle });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка загрузки статистики роботов и сделок' });
  }
});

// --- Marketplace Presets API Endpoints ---

// 1. Get all public marketplace presets (optionally filtered by ?authorId=...; secret parameters stripped unless caller owns/purchased)
apiRouter.get('/marketplace/presets', (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    const rawAuthorId = typeof req.query.authorId === 'string' ? req.query.authorId.trim() : undefined;
    if (rawAuthorId && rawAuthorId.length > 128) {
      return res.status(400).json({ success: false, error: 'Некорректный идентификатор автора' });
    }
    const items = marketplaceService.getPublicPresets(caller.user?.id, rawAuthorId || undefined);
    res.json({ success: true, data: items });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка загрузки витрины Маркетплейса' });
  }
});

// 1b. Get public showcase profile and all published marketplace presets of a specific author
apiRouter.get('/marketplace/authors/:authorId', (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    const result = marketplaceService.getPublicAuthorProfile(req.params.authorId, caller.user?.id);
    if (!result.success || !result.data) {
      return res.status(result.status || 404).json({
        success: false,
        error: result.error || 'Автор не найден на витрине Маркетплейса'
      });
    }
    res.json({ success: true, data: result.data });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка загрузки витрины автора' });
  }
});

// 1c. Get caller's preset favorites (marketplace, custom, system) and public aggregate counts (marketplace, system)
apiRouter.get('/marketplace/favorites', (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    const validMarketplaceIds = marketplaceService.getExistingMarketplaceIds();
    const validCustomIds = caller.user
      ? new Set<string>(
          (Array.isArray(caller.user.customPresets) ? caller.user.customPresets : [])
            .map((p: any) => (p && typeof p.id === 'string' ? p.id.trim() : ''))
            .filter(Boolean)
        )
      : undefined;

    const snapshot = presetFavoritesService.getFavoritesSnapshot(caller.user?.id, {
      validMarketplaceIds,
      validCustomIds,
    });
    res.json({ success: true, data: snapshot });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка загрузки избранного' });
  }
});

// 1d. Toggle a preset favorite (marketplace, custom, or system) for the authenticated user
apiRouter.post('/marketplace/favorites/toggle', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({
        success: false,
        error: 'Войдите в аккаунт, чтобы сохранять настройки в «Избранное»',
      });
    }

    const { scope, presetId } = req.body || {};
    const freshUser = userStore.findById(caller.user.id) || caller.user;
    const userCustomIds = new Set<string>(
      (Array.isArray(freshUser.customPresets) ? freshUser.customPresets : [])
        .map((p: any) => (p && typeof p.id === 'string' ? p.id.trim() : ''))
        .filter(Boolean)
    );
    const validMarketplaceIds = marketplaceService.getExistingMarketplaceIds();

    const result = await presetFavoritesService.toggleFavorite(
      caller.user.id,
      scope,
      presetId,
      {
        marketplaceExists: (id) => marketplaceService.hasPreset(id),
        customExists: (id) => userCustomIds.has(id),
        validMarketplaceIds,
        validCustomIds: userCustomIds,
      }
    );

    if (!result.success) {
      return res.status(result.status || 400).json({
        success: false,
        error: result.error || 'Не удалось обновить избранное',
      });
    }

    res.json({
      success: true,
      isFavorite: result.isFavorite,
      favoritesCount: result.favoritesCount,
      data: result.snapshot,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка сохранения избранного' });
  }
});

// 2. Publish a preset to the Marketplace
apiRouter.post('/marketplace/publish', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация для публикации в Маркетплейсе' });
    }

    const { preset, priceBonus, liveMetrics } = req.body || {};
    if (!preset || !preset.name) {
      return res.status(400).json({ success: false, error: 'Некорректные данные шаблона' });
    }

    const result = await marketplaceService.publishPreset(
      caller.user.id,
      preset,
      Number(priceBonus) || 0,
      liveMetrics
    );

    if (!result.success) {
      return res.status(result.status || 400).json(result);
    }

    const updatedUser = userStore.findById(caller.user.id);
    res.json({
      success: true,
      data: result.item,
      customPresets: updatedUser?.customPresets || [],
      marketplacePresets: marketplaceService.getPublicPresets(caller.user.id)
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка публикации шаблона' });
  }
});

// 3. Buy / Copy a preset from the Marketplace using bonus points
apiRouter.post('/marketplace/buy/:id', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Войдите в аккаунт для покупки шаблона за бонусы' });
    }

    const marketplaceId = req.params.id;
    const result = await marketplaceService.buyPreset(caller.user.id, marketplaceId);

    if (!result.success) {
      return res.status(400).json(result);
    }

    const updatedUser = userStore.findById(caller.user.id);
    if (!result.alreadyOwned) {
      auditLogService.record({
        action: 'marketplace.purchase',
        actorUserId: caller.user.id,
        actorEmail: caller.user.email,
        targetId: marketplaceId,
        ip: getClientIp(req),
        outcome: 'success',
        metadata: { balanceAfter: result.balanceAfter },
      });
    }
    res.json({
      success: true,
      preset: result.preset,
      alreadyOwned: result.alreadyOwned,
      balanceAfter: result.balanceAfter,
      message: result.message,
      user: updatedUser ? userStore.sanitize(updatedUser) : undefined,
      customPresets: updatedUser?.customPresets || [],
      marketplacePresets: marketplaceService.getPublicPresets(caller.user.id)
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка покупки шаблона' });
  }
});

// 4. Unpublish a preset from the Marketplace
apiRouter.delete('/marketplace/:id', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    if (!caller.user) {
      return res.status(401).json({ success: false, error: 'Требуется авторизация' });
    }

    const result = await marketplaceService.unpublishPreset(caller.user.id, req.params.id);
    if (!result.success) {
      return res.status(400).json(result);
    }

    const updatedUser = userStore.findById(caller.user.id);
    res.json({
      success: true,
      customPresets: updatedUser?.customPresets || [],
      marketplacePresets: marketplaceService.getPublicPresets(caller.user.id)
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка удаления из Маркетплейса' });
  }
});

// 5. Get verified backtest attached to a Marketplace preset (strategy parameters stripped unless purchased or author)
apiRouter.get('/marketplace/:id/backtest', async (req: Request, res: Response) => {
  try {
    const caller = resolveCallerUser(req);
    const result = await marketplaceService.getAttachedBacktest(req.params.id, caller.user?.id);
    if (!result.success || !result.data) {
      return res.status(result.status || 404).json({
        success: false,
        error: result.error || 'Прикреплённый бэктест не найден'
      });
    }
    res.json({ success: true, data: result.data });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка загрузки бэктеста шаблона' });
  }
});

// --- Promo Banners & Carousel API Endpoints ---

// 1. Get promo banners config (public for Dashboard & PresetsView — stripped of admin analytics & disabled items)
apiRouter.get('/banners', (_req: Request, res: Response) => {
  try {
    const config = bannerService.getConfig();
    res.json({ success: true, data: sanitizePublicBannersConfig(config) });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка загрузки баннеров' });
  }
});

// 2. Track click on a promo banner button
apiRouter.post('/banners/:id/click', async (req: Request, res: Response) => {
  const clientIp = getClientIp(req);
  if (!checkKeyRateLimit(`banner_click:${clientIp}`, 30, 60000)) {
    return res.status(429).json({
      success: false,
      error: 'Слишком много запросов учета кликов. Повторите через минуту.'
    });
  }
  try {
    await bannerService.registerClick(req.params.id);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка учета клика' });
  }
});

// 3. Admin: Get promo banners config
apiRouter.get('/admin/banners', (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;
  try {
    const config = bannerService.getConfig();
    res.json({ success: true, data: config });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка загрузки настроек баннеров' });
  }
});

// 4. Admin: Update promo banners config
apiRouter.put('/admin/banners', async (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;
  try {
    const updated = await bannerService.updateConfig(req.body || {});
    res.json({ success: true, data: updated, message: 'Настройки баннеров успешно сохранены' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка сохранения настроек баннеров' });
  }
});

// 5. Admin: Reset promo banners to default
apiRouter.post('/admin/banners/reset', async (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;
  try {
    const reset = await bannerService.resetToDefaults();
    res.json({ success: true, data: reset, message: 'Баннеры сброшены к стандартным настройкам' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка сброса баннеров' });
  }
});

// --- Historical Strategy Backtest API Endpoints ---

// 1. Get supported backtest modes, timeframes, date limits, and default broker commissions
apiRouter.get('/backtest/capabilities', (_req: Request, res: Response) => {
  try {
    res.json({
      success: true,
      data: backtestService.getCapabilities()
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Ошибка получения параметров бэктеста' });
  }
});

// 2. Run a historical backtest for Antigeil (LongBot) or Multik (MABot)
apiRouter.post('/backtest/run', async (req: Request, res: Response) => {
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({
      success: false,
      error: 'Требуется авторизация для запуска исторического бэктеста'
    });
  }

  const abortController = new AbortController();
  const onResponseClose = () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  };
  res.on('close', onResponseClose);

  try {
    const report = await backtestService.runBacktest(req.body, caller.user, {
      signal: abortController.signal
    });
    if (res.writableEnded || res.headersSent) return;
    res.json({
      success: true,
      data: report
    });
  } catch (err: any) {
    if (res.writableEnded || res.headersSent) return;
    if (err instanceof BacktestHttpError) {
      if (err.status === 499) {
        return res.status(499).end();
      }
      return res.status(err.status).json({
        success: false,
        code: err.code,
        error: err.message
      });
    }
    return res.status(500).json({
      success: false,
      error: err?.message || 'Ошибка выполнения бэктеста'
    });
  } finally {
    res.off('close', onResponseClose);
  }
});

// 2a. Enqueue an asynchronous backtest job (two-lane fair queue + result cache + single-flight)
apiRouter.post('/backtest/jobs', async (req: Request, res: Response) => {
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({
      success: false,
      error: 'Требуется авторизация для запуска исторического бэктеста'
    });
  }

  try {
    const snapshot = await backtestService.enqueueBacktestJob(req.body, caller.user);
    return res.status(202).json({
      success: true,
      data: snapshot
    });
  } catch (err: any) {
    if (err instanceof BacktestHttpError) {
      return res.status(err.status).json({
        success: false,
        code: err.code,
        error: err.message
      });
    }
    return res.status(500).json({
      success: false,
      error: err?.message || 'Ошибка постановки бэктеста в очередь'
    });
  }
});

// 2b. Poll backtest job status/result (owner or admin only)
apiRouter.get('/backtest/jobs/:id', (req: Request, res: Response) => {
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({
      success: false,
      error: 'Требуется авторизация для просмотра статуса бэктеста'
    });
  }

  try {
    const snapshot = backtestService.getJobSnapshot(req.params.id, caller.user);
    return res.json({
      success: true,
      data: snapshot
    });
  } catch (err: any) {
    if (err instanceof BacktestHttpError) {
      return res.status(err.status).json({
        success: false,
        code: err.code,
        error: err.message
      });
    }
    return res.status(500).json({
      success: false,
      error: err?.message || 'Ошибка получения статуса бэктеста'
    });
  }
});

// 2c. SSE progress stream for a backtest job (header/cookie auth, owner or admin only)
apiRouter.get('/backtest/jobs/:id/stream', (req: Request, res: Response) => {
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({
      success: false,
      error: 'Требуется авторизация для подписки на прогресс бэктеста'
    });
  }

  let closed = false;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let unsubscribe = () => {};

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    unsubscribe();
  };

  const writeSseEvent = (event: string, payload: unknown) => {
    if (closed || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  let subscription: ReturnType<typeof backtestService.subscribeToJob>;
  try {
    subscription = backtestService.subscribeToJob(
      req.params.id,
      caller.user,
      (event, snapshot) => {
        writeSseEvent(event, snapshot);
        if (event === 'completed' || event === 'failed' || event === 'cancelled') {
          cleanup();
          if (!res.writableEnded) {
            res.end();
          }
        }
      }
    );
    unsubscribe = subscription.unsubscribe;
  } catch (err: any) {
    if (err instanceof BacktestHttpError) {
      return res.status(err.status).json({
        success: false,
        code: err.code,
        error: err.message
      });
    }
    return res.status(500).json({
      success: false,
      error: err?.message || 'Ошибка подписки на прогресс бэктеста'
    });
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  writeSseEvent(subscription.initialEvent, subscription.snapshot);

  const terminal =
    subscription.snapshot.status === 'completed' ||
    subscription.snapshot.status === 'failed' ||
    subscription.snapshot.status === 'cancelled';

  if (terminal) {
    cleanup();
    if (!res.writableEnded) {
      res.end();
    }
    return;
  }

  heartbeatTimer = setInterval(() => {
    if (closed || res.writableEnded) {
      cleanup();
      return;
    }
    res.write(': ping\n\n');
  }, 15_000);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  res.on('close', cleanup);
});

// 2d. Cancel a queued or running backtest job (owner or admin only)
apiRouter.delete('/backtest/jobs/:id', (req: Request, res: Response) => {
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({
      success: false,
      error: 'Требуется авторизация для отмены бэктеста'
    });
  }

  try {
    const snapshot = backtestService.cancelBacktestJob(req.params.id, caller.user);
    return res.json({
      success: true,
      data: snapshot
    });
  } catch (err: any) {
    if (err instanceof BacktestHttpError) {
      return res.status(err.status).json({
        success: false,
        code: err.code,
        error: err.message
      });
    }
    return res.status(500).json({
      success: false,
      error: err?.message || 'Ошибка отмены бэктеста'
    });
  }
});

// 2e. Admin-only queue and timing metrics for backtest engine
apiRouter.get('/backtest/metrics', (req: Request, res: Response) => {
  if (!verifyAdminAuth(req, res)) return;
  try {
    res.json({
      success: true,
      data: backtestService.getMetrics()
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: err?.message || 'Ошибка получения метрик очереди бэктестов'
    });
  }
});

// 3. List user's saved backtests (metadata + summary only)
apiRouter.get('/backtests/saved', async (req: Request, res: Response) => {
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({
      success: false,
      error: 'Требуется авторизация для просмотра истории бэктестов'
    });
  }

  try {
    const list = await backtestStore.listByUser(caller.user.id);
    res.json({ success: true, data: list });
  } catch (err: any) {
    if (err instanceof BacktestHttpError) {
      return res.status(err.status).json({ success: false, code: err.code, error: err.message });
    }
    res.status(500).json({ success: false, error: err?.message || 'Ошибка загрузки истории бэктестов' });
  }
});

// 4. Save a backtest result into user's persistent history
apiRouter.post('/backtests/saved', async (req: Request, res: Response) => {
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({
      success: false,
      error: 'Требуется авторизация для сохранения бэктеста'
    });
  }

  try {
    const saved = await backtestStore.saveBacktest(req.body, caller.user);
    res.status(201).json({ success: true, data: saved });
  } catch (err: any) {
    if (err instanceof BacktestHttpError) {
      return res.status(err.status).json({ success: false, code: err.code, error: err.message });
    }
    res.status(500).json({ success: false, error: err?.message || 'Ошибка сохранения бэктеста' });
  }
});

// 5. Get full saved backtest record by ID (owner or admin only)
apiRouter.get('/backtests/saved/:id', async (req: Request, res: Response) => {
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({
      success: false,
      error: 'Требуется авторизация для открытия сохранённого бэктеста'
    });
  }

  try {
    const record = await backtestStore.getByIdForUser(req.params.id, caller.user);
    res.json({ success: true, data: record });
  } catch (err: any) {
    if (err instanceof BacktestHttpError) {
      return res.status(err.status).json({ success: false, code: err.code, error: err.message });
    }
    res.status(500).json({ success: false, error: err?.message || 'Ошибка загрузки бэктеста' });
  }
});

// 6. Update sharing settings / title for a saved backtest
apiRouter.patch('/backtests/saved/:id/share', async (req: Request, res: Response) => {
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({
      success: false,
      error: 'Требуется авторизация для настройки доступа к бэктесту'
    });
  }

  try {
    const updated = await backtestStore.updateShareSettings(req.params.id, caller.user, req.body);
    res.json({ success: true, data: updated });
  } catch (err: any) {
    if (err instanceof BacktestHttpError) {
      return res.status(err.status).json({ success: false, code: err.code, error: err.message });
    }
    res.status(500).json({ success: false, error: err?.message || 'Ошибка обновления настроек доступа' });
  }
});

// 7. Delete a saved backtest (owner or admin only)
apiRouter.delete('/backtests/saved/:id', async (req: Request, res: Response) => {
  const caller = resolveCallerUser(req);
  if (!caller.user) {
    return res.status(401).json({
      success: false,
      error: 'Требуется авторизация для удаления бэктеста'
    });
  }

  try {
    await backtestStore.deleteById(req.params.id, caller.user);
    res.json({ success: true });
  } catch (err: any) {
    if (err instanceof BacktestHttpError) {
      return res.status(err.status).json({ success: false, code: err.code, error: err.message });
    }
    res.status(500).json({ success: false, error: err?.message || 'Ошибка удаления бэктеста' });
  }
});

// 8. Public endpoint: Fetch a shared backtest by shareToken (available to guests if isPublic=true)
apiRouter.get('/backtests/shared/:shareToken', async (req: Request, res: Response) => {
  const caller = resolveCallerUser(req);
  try {
    const shared = await backtestStore.getSharedByToken(req.params.shareToken, caller.user?.id);
    res.json({ success: true, data: shared });
  } catch (err: any) {
    if (err instanceof BacktestHttpError) {
      return res.status(err.status).json({ success: false, code: err.code, error: err.message });
    }
    res.status(500).json({ success: false, error: err?.message || 'Ошибка загрузки общего бэктеста' });
  }
});

