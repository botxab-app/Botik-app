/**
 * Регрессионные тесты исправлений безопасности (28.12.2026).
 * Поднимают настоящий Express с apiRouter и проверяют каждую закрытую дыру HTTP-запросами.
 *
 * Запуск: npx tsx --test tests/test_security_hardening.test.ts
 * Тест создаёт state/, bot_data/, logs/ во временном каталоге (process.chdir) — рабочие данные не трогает.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-sec-'));
process.chdir(tmpRoot);
process.env.INTERNAL_API_SECRET = 'test-internal-secret-0123456789abcdef0123456789';
delete process.env.ALLOW_SHARED_TOKEN_FALLBACK;
delete process.env.ALLOW_DEFAULT_PASSWORDS;

// Импорт ПОСЛЕ chdir: хранилища вычисляют пути от process.cwd()
const expressMod: any = await import('express');
const express = expressMod.default || expressMod;
const { apiRouter, getClientIp } = await import('../src/server/apiRouter');
const { userStore } = await import('../src/server/userStore');
const { signSessionToken } = await import('../src/server/cryptoService');
const { botProcessManager } = await import('../src/server/botProcessManager');
const { emailService } = await import('../src/server/emailService');

const app = express();
app.use('/api', apiRouter);
const server = http.createServer(app);
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const port = (server.address() as any).port;
const base = `http://127.0.0.1:${port}/api`;

// Почта не уходит наружу: перехватываем отправку
const sentMails: any[] = [];
(emailService as any).sendMail = async (opts: any) => {
  sentMails.push(opts);
  return { success: true, simulated: false };
};

async function call(method: string, p: string, body?: any, headers: Record<string, string> = {}) {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

function sessionFor(u: any): Record<string, string> {
  return { Authorization: `Bearer ${signSessionToken(u.id, u.email, u.role, u.tokenVersion || 0)}` };
}

function makeUser(email: string) {
  const existing = userStore.findByEmail(email);
  if (existing) return existing;
  return userStore.createUser({ email, name: email.split('@')[0], password: 'Str0ng-Passw0rd!' });
}

test.after(() => {
  server.close();
});

test('внутреннее состояние роботов: без X-Internal-Secret — 403 (GET и POST)', async () => {
  const g = await call('GET', '/internal/bots/bot-1/state');
  assert.equal(g.status, 403);
  const p = await call('POST', '/internal/bots/bot-1/state', { position_open: true, current_quantity: 999 });
  assert.equal(p.status, 403);
  const ok = await call('GET', '/internal/bots/bot-1/state', undefined, { 'X-Internal-Secret': process.env.INTERNAL_API_SECRET! });
  assert.notEqual(ok.status, 403);
});

test('события роботов: подделка X-Forwarded-For: 127.0.0.1 больше не даёт доступ', async () => {
  const r = await call(
    'POST',
    '/internal/bot-event',
    { botId: 'b', category: 'trade', title: 'Фишинг', message: 'x' },
    { 'X-Forwarded-For': '127.0.0.1' }
  );
  assert.equal(r.status, 403);
});

test('getClientIp: прямое соединение из интернета игнорирует X-Forwarded-For, за прокси берётся последний адрес', () => {
  const direct: any = { socket: { remoteAddress: '203.0.113.7' }, headers: { 'x-forwarded-for': '1.1.1.1' } };
  assert.equal(getClientIp(direct), '203.0.113.7');
  const viaNginx: any = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '6.6.6.6, 198.51.100.9' } };
  assert.equal(getClientIp(viaNginx), '198.51.100.9');
});

test('вход: подставной X-Forwarded-For не обходит лимит попыток (за Nginx)', async () => {
  makeUser('victim-login@example.com');
  let limited = false;
  for (let i = 0; i < 12; i++) {
    const r = await call(
      'POST',
      '/auth/login',
      { email: 'victim-login@example.com', password: `wrong-${i}` },
      { 'X-Forwarded-For': `10.${i}.${i}.${i}, 198.51.100.50` }
    );
    if (r.status === 429) {
      limited = true;
      break;
    }
  }
  assert.ok(limited, 'после серии неудачных попыток должен быть 429');
});

test('вход: одинаковый ответ для несуществующего email и неверного пароля', async () => {
  const a = await call('POST', '/auth/login', { email: 'nobody-here@example.com', password: 'x' }, { 'X-Forwarded-For': '198.51.100.61' });
  const u = makeUser('enum-check@example.com');
  const b = await call('POST', '/auth/login', { email: u.email, password: 'wrong' }, { 'X-Forwarded-For': '198.51.100.62' });
  assert.equal(a.status, 401);
  assert.equal(b.status, 401);
  assert.equal(a.json?.error, b.json?.error);
});

test('вход со встроенным паролем admin1234 запрещён', async () => {
  const r = await call('POST', '/auth/login', { email: 'admin@botik.online', password: 'admin1234' }, { 'X-Forwarded-For': '198.51.100.70' });
  assert.equal(r.status, 403);
  assert.equal(Boolean(r.json?.user), false);
});

test('демо-вход выключен в production без ENABLE_DEMO_LOGIN', async () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  delete process.env.ENABLE_DEMO_LOGIN;
  try {
    const r = await call('POST', '/auth/demo', {});
    assert.equal(r.status, 403);
  } finally {
    process.env.NODE_ENV = prev;
  }
});

test('служебные маршруты почты и Telegram — только администратор', async () => {
  for (const [m, p] of [
    ['POST', '/email/test-send'],
    ['GET', '/email/config'],
    ['POST', '/notifications/telegram/start-polling'],
    ['POST', '/notifications/telegram/delete-webhook'],
    ['GET', '/notifications/telegram/status'],
  ] as const) {
    const r = await call(m, p, m === 'POST' ? { to: 'x@example.com' } : undefined);
    assert.equal(r.status, 403, `${m} ${p}`);
  }
});

test('письмо с кодом: лимит на адрес и экранирование HTML в имени', async () => {
  sentMails.length = 0;
  const evil = '<a href="https://evil.example/login">Ваш счёт заблокирован</a>';
  let lastStatus = 0;
  for (let i = 0; i < 4; i++) {
    const r = await call(
      'POST',
      '/auth/send-verification-email',
      { email: 'target@example.com', name: evil },
      { 'X-Forwarded-For': `198.51.100.${80 + i}` }
    );
    lastStatus = r.status;
  }
  assert.equal(lastStatus, 429, 'четвёртое письмо на один адрес за 15 минут — 429');
  assert.ok(sentMails.length >= 1);
  const html = String(sentMails[0].html || '');
  assert.ok(!html.includes('<a href="https://evil.example'), 'HTML из имени не должен попасть в письмо как разметка');
  assert.ok(html.includes('&lt;a href=&quot;https://evil.example'));
});

test('forgot-password не раскрывает, зарегистрирован ли email', async () => {
  const r = await call('POST', '/auth/forgot-password', { email: 'not-registered@example.com' }, { 'X-Forwarded-For': '198.51.100.90' });
  assert.equal(r.status, 200);
  assert.equal(r.json?.success, true);
});

test('идентификатор робота: «..», путь и чужой id отклоняются', async () => {
  const owner = makeUser('bot-owner@example.com');
  const attacker = makeUser('bot-attacker@example.com');
  const own = await call('POST', '/user/bots', { bot: { id: 'bot-owner-1', name: 'R', ticker: 'SBER' } }, sessionFor(owner));
  assert.equal(own.status, 200, JSON.stringify(own.json));

  for (const badId of ['..', 'x/../bot-owner-1', '../../state']) {
    const r = await call('POST', '/user/bots', { bot: { id: badId, name: 'X', ticker: 'SBER' } }, sessionFor(attacker));
    assert.equal(r.status, 400, `id ${badId}`);
  }
  const steal = await call('POST', '/user/bots', { bot: { id: 'bot-owner-1', name: 'X', ticker: 'SBER' } }, sessionFor(attacker));
  assert.equal(steal.status, 400, 'чужой id занять нельзя');

  const viaData = await call('POST', '/user/data', { bots: [{ id: '..', name: 'X', ticker: 'SBER' }] }, sessionFor(attacker));
  assert.equal(viaData.status, 400);

  const logs = await call('GET', '/bots/bot-owner-1/logs', undefined, sessionFor(attacker));
  assert.equal(logs.status, 403);
});

test('пути файлов робота не выходят за пределы bot_data/ и logs/', () => {
  const baseDir = path.resolve(process.cwd(), 'bot_data');
  for (const id of ['x/../victim', 'x/../../trading_bot', 'a/b']) {
    const lp = path.resolve(botProcessManager.getBotLogPath(id));
    const sp = path.resolve(botProcessManager.getBotStatePath(id));
    assert.ok(lp.startsWith(baseDir + path.sep) || lp.startsWith(path.resolve(process.cwd(), 'logs') + path.sep), lp);
    assert.ok(sp.startsWith(baseDir + path.sep) || sp.startsWith(path.resolve(process.cwd(), 'state') + path.sep), sp);
  }
  assert.throws(() => botProcessManager.getBotWorkdir('..'));
});

test('токен брокера: робот пользователя без своего ключа не получает общий/чужой токен', () => {
  const u = makeUser('no-key-user@example.com');
  process.env.BCS_TOKEN = 'server-wide-token-of-the-owner-0123456789';
  try {
    const t = (botProcessManager as any).getAvailableToken('bot-nokey', 'bcs', u.id);
    assert.equal(t, '');
  } finally {
    delete process.env.BCS_TOKEN;
  }
});

test('/config/read обычному пользователю отдаёт только его данные', async () => {
  const other = makeUser('cfg-other@example.com');
  fs.writeFileSync(
    path.join(process.cwd(), 'long_bot_config.json'),
    JSON.stringify({ userEmail: other.email, refresh_token: 'x', bots: [{ id: 'foreign', ticker: 'GAZP' }] })
  );
  const me = makeUser('cfg-me@example.com');
  const r = await call('GET', '/config/read', undefined, sessionFor(me));
  assert.equal(r.status, 200);
  assert.equal(r.json?.data?.userEmail, me.email);
  assert.ok(!JSON.stringify(r.json).includes('foreign'));
  assert.ok(!JSON.stringify(r.json).includes(other.email));
});

test('Phase 0: Telegram webhook fail-closed без секрета и при неверном секрете', async () => {
  const prevSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const prevAllow = process.env.ALLOW_UNVERIFIED_TELEGRAM_WEBHOOK;
  delete process.env.TELEGRAM_WEBHOOK_SECRET;
  delete process.env.ALLOW_UNVERIFIED_TELEGRAM_WEBHOOK;
  try {
    const noSecret = await call('POST', '/notifications/telegram/webhook', { message: { text: '/start', chat: { id: 1 } } });
    assert.equal(noSecret.status, 403, 'без TELEGRAM_WEBHOOK_SECRET вебхук должен отклоняться (fail-closed)');

    process.env.TELEGRAM_WEBHOOK_SECRET = 'super-secret-tg-token-2026';
    const bad = await call(
      'POST',
      '/notifications/telegram/webhook',
      { message: { text: '/start', chat: { id: 1 } } },
      { 'X-Telegram-Bot-Api-Secret-Token': 'wrong-token' }
    );
    assert.equal(bad.status, 403);

    const good = await call(
      'POST',
      '/notifications/telegram/webhook',
      { message: { text: '/help', chat: { id: 1 } } },
      { 'X-Telegram-Bot-Api-Secret-Token': 'super-secret-tg-token-2026' }
    );
    assert.equal(good.status, 200);
  } finally {
    if (prevSecret === undefined) delete process.env.TELEGRAM_WEBHOOK_SECRET;
    else process.env.TELEGRAM_WEBHOOK_SECRET = prevSecret;
    if (prevAllow === undefined) delete process.env.ALLOW_UNVERIFIED_TELEGRAM_WEBHOOK;
    else process.env.ALLOW_UNVERIFIED_TELEGRAM_WEBHOOK = prevAllow;
  }
});

test('Phase 0: /notifications/telegram/mock-bind закрыт для обычных пользователей и в production', async () => {
  const prevEnv = process.env.NODE_ENV;
  const prevAllow = process.env.ALLOW_TELEGRAM_MOCK_BIND;
  delete process.env.ALLOW_TELEGRAM_MOCK_BIND;
  try {
    const u = makeUser('mock-bind-user@example.com');
    const rUser = await call('POST', '/notifications/telegram/mock-bind', { username: 'hacker' }, sessionFor(u));
    assert.equal(rUser.status, 403);

    process.env.NODE_ENV = 'production';
    const admin = userStore.findByEmail('admin@botik.online');
    assert.ok(admin);
    const rAdminProd = await call('POST', '/notifications/telegram/mock-bind', { username: 'admin' }, sessionFor(admin));
    assert.equal(rAdminProd.status, 403);
  } finally {
    process.env.NODE_ENV = prevEnv;
    if (prevAllow === undefined) delete process.env.ALLOW_TELEGRAM_MOCK_BIND;
    else process.env.ALLOW_TELEGRAM_MOCK_BIND = prevAllow;
  }
});

test('Phase 0: Robokassa isTest=false по умолчанию и simulateTestConfirm закрыт для обычных пользователей/production', async () => {
  const { robokassaService } = await import('../src/server/robokassaService');
  const prevTest = process.env.ROBOKASSA_IS_TEST;
  const prevLogin = process.env.ROBOKASSA_LOGIN;
  const prevP1 = process.env.ROBOKASSA_TEST_PASSWORD_1;
  const prevP2 = process.env.ROBOKASSA_TEST_PASSWORD_2;
  const prevEnv = process.env.NODE_ENV;
  try {
    delete process.env.ROBOKASSA_IS_TEST;
    assert.equal(robokassaService.getRuntimeConfig().isTest, false, 'ROBOKASSA_IS_TEST по умолчанию должен быть выключен');

    process.env.ROBOKASSA_IS_TEST = '1';
    process.env.ROBOKASSA_LOGIN = 'demo_shop';
    process.env.ROBOKASSA_TEST_PASSWORD_1 = 'test_pass_1';
    process.env.ROBOKASSA_TEST_PASSWORD_2 = 'test_pass_2';

    const buyer = makeUser('rk-attacker@example.com');
    const created = await robokassaService.createTopUpOrder({ userId: buyer.id, amountRub: 1000 });
    assert.equal(created.success, true);
    assert.ok(created.order?.invId);

    const selfConfirm = await call(
      'POST',
      '/bonus/verify-order',
      { invId: created.order!.invId, simulateTestConfirm: true },
      sessionFor(buyer)
    );
    assert.equal(selfConfirm.status, 403, 'обычный пользователь не может самоподтвердить тестовый заказ');

    process.env.NODE_ENV = 'production';
    const admin = userStore.findByEmail('admin@botik.online');
    assert.ok(admin);
    const adminProdConfirm = await call(
      'POST',
      '/bonus/verify-order',
      { invId: created.order!.invId, simulateTestConfirm: true },
      sessionFor(admin)
    );
    assert.equal(adminProdConfirm.status, 403, 'в production даже админ не может использовать simulateTestConfirm');
  } finally {
    if (prevTest === undefined) delete process.env.ROBOKASSA_IS_TEST;
    else process.env.ROBOKASSA_IS_TEST = prevTest;
    if (prevLogin === undefined) delete process.env.ROBOKASSA_LOGIN;
    else process.env.ROBOKASSA_LOGIN = prevLogin;
    if (prevP1 === undefined) delete process.env.ROBOKASSA_TEST_PASSWORD_1;
    else process.env.ROBOKASSA_TEST_PASSWORD_1 = prevP1;
    if (prevP2 === undefined) delete process.env.ROBOKASSA_TEST_PASSWORD_2;
    else process.env.ROBOKASSA_TEST_PASSWORD_2 = prevP2;
    process.env.NODE_ENV = prevEnv;
  }
});

test('Phase 0: TLS по умолчанию включён в PostgreSQL и SMTP, а sendBroadcastEmail экранирует HTML и блокирует javascript: URL', async () => {
  const { buildPostgresSslConfig } = await import('../src/server/db');
  const prevDbSsl = process.env.DATABASE_SSL;
  const prevDbReject = process.env.DATABASE_SSL_REJECT_UNAUTHORIZED;
  const prevSmtpIgnore = process.env.SMTP_IGNORE_TLS;
  try {
    process.env.DATABASE_SSL = 'true';
    delete process.env.DATABASE_SSL_REJECT_UNAUTHORIZED;
    const sslCfg = buildPostgresSslConfig();
    assert.equal(sslCfg?.rejectUnauthorized, true);

    delete process.env.SMTP_IGNORE_TLS;
    assert.equal(emailService.getConfig().ignoreTls, false);

    sentMails.length = 0;
    await emailService.sendBroadcastEmail({
      to: 'reader@example.com',
      userName: '<b>Evil</b>',
      subject: '<script>alert(1)</script>\r\nBcc: evil@example.com',
      messageText: 'Строка 1\nСтрока 2 <img src=x>',
      actionUrl: 'javascript:alert(1)',
      actionText: '<b>Click</b>',
    });
    assert.equal(sentMails.length, 1);
    const html = String(sentMails[0].html || '');
    assert.ok(!html.includes('javascript:alert(1)'), 'javascript: URL должен отбрасываться');
    assert.ok(!html.includes('<script>alert(1)</script>'), 'subject должен экранироваться в HTML');
    assert.ok(html.includes('Строка 1<br>Строка 2 &lt;img src=x&gt;'), 'переносы должны рендериться как <br>, а HTML экранироваться');
    assert.ok(!String(sentMails[0].subject || '').includes('\n'), 'переносы строк в заголовке Subject должны удаляться');
  } finally {
    if (prevDbSsl === undefined) delete process.env.DATABASE_SSL;
    else process.env.DATABASE_SSL = prevDbSsl;
    if (prevDbReject === undefined) delete process.env.DATABASE_SSL_REJECT_UNAUTHORIZED;
    else process.env.DATABASE_SSL_REJECT_UNAUTHORIZED = prevDbReject;
    if (prevSmtpIgnore === undefined) delete process.env.SMTP_IGNORE_TLS;
    else process.env.SMTP_IGNORE_TLS = prevSmtpIgnore;
  }
});

test('Phase 0: регистрация admin@evil.example не даёт роль admin (только точный ADMIN_EMAILS)', () => {
  const prevAdmins = process.env.ADMIN_EMAILS;
  delete process.env.ADMIN_EMAILS;
  try {
    const fakeAdmin = userStore.createUser({
      email: 'admin@evil.example',
      name: 'Fake Admin',
      password: 'Str0ng-Passw0rd!',
    });
    assert.equal(fakeAdmin.role, 'trader');

    process.env.ADMIN_EMAILS = 'real-boss@example.com';
    const realAdmin = userStore.createUser({
      email: 'real-boss@example.com',
      name: 'Real Boss',
      password: 'Str0ng-Passw0rd!',
    });
    assert.equal(realAdmin.role, 'admin');
  } finally {
    if (prevAdmins === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = prevAdmins;
  }
});

test('Phase 0: cryptoService fail-closed для повреждённых enc:v1 payload и экранирование HTML в Telegram', async () => {
  const { decryptSensitive } = await import('../src/server/cryptoService');
  assert.equal(decryptSensitive('enc:v1:malformed'), null);

  const { telegramService } = await import('../src/server/notifications/telegramService');
  const sentTg: string[] = [];
  const origSend = (telegramService as any).sendMessage;
  (telegramService as any).sendMessage = async (_chatId: string, text: string) => {
    sentTg.push(text);
    return true;
  };
  try {
    const u = makeUser('tg-esc@example.com');
    const tok = telegramService.generateBindToken(u.id);
    await telegramService.handleWebhookUpdate({
      message: {
        chat: { id: 77712345 },
        from: { first_name: '<a href="https://evil.example">Admin</a>' },
        text: `/start bind_${tok.token}`,
      },
    });
    assert.equal(sentTg.length, 1);
    assert.ok(!sentTg[0].includes('<a href="https://evil.example">'), 'HTML в имени Telegram-пользователя должен экранироваться');
    assert.ok(sentTg[0].includes('&lt;a href="https://evil.example"&gt;'));
  } finally {
    (telegramService as any).sendMessage = origSend;
  }
});

test('Phase 1: защита от double-spend (TOCTOU) в бонусном кошельке и идемпотентность наград', async () => {
  const { bonusService } = await import('../src/server/bonusService');
  const u = makeUser('race-wallet@example.com');
  userStore.updateUserBonusBalance(u.id, 100);

  // 10 параллельных списаний по 60 при балансе 100 — пройти должно ровно 1
  const spendResults = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      bonusService.spendBonusPoints(u.id, 60, 'test_race', `Race spend #${i}`)
    )
  );
  const succeeded = spendResults.filter((r) => r.success);
  assert.equal(succeeded.length, 1, 'только 1 из 10 параллельных списаний должно пройти');
  assert.equal(userStore.findById(u.id)?.bonusBalance, 40, 'баланс после гонки должен быть ровно 40');

  // 10 параллельных начислений одной активности VERIFY_EMAIL — пройти должно ровно 1
  const awardResults = await Promise.all(
    Array.from({ length: 10 }, () => bonusService.awardActivity(u.id, 'VERIFY_EMAIL'))
  );
  const awarded = awardResults.filter((r) => r.awarded);
  assert.equal(awarded.length, 1, 'онбординг-награда должна начисляться ровно один раз даже при параллельных вызовах');
  assert.equal(userStore.findById(u.id)?.bonusBalance, 40 + awarded[0].points);
});

test('Phase 1: защита от двойной покупки шаблона в Маркетплейсе при параллельных запросах', async () => {
  const { marketplaceService } = await import('../src/server/marketplaceService');
  const seller = makeUser('mkt-seller@example.com');
  const buyer = makeUser('mkt-buyer@example.com');
  userStore.updateUserBonusBalance(seller.id, 0);
  userStore.updateUserBonusBalance(buyer.id, 250);

  const preset: any = {
    id: `preset-race-${Date.now()}`,
    name: 'Race Guard Preset',
    ticker: 'SBER',
    botType: 'antigeil',
    broker: 'bcs',
    isCustom: true,
    steps: [],
  };
  const pub = await marketplaceService.publishPreset(seller.id, preset, 100, {
    pnlPct: 12.5,
    tradesCount: 5,
    cyclesCompleted: 2,
  });
  assert.equal(pub.success, true, JSON.stringify(pub));
  assert.ok(pub.item?.id);

  const buyResults = await Promise.all(
    Array.from({ length: 8 }, () => marketplaceService.buyPreset(buyer.id, pub.item!.id))
  );
  assert.ok(buyResults.every((r) => r.success), 'все вызовы должны завершаться корректно (1 покупка + 7 alreadyOwned)');
  const freshBuys = buyResults.filter((r) => !r.alreadyOwned);
  assert.equal(freshBuys.length, 1, 'фактическая покупка должна выполниться ровно один раз');
  assert.equal(userStore.findById(buyer.id)?.bonusBalance, 150, 'с покупателя должно списаться ровно 100');
  assert.equal(userStore.findById(seller.id)?.bonusBalance, 100, 'продавцу должно начислиться ровно 100');
});

test('Phase 1: межаккаунтная изоляция уведомлений и статистики (без TELEGRAM_CHAT_ID и admin fallback)', async () => {
  const { notificationDispatcher } = await import('../src/server/notifications/notificationDispatcher');
  const { telegramService } = await import('../src/server/notifications/telegramService');
  const { statisticsService } = await import('../src/server/statisticsService');

  const prevGlobalChat = process.env.TELEGRAM_CHAT_ID;
  const origSend = (telegramService as any).sendMessage;
  const sentChats: string[] = [];
  (telegramService as any).sendMessage = async (chatId: string) => {
    sentChats.push(chatId);
    return true;
  };

  try {
    process.env.TELEGRAM_CHAT_ID = '999888777';
    const userNoTg = makeUser('no-tg-owner@example.com');

    await notificationDispatcher.emitEvent({
      botId: 'bot-no-tg-1',
      userId: userNoTg.id,
      category: 'system',
      severity: 'info',
      title: 'Private trade alert',
      message: 'Should never leak to global TELEGRAM_CHAT_ID',
    });
    assert.equal(sentChats.length, 0, 'уведомление пользователя без привязанного Telegram не должно уходить в TELEGRAM_CHAT_ID');

    const admin = userStore.findByEmail('admin@botik.online');
    const beforeAdminNotifs = admin ? notificationDispatcher.getUserNotifications(admin.id).notifications.length : 0;
    await notificationDispatcher.emitEvent({
      botId: 'unknown-orphan-bot-xyz',
      category: 'system',
      severity: 'warn',
      title: 'Orphan event',
      message: 'Must be dropped',
    });
    const afterAdminNotifs = admin ? notificationDispatcher.getUserNotifications(admin.id).notifications.length : 0;
    assert.equal(afterAdminNotifs, beforeAdminNotifs, 'событие неизвестного бота не должно падать администратору');

    const beforeTrades = ((statisticsService as any).tradesById as Map<string, any>).size;
    statisticsService.recordFromSystemEvent({
      botId: 'unknown-orphan-bot-xyz',
      category: 'take_profit' as any,
      severity: 'success',
      title: 'Тейк-профит',
      message: 'Цена 250 объём 10 шт',
      details: { price: 250, quantity: 10 },
    });
    const afterTrades = ((statisticsService as any).tradesById as Map<string, any>).size;
    assert.equal(afterTrades, beforeTrades, 'сделка неизвестного бота не должна записываться чужому пользователю');
  } finally {
    (telegramService as any).sendMessage = origSend;
    if (prevGlobalChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
    else process.env.TELEGRAM_CHAT_ID = prevGlobalChat;
  }
});

test('Phase 1: политика паролей (мин. 10 символов, запрет plaintext hash), отключение /auth/register и лимиты auth-кодов', async () => {
  const { verifyPassword, hashPassword } = await import('../src/server/userStore');
  assert.equal(verifyPassword('PlainPass1234', 'PlainPass1234'), false, 'незахешированный plaintext пароль должен отклоняться');
  assert.equal(verifyPassword('Str0ng-Passw0rd!', hashPassword('Str0ng-Passw0rd!')), true);

  // Прямой /auth/register отключен по умолчанию и в production
  const prevEnv = process.env.NODE_ENV;
  const prevAllow = process.env.ALLOW_DIRECT_REGISTER;
  delete process.env.ALLOW_DIRECT_REGISTER;
  try {
    const rDefault = await call(
      'POST',
      '/auth/register',
      { email: 'direct-reg@example.com', password: 'LongEnoughPassword123' },
      { 'X-Forwarded-For': '198.51.100.111' }
    );
    assert.equal(rDefault.status, 403);

    process.env.NODE_ENV = 'production';
    process.env.ALLOW_DIRECT_REGISTER = 'true';
    const rProd = await call(
      'POST',
      '/auth/register',
      { email: 'direct-reg-prod@example.com', password: 'LongEnoughPassword123' },
      { 'X-Forwarded-For': '198.51.100.112' }
    );
    assert.equal(rProd.status, 403);
  } finally {
    process.env.NODE_ENV = prevEnv;
    if (prevAllow === undefined) delete process.env.ALLOW_DIRECT_REGISTER;
    else process.env.ALLOW_DIRECT_REGISTER = prevAllow;
  }

  // Короткий пароль (< 10) отклоняется на /auth/register-request
  const rShort = await call(
    'POST',
    '/auth/register-request',
    { email: 'short-pwd@example.com', password: '123456789' },
    { 'X-Forwarded-For': '198.51.100.113' }
  );
  assert.equal(rShort.status, 400);

  // Rate limit на /auth/verify-code по email даже с разных IP
  let verifyLimited = false;
  for (let i = 0; i < 12; i++) {
    const r = await call(
      'POST',
      '/auth/verify-code',
      { email: 'brute-code@example.com', code: '000000' },
      { 'X-Forwarded-For': `198.51.101.${i + 1}` }
    );
    if (r.status === 429) {
      verifyLimited = true;
      break;
    }
  }
  assert.ok(verifyLimited, '/auth/verify-code должен возвращать 429 при переборе по email');

  // Rate limit на /auth/reset-password по email
  let resetLimited = false;
  for (let i = 0; i < 8; i++) {
    const r = await call(
      'POST',
      '/auth/reset-password',
      { email: 'brute-reset@example.com', code: '000000', newPassword: 'ValidNewPassword123' },
      { 'X-Forwarded-For': `198.51.102.${i + 1}` }
    );
    if (r.status === 429) {
      resetLimited = true;
      break;
    }
  }
  assert.ok(resetLimited, '/auth/reset-password должен возвращать 429 при переборе по email');

  // Rate limit на /auth/resend-code по email
  let resendLimited = false;
  for (let i = 0; i < 5; i++) {
    const r = await call(
      'POST',
      '/auth/resend-code',
      { email: 'spam-resend@example.com' },
      { 'X-Forwarded-For': `198.51.103.${i + 1}` }
    );
    if (r.status === 429) {
      resendLimited = true;
      break;
    }
  }
  assert.ok(resendLimited, '/auth/resend-code должен возвращать 429 при спаме по email');
});

test('Phase 1: усиленный CSRF (same-site, cookie fail-closed, Robokassa exemption) и HSTS', async () => {
  const u = makeUser('csrf-user@example.com');
  const tok = signSessionToken(u.id, u.email, u.role, u.tokenVersion || 0);

  // Sec-Fetch-Site: same-site (соседний поддомен) должен блокироваться
  const sameSite = await call(
    'POST',
    '/user/bots',
    { bot: { id: 'csrf-bot-1', name: 'X', ticker: 'SBER' } },
    { ...sessionFor(u), 'Sec-Fetch-Site': 'same-site' }
  );
  assert.equal(sameSite.status, 403);

  // Cookie-сессия без Origin / Referer / Sec-Fetch-Site должна блокироваться (fail-closed)
  const cookieNoOrigin = await call(
    'POST',
    '/user/bots',
    { bot: { id: 'csrf-bot-2', name: 'X', ticker: 'SBER' } },
    { Cookie: `botik_session=${encodeURIComponent(tok)}` }
  );
  assert.equal(cookieNoOrigin.status, 403);

  // Cookie-сессия с корректным same-origin Origin проходит CSRF
  const cookieSameOrigin = await call(
    'POST',
    '/user/bots',
    { bot: { id: 'csrf-bot-3', name: 'X', ticker: 'SBER' } },
    { Cookie: `botik_session=${encodeURIComponent(tok)}`, Origin: `http://127.0.0.1:${port}` }
  );
  assert.equal(cookieSameOrigin.status, 200);

  // Robokassa cross-site POST callback не должен блокироваться CSRF-middleware
  const rkPost = await call(
    'POST',
    '/robokassa/result',
    { OutSum: '100', InvId: '999999', SignatureValue: 'bad' },
    { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://auth.robokassa.ru' }
  );
  assert.notEqual(rkPost.status, 403, 'Robokassa callback не должен отбиваться CSRF-фильтром');

  // HSTS заголовок выставляется при X-Forwarded-Proto: https
  const res = await fetch(`${base}/system`, { headers: { 'X-Forwarded-Proto': 'https' } });
  const hsts = res.headers.get('strict-transport-security') || '';
  assert.ok(hsts.includes('max-age=31536000'), `ожидался HSTS заголовок, получено: ${hsts}`);
});

test('Phase 1: лимиты payload (512kb) и защита от амплификации на /moex/quotes, /bcs/ping, /banners/:id/click', async () => {
  // 1. >512kb JSON body на /auth/login отклоняется с 413
  const bigBody = JSON.stringify({ email: 'a@b.ru', password: 'x'.repeat(600 * 1024) });
  const resBig = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.104.1' },
    body: bigBody,
  });
  assert.equal(resBig.status, 413, 'тело >512kb на обычном маршруте должно отклоняться с 413');

  // 2. /moex/quotes отклоняет >30 тикеров
  const tooManyTickers = Array.from({ length: 35 }, (_, i) => `TKR${i}`).join(',');
  const rQuotes = await call('GET', `/moex/quotes?tickers=${tooManyTickers}`, undefined, { 'X-Forwarded-For': '198.51.104.2' });
  assert.equal(rQuotes.status, 400);

  // 3. /banners/:id/click rate limit (>30/min)
  let clickLimited = false;
  for (let i = 0; i < 33; i++) {
    const r = await call('POST', '/banners/promo-test/click', {}, { 'X-Forwarded-For': '198.51.104.3' });
    if (r.status === 429) {
      clickLimited = true;
      break;
    }
  }
  assert.ok(clickLimited, '/banners/:id/click должен ограничивать частоту запросов (429)');
});

test('Phase 2: отказ от sessionToken в query string, /auth/logout-all и 7-дневный TTL cookie', async () => {
  const u = makeUser('p2-session@example.com');
  const tok = signSessionToken(u.id, u.email, u.role, u.tokenVersion || 0);
  assert.ok(tok.startsWith('v2.'), 'новые сессионные токены должны иметь формат v2.');

  // 1. sessionToken в query string должен игнорироваться -> 401
  const qRes = await call('GET', `/auth/me?sessionToken=${encodeURIComponent(tok)}`);
  assert.equal(qRes.status, 401, 'передача sessionToken в query string должна отклоняться');

  // 2. Тот же токен в Authorization Bearer работает -> 200
  const okMe = await call('GET', '/auth/me', undefined, { Authorization: `Bearer ${tok}` });
  assert.equal(okMe.status, 200);

  // 3. POST /auth/logout-all отзывает все активные сессии немедленно
  const logoutAll = await call('POST', '/auth/logout-all', {}, { Authorization: `Bearer ${tok}` });
  assert.equal(logoutAll.status, 200);
  assert.equal(logoutAll.json?.success, true);

  const afterRevoke = await call('GET', '/auth/me', undefined, { Authorization: `Bearer ${tok}` });
  assert.equal(afterRevoke.status, 401, 'после /auth/logout-all старый токен должен стать недействительным');

  // 4. Set-Cookie при входе использует 7 дней (604800 секунд) по умолчанию
  const loginRes = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.105.1' },
    body: JSON.stringify({ email: u.email, password: 'Str0ng-Passw0rd!' }),
  });
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.get('set-cookie') || '';
  assert.ok(setCookie.includes('Max-Age=604800'), `ожидался Max-Age=604800 (7 дней), получено: ${setCookie}`);
  assert.ok(setCookie.includes('HttpOnly'), 'cookie сессии должна быть HttpOnly');
  assert.ok(setCookie.includes('SameSite=Lax'), 'cookie сессии должна иметь SameSite=Lax');
});

test('Phase 2: tamper-evident HMAC аудит-лог, редактирование секретов и доступ только для админа', async () => {
  const { auditLogService } = await import('../src/server/auditLogService');
  const regularUser = makeUser('p2-audit-user@example.com');
  const admin = userStore.findByEmail('admin@botik.online');
  assert.ok(admin);

  // 1. Запись с чувствительными полями — секреты должны автоматически редактироваться
  const entry = auditLogService.record({
    action: 'test.redaction',
    actorUserId: regularUser.id,
    actorEmail: regularUser.email,
    ip: '198.51.105.10',
    outcome: 'success',
    metadata: {
      password: 'SuperSecretPassword123',
      brokerToken: 'bcs_live_secret_token_999',
      verifyCode: '654321',
      safeField: 'visible-value',
    },
  });
  assert.equal(entry.metadata?.password, '[REDACTED]');
  assert.equal(entry.metadata?.brokerToken, '[REDACTED]');
  assert.equal(entry.metadata?.verifyCode, '[REDACTED]');
  assert.equal(entry.metadata?.safeField, 'visible-value');

  // 2. Обычный пользователь получает 403 на /admin/audit-logs
  const rUser = await call('GET', '/admin/audit-logs?verify=1', undefined, sessionFor(regularUser));
  assert.equal(rUser.status, 403);

  // 3. Администратор получает 200 и валидную HMAC-цепочку
  const rAdmin = await call('GET', '/admin/audit-logs?verify=1&limit=20', undefined, sessionFor(admin));
  assert.equal(rAdmin.status, 200, JSON.stringify(rAdmin.json));
  assert.equal(rAdmin.json?.integrity?.valid, true, JSON.stringify(rAdmin.json?.integrity));
  assert.ok((rAdmin.json?.integrity?.checkedCount || 0) > 0);

  // 4. Подмена 1 байта в state/audit_log.jsonl должна быть немедленно обнаружена verifyChain()
  const auditFile = path.join(process.cwd(), 'state', 'audit_log.jsonl');
  const originalContent = fs.readFileSync(auditFile, 'utf-8');
  try {
    const tampered = originalContent.replace('visible-value', 'tampered-val!');
    assert.notEqual(tampered, originalContent);
    fs.writeFileSync(auditFile, tampered, 'utf-8');
    const check = auditLogService.verifyChain();
    assert.equal(check.valid, false, 'подмена записи в audit_log.jsonl должна ломать проверку HMAC-цепочки');
  } finally {
    fs.writeFileSync(auditFile, originalContent, 'utf-8');
  }
  assert.equal(auditLogService.verifyChain().valid, true);
});

test('Phase 2: конкурентная идемпотентность Robokassa fulfillPaidOrder и defense-in-depth заголовки', async () => {
  const { robokassaService } = await import('../src/server/robokassaService');
  const prevTest = process.env.ROBOKASSA_IS_TEST;
  const prevLogin = process.env.ROBOKASSA_LOGIN;
  const prevP1 = process.env.ROBOKASSA_TEST_PASSWORD_1;
  const prevP2 = process.env.ROBOKASSA_TEST_PASSWORD_2;
  try {
    process.env.ROBOKASSA_IS_TEST = '1';
    process.env.ROBOKASSA_LOGIN = 'demo_shop';
    process.env.ROBOKASSA_TEST_PASSWORD_1 = 'test_pass_1';
    process.env.ROBOKASSA_TEST_PASSWORD_2 = 'test_pass_2';

    const buyer = makeUser('p2-rk-race@example.com');
    userStore.updateUserBonusBalance(buyer.id, 0);

    const created = await robokassaService.createTopUpOrder({ userId: buyer.id, amountRub: 1000 });
    assert.equal(created.success, true);
    assert.ok(created.order);

    // 6 параллельных подтверждений одного и того же заказа -> начисление строго 1 раз
    const results = await Promise.all(
      Array.from({ length: 6 }, () => robokassaService.fulfillPaidOrder(created.order!))
    );
    const firstCredits = results.filter((r) => !r.alreadyPaid);
    assert.equal(firstCredits.length, 1, 'зачисление по заказу Robokassa должно пройти ровно один раз');
    assert.equal(
      userStore.findById(buyer.id)?.bonusBalance,
      created.order!.pointsToCredit,
      'баланс после 6 параллельных подтверждений должен вырасти ровно на pointsToCredit'
    );
  } finally {
    if (prevTest === undefined) delete process.env.ROBOKASSA_IS_TEST;
    else process.env.ROBOKASSA_IS_TEST = prevTest;
    if (prevLogin === undefined) delete process.env.ROBOKASSA_LOGIN;
    else process.env.ROBOKASSA_LOGIN = prevLogin;
    if (prevP1 === undefined) delete process.env.ROBOKASSA_TEST_PASSWORD_1;
    else process.env.ROBOKASSA_TEST_PASSWORD_1 = prevP1;
    if (prevP2 === undefined) delete process.env.ROBOKASSA_TEST_PASSWORD_2;
    else process.env.ROBOKASSA_TEST_PASSWORD_2 = prevP2;
  }

  // Defense-in-depth заголовки на /api/system
  const sysRes = await fetch(`${base}/system`);
  assert.equal(sysRes.headers.get('x-permitted-cross-domain-policies'), 'none');
  assert.equal(sysRes.headers.get('cross-origin-resource-policy'), 'same-origin');
});

test('Phase 2: HKDF-SHA256 разделение доменов ключей и ротация APP_SECRET_KEY_PREVIOUS без простоя', async () => {
  const cryptoSvc = await import('../src/server/cryptoService');
  const prevKey = process.env.APP_SECRET_KEY;
  const prevPrevKey = process.env.APP_SECRET_KEY_PREVIOUS;
  const keyFile = path.join(process.cwd(), 'state', '.master.key');
  const savedKeyFile = fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf-8') : null;

  const keyA = 'A-rotation-master-secret-key-2026-0123456789abcdef';
  const keyB = 'B-rotation-master-secret-key-2026-fedcba9876543210';

  try {
    process.env.APP_SECRET_KEY = keyA;
    delete process.env.APP_SECRET_KEY_PREVIOUS;
    cryptoSvc._resetCryptoCacheForTesting();

    // 1. Все 3 HKDF-ключа должны быть уникальными 32-байтными ключами
    const kEnc = cryptoSvc.getEncryptionKey().toString('hex');
    const kSess = cryptoSvc.getSessionSigningKey().toString('hex');
    const kAudit = cryptoSvc.getAuditLogHmacKey().toString('hex');
    assert.equal(kEnc.length, 64);
    assert.equal(kSess.length, 64);
    assert.equal(kAudit.length, 64);
    assert.notEqual(kEnc, kSess);
    assert.notEqual(kEnc, kAudit);
    assert.notEqual(kSess, kAudit);

    // 2. Шифруем секрет и подписываем сессию на ключе A
    const secretBrokerToken = 'bcs_refresh_token_live_9876543210';
    const encV2 = cryptoSvc.encryptSensitive(secretBrokerToken);
    assert.ok(encV2 && encV2.startsWith('enc:v2:'));
    assert.equal(cryptoSvc.decryptSensitive(encV2), secretBrokerToken);

    const sessA = cryptoSvc.signSessionToken('u-rot', 'rot@example.com', 'trader', 3);
    assert.ok(sessA.startsWith('v2.'));

    // 3. Ротация на ключ B с сохранением A в APP_SECRET_KEY_PREVIOUS
    process.env.APP_SECRET_KEY = keyB;
    process.env.APP_SECRET_KEY_PREVIOUS = keyA;
    cryptoSvc._resetCryptoCacheForTesting();

    assert.equal(cryptoSvc.decryptSensitive(encV2), secretBrokerToken, 'старый enc:v2 должен расшифровываться через APP_SECRET_KEY_PREVIOUS');
    const verifiedA = cryptoSvc.verifySessionToken(sessA);
    assert.equal(verifiedA?.userId, 'u-rot', 'старая сессия должна оставаться валидной во время ротации');

    // 4. Перешифровка на новый ключ B и удаление APP_SECRET_KEY_PREVIOUS
    const reencB = cryptoSvc.reencryptSensitive(encV2);
    assert.ok(reencB && reencB.startsWith('enc:v2:'));
    delete process.env.APP_SECRET_KEY_PREVIOUS;
    cryptoSvc._resetCryptoCacheForTesting();

    assert.equal(cryptoSvc.decryptSensitive(reencB), secretBrokerToken, 'перешифрованный секрет должен работать только с новым ключом B');
    assert.equal(cryptoSvc.decryptSensitive(encV2), null, 'старый секрет без APP_SECRET_KEY_PREVIOUS должен отклоняться fail-closed');
    assert.equal(cryptoSvc.verifySessionToken(sessA), null, 'старая сессия без APP_SECRET_KEY_PREVIOUS должна отклоняться');
  } finally {
    if (prevKey === undefined) delete process.env.APP_SECRET_KEY;
    else process.env.APP_SECRET_KEY = prevKey;
    if (prevPrevKey === undefined) delete process.env.APP_SECRET_KEY_PREVIOUS;
    else process.env.APP_SECRET_KEY_PREVIOUS = prevPrevKey;
    if (savedKeyFile !== null) {
      fs.writeFileSync(keyFile, savedKeyFile, { mode: 0o600, encoding: 'utf-8' });
    }
    cryptoSvc._resetCryptoCacheForTesting();
  }
});



