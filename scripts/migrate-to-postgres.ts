import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { getDbPool, initPostgresSchema, withTransaction } from '../src/server/db';

dotenv.config();

async function runMigration() {
  console.log('--- Начинаем миграцию данных из JSON в PostgreSQL ---');

  if (!process.env.DATABASE_URL && !process.env.PGHOST) {
    console.error('ОШИБКА: Переменная DATABASE_URL (или PGHOST) не задана!');
    console.error('Пример использования:');
    console.error('  DATABASE_URL="postgresql://botik_user:password@localhost:5432/botik_prod" npm run db:migrate');
    process.exit(1);
  }

  const ok = await initPostgresSchema();
  if (!ok) {
    console.error('ОШИБКА: Не удалось подключиться к PostgreSQL или создать таблицы.');
    process.exit(1);
  }

  const stateDir = path.join(process.cwd(), 'state');
  const usersPath = path.join(stateDir, 'users.json');

  if (!fs.existsSync(usersPath)) {
    console.log(`Файл ${usersPath} не найден. Миграция пользователей пропущена.`);
    process.exit(0);
  }

  const rawUsers = fs.readFileSync(usersPath, 'utf-8');
  let usersList: any[] = [];
  try {
    usersList = JSON.parse(rawUsers);
  } catch (e: any) {
    console.error('Ошибка парсинга users.json:', e.message);
    process.exit(1);
  }

  if (!Array.isArray(usersList) || usersList.length === 0) {
    console.log('В users.json нет записей пользователей.');
    process.exit(0);
  }

  console.log(`Найдено ${usersList.length} пользователей в users.json. Перенос в PostgreSQL...`);

  let migratedUsers = 0;
  let migratedBots = 0;

  await withTransaction(async (client) => {
    for (const u of usersList) {
      if (!u.id || !u.email) continue;

      const email = u.email.trim().toLowerCase();
      const name = u.name || email.split('@')[0];
      const passwordHash = u.passwordHash || '';
      const role = u.role || 'trader';
      const demoBalance = typeof u.demoBalance === 'number' ? u.demoBalance : 100000;
      const bcsConnected = !!u.bcsConnected;
      const emailVerified = u.emailVerified !== false;
      const globalRefreshToken = u.globalRefreshToken || '';
      const brokerTokens = u.brokerTokens && typeof u.brokerTokens === 'object' ? u.brokerTokens : {};
      const customPresets = Array.isArray(u.customPresets) ? u.customPresets : [];
      const tokenVersion = typeof u.tokenVersion === 'number' ? u.tokenVersion : 0;
      const createdAt = u.createdAt ? new Date(u.createdAt) : new Date();

      await client.query(
        `INSERT INTO users (
          id, email, name, avatar, password_hash, role, demo_balance,
          bcs_connected, email_verified, global_refresh_token, broker_tokens,
          custom_presets, token_version, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW())
        ON CONFLICT (id) DO UPDATE SET
          email = EXCLUDED.email,
          name = EXCLUDED.name,
          avatar = EXCLUDED.avatar,
          password_hash = EXCLUDED.password_hash,
          role = EXCLUDED.role,
          demo_balance = EXCLUDED.demo_balance,
          bcs_connected = EXCLUDED.bcs_connected,
          email_verified = EXCLUDED.email_verified,
          global_refresh_token = EXCLUDED.global_refresh_token,
          broker_tokens = EXCLUDED.broker_tokens,
          custom_presets = EXCLUDED.custom_presets,
          token_version = EXCLUDED.token_version,
          updated_at = NOW()`,
        [
          u.id,
          email,
          name,
          u.avatar || '',
          passwordHash,
          role,
          demoBalance,
          bcsConnected,
          emailVerified,
          globalRefreshToken,
          JSON.stringify(brokerTokens),
          JSON.stringify(customPresets),
          tokenVersion,
          createdAt,
        ]
      );
      migratedUsers++;

      // Миграция ботов пользователя
      if (Array.isArray(u.bots)) {
        for (const b of u.bots) {
          if (!b || !b.id) continue;
          const botId = String(b.id);
          const botName = String(b.name || `Робот ${b.ticker || 'SBER'}`);
          const ticker = String(b.ticker || 'SBER').toUpperCase();
          const botCreatedAt = b.createdAt ? new Date(b.createdAt) : new Date();
          const botUpdatedAt = b.updatedAt ? new Date(b.updatedAt) : new Date();

          await client.query(
            `INSERT INTO bots (
              id, user_id, name, ticker, config, created_at, updated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7)
            ON CONFLICT (id) DO UPDATE SET
              user_id = EXCLUDED.user_id,
              name = EXCLUDED.name,
              ticker = EXCLUDED.ticker,
              config = EXCLUDED.config,
              updated_at = EXCLUDED.updated_at`,
            [
              botId,
              u.id,
              botName,
              ticker,
              JSON.stringify(b),
              botCreatedAt,
              botUpdatedAt,
            ]
          );
          migratedBots++;
        }
      }
    }
  });

  console.log(` Успешно перенесено пользователей: ${migratedUsers}`);
  console.log(` Успешно перенесено торговых роботов: ${migratedBots}`);

  const pool = getDbPool();
  if (pool) {
    await pool.end();
  }
  console.log('--- Миграция успешно завершена! ---');
  process.exit(0);
}

runMigration().catch((err) => {
  console.error('Критическая ошибка миграции:', err);
  process.exit(1);
});
