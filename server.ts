import 'dotenv/config';
import dns from 'dns';

// Force IPv4 resolution order globally to prevent ENETUNREACH on systems with unrouted or broken IPv6
try {
  dns.setDefaultResultOrder('ipv4first');
} catch {
  // Graceful fallback for older Node environments
}

import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { apiRouter, getClientIp } from './src/server/apiRouter.js';
import { analyticsStore } from './src/server/analyticsStore.js';
import { userStore } from './src/server/userStore.js';
import { passkeyService } from './src/server/passkeyService.js';
import { devicePinService } from './src/server/devicePinService.js';
import { twoFactorService } from './src/server/twoFactorService.js';
import { botProcessManager } from './src/server/botProcessManager.js';
import { backtestService } from './src/server/backtestService.js';
import { notificationDispatcher } from './src/server/notifications/notificationDispatcher.js';
import { dailyDigestService } from './src/server/notifications/dailyDigestService.js';
import { getMasterKey, isUsingEnvMasterKey } from './src/server/cryptoService.js';
import {
  createRateLimitMiddleware,
  isSensitiveSourcePath,
  resolveFrameAncestors,
  verifyBffSecretHeader,
} from './src/server/securityMiddleware.js';
import {
  BFF_POW_VERIFIED_HEADER,
  POW_HEADER_NAME,
  PowService,
  normalizePowScope,
  resolveRequiredPowScope,
} from './bff/powService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.disable('x-powered-by');
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
const BIND_HOST = (process.env.BIND_HOST || '0.0.0.0').trim() || '0.0.0.0';

const isProd = process.env.NODE_ENV === 'production';
const coreOnlyMode = (process.env.CORE_ONLY_MODE || '').trim().toLowerCase() === 'true';
const bffSharedSecret = (process.env.BFF_SHARED_SECRET || '').trim();

if (coreOnlyMode && isProd && bffSharedSecret.length < 32) {
  console.error('[Botik Server FATAL] CORE_ONLY_MODE=true in production requires BFF_SHARED_SECRET (>= 32 chars).');
  process.exit(1);
}

// Security headers and Content Security Policy according to OWASP guidelines
const CSP_POLICY = [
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
  "form-action 'self' https://auth.robokassa.ru https://*.robokassa.ru"
].join('; ');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Content-Security-Policy', CSP_POLICY);
  const isHttps =
    isProd ||
    req.secure ||
    String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
  if (isHttps) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// Early Firewall: block probing for Python bot sources, secrets, state files, or path traversal
app.use((req, res, next) => {
  if (isSensitiveSourcePath(req.originalUrl || req.path)) {
    return res.status(403).json({
      success: false,
      error: 'Доступ к служебным ресурсам запрещён.'
    });
  }
  next();
});

// When running behind dedicated BFF Gateway (BFF_SHARED_SECRET configured), reject direct unproxied API calls
// Runs BEFORE JSON body parsers to prevent unauthenticated large-body parsing DoS.
if (bffSharedSecret) {
  app.use('/api', (req, res, next) => {
    if (req.path === '/health' || req.path.startsWith('/internal/')) {
      return next();
    }
    if (!verifyBffSecretHeader(req.headers['x-bff-secret'], bffSharedSecret)) {
      return res.status(403).json({
        success: false,
        error: 'Direct access to Core API is forbidden. Route requests via BFF Gateway.'
      });
    }
    next();
  });
}

// Self-hosted Proof-of-Work anti-botnet protection (active both in standalone PM2/dev mode and as defense-in-depth behind BFF)
const powEnabled = (process.env.POW_ENABLED || '').trim().toLowerCase() !== 'false';
const standalonePowService = new PowService({
  secret: (process.env.POW_SECRET || '').trim() || bffSharedSecret || undefined,
  baseDifficulty: parseInt(process.env.POW_DIFFICULTY_BITS || '15', 10) || 15,
  maxDifficulty: parseInt(process.env.POW_MAX_DIFFICULTY_BITS || '19', 10) || 19,
  ttlMs: parseInt(process.env.POW_TTL_MS || '120000', 10) || 120_000,
});

const powChallengeLimiter = createRateLimitMiddleware({
  windowMs: 60_000,
  maxRequests: parseInt(process.env.BFF_POW_RATE_LIMIT_PER_MIN || '60', 10) || 60,
  keyGenerator: (req) => `pow_challenge:${getClientIp(req)}`,
  message: 'Слишком много запросов проверки безопасности. Повторите через минуту.',
});

app.get('/api/security/pow-challenge', powChallengeLimiter.middleware, (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const scope = normalizePowScope(typeof req.query.scope === 'string' ? req.query.scope : 'general');
  const challenge = standalonePowService.issueChallenge(scope);
  return res.json({
    success: true,
    enabled: powEnabled,
    challenge,
  });
});

if (powEnabled) {
  app.use('/api', (req, res, next) => {
    const requiredScope = resolveRequiredPowScope(req.method, req.path);
    if (!requiredScope) {
      return next();
    }

    // If running behind BFF Gateway with verified X-BFF-Secret, trust BFF's perimeter PoW verification
    if (bffSharedSecret && req.headers[BFF_POW_VERIFIED_HEADER] === '1') {
      return next();
    }

    const result = standalonePowService.verify(req.headers[POW_HEADER_NAME], requiredScope);
    if (!result.valid) {
      return res.status(403).json({
        success: false,
        code: 'POW_REQUIRED',
        scope: requiredScope,
        error: result.reason || 'Требуется подтверждение защиты от автоматических запросов (PoW).',
      });
    }
    next();
  });
}

// Route-specific large payload parsers (banners, avatar uploads, saved backtest snapshots)
app.use('/api/admin/banners', express.json({ limit: '15mb' }));
app.use('/api/banners', express.json({ limit: '15mb' }));
app.use('/api/user/profile', express.json({ limit: '10mb' }));
app.use('/api/backtests', express.json({ limit: '15mb' }));

// Global conservative body limits for all other endpoints
app.use(express.json({ limit: '512kb' }));
app.use(express.urlencoded({ extended: true, limit: '512kb' }));

// API Routes
app.use('/api', apiRouter);

// Pre-flight security check: Validate cryptographic master key before opening HTTP socket
try {
  getMasterKey();
  const keySource = isUsingEnvMasterKey() ? 'APP_SECRET_KEY (ENV)' : 'state/.master.key (Local Dev)';
  console.log(`[Botik Server] Cryptography engine initialized: ${keySource}`);
} catch (err: any) {
  console.error('[Botik Server FATAL] Cryptography initialization failed before binding HTTP port:', err?.message || err);
  process.exit(1);
}

// Bootstrap PostgreSQL if DATABASE_URL or Postgres credentials are provided in environment
userStore
  .initializePostgres()
  .then(async (pgOk) => {
    if (pgOk) {
      await Promise.all([
        passkeyService.initializeFromPostgres(),
        devicePinService.initializeFromPostgres(),
        twoFactorService.initializeFromPostgres(),
      ]);
      return true;
    }
    return false;
  })
  .catch((err: any) => {
    console.warn('[Botik Server] Database bootstrap notice:', err?.message || err);
  });

// Recurring check for expired 30-day subscriptions (runs on startup + every 10 minutes)
const runSubscriptionCheck = async () => {
  try {
    await userStore.checkAndDowngradeExpiredUsers(async (expiredUser, prevRole) => {
      // Safe stop of Multik bots if user was downgraded from PRO
      if (prevRole === 'pro' && Array.isArray(expiredUser.bots)) {
        for (const b of expiredUser.bots) {
          if (b && b.botType === 'multik') {
            await botProcessManager.stopBot(b.id);
          }
        }
      }
      // Send alert notification
      await notificationDispatcher.emitEvent({
        botId: 'system',
        userId: expiredUser.id,
        category: 'system',
        severity: 'warn',
        title: 'Срок действия тарифа завершен',
        message: `Срок действия тарифа ${prevRole === 'pro' ? 'PRO' : 'Plus'} истек. Ваш аккаунт переведен на Базовый тариф (лимит: 1 робот). Для продления перейдите в профиль.`,
        details: {
          'Предыдущий тариф': prevRole.toUpperCase(),
          'Текущий тариф': 'Базовый',
        }
      });
    });
  } catch (err: any) {
    console.warn('[SubscriptionWorker] Check error:', err?.message || err);
  }
};

setTimeout(runSubscriptionCheck, 5000);
const subscriptionInterval = setInterval(runSubscriptionCheck, 10 * 60 * 1000);
if (typeof subscriptionInterval.unref === 'function') {
  subscriptionInterval.unref();
}

async function startServer() {
  const httpServer = http.createServer(app);
  const distPath = path.join(__dirname, 'dist');
  const hasBuiltDist = fs.existsSync(path.join(distPath, 'index.html'));
  const useStaticDist = isProd || (hasBuiltDist && process.env.DISABLE_HMR !== 'true');

  if (coreOnlyMode) {
    // Core-only container mode (isolated behind BFF Gateway): never serve frontend static files
    app.use((_req, res) => {
      res.status(404).json({ success: false, error: 'Core API node: static assets are served by BFF Gateway.' });
    });
  } else if (!useStaticDist) {
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        ...(hmrDisabled ? { ws: false as const } : {}),
        hmr: hmrDisabled ? false : { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    // Serve static frontend files from dist/
    app.use(
      express.static(distPath, {
        dotfiles: 'deny',
        setHeaders: (res, filePath) => {
          const normalizedFile = filePath.replace(/\\/g, '/');
          if (normalizedFile.endsWith('/index.html')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          } else if (normalizedFile.includes('/assets/')) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      })
    );

    // SPA fallback to index.html (return 404 for missing static assets instead of HTML 200)
    app.get('*', (req, res) => {
      if (
        req.path.startsWith('/assets/') ||
        /\.(js|mjs|cjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|eot|json|txt|xml|wasm)$/i.test(req.path)
      ) {
        return res.status(404).json({ success: false, error: 'Asset not found' });
      }
      try {
        const rawIp = getClientIp(req);
        const userAgent = req.headers['user-agent'] || '';
        const referrer = (req.headers['referer'] as string) || '';
        analyticsStore.recordHit({
          ip: rawIp,
          userAgent,
          path: req.path,
          referrer
        });
      } catch (_) {}

      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // Keep-alive timeouts must exceed Nginx/BFF upstream keep-alive pools (60s) to prevent intermittent 502s
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;

  httpServer.listen(PORT, BIND_HOST, () => {
    console.log(
      `[Botik Server] ${coreOnlyMode ? 'Core API (BFF-protected)' : 'Server'} running on http://${BIND_HOST}:${PORT}`
    );
  });

  // Graceful shutdown for PM2 restarts (SIGINT/SIGTERM):
  // Cleanly terminates only active backtest children; live sharded trading bots (robot_host.py) remain untouched.
  let shuttingDown = false;
  const handleShutdownSignal = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const activeBacktests = backtestService.getActiveProcessCount();
    console.log(
      `[Botik Server] Received ${signal}: stopping ${activeBacktests} active backtest(s) and closing HTTP server...`
    );

    const forceExitTimer = setTimeout(() => {
      console.warn('[Botik Server] Graceful shutdown deadline reached; forcing exit.');
      process.exit(0);
    }, 4500);
    if (typeof forceExitTimer.unref === 'function') {
      forceExitTimer.unref();
    }

    try {
      httpServer.close();
    } catch {
      // ignore if server is not yet listening
    }

    backtestService
      .shutdown(3000)
      .catch((err: any) => {
        console.warn('[Botik Server] Backtest shutdown error:', err?.message || err);
      })
      .finally(() => {
        clearTimeout(forceExitTimer);
        process.exit(0);
      });
  };

  process.on('SIGINT', () => handleShutdownSignal('SIGINT'));
  process.on('SIGTERM', () => handleShutdownSignal('SIGTERM'));
}

startServer();

