import test from 'node:test';
import assert from 'node:assert/strict';
import { marketplaceService } from '../src/server/marketplaceService';
import type { MarketplacePresetRecord } from '../src/server/marketplaceService';

test('getPublicPresets exposes tradeMode publicly without leaking fullPreset secrets', () => {
  const svc = marketplaceService as unknown as {
    cache: Map<string, MarketplacePresetRecord>;
    syncUserMarketplacePresets: () => void;
  };

  const originalSync = svc.syncUserMarketplacePresets;
  const testIds = ['mkt-test-antigeil-dir', 'mkt-test-multik-short-dir', 'mkt-test-futures-both-dir'];

  // Prevent disk/user sync side-effects during isolated unit test
  svc.syncUserMarketplacePresets = () => {};

  const now = new Date().toISOString();
  const basePreset = {
    badge: 'TEST',
    description: 'Test preset',
    icon: 'Zap',
    explanation: 'Test explanation',
    recommendedWallet: 50000,
    C: 1.5,
    P: 1.0,
    Z: 1.0,
    orderType: 'market' as const,
    riskLevel: 'medium' as const,
    tags: ['test'],
  };

  svc.cache.set(testIds[0], {
    id: testIds[0],
    authorId: 'author-dir-test',
    authorName: 'Max',
    priceBonus: 50,
    pnlPct: 2.03,
    tradesCount: 11,
    cyclesCompleted: 11,
    purchasesCount: 1,
    sparkline: [0, 1, 2.03],
    presetConfig: {
      ...basePreset,
      id: 'preset-antigeil-dir',
      name: 'DCA DELI',
      botType: 'antigeil',
      ticker: 'DELI',
    },
    purchasedBy: ['author-dir-test'],
    createdAt: now,
    updatedAt: now,
  });

  svc.cache.set(testIds[1], {
    id: testIds[1],
    authorId: 'author-dir-test',
    authorName: 'Max',
    priceBonus: 75,
    pnlPct: 5.4,
    tradesCount: 8,
    cyclesCompleted: 0,
    purchasesCount: 2,
    sparkline: [0, 2.1, 5.4],
    presetConfig: {
      ...basePreset,
      id: 'preset-multik-short-dir',
      name: 'Multik Short SBER',
      botType: 'multik',
      tradeMode: 'short',
      ticker: 'SBER',
    },
    purchasedBy: ['author-dir-test'],
    createdAt: now,
    updatedAt: now,
  });

  svc.cache.set(testIds[2], {
    id: testIds[2],
    authorId: 'author-dir-test',
    authorName: 'Max',
    priceBonus: 100,
    pnlPct: 8.2,
    tradesCount: 14,
    cyclesCompleted: 0,
    purchasesCount: 3,
    sparkline: [0, 4.0, 8.2],
    presetConfig: {
      ...basePreset,
      id: 'preset-futures-both-dir',
      name: 'Futures Si Both',
      botType: 'futures',
      ticker: 'SiM6',
    },
    purchasedBy: ['author-dir-test'],
    createdAt: now,
    updatedAt: now,
  });

  try {
    // Unauthenticated visitor (not author, not purchaser)
    const publicItems = marketplaceService.getPublicPresets(undefined, 'author-dir-test');
    const byId = new Map(publicItems.map((item) => [item.id, item]));

    const antigeilItem = byId.get(testIds[0]);
    const multikShortItem = byId.get(testIds[1]);
    const futuresBothItem = byId.get(testIds[2]);

    assert.ok(antigeilItem);
    assert.equal(antigeilItem.tradeMode, 'long');
    assert.equal(antigeilItem.fullPreset, undefined);
    assert.equal(antigeilItem.isPurchased, false);

    assert.ok(multikShortItem);
    assert.equal(multikShortItem.tradeMode, 'short');
    assert.equal(multikShortItem.fullPreset, undefined);

    assert.ok(futuresBothItem);
    assert.equal(futuresBothItem.tradeMode, 'both');
    assert.equal(futuresBothItem.fullPreset, undefined);
  } finally {
    for (const id of testIds) {
      svc.cache.delete(id);
    }
    svc.syncUserMarketplacePresets = originalSync;
  }
});
