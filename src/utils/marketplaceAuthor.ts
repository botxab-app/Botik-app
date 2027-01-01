import { MarketplaceAuthorProfile, MarketplaceAuthorStats, PublicMarketplacePreset } from '../types/bot';

const MAX_AUTHOR_ID_LENGTH = 128;

export function normalizeAuthorId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_AUTHOR_ID_LENGTH) return null;
  return trimmed;
}

export function parseAuthorIdFromSearch(search: string): string | null {
  try {
    const sp = new URLSearchParams(search || '');
    return normalizeAuthorId(sp.get('author'));
  } catch {
    return null;
  }
}

export function buildPresetsUrlWithAuthor(
  pathname: string,
  search: string,
  authorId: string | null
): string {
  const sp = new URLSearchParams(search || '');
  const cleanId = normalizeAuthorId(authorId);
  if (cleanId) {
    sp.set('author', cleanId);
  } else {
    sp.delete('author');
  }
  const qs = sp.toString();
  const basePath = pathname || '/presets';
  return `${basePath}${qs ? `?${qs}` : ''}`;
}

export function buildAuthorPresetCounts(presets: PublicMarketplacePreset[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of presets) {
    if (!item?.authorId) continue;
    counts[item.authorId] = (counts[item.authorId] || 0) + 1;
  }
  return counts;
}

export function computeAuthorStats(presets: PublicMarketplacePreset[]): MarketplaceAuthorStats {
  if (!Array.isArray(presets) || presets.length === 0) {
    return {
      totalPresets: 0,
      activePresets: 0,
      totalPurchases: 0,
      bestPnlPct: 0,
      avgPnlPct: 0,
      botTypes: [],
    };
  }

  const totalPurchases = presets.reduce((sum, p) => sum + (Number(p.purchasesCount) || 0), 0);
  const activePresets = presets.filter((p) => p.sourceBotStatus === 'running').length;
  const pnlValues = presets.map((p) => Number(p.pnlPct) || 0);
  const bestPnlPct = Number(Math.max(...pnlValues).toFixed(2));
  const avgPnlPct = Number((pnlValues.reduce((s, v) => s + v, 0) / pnlValues.length).toFixed(2));

  const botTypeSet = new Set<'antigeil' | 'multik' | 'futures'>();
  for (const p of presets) {
    botTypeSet.add(p.botType);
  }
  const order: Array<'multik' | 'futures' | 'antigeil'> = ['multik', 'futures', 'antigeil'];
  const botTypes = order.filter((t) => botTypeSet.has(t));

  return {
    totalPresets: presets.length,
    activePresets,
    totalPurchases,
    bestPnlPct,
    avgPnlPct,
    botTypes,
  };
}

export function buildFallbackAuthorProfile(
  authorId: string,
  allMarketplacePresets: PublicMarketplacePreset[],
  currentUserId?: string
): MarketplaceAuthorProfile | null {
  const cleanId = normalizeAuthorId(authorId);
  if (!cleanId) return null;

  const authorPresets = allMarketplacePresets.filter((p) => p.authorId === cleanId);
  if (authorPresets.length === 0) return null;

  const first = authorPresets[0];
  return {
    authorId: cleanId,
    authorName: first.authorName || 'Трейдер',
    authorAvatar: first.authorAvatar,
    memberSince: undefined,
    isCurrentUser: Boolean(currentUserId && currentUserId === cleanId),
    stats: computeAuthorStats(authorPresets),
    presets: authorPresets,
  };
}

export function formatRuPlural(count: number, one: string, few: string, many: string): string {
  const abs = Math.abs(Math.floor(count)) % 100;
  const n1 = abs % 10;
  if (abs > 10 && abs < 20) return `${count} ${many}`;
  if (n1 > 1 && n1 < 5) return `${count} ${few}`;
  if (n1 === 1) return `${count} ${one}`;
  return `${count} ${many}`;
}

const RU_MONTHS_NOMINATIVE = [
  'января',
  'февраля',
  'марта',
  'апреля',
  'мая',
  'июня',
  'июля',
  'августа',
  'сентября',
  'октября',
  'ноября',
  'декабря',
];

export function formatMemberSinceRu(isoDate?: string): string | null {
  if (!isoDate || typeof isoDate !== 'string') return null;
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return null;
  const month = RU_MONTHS_NOMINATIVE[parsed.getUTCMonth()];
  const year = parsed.getUTCFullYear();
  if (!month || !year) return null;
  return `с ${month} ${year}`;
}
