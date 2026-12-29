import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { userStore } from '../src/server/userStore';

function makeBaseBot(overrides: Record<string, any> = {}) {
  return {
    id: 'test_key_rotation_bot',
    name: 'Робот IMOEXF',
    botType: 'futures',
    ticker: 'IMOEXF',
    classCode: 'SPBFUT',
    broker: 'bcs',
    brokerAccountId: '',
    keyId: 'key_old_1',
    orderType: 'market',
    tradeMode: 'both',
    timeframe: 'H1',
    strategies: ['tema'],
    signalCombineMode: 'any',
    useTema: true,
    temaPeriod: 30,
    temaLongBars: 1,
    temaShortBars: 1,
    temaFlatExitBars: 0,
    useBias: true,
    maxPositionPercent: 50,
    ...overrides,
  };
}

test('computeBotTradingSettingsSignature ignores API keyId rotation across all brokers', () => {
  for (const broker of ['bcs', 'tinkoff', 'finam', 'alor']) {
    const sig1 = userStore.computeBotTradingSettingsSignature(
      makeBaseBot({ broker, brokerAccountId: 'acc-1', keyId: 'expired-key-1' }),
    );
    const sig2 = userStore.computeBotTradingSettingsSignature(
      makeBaseBot({ broker, brokerAccountId: 'acc-1', keyId: 'fresh-key-2' }),
    );
    assert.equal(sig1, sig2, `Rotating keyId must not alter trading signature for ${broker}`);
  }
});

test('computeBotTradingSettingsSignature ignores BCS key label (brokerAccountId) but tracks real account changes for non-BCS', () => {
  const bcs1 = userStore.computeBotTradingSettingsSignature(
    makeBaseBot({ broker: 'bcs', brokerAccountId: '', keyId: 'k1' }),
  );
  const bcs2 = userStore.computeBotTradingSettingsSignature(
    makeBaseBot({ broker: 'bcs', brokerAccountId: 'фьюч', keyId: 'k2' }),
  );
  assert.equal(bcs1, bcs2, 'BCS brokerAccountId is only a key label and must not reset state/Bias');

  const tb1 = userStore.computeBotTradingSettingsSignature(
    makeBaseBot({ broker: 'tinkoff', brokerAccountId: '2000111', keyId: 'k1' }),
  );
  const tb2 = userStore.computeBotTradingSettingsSignature(
    makeBaseBot({ broker: 'tinkoff', brokerAccountId: '2000222', keyId: 'k1' }),
  );
  assert.notEqual(tb1, tb2, 'Switching real Tinkoff account MUST change signature');
});

test('computeBotTradingSettingsSignature detects manual trading parameter changes', () => {
  const s1 = userStore.computeBotTradingSettingsSignature(makeBaseBot({ temaPeriod: 30 }));
  const s2 = userStore.computeBotTradingSettingsSignature(makeBaseBot({ temaPeriod: 25 }));
  assert.notEqual(s1, s2);
});

test('resetBotStateAndLogsOnConfigChange preserves open position with bias_entry_used=true when !identityChanged', () => {
  const botId = `test_preserve_pos_${Date.now()}`;
  const workdir = path.join(process.cwd(), 'bot_data', botId);
  fs.mkdirSync(workdir, { recursive: true });
  const statePath = path.join(workdir, 'state.json');
  try {
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        bot_id: botId,
        ticker: 'IMOEXF',
        bot_type: 'futures',
        class_code: 'SPBFUT',
        position_open: true,
        current_quantity: 1,
        average_price: 2165,
        current_invested: 2142,
        own_position_confirmed: true,
        position_side: 'LONG',
        multik_state: {
          position_side: 'long',
          own_position_confirmed: true,
          bias_entry_used: true,
        },
      }),
      'utf-8',
    );

    const preserved = userStore.resetBotStateAndLogsOnConfigChange(botId, false);
    assert.equal(preserved.position_open, true);
    assert.equal(preserved.current_quantity, 1);
    assert.equal(preserved.multik_state?.bias_entry_used, true);
  } finally {
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test('addOrUpdateBot does not reset disk state when rotating API keyId or BCS key label, and does reset on trading setting change', () => {
  const uniqueSuffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const email = `key_rot_${uniqueSuffix}@test.local`;
  const botId = `bot_key_rot_${uniqueSuffix}`;
  const workdir = path.join(process.cwd(), 'bot_data', botId);
  const statePath = path.join(workdir, 'state.json');
  const plPath = path.join(workdir, 'realized_pl_state.json');

  const usersBefore = userStore.getUsers();
  const createdUserId = `u_key_rot_${uniqueSuffix}`;
  try {
    const syntheticUser: any = {
      id: createdUserId,
      email,
      name: 'Key Rotation Tester',
      passwordHash: 'test-hash',
      role: 'user',
      createdAt: new Date().toISOString(),
      bots: [],
      brokerKeys: [],
    };
    userStore.saveUsers([...usersBefore, syntheticUser]);

    fs.mkdirSync(workdir, { recursive: true });
    fs.writeFileSync(
      statePath,
      JSON.stringify({ bot_id: botId, ticker: 'IMOEXF', trades_count: 18, multik_state: { bias_entry_used: true } }),
      'utf-8',
    );
    fs.writeFileSync(plPath, JSON.stringify({ realized_pl: 542.86, trades_count: 18 }), 'utf-8');

    // Initial bot creation
    const createRes = userStore.addOrUpdateBot(
      createdUserId,
      makeBaseBot({ id: botId, keyId: 'key_v1', brokerAccountId: '' }),
    );
    assert.equal(createRes.success, true);
    assert.equal(fs.existsSync(statePath), true);

    // 1) Rotate expired BCS API key and label -> settingsChanged MUST be false and state/PnL files MUST remain intact
    const rotRes = userStore.addOrUpdateBot(
      createdUserId,
      makeBaseBot({ id: botId, keyId: 'key_v2_refreshed', brokerAccountId: 'фьюч' }),
    );
    assert.equal(rotRes.success, true);
    assert.equal(rotRes.settingsChanged, false);
    assert.equal(fs.existsSync(statePath), true, 'state.json must NOT be wiped on API key rotation');
    assert.equal(fs.existsSync(plPath), true, 'realized_pl_state.json must NOT be wiped on API key rotation');

    // 2) Manual trading parameter change while FLAT -> settingsChanged MUST be true and state.json reset
    const tuneRes = userStore.addOrUpdateBot(
      createdUserId,
      makeBaseBot({ id: botId, keyId: 'key_v2_refreshed', brokerAccountId: 'фьюч', temaPeriod: 25 }),
    );
    assert.equal(tuneRes.success, true);
    assert.equal(tuneRes.settingsChanged, true);
    assert.equal(fs.existsSync(statePath), false, 'state.json must reset on manual trading parameter change while FLAT');
  } finally {
    // Clean up temporary bot workdir and synthetic test user from store
    fs.rmSync(workdir, { recursive: true, force: true });
    if (createdUserId) {
      const cleaned = userStore.getUsers().filter((u) => u.id !== createdUserId);
      userStore.saveUsers(cleaned);
    } else {
      userStore.saveUsers(usersBefore);
    }
  }
});
