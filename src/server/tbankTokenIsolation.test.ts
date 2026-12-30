import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { userStore } from './userStore';

test('userStore token isolation: saveBrokerToken syncs brokerKeys and explicit keyId never falls back silently', () => {
  const originalUsers = userStore.getUsers();
  const testEmail = `tbank-isolation-${Date.now()}@example.test`;
  const testUserId = `user-test-${Date.now()}`;

  try {
    const seededUsers = [
      ...originalUsers,
      {
        id: testUserId,
        email: testEmail,
        name: 'T-Bank Isolation Test',
        passwordHash: 'test-hash',
        role: 'user' as const,
        createdAt: new Date().toISOString(),
        bots: [],
        brokerTokens: {},
        brokerKeys: [],
      },
    ];
    userStore.saveUsers(seededUsers as any);

    // 1. Add two distinct T-Bank keys
    const keyA = userStore.saveBrokerKey(testUserId, {
      broker: 'tinkoff',
      name: 'Т-Банк Ключ A',
      token: 't.token_alpha_1111111111111111',
      accountId: '2035662321',
      isDefault: true,
    });
    assert.equal(keyA.success, true);
    assert.ok(keyA.key?.id);

    const keyB = userStore.saveBrokerKey(testUserId, {
      broker: 'tinkoff',
      name: 'Т-Банк Ключ B',
      token: 't.token_beta_2222222222222222',
      accountId: '',
      isDefault: false,
    });
    assert.equal(keyB.success, true);
    assert.ok(keyB.key?.id);

    // 2. Explicit keyId returns exact key's token
    assert.equal(
      userStore.getDecryptedBrokerToken(testUserId, 'tinkoff', keyA.key!.id),
      't.token_alpha_1111111111111111'
    );
    assert.equal(
      userStore.getDecryptedBrokerToken(testUserId, 'tinkoff', keyB.key!.id),
      't.token_beta_2222222222222222'
    );

    // 3. Explicit missing/deleted keyId MUST return empty string (NEVER silently fall back to Key A!)
    assert.equal(
      userStore.getDecryptedBrokerToken(testUserId, 'tinkoff', 'key-tinkoff-deleted-9999'),
      ''
    );

    // 4. Explicit keyId from another broker MUST return empty string
    assert.equal(
      userStore.getDecryptedBrokerToken(testUserId, 'bcs', keyA.key!.id),
      ''
    );

    // 5. Legacy saveBrokerToken updates the default brokerKey so it is never shadowed by stale keyA
    const saved = userStore.saveBrokerToken(testUserId, 'tinkoff', 't.token_updated_33333333333333');
    assert.equal(saved, true);
    assert.equal(
      userStore.getDecryptedBrokerToken(testUserId, 'tinkoff'),
      't.token_updated_33333333333333'
    );
    assert.equal(
      userStore.getDecryptedBrokerToken(testUserId, 'tinkoff', keyA.key!.id),
      't.token_updated_33333333333333'
    );

    // 6. mergeBotConfigPreservingDefined clears inherited accountId when keyId switches vs diskCfg
    const tmpBotId = `bot-test-keyswitch-${Date.now()}`;
    const botDir = path.join(process.cwd(), 'bot_data', tmpBotId);
    try {
      fs.mkdirSync(botDir, { recursive: true });
      fs.writeFileSync(
        path.join(botDir, 'config.json'),
        JSON.stringify({ id: tmpBotId, broker: 'tinkoff', keyId: keyA.key!.id, brokerAccountId: '2035662321' }),
        'utf-8'
      );
      const merged = userStore.mergeBotConfigPreservingDefined(
        { id: tmpBotId, broker: 'tinkoff' },
        { id: tmpBotId, broker: 'tinkoff', keyId: keyB.key!.id },
        tmpBotId
      );
      assert.equal(merged.keyId, keyB.key!.id);
      assert.equal(merged.brokerAccountId || '', '');
    } finally {
      fs.rmSync(botDir, { recursive: true, force: true });
    }
  } finally {
    // Clean up test user without disturbing real users
    const cleaned = userStore.getUsers().filter((u) => u.id !== testUserId);
    userStore.saveUsers(cleaned);
  }
});
