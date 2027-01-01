import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAuthorPresetCounts,
  buildFallbackAuthorProfile,
  buildPresetsUrlWithAuthor,
  computeAuthorStats,
  formatMemberSinceRu,
  formatRuPlural,
  normalizeAuthorId,
  parseAuthorIdFromSearch,
} from './marketplaceAuthor';
import { PublicMarketplacePreset } from '../types/bot';

function makePreset(overrides: Partial<PublicMarketplacePreset> = {}): PublicMarketplacePreset {
  return {
    id: overrides.id ?? 'mkt-1',
    name: overrides.name ?? 'Setup A',
    icon: overrides.icon ?? 'UserAvatar',
    botType: overrides.botType ?? 'antigeil',
    tradeMode: overrides.tradeMode ?? 'long',
    ticker: overrides.ticker ?? 'SBER',
    badge: overrides.badge ?? 'ANTIGEIL',
    description: overrides.description ?? '',
    authorId: overrides.authorId ?? 'user-1',
    authorName: overrides.authorName ?? 'Max',
    authorAvatar: overrides.authorAvatar,
    priceBonus: overrides.priceBonus ?? 25,
    pnlPct: overrides.pnlPct ?? 5.5,
    tradesCount: overrides.tradesCount ?? 10,
    cyclesCompleted: overrides.cyclesCompleted ?? 4,
    recommendedWallet: overrides.recommendedWallet ?? 10000,
    maxPositionPercent: overrides.maxPositionPercent ?? 50,
    purchasesCount: overrides.purchasesCount ?? 3,
    sparkline: overrides.sparkline ?? [0, 2, 5.5],
    createdAt: overrides.createdAt ?? '2026-01-10T10:00:00.000Z',
    isPurchased: overrides.isPurchased ?? false,
    isAuthor: overrides.isAuthor ?? false,
  };
}

test('normalizeAuthorId trims and rejects empty or oversized values', () => {
  assert.equal(normalizeAuthorId('  user-42  '), 'user-42');
  assert.equal(normalizeAuthorId('   '), null);
  assert.equal(normalizeAuthorId(''), null);
  assert.equal(normalizeAuthorId(null), null);
  assert.equal(normalizeAuthorId('a'.repeat(129)), null);
  assert.equal(normalizeAuthorId('a'.repeat(128)), 'a'.repeat(128));
});

test('parseAuthorIdFromSearch and buildPresetsUrlWithAuthor preserve unrelated params', () => {
  assert.equal(parseAuthorIdFromSearch('?author=u-99&backtest=abc'), 'u-99');
  assert.equal(parseAuthorIdFromSearch('?backtest=abc'), null);

  assert.equal(
    buildPresetsUrlWithAuthor('/presets', '?backtest=tok1', 'u-99'),
    '/presets?backtest=tok1&author=u-99'
  );
  assert.equal(
    buildPresetsUrlWithAuthor('/presets', '?backtest=tok1&author=u-99', null),
    '/presets?backtest=tok1'
  );
  assert.equal(
    buildPresetsUrlWithAuthor('/presets', '?author=u-99', null),
    '/presets'
  );
});

test('buildAuthorPresetCounts counts presets per authorId (not by authorName)', () => {
  const presets = [
    makePreset({ id: 'p1', authorId: 'u1', authorName: 'Max' }),
    makePreset({ id: 'p2', authorId: 'u1', authorName: 'Max' }),
    makePreset({ id: 'p3', authorId: 'u2', authorName: 'Max' }),
  ];

  assert.deepEqual(buildAuthorPresetCounts(presets), { u1: 2, u2: 1 });
});

test('computeAuthorStats calculates totals, best/avg PnL and canonical botTypes order', () => {
  const presets = [
    makePreset({ id: 'p1', botType: 'antigeil', pnlPct: 2.03, purchasesCount: 4 }),
    makePreset({ id: 'p2', botType: 'multik', pnlPct: 12.5, purchasesCount: 7 }),
    makePreset({ id: 'p3', botType: 'antigeil', pnlPct: -1.25, purchasesCount: 1 }),
  ];

  const stats = computeAuthorStats(presets);
  assert.equal(stats.totalPresets, 3);
  assert.equal(stats.totalPurchases, 12);
  assert.equal(stats.bestPnlPct, 12.5);
  assert.equal(stats.avgPnlPct, 4.43);
  assert.deepEqual(stats.botTypes, ['multik', 'antigeil']);
});

test('buildFallbackAuthorProfile builds showcase profile only for authors with published presets', () => {
  const presets = [
    makePreset({ id: 'p1', authorId: 'u1', authorName: 'Alice', pnlPct: 4 }),
    makePreset({ id: 'p2', authorId: 'u2', authorName: 'Bob', pnlPct: 9 }),
  ];

  const profile = buildFallbackAuthorProfile('u1', presets, 'u1');
  assert.ok(profile);
  assert.equal(profile.authorId, 'u1');
  assert.equal(profile.authorName, 'Alice');
  assert.equal(profile.isCurrentUser, true);
  assert.equal(profile.presets.length, 1);

  assert.equal(buildFallbackAuthorProfile('u-missing', presets, 'u1'), null);
});

test('formatRuPlural and formatMemberSinceRu format Russian strings cleanly', () => {
  assert.equal(formatRuPlural(1, 'настройка', 'настройки', 'настроек'), '1 настройка');
  assert.equal(formatRuPlural(2, 'настройка', 'настройки', 'настроек'), '2 настройки');
  assert.equal(formatRuPlural(5, 'настройка', 'настройки', 'настроек'), '5 настроек');
  assert.equal(formatRuPlural(11, 'настройка', 'настройки', 'настроек'), '11 настроек');
  assert.equal(formatRuPlural(21, 'настройка', 'настройки', 'настроек'), '21 настройка');

  assert.equal(formatMemberSinceRu('2025-03-15T12:00:00.000Z'), 'с марта 2025');
  assert.equal(formatMemberSinceRu('not-a-date'), null);
});
