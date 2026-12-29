/**
 * Тесты исправлений безопасности поверх фаз 0–2 (29.12.2026).
 * Запуск: npx tsx --test tests/test_security_followup.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-sec2-'));
process.chdir(tmpRoot);
delete process.env.APP_SECRET_KEY;
delete process.env.APP_SECRET_KEY_PREVIOUS;
const prevNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'test';

const cryptoSvc = await import('../src/server/cryptoService');
const { userStore } = await import('../src/server/userStore');

test('APP_SECRET_KEY, заданный позже: state/.master.key не удаляется, старые ключи расшифровываются и авто-перешифровываются', () => {
  cryptoSvc._resetCryptoCacheForTesting();

  // 1. Установка работает без APP_SECRET_KEY — ключ в файле state/.master.key
  const encGlobal = cryptoSvc.encryptSensitive('bcs_refresh_token_from_file_key');
  const encBrokerKey = cryptoSvc.encryptSensitive('tinkoff_token_from_file_key');
  const encBotToken = cryptoSvc.encryptSensitive('finam_bot_token_from_file_key');
  const keyFile = path.join(process.cwd(), 'state', '.master.key');
  assert.ok(fs.existsSync(keyFile), 'файл ключа создан');
  assert.ok(encGlobal && encBrokerKey && encBotToken);

  // Сохраняем пользователя со старыми ключами, зашифрованными файловым ключом
  const u = userStore.createUser({ email: 'migrate-keys@example.com', name: 'Migrator', password: 'Str0ng-Passw0rd!' });
  const users = userStore.getUsers();
  const target = users.find((x) => x.id === u.id)!;
  target.globalRefreshToken = encGlobal;
  target.brokerTokens = { bcs: encGlobal, tinkoff: encBrokerKey };
  target.brokerKeys = [
    { id: 'k-1', broker: 'tinkoff', name: 'T-Bank', token: encBrokerKey, createdAt: new Date().toISOString() },
  ];
  target.bots = [{ id: 'bot-mig-1', ticker: 'SBER', token: encBotToken }];
  userStore.saveUsers(users);

  // 2. Владелец задаёт APP_SECRET_KEY (как требует production)
  process.env.APP_SECRET_KEY = 'new-production-secret-key-0123456789-abcdef';
  cryptoSvc._resetCryptoCacheForTesting();
  try {
    assert.equal(cryptoSvc.decryptSensitive(encGlobal), 'bcs_refresh_token_from_file_key');
    assert.ok(fs.existsSync(keyFile), 'файл ключа НЕ должен удаляться — иначе старые ключи потеряны навсегда');
    assert.equal(cryptoSvc.needsReencryption(encGlobal), true);

    // Новые данные шифруются ключом из APP_SECRET_KEY
    const fresh = cryptoSvc.encryptSensitive('new-token');
    assert.equal(cryptoSvc.needsReencryption(fresh), false);

    // 3. Автоматическое перешифрование всех токенов пользователя под APP_SECRET_KEY
    const res = userStore.reencryptAllBrokerSecrets();
    assert.equal(res.usersUpdated, 1);
    assert.equal(res.tokensReencrypted, 5);

    // После удаления .master.key все перешифрованные ключи брокеров по-прежнему расшифровываются!
    fs.renameSync(keyFile, keyFile + '.bak');
    cryptoSvc._resetCryptoCacheForTesting();

    const migrated = userStore.findByEmail('migrate-keys@example.com')!;
    assert.equal(cryptoSvc.decryptSensitive(migrated.globalRefreshToken), 'bcs_refresh_token_from_file_key');
    assert.equal(cryptoSvc.decryptSensitive(migrated.brokerTokens?.tinkoff), 'tinkoff_token_from_file_key');
    assert.equal(cryptoSvc.decryptSensitive(migrated.brokerKeys?.[0]?.token), 'tinkoff_token_from_file_key');
    assert.equal(cryptoSvc.decryptSensitive(migrated.bots?.[0]?.token), 'finam_bot_token_from_file_key');
    assert.equal(cryptoSvc.decryptSensitive(fresh), 'new-token');

    fs.renameSync(keyFile + '.bak', keyFile);
  } finally {
    delete process.env.APP_SECRET_KEY;
    cryptoSvc._resetCryptoCacheForTesting();
  }
});

test('журнал аудита: ротация по размеру, лимит архивов, HMAC-цепочка проверяется и ловит подмену/обрезку', async () => {
  process.env.APP_SECRET_KEY = 'audit-test-secret-key-0123456789-abcdefgh';
  cryptoSvc._resetCryptoCacheForTesting();
  process.env.AUDIT_LOG_MAX_BYTES = '2048';
  process.env.AUDIT_LOG_MAX_ARCHIVES = '2';

  const { auditLogService } = await import('../src/server/auditLogService');
  for (let i = 0; i < 90; i++) {
    auditLogService.record({
      action: 'auth.login.failed',
      actorEmail: `u${i}@example.com`,
      ip: '198.51.100.1',
      outcome: 'failure',
      metadata: { i },
    });
  }

  const stateDir = path.join(process.cwd(), 'state');
  const files = fs.readdirSync(stateDir).filter((f) => f.startsWith('audit_log'));
  const archives = files.filter((f) => f !== 'audit_log.jsonl');
  assert.ok(archives.length >= 1, `должен появиться архив, файлы: ${files.join(', ')}`);
  assert.ok(archives.length <= 2, `лимит AUDIT_LOG_MAX_ARCHIVES=2 должен удалять лишние архивы (сейчас ${archives.length})`);

  const fp = path.join(stateDir, 'audit_log.jsonl');
  const current = fs.statSync(fp).size;
  assert.ok(current < 2048 * 2, `текущий файл ограничен по размеру (${current})`);

  // Цепочка валидна и начинается с подписанной записи audit.log_rotated
  const originalContent = fs.readFileSync(fp, 'utf-8');
  const originalLines = originalContent.trim().split('\n');
  assert.equal(JSON.parse(originalLines[0]).action, 'audit.log_rotated');
  const v = auditLogService.verifyChain();
  assert.equal(v.valid, true, JSON.stringify(v));

  // Подмена записи в текущем файле обнаруживается
  const tamperedLines = [...originalLines];
  const tampered = JSON.parse(tamperedLines[tamperedLines.length - 1]);
  tampered.actorEmail = 'attacker@example.com';
  tamperedLines[tamperedLines.length - 1] = JSON.stringify(tampered);
  fs.writeFileSync(fp, tamperedLines.join('\n') + '\n');
  const vTampered = auditLogService.verifyChain();
  assert.equal(vTampered.valid, false);
  assert.match(vTampered.reason || '', /HMAC/i);

  // Удаление начала файла (включая запись audit.log_rotated) на НЕиспорченных строках обнаруживается
  fs.writeFileSync(fp, originalLines.slice(1).join('\n') + '\n');
  const vTruncated = auditLogService.verifyChain();
  assert.equal(vTruncated.valid, false);
  assert.match(vTruncated.reason || '', /prevHash/i);

  // Восстанавливаем валидный файл и проверяем миграцию ключа (APP_SECRET_KEY_PREVIOUS)
  fs.writeFileSync(fp, originalContent);
  process.env.APP_SECRET_KEY_PREVIOUS = process.env.APP_SECRET_KEY;
  process.env.APP_SECRET_KEY = 'audit-rotated-secret-key-9876543210-zyxwv';
  cryptoSvc._resetCryptoCacheForTesting();
  auditLogService.record({ action: 'admin.key_rotated', outcome: 'success' });
  const vMigrated = auditLogService.verifyChain();
  assert.equal(vMigrated.valid, true, JSON.stringify(vMigrated));

  delete process.env.AUDIT_LOG_MAX_BYTES;
  delete process.env.AUDIT_LOG_MAX_ARCHIVES;
  delete process.env.APP_SECRET_KEY;
  delete process.env.APP_SECRET_KEY_PREVIOUS;
  cryptoSvc._resetCryptoCacheForTesting();
});

test.after(() => {
  process.env.NODE_ENV = prevNodeEnv;
});
