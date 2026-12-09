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

export const POPULAR_MOEX_FUTURES: MoexSecurity[] = [
  {
    ticker: 'CNYRUBF',
    shortName: 'CNYRUBF (вечный)',
    fullName: 'Однодневный фьючерсный контракт на курс CNY/RUB',
    lotSize: 1,
    priceStep: 0.01,
    lastPrice: 12.15,
    scale: 2,
    decimals: 2,
    changePct: 0.25,
    highPrice: 12.25,
    lowPrice: 12.05,
    volume: 12000000000,
    boardId: 'RFUD',
    classCode: 'SPBFUT',
    stepPrice: 10,
    initialMargin: 1950,
    basicAsset: 'CNYRUBF',
    isPopular: true,
    isFutures: true,
    sector: 'CNY/RUB (вечн.)'
  },
  {
    ticker: 'IMOEXF',
    shortName: 'IMOEXF (вечный)',
    fullName: 'Однодневный фьючерсный контракт на Индекс МосБиржи',
    lotSize: 1,
    priceStep: 0.5,
    lastPrice: 2850.0,
    scale: 1,
    decimals: 1,
    changePct: 0.42,
    highPrice: 2880.0,
    lowPrice: 2820.0,
    volume: 8500000000,
    boardId: 'RFUD',
    classCode: 'SPBFUT',
    stepPrice: 5,
    initialMargin: 4200,
    basicAsset: 'IMOEXF',
    isPopular: true,
    isFutures: true,
    sector: 'Индекс МосБиржи (вечн.)'
  },
  {
    ticker: 'GLDRUBF',
    shortName: 'GLDRUBF (вечный)',
    fullName: 'Однодневный фьючерсный контракт на золото в рублях',
    lotSize: 1,
    priceStep: 1,
    lastPrice: 8250,
    scale: 0,
    decimals: 0,
    changePct: 0.65,
    highPrice: 8310,
    lowPrice: 8190,
    volume: 4200000000,
    boardId: 'RFUD',
    classCode: 'SPBFUT',
    stepPrice: 1,
    initialMargin: 1250,
    basicAsset: 'GLDRUBF',
    isPopular: true,
    isFutures: true,
    sector: 'Золото RUB (вечн.)'
  },
  {
    ticker: 'USDRUBF',
    shortName: 'USDRUBF (вечный)',
    fullName: 'Однодневный фьючерсный контракт на курс USD/RUB',
    lotSize: 1,
    priceStep: 0.01,
    lastPrice: 88.5,
    scale: 2,
    decimals: 2,
    changePct: -0.18,
    highPrice: 89.2,
    lowPrice: 87.9,
    volume: 6500000000,
    boardId: 'RFUD',
    classCode: 'SPBFUT',
    stepPrice: 10,
    initialMargin: 11500,
    basicAsset: 'USDRUBF',
    isPopular: true,
    isFutures: true,
    sector: 'USD/RUB (вечн.)'
  }
];

function isFortsClassCode(classCode?: string): boolean {
  const cc = (classCode || '').trim().toUpperCase();
  return cc === 'SPBFUT' || cc === 'RFUD' || cc === 'FORTS' || cc === 'FUT';
}

function sanitizeTicker(ticker: string): string {
  return String(ticker || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_.-]/g, '');
}

function parseDirectIssSecurity(
  cleanTicker: string,
  data: any,
  isFutures: boolean
): MoexSecurity | null {
  const secData = data?.securities;
  const mktData = data?.marketdata;
  if (!secData || !secData.data || secData.data.length === 0) {
    return null;
  }

  const secCols = secData.columns as string[];
  const secRow = secData.data[0];

  const getSec = (name: string) => {
    const idx = secCols.indexOf(name);
    return idx !== -1 ? secRow[idx] : undefined;
  };

  const lotSizeRaw = Number(getSec('LOTSIZE'));
  const lotSize = isFutures ? 1 : (Number.isFinite(lotSizeRaw) && lotSizeRaw > 0 ? lotSizeRaw : 1);
  const priceStepRaw = Number(getSec('MINSTEP'));
  const priceStep = Number.isFinite(priceStepRaw) && priceStepRaw > 0 ? priceStepRaw : (isFutures ? 1 : 0.01);
  const decimalsRaw = getSec('DECIMALS');
  const decimals = decimalsRaw !== undefined && decimalsRaw !== null ? Number(decimalsRaw) : undefined;
  const shortName = getSec('SHORTNAME') ? String(getSec('SHORTNAME')) : cleanTicker;
  const fullName = getSec('SECNAME') ? String(getSec('SECNAME')) : cleanTicker;
  const prevPriceRaw = Number(isFutures ? (getSec('PREVSETTLEPRICE') ?? getSec('PREVPRICE')) : getSec('PREVPRICE'));
  const prevPrice = Number.isFinite(prevPriceRaw) && prevPriceRaw > 0 ? prevPriceRaw : 0;

  let lastPrice = prevPrice > 0 ? prevPrice : 100;
  let changePct = 0;
  let highPrice = lastPrice * 1.02;
  let lowPrice = lastPrice * 0.98;
  let volume = 0;

  if (mktData && mktData.data && mktData.data.length > 0) {
    const mktCols = mktData.columns as string[];
    const mktRow = mktData.data[0];

    const priceFields = isFutures
      ? ['LAST', 'LCURRENTPRICE', 'SETTLEPRICE', 'MARKETPRICE', 'OPEN']
      : ['LAST', 'LCURRENTPRICE', 'LCLOSEPRICE', 'WAPRICE', 'MARKETPRICE2', 'MARKETPRICETODAY', 'MARKETPRICE', 'OPEN'];

    for (const field of priceFields) {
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

  if (isFutures) {
    const stepPriceRaw = Number(getSec('STEPPRICE'));
    const initMarginRaw = Number(getSec('INITIALMARGIN'));
    const lastTradeDate = getSec('LASTTRADEDATE') || getSec('MATDATE');
    const basicAsset = getSec('ASSETCODE') ? String(getSec('ASSETCODE')).trim() : undefined;

    return {
      ticker: cleanTicker,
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
      stepPrice: Number.isFinite(stepPriceRaw) && stepPriceRaw > 0 ? stepPriceRaw : undefined,
      initialMargin: Number.isFinite(initMarginRaw) && initMarginRaw > 0 ? initMarginRaw : undefined,
      expirationDate: lastTradeDate ? String(lastTradeDate).slice(0, 10) : undefined,
      basicAsset,
      isFutures: true,
    };
  }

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

/**
 * Fetches live active MOEX FORTS futures contracts (RFUD / SPBFUT), sorted by liquidity
 */
export async function fetchMoexFuturesCatalog(limit: number = 24): Promise<MoexSecurity[]> {
  // 1. Server proxy cache first
  try {
    const res = await fetch(`/api/moex/futures?limit=${limit}`, {
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) {
      const json = await res.json();
      if (json.success && Array.isArray(json.data) && json.data.length > 0) {
        return json.data as MoexSecurity[];
      }
    }
  } catch (_) {}

  // 2. Direct browser ISS fallback
  try {
    const url = 'https://iss.moex.com/iss/engines/futures/markets/forts/boards/rfud/securities.json?iss.meta=off&iss.only=securities,marketdata';
    const response = await fetch(url, { signal: AbortSignal.timeout(7000) });
    if (response.ok) {
      const data = await response.json();
      const secData = data?.securities;
      const mktData = data?.marketdata;
      if (secData?.columns && Array.isArray(secData.data)) {
        const secCols = secData.columns as string[];
        const mktCols = (mktData?.columns || []) as string[];
        const mktMap = new Map<string, any[]>();
        if (mktData && Array.isArray(mktData.data)) {
          const idx = mktCols.indexOf('SECID');
          for (const row of mktData.data) {
            const t = idx !== -1 && row[idx] ? String(row[idx]).trim().toUpperCase() : '';
            if (t) mktMap.set(t, row);
          }
        }
        const todayIso = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const secIdIdx = secCols.indexOf('SECID');
        const list: MoexSecurity[] = [];
        for (const row of secData.data) {
          const t = secIdIdx !== -1 && row[secIdIdx] ? sanitizeTicker(String(row[secIdIdx])) : '';
          if (!t) continue;
          const mRow = mktMap.get(t);
          const item = parseDirectIssSecurity(
            t,
            {
              securities: { columns: secCols, data: [row] },
              marketdata: mRow ? { columns: mktCols, data: [mRow] } : { columns: mktCols, data: [] },
            },
            true
          );
          if (!item || !item.lastPrice || item.lastPrice <= 0) continue;
          if (item.expirationDate && item.expirationDate < todayIso) continue;
          list.push(item);
        }
        if (list.length > 0) {
          list.sort((a, b) => (b.volume || 0) - (a.volume || 0));
          return list.slice(0, limit);
        }
      }
    }
  } catch (_) {}

  // 3. Static offline fallback
  return POPULAR_MOEX_FUTURES.slice(0, limit);
}

/**
 * Fetches real stock or futures information from server proxy or fallback to MOEX ISS directly
 */
export async function fetchMoexTickerInfo(ticker: string, classCode?: string): Promise<MoexSecurity | null> {
  const cleanTicker = sanitizeTicker(ticker);
  if (!cleanTicker) return null;
  const normClassCode = classCode ? classCode.trim().toUpperCase() : undefined;

  // 1. Try server proxy endpoint first
  try {
    const qs = normClassCode ? `?classCode=${encodeURIComponent(normClassCode)}` : '';
    const res = await fetch(`/api/moex/ticker/${encodeURIComponent(cleanTicker)}${qs}`);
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
  const tryFuturesFirst = isFortsClassCode(normClassCode);
  const endpoints = tryFuturesFirst
    ? [{ url: `https://iss.moex.com/iss/engines/futures/markets/forts/boards/rfud/securities/${cleanTicker}.json?iss.meta=off`, isFutures: true }]
    : normClassCode === 'TQBR'
    ? [{ url: `https://iss.moex.com/iss/engines/stock/markets/shares/boards/tqbr/securities/${cleanTicker}.json?iss.meta=off`, isFutures: false }]
    : [
        { url: `https://iss.moex.com/iss/engines/stock/markets/shares/boards/tqbr/securities/${cleanTicker}.json?iss.meta=off`, isFutures: false },
        { url: `https://iss.moex.com/iss/engines/futures/markets/forts/boards/rfud/securities/${cleanTicker}.json?iss.meta=off`, isFutures: true },
      ];

  for (const ep of endpoints) {
    try {
      const response = await fetch(ep.url, { signal: AbortSignal.timeout(5000) });
      if (response.ok) {
        const data = await response.json();
        const parsed = parseDirectIssSecurity(cleanTicker, data, ep.isFutures);
        if (parsed) return parsed;
      }
    } catch (err) {
      console.warn(`[MOEX Fetch] Error fetching ticker ${cleanTicker} via ISS:`, err);
    }
  }

  // 3. Fallback to popular mock item if network is offline
  const foundPopular = (tryFuturesFirst ? POPULAR_MOEX_FUTURES : [...POPULAR_MOEX_STOCKS, ...POPULAR_MOEX_FUTURES])
    .find((s) => s.ticker === cleanTicker);
  if (foundPopular) {
    return foundPopular;
  }

  return null;
}

/**
 * Batch fetch live quotes for multiple tickers (supports optional ticker->classCode mapping)
 */
export async function fetchBatchMoexQuotes(
  tickers: string[],
  classCodesMap?: Record<string, string>
): Promise<Record<string, MoexSecurity>> {
  if (!tickers || tickers.length === 0) return {};
  const cleanList = Array.from(new Set(tickers.map((t) => sanitizeTicker(t)))).filter(Boolean);
  if (cleanList.length === 0) return {};

  const ccPairs = cleanList
    .map((t) => {
      const cc = classCodesMap?.[t];
      return cc ? `${t}:${cc.trim().toUpperCase()}` : '';
    })
    .filter(Boolean);

  try {
    const qs = new URLSearchParams({ tickers: cleanList.join(',') });
    if (ccPairs.length > 0) qs.set('classCodes', ccPairs.join(','));
    const res = await fetch(`/api/moex/quotes?${qs.toString()}`);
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
      const sec = await fetchMoexTickerInfo(t, classCodesMap?.[t]);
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
  classCode?: string;
  stepPrice?: number;
  initialMargin?: number;
  expirationDate?: string;
  basicAsset?: string;
  lastPrice?: number;
  isFutures?: boolean;
}

/**
 * Search MOEX securities by ticker or name with ISS API and local cache
 */
export async function searchMoexSecurities(
  query: string,
  options?: { market?: 'shares' | 'forts'; classCode?: string }
): Promise<MoexSearchResult[]> {
  const q = (query || '').trim();
  if (!q) return [];
  const upperQ = q.toUpperCase();
  const isForts = options?.market === 'forts' || isFortsClassCode(options?.classCode);

  const localPool = isForts ? POPULAR_MOEX_FUTURES : POPULAR_MOEX_STOCKS;
  const localMatches: MoexSearchResult[] = localPool
    .filter(
      (s) =>
        s.ticker.toUpperCase().includes(upperQ) ||
        s.shortName.toLowerCase().includes(q.toLowerCase()) ||
        s.fullName.toLowerCase().includes(q.toLowerCase()) ||
        (s.basicAsset && s.basicAsset.toUpperCase().includes(upperQ))
    )
    .map((s) => ({
      ticker: s.ticker,
      shortName: s.shortName,
      fullName: s.fullName,
      boardId: s.boardId || (isForts ? 'RFUD' : 'TQBR'),
      classCode: s.classCode || (isForts ? 'SPBFUT' : 'TQBR'),
      group: isForts ? 'futures_forts' : 'stock_shares',
      stepPrice: s.stepPrice,
      initialMargin: s.initialMargin,
      expirationDate: s.expirationDate,
      basicAsset: s.basicAsset,
      lastPrice: s.lastPrice,
      isFutures: isForts,
    }));

  // 1. Try server-side MOEX proxy endpoint
  try {
    const qs = new URLSearchParams({ q });
    if (isForts) {
      qs.set('market', 'forts');
      qs.set('classCode', 'SPBFUT');
    } else {
      qs.set('market', 'shares');
      qs.set('classCode', 'TQBR');
    }
    const res = await fetch(`/api/moex/search?${qs.toString()}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const json = await res.json();
      if (json.success && Array.isArray(json.data) && json.data.length > 0) {
        const seen = new Set<string>();
        const merged: MoexSearchResult[] = [];
        for (const item of [...json.data, ...localMatches]) {
          if (!isForts && (item.boardId || '').toUpperCase() !== 'TQBR') continue;
          const key = item.ticker.toUpperCase();
          if (!seen.has(key)) {
            seen.add(key);
            merged.push(item);
          }
        }
        merged.sort((a, b) => {
          const aTick = a.ticker.toUpperCase();
          const bTick = b.ticker.toUpperCase();
          if (aTick === upperQ && bTick !== upperQ) return -1;
          if (bTick === upperQ && aTick !== upperQ) return 1;
          if (aTick.startsWith(upperQ) && !bTick.startsWith(upperQ)) return -1;
          if (!aTick.startsWith(upperQ) && bTick.startsWith(upperQ)) return 1;
          return 0;
        });
        return merged.slice(0, 12);
      }
    }
  } catch (_) {
    // Continue to direct browser fallback
  }

  // 2. Direct browser fallback to MOEX ISS API
  if (isForts) {
    try {
      const catalog = await fetchMoexFuturesCatalog(80);
      const filtered = catalog
        .filter(
          (item) =>
            item.ticker.toUpperCase().includes(upperQ) ||
            item.shortName.toLowerCase().includes(q.toLowerCase()) ||
            item.fullName.toLowerCase().includes(q.toLowerCase()) ||
            (item.basicAsset && item.basicAsset.toUpperCase().includes(upperQ))
        )
        .map((item): MoexSearchResult => ({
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
      if (filtered.length > 0) {
        return filtered.slice(0, 12);
      }
    } catch (_) {}
    return localMatches.slice(0, 10);
  }

  try {
    const directUrl = `https://iss.moex.com/iss/securities.json?q=${encodeURIComponent(q)}&engine=stock&market=shares&iss.meta=off`;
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

          const boardId = boardIdx !== -1 && row[boardIdx] ? String(row[boardIdx]).toUpperCase().trim() : '';
          if (boardId !== 'TQBR') continue;

          seen.add(tick);
          directList.push({
            ticker: tick,
            shortName: shortNameIdx !== -1 && row[shortNameIdx] ? String(row[shortNameIdx]) : tick,
            fullName: nameIdx !== -1 && row[nameIdx] ? String(row[nameIdx]) : tick,
            boardId: 'TQBR',
            classCode: 'TQBR',
            group: groupIdx !== -1 && row[groupIdx] ? String(row[groupIdx]) : 'stock_shares',
          });
        }

        const finalMerged: MoexSearchResult[] = [];
        const finalSeen = new Set<string>();
        for (const item of [...directList, ...localMatches]) {
          if ((item.boardId || '').toUpperCase() !== 'TQBR') continue;
          if (!finalSeen.has(item.ticker)) {
            finalSeen.add(item.ticker);
            finalMerged.push(item);
          }
        }
        finalMerged.sort((a, b) => {
          const aTick = a.ticker.toUpperCase();
          const bTick = b.ticker.toUpperCase();
          if (aTick === upperQ && bTick !== upperQ) return -1;
          if (bTick === upperQ && aTick !== upperQ) return 1;
          if (aTick.startsWith(upperQ) && !bTick.startsWith(upperQ)) return -1;
          if (!aTick.startsWith(upperQ) && bTick.startsWith(upperQ)) return 1;
          return 0;
        });
        return finalMerged.slice(0, 10);
      }
    }
  } catch (_) {}

  // 3. Fallback: local matches
  return localMatches.slice(0, 10);
}
