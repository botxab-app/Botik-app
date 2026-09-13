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
    scale: 3,
    changePct: -3.60,
    highPrice: 53.50,
    lowPrice: 50.80,
    volume: 2610000000,
    boardId: 'TQBR',
    isPopular: true,
    sector: 'Финансы'
  },
  {
    ticker: 'TGKA',
    shortName: 'ТГК-1',
    fullName: 'ПАО ТГК-1',
    lotSize: 10000,
    priceStep: 0.000002,
    lastPrice: 0.004622,
    scale: 6,
    decimals: 6,
    changePct: 0.85,
    highPrice: 0.004700,
    lowPrice: 0.004580,
    volume: 85000000,
    boardId: 'TQBR',
    isPopular: true,
    sector: 'Энергетика'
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

export interface MoexSearchResult {
  ticker: string;
  shortName: string;
  fullName: string;
  boardId: string;
  group: string;
}

/**
 * Search MOEX securities by ticker or name with ISS API and local cache
 */
export async function searchMoexSecurities(query: string): Promise<MoexSearchResult[]> {
  const q = (query || '').trim();
  if (!q) return [];
  const upperQ = q.toUpperCase();

  // Local matches from POPULAR_MOEX_STOCKS
  const localMatches: MoexSearchResult[] = POPULAR_MOEX_STOCKS
    .filter(
      (s) =>
        s.ticker.toUpperCase().includes(upperQ) ||
        s.shortName.toLowerCase().includes(q.toLowerCase()) ||
        s.fullName.toLowerCase().includes(q.toLowerCase())
    )
    .map((s) => ({
      ticker: s.ticker,
      shortName: s.shortName,
      fullName: s.fullName,
      boardId: s.boardId || 'TQBR',
      group: 'stock_shares',
    }));

  // 1. Try server-side MOEX proxy endpoint
  try {
    const res = await fetch(`/api/moex/search?q=${encodeURIComponent(q)}`, {
      signal: AbortSignal.timeout(4000),
    });
    if (res.ok) {
      const json = await res.json();
      if (json.success && Array.isArray(json.data) && json.data.length > 0) {
        // Merge with local results, avoiding duplicates
        const seen = new Set<string>();
        const merged: MoexSearchResult[] = [];

        // Exact match first
        for (const item of [...json.data, ...localMatches]) {
          const key = item.ticker.toUpperCase();
          if (!seen.has(key)) {
            seen.add(key);
            merged.push(item);
          }
        }
        return merged.slice(0, 10);
      }
    }
  } catch (_) {
    // Continue to direct browser fallback
  }

  // 2. Direct browser fallback to MOEX ISS API
  try {
    const directUrl = `https://iss.moex.com/iss/securities.json?q=${encodeURIComponent(q)}&iss.meta=off`;
    const directRes = await fetch(directUrl, { signal: AbortSignal.timeout(4000) });
    if (directRes.ok) {
      const data = await directRes.json();
      const secData = data.securities;
      if (secData && Array.isArray(secData.data)) {
        const cols = secData.columns as string[];
        const secIdIdx = cols.indexOf('secid');
        const shortNameIdx = cols.indexOf('shortname');
        const nameIdx = cols.indexOf('name');
        const isTradedIdx = cols.indexOf('is_traded');
        const boardIdx = cols.indexOf('primary_boardid');
        const groupIdx = cols.indexOf('group');

        const directList: MoexSearchResult[] = [];
        const seen = new Set<string>();

        for (const row of secData.data) {
          const tick = secIdIdx !== -1 && row[secIdIdx] ? String(row[secIdIdx]).toUpperCase().trim() : '';
          if (!tick || seen.has(tick)) continue;
          if (isTradedIdx !== -1 && Number(row[isTradedIdx]) === 0) continue;

          seen.add(tick);
          directList.push({
            ticker: tick,
            shortName: shortNameIdx !== -1 && row[shortNameIdx] ? String(row[shortNameIdx]) : tick,
            fullName: nameIdx !== -1 && row[nameIdx] ? String(row[nameIdx]) : tick,
            boardId: boardIdx !== -1 && row[boardIdx] ? String(row[boardIdx]) : 'TQBR',
            group: groupIdx !== -1 && row[groupIdx] ? String(row[groupIdx]) : 'stock_shares',
          });

          if (directList.length >= 10) break;
        }

        // Merge with local matches
        const finalMerged: MoexSearchResult[] = [];
        const finalSeen = new Set<string>();
        for (const item of [...directList, ...localMatches]) {
          if (!finalSeen.has(item.ticker)) {
            finalSeen.add(item.ticker);
            finalMerged.push(item);
          }
        }
        return finalMerged.slice(0, 10);
      }
    }
  } catch (_) {}

  // 3. Fallback: local matches
  return localMatches.slice(0, 10);
}

