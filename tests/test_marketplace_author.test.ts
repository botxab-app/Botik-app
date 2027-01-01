import test from 'node:test';
import assert from 'node:assert/strict';
import { marketplaceService } from '../src/server/marketplaceService';

test('getPublicAuthorProfile rejects empty or overly long authorId with 400', () => {
  const emptyRes = marketplaceService.getPublicAuthorProfile('   ');
  assert.equal(emptyRes.success, false);
  assert.equal(emptyRes.status, 400);

  const longRes = marketplaceService.getPublicAuthorProfile('x'.repeat(129));
  assert.equal(longRes.success, false);
  assert.equal(longRes.status, 400);
});

test('getPublicAuthorProfile returns 404 for unknown author without leaking details', () => {
  const res = marketplaceService.getPublicAuthorProfile('non-existent-author-id-99999');
  assert.equal(res.success, false);
  assert.equal(res.status, 404);
  assert.equal(res.data, undefined);
});

test('getPublicPresets filters strictly by exact authorId and never leaks private fields in author profile', () => {
  const all = marketplaceService.getPublicPresets();
  const filteredMissing = marketplaceService.getPublicPresets(undefined, 'non-existent-author-id-99999');
  assert.deepEqual(filteredMissing, []);

  if (all.length > 0) {
    const sampleAuthorId = all[0].authorId;
    const expectedCount = all.filter((p) => p.authorId === sampleAuthorId).length;
    const byAuthor = marketplaceService.getPublicPresets(undefined, sampleAuthorId);
    assert.equal(byAuthor.length, expectedCount);
    assert.ok(byAuthor.every((p) => p.authorId === sampleAuthorId));

    const profileRes = marketplaceService.getPublicAuthorProfile(sampleAuthorId);
    assert.equal(profileRes.success, true);
    assert.ok(profileRes.data);
    assert.equal(profileRes.data.authorId, sampleAuthorId);
    assert.equal(profileRes.data.stats.totalPresets, expectedCount);
    assert.equal(profileRes.data.presets.length, expectedCount);
    // Ensure strictly public shape (no email / passwordHash / bonusBalance)
    const raw = profileRes.data as unknown as Record<string, unknown>;
    assert.equal('email' in raw, false);
    assert.equal('passwordHash' in raw, false);
    assert.equal('bonusBalance' in raw, false);
    assert.equal('role' in raw, false);
    // Unauthenticated caller must not receive fullPreset secrets
    assert.ok(profileRes.data.presets.every((p) => p.fullPreset === undefined));
  }
});
