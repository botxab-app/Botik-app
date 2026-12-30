import express, { type Request, type Response } from 'express';
import fs from 'fs';
import http from 'http';
import https from 'https';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  buildUpstreamHeaders,
  evaluateApiProxyRoute,
  filterDownstreamHeaders,
  isBlockedStaticProbe,
  isSseStreamPath,
  resolveFrameAncestors,
} from './bffPolicy.js';
import {
  POW_HEADER_NAME,
  PowService,
  normalizePowScope,
  resolveRequiredPowScope,
} from './powService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface BffServerOptions {
  coreApiUrl: string;
  bffSharedSecret?: string;
  distDir?: string;
  isProd?: boolean;
  rateLimitPerMin?: number;
  authRateLimitPerMin?: number;
  powChallengeRateLimitPerMin?: number;
  upstreamTimeoutMs?: number;
  powEnabled?: boolean;
  powSecret?: string;
  powDifficulty?: number;
  powMaxDifficulty?: number;
  powTtlMs?: number;
}

interface RateRecord {
  count: number;
  resetAt: number;
}

const DEFAULT_MAX_RATE_ENTRIES = 50_000;

function createBffRateLimiter(maxPerMin: number, maxEntries: number = DEFAULT_MAX_RATE_ENTRIES) {
  const store = new Map<string, RateRecord>();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of store.entries()) {
      if (now >= v.resetAt) store.delete(k);
    }
  }, 120_000);
  if (typeof timer.unref === 'function') timer.unref();

  return (key: string): { allowed: boolean; remaining: number; resetAt: number } => {
    const now = Date.now();
    const rec = store.get(key);
    if (!rec || now >= rec.resetAt) {
      if (!rec && store.size >= maxEntries) {
        for (const [k, v] of store.entries()) {
          if (now >= v.resetAt) store.delete(k);
        }
        while (store.size >= maxEntries) {
          const oldest = store.keys().next().value;
          if (oldest === undefined) break;
          store.delete(oldest);
        }
      }
      const resetAt = now + 60_000;
      store.set(key, { count: 1, resetAt });
      return { allowed: true, remaining: Math.max(0, maxPerMin - 1), resetAt };
    }
    if (rec.count >= maxPerMin) {
      return { allowed: false, remaining: 0, resetAt: rec.resetAt };
    }
    rec.count += 1;
    return { allowed: true, remaining: Math.max(0, maxPerMin - rec.count), resetAt: rec.resetAt };
  };
}

function isTrustedProxy(addr: string): boolean {
  const clean = (addr || '').replace(/^::ffff:/, '');
  return (
    clean === '127.0.0.1' ||
    clean === '::1' ||
    clean.startsWith('10.') ||
    clean.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(clean)
  );
}

function extractClientIp(req: Request): string {
  const socketIp = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '') || 'unknown';
  if (!isTrustedProxy(socketIp)) {
    return socketIp;
  }
  const xff = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (xff.length > 0) {
    return xff[xff.length - 1];
  }
  const realIp = String(req.headers['x-real-ip'] || '').trim();
  return realIp || socketIp;
}

/**
 * Creates an isolated BFF Proxy Gateway Express application.
 * Holds ZERO database credentials, ZERO broker tokens, ZERO encryption keys, and ZERO bot Python source files.
 */
export function createBffApp(options: BffServerOptions): express.Express {
  const app = express();
  app.disable('x-powered-by');

  const isProd = options.isProd ?? process.env.NODE_ENV === 'production';
  const coreUrl = new URL(options.coreApiUrl);
  const upstreamClient = coreUrl.protocol === 'https:' ? https : http;
  const distDir = options.distDir || path.resolve(__dirname, '..', 'dist');
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? 30_000;

  const checkGlobalRate = createBffRateLimiter(options.rateLimitPerMin ?? 240);
  const checkAuthRate = createBffRateLimiter(options.authRateLimitPerMin ?? 30);
  const checkPowChallengeRate = createBffRateLimiter(options.powChallengeRateLimitPerMin ?? 60);

  const powEnabled = options.powEnabled ?? (process.env.POW_ENABLED || '').trim().toLowerCase() !== 'false';
  const powService = new PowService({
    secret: options.powSecret || process.env.POW_SECRET || options.bffSharedSecret || undefined,
    baseDifficulty: options.powDifficulty ?? (parseInt(process.env.POW_DIFFICULTY_BITS || '15', 10) || 15),
    maxDifficulty: options.powMaxDifficulty ?? (parseInt(process.env.POW_MAX_DIFFICULTY_BITS || '19', 10) || 19),
    ttlMs: options.powTtlMs ?? (parseInt(process.env.POW_TTL_MS || '120000', 10) || 120_000),
  });

  const cspPolicy = [
    "default-src 'self'",
    isProd ? "script-src 'self'" : "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https://images.unsplash.com",
    "connect-src 'self' ws: wss:",
    // В production по умолчанию запрещаем встраивание в сторонние страницы (кликджекинг); исключения — через FRAME_ANCESTORS
    isProd
      ? `frame-ancestors ${resolveFrameAncestors(process.env.FRAME_ANCESTORS)}`
      : "frame-ancestors 'self' https: http:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self' https://auth.robokassa.ru https://*.robokassa.ru",
  ].join('; ');

  // 1. Strict security headers on every response
  app.use((req: Request, res: Response, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    res.setHeader('Content-Security-Policy', cspPolicy);
    const isHttps =
      isProd ||
      req.secure ||
      String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
    if (isHttps) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // 2. BFF local health probe (does not hit Core)
  app.get('/bff/health', (_req: Request, res: Response) => {
    res.json({ success: true, ok: true, layer: 'bff-gateway' });
  });

  // 3. Hard firewall against source/secret/dotfile probes on non-API paths
  app.use((req: Request, res: Response, next) => {
    if (!req.path.startsWith('/api/')) {
      if (isBlockedStaticProbe(req.originalUrl || req.path)) {
        return res.status(403).json({
          success: false,
          error: 'Доступ запрещён политикой безопасности BFF Gateway.',
        });
      }
    }
    next();
  });

  // 3b. Self-hosted Proof-of-Work challenge endpoint served directly by DMZ BFF (never hits Core)
  app.get('/api/security/pow-challenge', (req: Request, res: Response) => {
    const clientIp = extractClientIp(req);
    const limitResult = checkPowChallengeRate(`pow:${clientIp}`);
    res.setHeader('X-RateLimit-Remaining', String(limitResult.remaining));
    if (!limitResult.allowed) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((limitResult.resetAt - Date.now()) / 1000))));
      return res.status(429).json({
        success: false,
        error: 'Слишком много запросов проверки безопасности. Повторите через минуту.',
      });
    }
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const scope = normalizePowScope(typeof req.query.scope === 'string' ? req.query.scope : 'general');
    const challenge = powService.issueChallenge(scope);
    return res.json({
      success: true,
      enabled: powEnabled,
      challenge,
    });
  });

  // 4. Reverse proxy for allowlisted /api/* routes to isolated Core API
  app.use('/api', (req: Request, res: Response) => {
    const fullUrl = req.originalUrl || `/api${req.url}`;
    const routeDecision = evaluateApiProxyRoute(fullUrl);
    if (!routeDecision.allowed) {
      return res.status(403).json({
        success: false,
        error: 'Запрос заблокирован BFF Gateway.',
      });
    }

    const clientIp = extractClientIp(req);
    const isStream = isSseStreamPath(fullUrl);
    const isAuthPath = fullUrl.toLowerCase().startsWith('/api/auth/');

    // Edge rate limiting
    if (!isStream && fullUrl !== '/api/health') {
      const limitResult = isAuthPath ? checkAuthRate(`auth:${clientIp}`) : checkGlobalRate(`api:${clientIp}`);
      res.setHeader('X-RateLimit-Remaining', String(limitResult.remaining));
      if (!limitResult.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil((limitResult.resetAt - Date.now()) / 1000))));
        return res.status(429).json({
          success: false,
          error: 'Слишком много запросов. Повторите попытку через минуту.',
        });
      }
    }

    // Anti-botnet Proof-of-Work gate at DMZ perimeter (drops unverified bots before Core/DB/bcrypt/SMTP)
    const requiredPowScope = resolveRequiredPowScope(req.method, fullUrl);
    let powVerified = false;
    if (powEnabled && requiredPowScope) {
      const powCheck = powService.verify(req.headers[POW_HEADER_NAME], requiredPowScope);
      if (!powCheck.valid) {
        return res.status(403).json({
          success: false,
          code: 'POW_REQUIRED',
          scope: requiredPowScope,
          error: powCheck.reason || 'Требуется подтверждение защиты от автоматических запросов (PoW).',
        });
      }
      powVerified = true;
    }

    const originalHost = String(req.headers['x-forwarded-host'] || req.headers['host'] || '').split(',')[0].trim();
    const originalProto =
      String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (req.secure ? 'https' : 'http');

    const upstreamHeaders = buildUpstreamHeaders({
      incomingHeaders: req.headers,
      clientIp,
      originalHost,
      originalProto,
      bffSecret: options.bffSharedSecret,
      powVerified,
    });

    const proxyReq = upstreamClient.request(
      {
        protocol: coreUrl.protocol,
        hostname: coreUrl.hostname,
        port: coreUrl.port || (coreUrl.protocol === 'https:' ? 443 : 80),
        method: req.method,
        path: fullUrl,
        headers: upstreamHeaders,
        timeout: isStream ? 0 : upstreamTimeoutMs,
      },
      (upstreamRes) => {
        const cleanHeaders = filterDownstreamHeaders(upstreamRes.headers);
        if (isStream) {
          cleanHeaders['cache-control'] = 'no-cache, no-transform';
          cleanHeaders['x-accel-buffering'] = 'no';
        }
        res.writeHead(upstreamRes.statusCode || 502, cleanHeaders);
        upstreamRes.pipe(res);
      }
    );

    proxyReq.on('timeout', () => {
      proxyReq.destroy(new Error('Upstream Core API timeout'));
    });

    proxyReq.on('error', () => {
      if (!res.headersSent) {
        res.status(502).json({
          success: false,
          error: 'Внутренний сервер временно недоступен.',
        });
      } else {
        res.end();
      }
    });

    req.on('aborted', () => {
      proxyReq.destroy();
    });

    req.pipe(proxyReq);
  });

  // 5. Serve compiled frontend static bundle from dist/ (strictly denying dotfiles)
  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir, { dotfiles: 'deny', index: 'index.html' }));
    app.get('*', (_req: Request, res: Response) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        return res.sendFile(indexPath);
      }
      return res.status(404).json({ success: false, error: 'Frontend bundle not built.' });
    });
  } else {
    app.use((_req: Request, res: Response) => {
      res.status(404).json({ success: false, error: 'Not found' });
    });
  }

  return app;
}

// Start standalone BFF server when executed directly (tsx bff/server.ts)
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  const bffPort = parseInt(process.env.BFF_PORT || process.env.PORT || '3000', 10);
  const coreApiUrl = (process.env.CORE_API_URL || 'http://127.0.0.1:4000').trim();
  const bffSharedSecret = (process.env.BFF_SHARED_SECRET || '').trim();

  if (process.env.NODE_ENV === 'production' && bffSharedSecret.length < 32) {
    console.error('[BFF Gateway FATAL] BFF_SHARED_SECRET must be set (>= 32 chars) in production.');
    process.exit(1);
  }

  const app = createBffApp({
    coreApiUrl,
    bffSharedSecret,
    isProd: process.env.NODE_ENV === 'production',
    rateLimitPerMin: parseInt(process.env.BFF_RATE_LIMIT_PER_MIN || '240', 10) || 240,
    authRateLimitPerMin: parseInt(process.env.BFF_AUTH_RATE_LIMIT_PER_MIN || '30', 10) || 30,
    powChallengeRateLimitPerMin: parseInt(process.env.BFF_POW_RATE_LIMIT_PER_MIN || '60', 10) || 60,
    powEnabled: (process.env.POW_ENABLED || '').trim().toLowerCase() !== 'false',
    powSecret: (process.env.POW_SECRET || '').trim() || undefined,
    powDifficulty: parseInt(process.env.POW_DIFFICULTY_BITS || '15', 10) || 15,
    powMaxDifficulty: parseInt(process.env.POW_MAX_DIFFICULTY_BITS || '19', 10) || 19,
    powTtlMs: parseInt(process.env.POW_TTL_MS || '120000', 10) || 120_000,
  });

  const server = http.createServer(app);
  server.listen(bffPort, '0.0.0.0', () => {
    console.log(`[BFF Gateway] Listening on http://0.0.0.0:${bffPort} -> Core ${coreApiUrl}`);
  });
}
