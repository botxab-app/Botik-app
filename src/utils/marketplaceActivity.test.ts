import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMarketplaceSparkline,
  countExternalPurchases,
  formatLastActivityRu,
  getSourceBotStatusMeta,
  getSourceBotStatusSortWeight,
  isLegacySyntheticSparkline,
  isMarketplacePresetActive,
} from './marketplaceActivity';

test('countExternalPurchases excludes author and normalizes legacy author-only counts to 0', () => {
  assert.equal(countExternalPurchases(['author-1'], 'author-1', 1), 0);
  assert.equal(countExternalPurchases(['author-1', 'buyer-a'], 'author-1', 2), 1);
  assert.equal(countExternalPurchases(['author-1', 'buyer-a', 'buyer-a', 'buyer-b'], 'author-1', 4), 2);
  assert.equal(countExternalPurchases([], 'author-1', 0), 0);
  assert.equal(countExternalPurchases(undefined, 'author-1', 1), 0);
  assert.equal(countExternalPurchases(undefined, 'author-1', 4), 3);
});

test('source bot status meta and sorting weights prioritize active bots', () => {
  assert.equal(isMarketplacePresetActive({ sourceBotStatus: 'running' }), true);
  assert.equal(isMarketplacePresetActive({ sourceBotStatus: 'stopped' }), false);
  assert.equal(isMarketplacePresetActive({ sourceBotStatus: 'archived' }), false);
  assert.equal(isMarketplacePresetActive({}), false);

  assert.equal(getSourceBotStatusMeta('running').label, 'Активен');
  assert.equal(getSourceBotStatusMeta('stopped').label, 'На паузе');
  assert.equal(getSourceBotStatusMeta('archived').label, 'Архив');

  assert.ok(getSourceBotStatusSortWeight('running') > getSourceBotStatusSortWeight('stopped'));
  assert.ok(getSourceBotStatusSortWeight('stopped') > getSourceBotStatusSortWeight('archived'));
});

test('formatLastActivityRu formats recent, daily, and stale dates cleanly', () => {
  const now = Date.UTC(2027, 0, 15, 12, 0, 0);

  const justNow = formatLastActivityRu(new Date(now - 30_000).toISOString(), now);
  assert.equal(justNow?.label, 'только что');
  assert.equal(justNow?.isStale, false);

  const minsAgo = formatLastActivityRu(new Date(now - 25 * 60_000).toISOString(), now);
  assert.equal(minsAgo?.label, '25 мин назад');
  assert.equal(minsAgo?.isStale, false);

  const hoursAgo = formatLastActivityRu(new Date(now - 5 * 3_600_000).toISOString(), now);
  assert.equal(hoursAgo?.label, '5 ч назад');
  assert.equal(hoursAgo?.isStale, false);

  const daysAgo = formatLastActivityRu(new Date(now - 16 * 86_400_000).toISOString(), now);
  assert.equal(daysAgo?.label, '16 дн. назад');
  assert.equal(daysAgo?.isStale, true);

  const older = formatLastActivityRu('2026-10-05T10:00:00.000Z', now);
  assert.equal(older?.label, '5 окт 2026');
  assert.equal(older?.isStale, true);

  assert.equal(formatLastActivityRu(undefined, now), null);
  assert.equal(formatLastActivityRu('not-a-date', now), null);
});

test('buildMarketplaceSparkline preserves real series and flags missing history as estimated without fake sine waves', () => {
  const real = buildMarketplaceSparkline(2.03, [0, 0.4, 0.25, 1.1, 1.8, 2.03]);
  assert.equal(real.isEstimated, false);
  assert.deepEqual(real.points, [0, 0.4, 0.25, 1.1, 1.8, 2.03]);

  // Missing real series returns honest 2-point linear trajectory, flagged as estimated
  const estA = buildMarketplaceSparkline(2.03);
  const estB = buildMarketplaceSparkline(0.95);
  assert.equal(estA.isEstimated, true);
  assert.deepEqual(estA.points, [0, 2.03]);
  assert.equal(estB.isEstimated, true);
  assert.deepEqual(estB.points, [0, 0.95]);

  // Downsampling long real series preserves drawdowns and exact start/end
  const longSeries = [0, 1, 2, -1.5, 0.5, 1.2, 2.4, 3.1, 1.0, 2.2, 2.8, 3.5, 4.0, 3.2, 4.5, 5.1, 4.8, 5.5];
  const downsampled = buildMarketplaceSparkline(5.5, longSeries);
  assert.equal(downsampled.isEstimated, false);
  assert.ok(downsampled.points.length <= 14);
  assert.equal(downsampled.points[0], 0);
  assert.equal(downsampled.points[downsampled.points.length - 1], 5.5);
  assert.ok(downsampled.points.some((v) => v < 0), 'must preserve drawdown excursion');
});

test('isLegacySyntheticSparkline detects old sine-wave generated sparklines', () => {
  const target = 2.03;
  const legacyPts: number[] = [];
  for (let i = 1; i <= 11; i++) {
    const ratio = i / 11;
    const wave = Math.sin(i * 1.3) * (target * 0.04);
    const mag = Math.max(0.01, target * Math.pow(ratio, 1.15) + (i < 11 ? wave : 0));
    legacyPts.push(i === 11 ? target : Number(mag.toFixed(2)));
  }
  assert.equal(isLegacySyntheticSparkline(legacyPts, target), true);
  assert.equal(isLegacySyntheticSparkline([0, 0.4, 0.9, 1.2, 2.03], target), false);
});
