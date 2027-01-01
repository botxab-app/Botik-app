import express, { type Request, type Response } from 'express';
import fs from 'fs';
import http from 'http';
import https from 'https';
import path from 'path';
import { Transform } from 'stream';
import { fileURLToPath } from 'url';
import zlib from 'zlib';
import {
  buildUpstreamHeaders,
  evaluateApiProxyRoute,
  extractTrustedClientIp,
  filterDownstreamHeaders,
  isBlockedStaticProbe,
  isHealthProbePath,
  isSseStreamPath,
  isStrictAuthRateLimitPath,
  resolveFrameAncestors,
  resolveMaxRequestBodyBytes,
  resolveUpstreamTimeoutMs,
} from './bffPolicy.js';
import {
  POW_HEADER_NAME,
  PowService,
  normalizePowScope,
  resolveRequiredPowScope,
} from './powService.js';
import {
  applyPrivateApiCacheHeaders,
  isJsonContentType,
  scrubBffJsonPayload,
} from './responseFirewall.js';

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
  backtestTimeoutMs?: number;
  trustProxyHops?: number;
  maxBodyBytes?: number;
  keepAliveAgent?: boolean;
  powEnabled?: boolean;
  powSecret?: string;
  powDifficulty?: number;
  powMaxDifficulty?: number;
  powTtlMs?: number;
}

export interface BffExpressApp extends express.Express {
  destroyUpstreamAgent?: () => void;
}

interface RateRecord {
  count: number;
  resetAt: number;
}

const DEFAULT_MAX_RATE_ENTRIES = 50_000;
const MAX_FIREWALL_JSON_BYTES = 20 * 1024 * 1024; // 20 MiB cap for outbound JSON response firewall inspection
const STATIC_ASSET_EXT_RE = /\.(js|mjs|cjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|eot|json|txt|xml|wasm)$/i;

function decodeUpstreamBody(buf: Buffer, contentEncodingHeader: string | string[] | undefined): Buffer {
  const enc = (Array.isArray(contentEncodingHeader) ? contentEncodingHeader[0] : String(contentEncodingHeader || ''))
    .trim()
    .toLowerCase();
  if (!enc || enc === 'identity') return buf;
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf);
  if (enc === 'br') return zlib.brotliDecompressSync(buf);
  if (enc === 'deflate') return zlib.inflateSync(buf);
  return buf;
}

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

/**
 * Creates an isolated BFF Proxy Gateway Express application.
 * Holds ZERO database credentials, ZERO broker tokens, ZERO encryption keys, and ZERO bot Python source files.
 */
export function createBffApp(options: BffServerOptions): BffExpressApp {
  const app = express() as BffExpressApp;
  app.disable('x-powered-by');

  const isProd = options.isProd ?? process.env.NODE_ENV === 'production';
  const coreUrl = new URL(options.coreApiUrl);
  const isHttpsCore = coreUrl.protocol === 'https:';
  const upstreamClient = isHttpsCore ? https : http;
  const useKeepAliveAgent = options.keepAliveAgent !== false;
  const upstreamAgent = useKeepAliveAgent
    ? isHttpsCore
      ? new https.Agent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 32, keepAliveMsecs: 30_000 })
      : new http.Agent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 32, keepAliveMsecs: 30_000 })
    : undefined;
  app.destroyUpstreamAgent = () => {
    upstreamAgent?.destroy();
  };

  const distDir = options.distDir || path.resolve(__dirname, '..', 'dist');
  const defaultUpstreamTimeoutMs = options.upstreamTimeoutMs ?? 60_000;
  const backtestTimeoutMs = options.backtestTimeoutMs ?? 330_000;
  const trustProxyHops = Math.max(1, options.trustProxyHops ?? 1);

  const extractClientIp = (req: Request): string =>
    extractTrustedClientIp({
      socketIp: req.socket?.remoteAddress,
      xForwardedFor: req.headers['x-forwarded-for'],
      xRealIp: req.headers['x-real-ip'],
      trustProxyHops,
    });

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
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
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
    const isHealth = isHealthProbePath(fullUrl);
    const isStrictAuth = isStrictAuthRateLimitPath(req.method, fullUrl);

    // Edge rate limiting (strict auth bucket applies only to credential mutations, not GET /api/auth/me)
    if (!isStream && !isHealth) {
      const limitResult = isStrictAuth ? checkAuthRate(`auth:${clientIp}`) : checkGlobalRate(`api:${clientIp}`);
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

    // Perimeter request body size guard (blocks oversized payloads before touching Core)
    const maxBodyBytes = options.maxBodyBytes ?? resolveMaxRequestBodyBytes(fullUrl);
    const declaredLength = parseInt(String(req.headers['content-length'] || ''), 10);
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      return res.status(413).json({
        success: false,
        error: 'Размер тела запроса превышает допустимый лимит.',
      });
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
    if (!isStream) {
      // Request uncompressed payload on the private BFF -> Core link so outbound JSON firewall inspects without double compression
      upstreamHeaders['accept-encoding'] = 'identity';
    }

    // Collapse duplicate slashes on the forwarded raw path while preserving valid percent-encoding and query string
    const qIdx = fullUrl.indexOf('?');
    const rawPathPart = (qIdx >= 0 ? fullUrl.slice(0, qIdx) : fullUrl).replace(/\/{2,}/g, '/');
    const rawQueryPart = qIdx >= 0 ? fullUrl.slice(qIdx) : '';
    const upstreamPath = `${rawPathPart}${rawQueryPart}`;

    const routeTimeoutMs = resolveUpstreamTimeoutMs(fullUrl, defaultUpstreamTimeoutMs, backtestTimeoutMs);
    let timedOut = false;
    let bodyLimitExceeded = false;
    let upstreamResRef: http.IncomingMessage | null = null;

    const proxyReq = upstreamClient.request(
      {
        protocol: coreUrl.protocol,
        hostname: coreUrl.hostname,
        port: coreUrl.port || (isHttpsCore ? 443 : 80),
        method: req.method,
        path: upstreamPath,
        headers: upstreamHeaders,
        agent: upstreamAgent,
        timeout: routeTimeoutMs,
      },
      (upstreamRes) => {
        upstreamResRef = upstreamRes;
        if (bodyLimitExceeded || res.writableEnded || res.destroyed) {
          upstreamRes.destroy();
          return;
        }

        const cleanHeaders = applyPrivateApiCacheHeaders(
          filterDownstreamHeaders(upstreamRes.headers),
          { isStream }
        );
        if (isStream) {
          res.socket?.setNoDelay(true);
        }

        upstreamRes.on('error', () => {
          if (!res.headersSent) {
            res.status(502).json({
              success: false,
              error: 'Соединение с внутренним сервером было прервано.',
            });
          } else if (!res.writableEnded) {
            res.end();
          }
        });

        const shouldInspectJson = !isStream && req.method !== 'HEAD' && isJsonContentType(upstreamRes.headers['content-type']);
        if (!shouldInspectJson) {
          res.writeHead(upstreamRes.statusCode || 502, cleanHeaders);
          if (isStream) {
            res.flushHeaders?.();
          }
          upstreamRes.pipe(res);
          return;
        }

        // Outbound JSON Response Firewall: inspect & scrub every proxied JSON response before it leaves BFF
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let overflowed = false;

        upstreamRes.on('data', (chunk: Buffer) => {
          if (overflowed) return;
          totalBytes += chunk.length;
          if (totalBytes > MAX_FIREWALL_JSON_BYTES) {
            overflowed = true;
            upstreamRes.destroy();
            if (!res.headersSent) {
              res.status(502).json({
                success: false,
                error: 'Ответ внутреннего сервера превышает допустимый размер безопасности.',
              });
            }
            return;
          }
          chunks.push(chunk);
        });

        upstreamRes.on('end', () => {
          if (overflowed || bodyLimitExceeded || res.writableEnded || res.destroyed) return;
          try {
            const rawBuf = Buffer.concat(chunks);
            if (rawBuf.length === 0) {
              res.writeHead(upstreamRes.statusCode || 204, cleanHeaders);
              res.end();
              return;
            }
            const decodedBuf = decodeUpstreamBody(rawBuf, upstreamRes.headers['content-encoding']);
            const parsed = JSON.parse(decodedBuf.toString('utf-8'));
            const { data: scrubbed } = scrubBffJsonPayload(parsed, { requestPath: rawPathPart });
            const outBuf = Buffer.from(JSON.stringify(scrubbed), 'utf-8');

            // Remove stale encoding/length headers before emitting scrubbed UTF-8 JSON
            for (const key of Object.keys(cleanHeaders)) {
              const lower = key.toLowerCase();
              if (lower === 'content-length' || lower === 'content-encoding') {
                delete cleanHeaders[key];
              }
            }
            cleanHeaders['content-type'] = 'application/json; charset=utf-8';
            cleanHeaders['content-length'] = String(outBuf.length);

            res.writeHead(upstreamRes.statusCode || 200, cleanHeaders);
            res.end(outBuf);
          } catch {
            if (!res.headersSent) {
              res.status(502).json({
                success: false,
                error: 'Внутренний сервер вернул некорректный формат ответа.',
              });
            } else if (!res.writableEnded) {
              res.end();
            }
          }
        });
      }
    );

    proxyReq.on('timeout', () => {
      timedOut = true;
      proxyReq.destroy(new Error('Upstream Core API timeout'));
    });

    proxyReq.on('error', () => {
      if (bodyLimitExceeded) return;
      if (!res.headersSent) {
        if (timedOut) {
          res.status(504).json({
            success: false,
            error: 'Внутренний сервер не успел обработать запрос вовремя.',
          });
        } else {
          res.status(502).json({
            success: false,
            error: 'Внутренний сервер временно недоступен.',
          });
        }
      } else if (!res.writableEnded) {
        res.end();
      }
    });

    const cleanupUpstreamOnClientClose = () => {
      if (!res.writableEnded) {
        if (upstreamResRef && !upstreamResRef.destroyed) {
          upstreamResRef.destroy();
        }
        if (!proxyReq.destroyed) {
          proxyReq.destroy();
        }
      }
    };

    // res.on('close') reliably fires in Node 18/20+ when SSE/browser clients disconnect after GET request ends
    res.on('close', cleanupUpstreamOnClientClose);
    req.on('aborted', cleanupUpstreamOnClientClose);

    // Stream incoming request body through a bounded byte counter (also enforces limit for chunked encoding)
    let receivedBytes = 0;
    const bodyGuard = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        receivedBytes += chunk.length;
        if (receivedBytes > maxBodyBytes) {
          bodyLimitExceeded = true;
          req.unpipe(bodyGuard);
          if (!proxyReq.destroyed) {
            proxyReq.destroy();
          }
          if (!res.headersSent) {
            res.status(413).json({
              success: false,
              error: 'Размер тела запроса превышает допустимый лимит.',
            });
          } else if (!res.writableEnded) {
            res.end();
          }
          callback();
          return;
        }
        callback(null, chunk);
      },
    });
    bodyGuard.on('error', () => {
      if (!proxyReq.destroyed) proxyReq.destroy();
    });

    req.pipe(bodyGuard).pipe(proxyReq);
  });

  // 5. Serve compiled frontend static bundle from dist/ (strictly denying dotfiles, Express 4 & 5 compatible)
  if (fs.existsSync(distDir)) {
    app.use(
      express.static(distDir, {
        dotfiles: 'deny',
        index: 'index.html',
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

    // Express 4 & 5 safe SPA fallback: return 404 for missing static assets instead of HTML 200
    app.use((req: Request, res: Response, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return next();
      }
      if (req.path.startsWith('/assets/') || STATIC_ASSET_EXT_RE.test(req.path)) {
        return res.status(404).json({ success: false, error: 'Asset not found' });
      }
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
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

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

async function startStandaloneBff(): Promise<void> {
  // Load .env automatically when running on VPS / PM2 (gracefully skipped in minimal Docker images without dotenv)
  try {
    await import('dotenv/config');
  } catch {
    // dotenv not installed in minimal container; rely on injected process.env
  }

  const bffHost = (process.env.BFF_HOST || process.env.BIND_HOST || '0.0.0.0').trim() || '0.0.0.0';
  const bffPort = parseInt(process.env.BFF_PORT || process.env.PORT || '3000', 10);
  const coreApiUrl = (process.env.CORE_API_URL || 'http://127.0.0.1:4000').trim();
  const bffSharedSecret = (process.env.BFF_SHARED_SECRET || '').trim();
  const trustProxyHops = Math.max(
    1,
    parseInt(process.env.BFF_TRUST_PROXY_HOPS || process.env.TRUST_PROXY_HOPS || '1', 10) || 1
  );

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
    upstreamTimeoutMs: parseInt(process.env.BFF_UPSTREAM_TIMEOUT_MS || '60000', 10) || 60_000,
    backtestTimeoutMs: parseInt(process.env.BFF_BACKTEST_TIMEOUT_MS || '330000', 10) || 330_000,
    trustProxyHops,
    powEnabled: (process.env.POW_ENABLED || '').trim().toLowerCase() !== 'false',
    powSecret: (process.env.POW_SECRET || '').trim() || undefined,
    powDifficulty: parseInt(process.env.POW_DIFFICULTY_BITS || '15', 10) || 15,
    powMaxDifficulty: parseInt(process.env.POW_MAX_DIFFICULTY_BITS || '19', 10) || 19,
    powTtlMs: parseInt(process.env.POW_TTL_MS || '120000', 10) || 120_000,
  });

  const server = http.createServer(app);
  // Keep-alive timeouts must exceed Nginx upstream keepalive_timeout (60s) to prevent 502 race conditions
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  server.listen(bffPort, bffHost, () => {
    console.log(
      `[BFF Gateway] Listening on http://${bffHost}:${bffPort} -> Core ${coreApiUrl} (trustProxyHops=${trustProxyHops})`
    );
  });

  let shuttingDown = false;
  const handleShutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[BFF Gateway] Received ${signal}: draining connections...`);
    const forceTimer = setTimeout(() => {
      app.destroyUpstreamAgent?.();
      process.exit(0);
    }, 5000);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();

    server.close(() => {
      clearTimeout(forceTimer);
      app.destroyUpstreamAgent?.();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => handleShutdown('SIGINT'));
  process.on('SIGTERM', () => handleShutdown('SIGTERM'));
}

if (isExecutedDirectly()) {
  void startStandaloneBff();
}
