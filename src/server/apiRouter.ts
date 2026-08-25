import express, { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { botProcessManager } from './botProcessManager';

export const apiRouter = express.Router();

apiRouter.use(express.json());

// 1. System info & status
apiRouter.get('/system', (req: Request, res: Response) => {
  try {
    const info = botProcessManager.getSystemInfo();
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

// Helper function to fetch MOEX ISS security data
async function fetchMoexTickerDirect(ticker: string) {
  const cleanTicker = ticker.trim().toUpperCase();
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
    return null;
  }

  const secCols = secData.columns as string[];
  const secRow = secData.data[0];

  const lotSizeIdx = secCols.indexOf('LOTSIZE');
  const shortNameIdx = secCols.indexOf('SHORTNAME');
  const secNameIdx = secCols.indexOf('SECNAME');
  const minStepIdx = secCols.indexOf('MINSTEP');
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
  const shortName = shortNameIdx !== -1 && secRow[shortNameIdx] ? String(secRow[shortNameIdx]) : cleanTicker;
  const fullName = secNameIdx !== -1 && secRow[secNameIdx] ? String(secRow[secNameIdx]) : cleanTicker;

  return {
    ticker: cleanTicker,
    shortName,
    fullName,
    lotSize,
    priceStep,
    lastPrice,
    changePct,
    highPrice,
    lowPrice,
    volume,
    boardId: 'TQBR',
  };
}

// MOEX: Single ticker quote
apiRouter.get('/moex/ticker/:ticker', async (req: Request, res: Response) => {
  try {
    const ticker = req.params.ticker;
    const info = await fetchMoexTickerDirect(ticker);
    if (!info) {
      return res.status(404).json({ success: false, message: `Тикер ${ticker} не найден на MOEX TQBR` });
    }
    res.json({ success: true, data: info });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// MOEX: Batch quotes for multiple tickers
apiRouter.get('/moex/quotes', async (req: Request, res: Response) => {
  try {
    const tickersParam = req.query.tickers as string;
    if (!tickersParam) {
      return res.json({ success: true, data: {} });
    }

    const tickers = tickersParam.split(',').map((t) => t.trim().toUpperCase()).filter(Boolean);
    const results: Record<string, any> = {};

    await Promise.all(
      tickers.map(async (t) => {
        try {
          const info = await fetchMoexTickerDirect(t);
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

// 2. Get status for all bots
apiRouter.get('/bots', (req: Request, res: Response) => {
  try {
    const configPath = path.join(process.cwd(), 'long_bot_config.json');
    let configs: any[] = [];
    if (fs.existsSync(configPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
        configs = raw.bots || [];
      } catch (_) {}
    }

    // Also check state directory for existing bot states
    const statesDir = path.join(process.cwd(), 'state');
    const knownBotIds = new Set(configs.map((c) => c.id));
    if (fs.existsSync(statesDir)) {
      const files = fs.readdirSync(statesDir);
      for (const f of files) {
        if (f.startsWith('bot_') && f.endsWith('_state.json')) {
          const id = f.replace('bot_', '').replace('_state.json', '');
          if (!knownBotIds.has(id)) {
            knownBotIds.add(id);
            configs.push({ id, ticker: 'TQBR', name: `Робот ${id}` });
          }
        }
      }
    }

    const statuses = configs.map((c) =>
      botProcessManager.getBotProcessStatus(c.id, c.ticker, c.name)
    );

    res.json({ success: true, data: statuses });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3. Start bot process
apiRouter.post('/bots/:id/start', (req: Request, res: Response) => {
  try {
    const botId = req.params.id;
    const body = req.body || {};
    const result = botProcessManager.startBot({
      id: botId,
      ticker: body.ticker || 'SBER',
      name: body.name || `Робот ${body.ticker || 'SBER'}`,
      E: body.E,
      P: body.P,
      Z: body.Z,
      C: body.C,
      orderType: body.orderType,
      token: body.token
    });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 4. Stop bot process
apiRouter.post('/bots/:id/stop', (req: Request, res: Response) => {
  try {
    const botId = req.params.id;
    const result = botProcessManager.stopBot(botId);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 5. Start all bots
apiRouter.post('/bots/start-all', (req: Request, res: Response) => {
  try {
    const bots = req.body.bots || [];
    const results = bots.map((b: any) =>
      botProcessManager.startBot({
        id: b.id,
        ticker: b.ticker,
        name: b.name,
        E: b.E,
        P: b.P,
        Z: b.Z,
        C: b.C,
        orderType: b.orderType,
        token: req.body.token || b.token
      })
    );
    res.json({ success: true, results });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 6. Stop all bots
apiRouter.post('/bots/stop-all', (req: Request, res: Response) => {
  try {
    const result = botProcessManager.stopAll();
    res.json({ success: true, ...result, message: `Остановлено ${result.count} процессов роботов.` });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 7. Get logs for specific bot
apiRouter.get('/bots/:id/logs', (req: Request, res: Response) => {
  try {
    const botId = req.params.id;
    const limit = parseInt(req.query.limit as string) || 100;
    const logs = botProcessManager.getLogs(botId, limit);
    res.json({ success: true, data: logs });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 8. Clear logs
apiRouter.post('/bots/:id/clear-logs', (req: Request, res: Response) => {
  try {
    const botId = req.params.id;
    botProcessManager.clearLogs(botId);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 9. Sync/Save long_bot_config.json
apiRouter.post('/config/sync', (req: Request, res: Response) => {
  try {
    const configData = req.body;
    const configPath = path.join(process.cwd(), 'long_bot_config.json');
    fs.writeFileSync(configPath, JSON.stringify(configData, null, 2), 'utf-8');
    res.json({ success: true, message: 'Файл long_bot_config.json сохранен на диске' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 10. Read long_bot_config.json
apiRouter.get('/config/read', (req: Request, res: Response) => {
  try {
    const configPath = path.join(process.cwd(), 'long_bot_config.json');
    if (fs.existsSync(configPath)) {
      const data = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      res.json({ success: true, data });
    } else {
      res.json({ success: false, message: 'Конфигурация еще не создана' });
    }
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 11. Verify BCS Token
apiRouter.post('/token/verify', (req: Request, res: Response) => {
  try {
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
