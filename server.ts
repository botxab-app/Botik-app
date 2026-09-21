import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { apiRouter } from './src/server/apiRouter.js';
import { analyticsStore } from './src/server/analyticsStore.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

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

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[Botik Server] Server running on http://0.0.0.0:${PORT}`);
});
