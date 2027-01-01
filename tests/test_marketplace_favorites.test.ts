import test from 'node:test';
import assert from 'node:assert/strict';
import { PresetFavoritesService } from '../src/server/presetFavoritesService';
import { marketplaceService } from '../src/server/marketplaceService';

test('PresetFavoritesService toggles marketplace, custom, and system favorites and aggregates public counts accurately', async () => {
  const svc = new PresetFavoritesService({ persistToDisk: false, usePostgres: false });

  const validatorsUserA = {
    marketplaceExists: (id: string) => id === 'mkt-alpha',
    customExists: (id: string) => id === 'custom-a1',
    validMarketplaceIds: new Set(['mkt-alpha']),
    validCustomIds: new Set(['custom-a1']),
  };

  const validatorsUserB = {
    marketplaceExists: (id: string) => id === 'mkt-alpha',
    customExists: (id: string) => id === 'custom-b1',
    validMarketplaceIds: new Set(['mkt-alpha']),
    validCustomIds: new Set(['custom-b1']),
  };

  // User A favorites marketplace, custom, and system presets
  const resMktA = await svc.toggleFavorite('user-a', 'marketplace', 'mkt-alpha', validatorsUserA);
  assert.equal(resMktA.success, true);
  assert.equal(resMktA.isFavorite, true);
  assert.equal(resMktA.favoritesCount, 1);

  const resCustomA = await svc.toggleFavorite('user-a', 'custom', 'custom-a1', validatorsUserA);
  assert.equal(resCustomA.success, true);
  assert.equal(resCustomA.isFavorite, true);

  const resSysA = await svc.toggleFavorite('user-a', 'system', 'balanced', validatorsUserA);
  assert.equal(resSysA.success, true);
  assert.equal(resSysA.isFavorite, true);
  assert.equal(resSysA.favoritesCount, 1);

  // User B also favorites the same marketplace preset and system preset
  const resMktB = await svc.toggleFavorite('user-b', 'marketplace', 'mkt-alpha', validatorsUserB);
  assert.equal(resMktB.success, true);
  assert.equal(resMktB.favoritesCount, 2);

  const resSysB = await svc.toggleFavorite('user-b', 'system', 'balanced', validatorsUserB);
  assert.equal(resSysB.success, true);
  assert.equal(resSysB.favoritesCount, 2);

  // Guest snapshot receives public marketplace & system counts, but zero personal lists and no custom counts
  const guestSnap = svc.getFavoritesSnapshot(undefined, { validMarketplaceIds: new Set(['mkt-alpha']) });
  assert.deepEqual(guestSnap.marketplace, []);
  assert.deepEqual(guestSnap.custom, []);
  assert.deepEqual(guestSnap.system, []);
  assert.equal(guestSnap.counts.marketplace['mkt-alpha'], 2);
  assert.equal(guestSnap.counts.system['balanced'], 2);
  assert.equal('custom' in guestSnap.counts, false);

  // User A untoggles marketplace preset -> count drops from 2 to 1
  const resUntoggleA = await svc.toggleFavorite('user-a', 'marketplace', 'mkt-alpha', validatorsUserA);
  assert.equal(resUntoggleA.success, true);
  assert.equal(resUntoggleA.isFavorite, false);
  assert.equal(resUntoggleA.favoritesCount, 1);
  assert.equal(svc.isFavorite('user-a', 'marketplace', 'mkt-alpha'), false);
  assert.equal(svc.isFavorite('user-b', 'marketplace', 'mkt-alpha'), true);
});

test('PresetFavoritesService enforces auth, scope, existence, and ownership checks', async () => {
  const svc = new PresetFavoritesService({ persistToDisk: false, usePostgres: false });

  const baseValidators = {
    marketplaceExists: (id: string) => id === 'mkt-known',
    customExists: (id: string) => id === 'custom-mine',
  };

  // Unauthenticated
  const noAuth = await svc.toggleFavorite('', 'system', 'balanced', baseValidators);
  assert.equal(noAuth.success, false);
  assert.equal(noAuth.status, 401);

  // Invalid scope
  const badScope = await svc.toggleFavorite('user-1', 'admin', 'balanced', baseValidators);
  assert.equal(badScope.success, false);
  assert.equal(badScope.status, 400);

  // Unknown marketplace ID
  const badMkt = await svc.toggleFavorite('user-1', 'marketplace', 'mkt-missing', baseValidators);
  assert.equal(badMkt.success, false);
  assert.equal(badMkt.status, 404);

  // Another user's private custom preset ID
  const foreignCustom = await svc.toggleFavorite('user-1', 'custom', 'custom-other-user', baseValidators);
  assert.equal(foreignCustom.success, false);
  assert.equal(foreignCustom.status, 404);

  // Unknown system preset ID
  const badSys = await svc.toggleFavorite('user-1', 'system', 'unknown-sys-id', baseValidators);
  assert.equal(badSys.success, false);
  assert.equal(badSys.status, 404);
});

test('PresetFavoritesService cleans up unpublished marketplace items and pruned custom presets', async () => {
  const svc = new PresetFavoritesService({ persistToDisk: false, usePostgres: false });

  await svc.toggleFavorite('user-1', 'marketplace', 'mkt-temp', {
    marketplaceExists: () => true,
    customExists: () => true,
  });
  await svc.toggleFavorite('user-2', 'marketplace', 'mkt-temp', {
    marketplaceExists: () => true,
    customExists: () => true,
  });
  assert.equal(svc.getFavoritesCount('marketplace', 'mkt-temp'), 2);

  await svc.removeTargetFavorites('marketplace', 'mkt-temp');
  assert.equal(svc.getFavoritesCount('marketplace', 'mkt-temp'), 0);
  assert.equal(svc.isFavorite('user-1', 'marketplace', 'mkt-temp'), false);

  await svc.toggleFavorite('user-1', 'custom', 'c-keep', {
    marketplaceExists: () => true,
    customExists: () => true,
  });
  await svc.toggleFavorite('user-1', 'custom', 'c-delete', {
    marketplaceExists: () => true,
    customExists: () => true,
  });
  await svc.pruneUserCustomFavorites('user-1', new Set(['c-keep']));
  assert.equal(svc.isFavorite('user-1', 'custom', 'c-keep'), true);
  assert.equal(svc.isFavorite('user-1', 'custom', 'c-delete'), false);
});

test('MarketplaceService public presets expose isFavorite and favoritesCount without leaking fullPreset to guests', () => {
  const items = marketplaceService.getPublicPresets();
  for (const item of items) {
    assert.equal(typeof item.isFavorite, 'boolean');
    assert.equal(item.isFavorite, false);
    assert.equal(typeof item.favoritesCount, 'number');
    assert.ok((item.favoritesCount ?? 0) >= 0);
    assert.equal(item.fullPreset, undefined);
  }
});
