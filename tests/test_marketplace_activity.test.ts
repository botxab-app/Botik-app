import test from 'node:test';
import assert from 'node:assert/strict';
import { marketplaceService } from '../src/server/marketplaceService';
import type { MarketplacePresetRecord } from '../src/server/marketplaceService';
import { botProcessManager } from '../src/server/botProcessManager';
import { userStore } from '../src/server/userStore';

function buildLegacySineSparkline(targetPnl: number): number[] {
  const sign = targetPnl < 0 ? -1 : 1;
  const absTarget = Math.max(0.05, Math.abs(targetPnl));
  const pts: number[] = [];
  for (let i = 1; i <= 11; i++) {
    const ratio = i / 11;
    const wave = Math.sin(i * 1.3) * (absTarget * 0.04);
    const mag = Math.max(0.01, absTarget * Math.pow(ratio, 1.15) + (i < 11 ? wave : 0));
    pts.push(i === 11 ? Number(targetPnl.toFixed(2)) : Number((sign * mag).toFixed(2)));
  }
  return pts;
}

test('getPublicPresets resolves sourceBotStatus, fixes external copy count, strips sourceBotId, and replaces legacy synthetic sparklines', () => {
  const svc = marketplaceService as unknown as {
    cache: Map<string, MarketplacePresetRecord>;
    syncUserMarketplacePresets: () => void;
  };
  const procMgr = botProcessManager as unknown as {
    getBotProcessStatusCached: typeof botProcessManager.getBotProcessStatusCached;
  };
  const uStore = userStore as unknown as {
    findById: typeof userStore.findById;
    findBotById: typeof userStore.findBotById;
  };

  const originalSync = svc.syncUserMarketplacePresets;
  const originalGetProc = procMgr.getBotProcessStatusCached;
  const originalFindById = uStore.findById;
  const originalFindBotById = uStore.findBotById;

  const authorId = 'author-activity-test';
  const ids = ['mkt-act-archived', 'mkt-act-stopped', 'mkt-act-running'];
  const nowIso = new Date().toISOString();
  const tradeIso = new Date(Date.now() - 3_600_000).toISOString();

  svc.syncUserMarketplacePresets = () => {};
  procMgr.getBotProcessStatusCached = ((botId: string) => ({
    botId,
    ticker: 'DELI',
    name: 'Test Bot',
    status: botId === 'bot-running' ? 'running' : 'stopped',
    pid: botId === 'bot-running' ? 12345 : null,
    startedAt: botId === 'bot-running' ? nowIso : null,
    uptimeSeconds: botId === 'bot-running' ? 3600 : 0,
    state: botId === 'bot-running' ? { updated_at: nowIso } : undefined,
  })) as any;

  uStore.findById = ((id: string) => {
    if (id === authorId) {
      return {
        id: authorId,
        name: 'Max',
        email: 'max@example.com',
        bots: [
          { id: 'bot-running', ticker: 'DELI', name: 'DCA DELI' },
          { id: 'bot-stopped', ticker: 'RAGR', name: 'DCA RAGR' },
        ],
      } as any;
    }
    return undefined;
  }) as any;

  uStore.findBotById = ((botId: string) => {
    if (botId === 'bot-running' || botId === 'bot-stopped') {
      return { id: botId, ticker: 'DELI' } as any;
    }
    return undefined;
  }) as any;

  const basePreset = {
    badge: 'TEST',
    description: 'Test preset',
    icon: 'Zap',
    explanation: 'Test explanation',
    recommendedWallet: 1000,
    C: 0.8,
    P: 1.5,
    Z: 0.8,
    orderType: 'market' as const,
    riskLevel: 'medium' as const,
    tags: ['test'],
  };

  // 1. Archived (source bot deleted from author.bots), legacy author-only copy count=1, legacy fake sine sparkline
  svc.cache.set(ids[0], {
    id: ids[0],
    authorId,
    authorName: 'Max',
    priceBonus: 25,
    pnlPct: 0.95,
    tradesCount: 4,
    cyclesCompleted: 4,
    purchasesCount: 1,
    sparkline: buildLegacySineSparkline(0.95),
    presetConfig: {
      ...basePreset,
      id: 'p-archived',
      name: 'DCA (Архив)',
      botType: 'antigeil',
      ticker: 'RAGR',
      sourceBotId: 'bot-deleted-by-author',
    },
    purchasedBy: [authorId],
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  // 2. Stopped (exists on author.bots, not running), 2 external buyers + author in purchasedBy
  svc.cache.set(ids[1], {
    id: ids[1],
    authorId,
    authorName: 'Max',
    priceBonus: 50,
    pnlPct: 2.03,
    tradesCount: 11,
    cyclesCompleted: 11,
    purchasesCount: 3,
    sparkline: [0, 0.4, 0.85, 1.4, 2.03],
    sparklineIsEstimated: false,
    lastTradeAt: tradeIso,
    presetConfig: {
      ...basePreset,
      id: 'p-stopped',
      name: 'DCA (Пауза)',
      botType: 'antigeil',
      ticker: 'RAGR',
      sourceBotId: 'bot-stopped',
    },
    purchasedBy: [authorId, 'buyer-1', 'buyer-2'],
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  // 3. Running (live bot), 0 external buyers
  svc.cache.set(ids[2], {
    id: ids[2],
    authorId,
    authorName: 'Max',
    priceBonus: 50,
    pnlPct: 3.15,
    tradesCount: 15,
    cyclesCompleted: 15,
    purchasesCount: 1,
    sparkline: [0, 0.5, 1.1, 0.9, 2.2, 3.15],
    sparklineIsEstimated: false,
    lastTradeAt: tradeIso,
    presetConfig: {
      ...basePreset,
      id: 'p-running',
      name: 'DCA DELI (Активен)',
      botType: 'antigeil',
      ticker: 'DELI',
      sourceBotId: 'bot-running',
    },
    purchasedBy: [authorId],
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  try {
    const publicItems = marketplaceService.getPublicPresets('buyer-1', authorId);

    // Order must prioritize running -> stopped -> archived
    assert.deepEqual(
      publicItems.map((i) => i.id),
      [ids[2], ids[1], ids[0]]
    );

    const [runningItem, stoppedItem, archivedItem] = publicItems;

    // Statuses
    assert.equal(runningItem.sourceBotStatus, 'running');
    assert.equal(stoppedItem.sourceBotStatus, 'stopped');
    assert.equal(archivedItem.sourceBotStatus, 'archived');

    // External copy counters (excluding author!)
    assert.equal(runningItem.purchasesCount, 0);
    assert.equal(stoppedItem.purchasesCount, 2);
    assert.equal(archivedItem.purchasesCount, 0);

    // Real vs legacy synthetic sparklines
    assert.equal(runningItem.sparklineIsEstimated, false);
    assert.deepEqual(runningItem.sparkline, [0, 0.5, 1.1, 0.9, 2.2, 3.15]);
    assert.equal(archivedItem.sparklineIsEstimated, true);
    assert.deepEqual(archivedItem.sparkline, [0, 0.95]);

    // Activity timestamps
    assert.equal(runningItem.lastTradeAt, tradeIso);
    assert.ok(runningItem.lastActivityAt);

    // Security: buyer-1 bought stoppedItem, must NOT receive sourceBotId in fullPreset
    assert.equal(stoppedItem.isPurchased, true);
    assert.ok(stoppedItem.fullPreset);
    assert.equal((stoppedItem.fullPreset as any).sourceBotId, undefined);
    assert.equal((runningItem as any).sourceBotId, undefined);
  } finally {
    for (const id of ids) {
      svc.cache.delete(id);
    }
    svc.syncUserMarketplacePresets = originalSync;
    procMgr.getBotProcessStatusCached = originalGetProc;
    uStore.findById = originalFindById;
    uStore.findBotById = originalFindBotById;
  }
});
