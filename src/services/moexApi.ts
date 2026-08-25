import { MoexSecurity } from '../types/bot';

export const POPULAR_MOEX_STOCKS: MoexSecurity[] = [
  {
    ticker: 'SBER',
    shortName: 'Сбербанк',
    fullName: 'ПАО Сбербанк (обыкновенные акции)',
    lotSize: 1,
    priceStep: 0.01,
    lastPrice: 269.52,
    changePct: -1.39,
    highPrice: 273.32,
    lowPrice: 266.61,
    volume: 10180000000,
    boardId: 'TQBR',
    isPopular: true,
    sector: 'Финансы'
  },
  {
    ticker: 'GAZP',
    shortName: 'Газпром',
    fullName: 'ПАО Газпром',
    lotSize: 10,
    priceStep: 0.01,
    lastPrice: 83.09,
    changePct: -1.99,
    highPrice: 85.50,
    lowPrice: 82.80,
    volume: 3800000000,
    boardId: 'TQBR',
    isPopular: true,
    sector: 'Нефть и газ'
  },
  {
    ticker: 'LKOH',
    shortName: 'Лукойл',
    fullName: 'ПАО Нефтяная компания ЛУКОЙЛ',
    lotSize: 1,
    priceStep: 0.5,
    lastPrice: 4126.00,
    changePct: -2.96,
    highPrice: 4250.00,
    lowPrice: 4100.00,
    volume: 5100000000,
    boardId: 'TQBR',
    isPopular: true,
    sector: 'Нефть и газ'
  },
  {
    ticker: 'YDEX',
    shortName: 'Яндекс',
    fullName: 'МКПАО Яндекс',
    lotSize: 1,
    priceStep: 0.5,
    lastPrice: 3483.00,
    changePct: -4.35,
    highPrice: 3650.00,
    lowPrice: 3450.00,
    volume: 2400000000,
    boardId: 'TQBR',
    isPopular: true,
    sector: 'IT & Интернет'
  },
  {
    ticker: 'T',
    shortName: 'Т-Банк (ТКС)',
    fullName: 'МКПАО Т-Технологии',
    lotSize: 1,
    priceStep: 0.02,
    lastPrice: 248.48,
    changePct: -3.41,
    highPrice: 258.00,
    lowPrice: 246.00,
    volume: 1850000000,
    boardId: 'TQBR',
    isPopular: true,
    sector: 'Финансы'
  },
  {
    ticker: 'NVTK',
    shortName: 'Новатэк',
    fullName: 'ПАО НОВАТЭК',
    lotSize: 1,
    priceStep: 0.1,
    lastPrice: 928.90,
    changePct: -1.71,
    highPrice: 948.00,
    lowPrice: 924.00,
    volume: 950000000,
    boardId: 'TQBR',
    isPopular: true,
    sector: 'Нефть и газ'
  },
  {
    ticker: 'ROSN',
    shortName: 'Роснефть',
    fullName: 'ПАО НК Роснефть',
    lotSize: 1,
    priceStep: 0.05,
    lastPrice: 307.60,
    changePct: -3.01,
    highPrice: 318.00,
    lowPrice: 305.00,
    volume: 1620000000,
    boardId: 'TQBR',
    isPopular: true,
    sector: 'Нефть и газ'
  },
  {
    ticker: 'GMKN',
    shortName: 'Норникель',
    fullName: 'ГМК Норильский никель',
    lotSize: 10,
    priceStep: 0.02,
    lastPrice: 121.50,
    changePct: -2.50,
    highPrice: 125.00,
    lowPrice: 120.80,
    volume: 1780000000,
    boardId: 'TQBR',
    isPopular: true,
    sector: 'Металлургия'
  },
  {
    ticker: 'MGNT',
    shortName: 'Магнит',
    fullName: 'ПАО Магнит',
    lotSize: 1,
    priceStep: 0.5,
    lastPrice: 1501.00,
    changePct: -8.31,
    highPrice: 1640.00,
    lowPrice: 1490.00,
    volume: 1380000000,
    boardId: 'TQBR',
    isPopular: true,
    sector: 'Ритейл'
  },
  {
    ticker: 'MOEX',
    shortName: 'МосБиржа',
    fullName: 'ПАО Московская Биржа',
    lotSize: 10,
    priceStep: 0.01,
    lastPrice: 151.19,
    changePct: -1.35,
    highPrice: 154.00,
    lowPrice: 150.20,
    volume: 910000000,
    boardId: 'TQBR',
    isPopular: true,
    sector: 'Финансы'
  },
  {
    ticker: 'OZON',
    shortName: 'Озон',
    fullName: 'ПАО ОЗОН',
    lotSize: 1,
    priceStep: 0.5,
    lastPrice: 2273.50,
    changePct: -23.68,
    highPrice: 2980.00,
    lowPrice: 2250.00,
    volume: 4690000000,
    boardId: 'TQBR',
    isPopular: true,
    sector: 'E-commerce'
  },
  {
    ticker: 'VTBR',
    shortName: 'Банк ВТБ',
    fullName: 'Банк ВТБ (ПАО)',
    lotSize: 1,
    priceStep: 0.005,
    lastPrice: 51.16,
    changePct: -3.60,
    highPrice: 53.50,
    lowPrice: 50.80,
    volume: 2610000000,
    boardId: 'TQBR',
    isPopular: true,
    sector: 'Финансы'
  }
];

/**
 * Fetches real stock information from server proxy or fallback to MOEX ISS directly
 */
export async function fetchMoexTickerInfo(ticker: string): Promise<MoexSecurity | null> {
  const cleanTicker = ticker.trim().toUpperCase();
  if (!cleanTicker) return null;

  // 1. Try server proxy endpoint first
  try {
    const res = await fetch(`/api/moex/ticker/${cleanTicker}`);
    if (res.ok) {
      const body = await res.json();
      if (body.success && body.data) {
        return body.data as MoexSecurity;
      }
    }
  } catch (_) {
    // Server proxy failed, continue to fallback
  }

  // 2. Direct browser fallback to MOEX ISS API
  try {
    const url = `https://iss.moex.com/iss/engines/stock/markets/shares/boards/tqbr/securities/${cleanTicker}.json?iss.meta=off`;
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    
    if (response.ok) {
      const data = await response.json();
      const secData = data.securities;
      const mktData = data.marketdata;

      if (secData && secData.data && secData.data.length > 0) {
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
    }
  } catch (err) {
    console.warn(`[MOEX Fetch] Error fetching ticker ${cleanTicker} via ISS:`, err);
  }

  // 3. Fallback to popular mock item if network is offline
  const foundPopular = POPULAR_MOEX_STOCKS.find((s) => s.ticker === cleanTicker);
  if (foundPopular) {
    return foundPopular;
  }

  return null;
}

/**
 * Batch fetch live quotes for multiple tickers
 */
export async function fetchBatchMoexQuotes(tickers: string[]): Promise<Record<string, MoexSecurity>> {
  if (!tickers || tickers.length === 0) return {};
  const cleanList = Array.from(new Set(tickers.map((t) => t.trim().toUpperCase()))).filter(Boolean);
  
  try {
    const res = await fetch(`/api/moex/quotes?tickers=${cleanList.join(',')}`);
    if (res.ok) {
      const body = await res.json();
      if (body.success && body.data) {
        return body.data as Record<string, MoexSecurity>;
      }
    }
  } catch (_) {}

  // Fallback: single fetches
  const result: Record<string, MoexSecurity> = {};
  await Promise.all(
    cleanList.map(async (t) => {
      const sec = await fetchMoexTickerInfo(t);
      if (sec) {
        result[t] = sec;
      }
    })
  );

  return result;
}
