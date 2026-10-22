import 'dotenv/config';
import dns from 'dns';

// Force IPv4 resolution order globally to prevent ENETUNREACH on systems with unrouted or broken IPv6
try {
  dns.setDefaultResultOrder('ipv4first');
} catch {
  // Graceful fallback for older Node environments
}

import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { apiRouter } from './src/server/apiRouter.js';
import { analyticsStore } from './src/server/analyticsStore.js';
import { userStore } from './src/server/userStore.js';
import { getMasterKey, isUsingEnvMasterKey } from './src/server/cryptoService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

// Security headers and Content Security Policy according to OWASP guidelines
const CSP_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https://images.unsplash.com",
  "connect-src 'self' https://iss.moex.com ws: wss:",
  "frame-ancestors 'self' https://*.google.com https://*.run.app",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'"
].join('; ');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Content-Security-Policy', CSP_POLICY);
  next();
});

app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// API Routes
app.use('/api', apiRouter);

// Serve static frontend files from dist/
const distPath = path.join(__dirname, 'dist');
app.use(express.static(distPath));

// SPA fallback to index.html
app.get('*', (req, res) => {
  try {
    const rawIp =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      (req.headers['x-real-ip'] as string) ||
      req.socket.remoteAddress ||
      '';
    const userAgent = req.headers['user-agent'] || '';
    const referrer = (req.headers['referer'] as string) || '';
    analyticsStore.recordHit({
      ip: rawIp,
      userAgent,
      path: req.path,
      referrer
    });
  } catch (_) {}

  res.sendFile(path.join(distPath, 'index.html'));
});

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
userStore.initializePostgres().catch((err: any) => {
  console.warn('[Botik Server] Database bootstrap notice:', err?.message || err);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[Botik Server] Server running on http://0.0.0.0:${PORT}`);
});
