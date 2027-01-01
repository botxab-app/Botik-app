import 'dotenv/config';
import fs from 'fs';
import { Pool, PoolClient, QueryResult } from 'pg';

export function buildPostgresSslConfig(): { rejectUnauthorized: boolean; ca?: string } | undefined {
  if ((process.env.DATABASE_SSL || '').trim().toLowerCase() !== 'true') {
    return undefined;
  }
  const rejectUnauthorized = (process.env.DATABASE_SSL_REJECT_UNAUTHORIZED || '').trim().toLowerCase() !== 'false';
  const caPath = (process.env.DATABASE_SSL_CA_PATH || '').trim();
  const ca = caPath && fs.existsSync(caPath) ? fs.readFileSync(caPath, 'utf-8') : undefined;
  return ca ? { rejectUnauthorized, ca } : { rejectUnauthorized };
}

let pool: Pool | null = null;
let isConnected = false;
let isInitialized = false;

/**
 * Checks if PostgreSQL configuration is available in environment variables
 */
export function isPostgresConfigured(): boolean {
  return !!(
    process.env.DATABASE_URL ||
    (process.env.PGHOST && process.env.PGDATABASE && process.env.PGUSER)
  );
}

/**
 * Gets or initializes the PostgreSQL connection pool
 */
export function getDbPool(): Pool | null {
  if (!isPostgresConfigured()) {
    return null;
  }

  if (!pool) {
    const connectionString = process.env.DATABASE_URL;
    const ssl = buildPostgresSslConfig();
    pool = new Pool(
      connectionString
        ? {
            connectionString,
            max: 20,
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 10000,
            ssl,
          }
        : {
            host: process.env.PGHOST || 'localhost',
            port: parseInt(process.env.PGPORT || '5432', 10),
            database: process.env.PGDATABASE || 'botik_prod',
            user: process.env.PGUSER || 'botik_user',
            password: process.env.PGPASSWORD || '',
            max: 20,
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 10000,
            ssl,
          }
    );

    pool.on('error', (err) => {
      console.error('[PostgreSQL] Unexpected client error in idle connection pool:', err.message);
    });
  }

  return pool;
}

/**
 * Executes a SQL query with parameters using the connection pool
 */
export async function query<T = any>(text: string, params?: any[]): Promise<QueryResult<T>> {
  const p = getDbPool();
  if (!p) {
    throw new Error('PostgreSQL is not configured. DATABASE_URL is required.');
  }
  return p.query<T>(text, params);
}

/**
 * Executes a function within a transactional client
 */
export async function withTransaction<T>(
  callback: (client: PoolClient) => Promise<T>
): Promise<T> {
  const p = getDbPool();
  if (!p) {
    throw new Error('PostgreSQL is not configured. DATABASE_URL is required.');
  }

  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch (rbErr) {
      console.error('[PostgreSQL] Failed to rollback transaction:', rbErr);
    }
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Initializes database tables, indexes, and constraints if they do not exist
 */
export async function initPostgresSchema(): Promise<boolean> {
  if (!isPostgresConfigured()) {
    console.log('[PostgreSQL] DATABASE_URL not set. Running in local JSON storage mode.');
    return false;
  }

  const p = getDbPool();
  if (!p) return false;

  try {
    console.log('[PostgreSQL] Connecting and verifying PostgreSQL schema...');

    // 1. Create tables
    await p.query(`
      CREATE TABLE IF NOT EXISTS users (
        id VARCHAR(128) PRIMARY KEY,
        email VARCHAR(255) UNIQUE NOT NULL,
        name VARCHAR(255) NOT NULL,
        avatar TEXT DEFAULT '',
        password_hash TEXT NOT NULL,
        role VARCHAR(32) NOT NULL DEFAULT 'trader',
        demo_balance NUMERIC(15, 2) NOT NULL DEFAULT 100000.00,
        bcs_connected BOOLEAN NOT NULL DEFAULT false,
        email_verified BOOLEAN NOT NULL DEFAULT true,
        global_refresh_token TEXT DEFAULT '',
        broker_tokens JSONB NOT NULL DEFAULT '{}'::jsonb,
        custom_presets JSONB NOT NULL DEFAULT '[]'::jsonb,
        token_version INT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS bots (
        id VARCHAR(128) PRIMARY KEY,
        user_id VARCHAR(128) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        ticker VARCHAR(32) NOT NULL,
        config JSONB NOT NULL,
        state JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      ALTER TABLE bots ADD COLUMN IF NOT EXISTS state JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE bots ADD COLUMN IF NOT EXISTS status VARCHAR(32) NOT NULL DEFAULT 'stopped';
      ALTER TABLE bots ADD COLUMN IF NOT EXISTS pid INT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS broker_keys JSONB NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS telegram_chat_id VARCHAR(128);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS telegram_username VARCHAR(128);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS notification_preferences JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS bonus_balance NUMERIC(10, 2) NOT NULL DEFAULT 0.00;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_expires_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_started_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_status VARCHAR(32) DEFAULT 'free';

      CREATE TABLE IF NOT EXISTS bonus_transactions (
        id VARCHAR(128) PRIMARY KEY,
        user_id VARCHAR(128) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        amount NUMERIC(10, 2) NOT NULL,
        balance_after NUMERIC(10, 2) NOT NULL,
        type VARCHAR(32) NOT NULL,
        category VARCHAR(64) NOT NULL,
        description TEXT NOT NULL,
        metadata JSONB DEFAULT '{}'::jsonb,
        idempotency_key VARCHAR(160),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE bonus_transactions ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(160);

      CREATE TABLE IF NOT EXISTS user_bonus_activities (
        user_id VARCHAR(128) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        activity_code VARCHAR(64) NOT NULL,
        reward_amount NUMERIC(10, 2) NOT NULL,
        completed BOOLEAN NOT NULL DEFAULT false,
        completed_at TIMESTAMPTZ,
        PRIMARY KEY (user_id, activity_code)
      );

      CREATE TABLE IF NOT EXISTS notifications_history (
        id VARCHAR(128) PRIMARY KEY,
        user_id VARCHAR(128) NOT NULL,
        bot_id VARCHAR(128),
        bot_name VARCHAR(255),
        ticker VARCHAR(32),
        category VARCHAR(64) NOT NULL,
        severity VARCHAR(32) NOT NULL,
        title VARCHAR(255) NOT NULL,
        message TEXT NOT NULL,
        details JSONB,
        is_read BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS pending_registrations (
        email VARCHAR(255) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        password_hash TEXT NOT NULL,
        code VARCHAR(32) NOT NULL,
        expires_at BIGINT NOT NULL,
        attempts INT NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS verification_codes (
        key VARCHAR(255) PRIMARY KEY,
        email VARCHAR(255) NOT NULL,
        code VARCHAR(32) NOT NULL,
        type VARCHAR(64) NOT NULL,
        expires_at BIGINT NOT NULL,
        attempts INT NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS marketplace_presets (
        id VARCHAR(128) PRIMARY KEY,
        author_id VARCHAR(128) NOT NULL,
        author_name VARCHAR(255) NOT NULL,
        price_bonus NUMERIC(10, 2) NOT NULL DEFAULT 0,
        pnl_pct NUMERIC(10, 2) NOT NULL DEFAULT 0,
        trades_count INT NOT NULL DEFAULT 0,
        cycles_completed INT NOT NULL DEFAULT 0,
        purchases_count INT NOT NULL DEFAULT 0,
        sparkline JSONB NOT NULL DEFAULT '[]'::jsonb,
        preset_config JSONB NOT NULL,
        purchased_by JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS preset_favorites (
        user_id VARCHAR(128) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        scope VARCHAR(24) NOT NULL,
        preset_id VARCHAR(160) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, scope, preset_id)
      );

      CREATE TABLE IF NOT EXISTS bot_trades (
        id VARCHAR(128) PRIMARY KEY,
        user_id VARCHAR(128) NOT NULL,
        bot_id VARCHAR(128) NOT NULL,
        bot_name VARCHAR(255) NOT NULL,
        bot_type VARCHAR(32) NOT NULL DEFAULT 'antigeil',
        broker VARCHAR(32) NOT NULL DEFAULT 'bcs',
        ticker VARCHAR(32) NOT NULL,
        side VARCHAR(16) NOT NULL,
        trade_type VARCHAR(32) NOT NULL,
        step INT,
        quantity NUMERIC(15, 4) NOT NULL DEFAULT 0,
        price NUMERIC(15, 6) NOT NULL DEFAULT 0,
        volume_rub NUMERIC(15, 2) NOT NULL DEFAULT 0,
        entry_price NUMERIC(15, 6),
        realized_pnl_rub NUMERIC(15, 4) DEFAULT 0,
        realized_pnl_pct NUMERIC(10, 4) DEFAULT 0,
        commission NUMERIC(15, 4) DEFAULT 0,
        order_id VARCHAR(128),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS platform_settings (
        key VARCHAR(128) PRIMARY KEY,
        value JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS robokassa_orders (
        inv_id BIGINT PRIMARY KEY,
        user_id VARCHAR(128) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        user_email VARCHAR(255) NOT NULL,
        amount_rub NUMERIC(10, 2) NOT NULL,
        points_to_credit NUMERIC(10, 2) NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'pending',
        is_test BOOLEAN NOT NULL DEFAULT true,
        description TEXT NOT NULL,
        target_plan VARCHAR(32),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        paid_at TIMESTAMPTZ
      );

      CREATE TABLE IF NOT EXISTS saved_backtests (
        id VARCHAR(128) PRIMARY KEY,
        share_token VARCHAR(64) UNIQUE NOT NULL,
        user_id VARCHAR(128) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        author_name VARCHAR(255) NOT NULL DEFAULT '',
        title VARCHAR(255) NOT NULL,
        strategy VARCHAR(32) NOT NULL,
        mode VARCHAR(32) NOT NULL,
        ticker VARCHAR(32) NOT NULL,
        timeframe VARCHAR(16) NOT NULL,
        start_date VARCHAR(32) NOT NULL,
        end_date VARCHAR(32) NOT NULL,
        is_public BOOLEAN NOT NULL DEFAULT false,
        include_config BOOLEAN NOT NULL DEFAULT true,
        params JSONB NOT NULL DEFAULT '{}'::jsonb,
        summary JSONB NOT NULL DEFAULT '{}'::jsonb,
        dataset JSONB NOT NULL DEFAULT '{}'::jsonb,
        report JSONB NOT NULL DEFAULT '{}'::jsonb,
        views_count INT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS market_candles (
        ticker VARCHAR(32) NOT NULL,
        class_code VARCHAR(16) NOT NULL DEFAULT 'TQBR',
        timeframe VARCHAR(8) NOT NULL,
        open_time TIMESTAMPTZ NOT NULL,
        open_ts_ms BIGINT NOT NULL,
        open NUMERIC(18, 6) NOT NULL,
        high NUMERIC(18, 6) NOT NULL,
        low NUMERIC(18, 6) NOT NULL,
        close NUMERIC(18, 6) NOT NULL,
        volume BIGINT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (ticker, class_code, timeframe, open_time)
      );

      CREATE TABLE IF NOT EXISTS market_candle_coverage (
        ticker VARCHAR(32) NOT NULL,
        class_code VARCHAR(16) NOT NULL DEFAULT 'TQBR',
        timeframe VARCHAR(8) NOT NULL,
        msk_date VARCHAR(10) NOT NULL,
        candles_count INT NOT NULL DEFAULT 0,
        updated_at_ts BIGINT NOT NULL,
        PRIMARY KEY (ticker, class_code, timeframe, msk_date)
      );

      CREATE TABLE IF NOT EXISTS backtest_result_cache (
        cache_key VARCHAR(64) PRIMARY KEY,
        engine_version VARCHAR(64) NOT NULL,
        ticker VARCHAR(32) NOT NULL,
        strategy VARCHAR(32) NOT NULL,
        mode VARCHAR(32) NOT NULL,
        start_date VARCHAR(32) NOT NULL,
        end_date VARCHAR(32) NOT NULL,
        user_scope VARCHAR(160) NOT NULL DEFAULT 'public',
        report_gzip BYTEA NOT NULL,
        size_bytes INT NOT NULL DEFAULT 0,
        hit_count INT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_accessed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id VARCHAR(128) PRIMARY KEY,
        seq BIGINT NOT NULL,
        timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        action VARCHAR(128) NOT NULL,
        actor_user_id VARCHAR(128),
        actor_email VARCHAR(255),
        target_id VARCHAR(160),
        ip VARCHAR(64),
        outcome VARCHAR(24) NOT NULL DEFAULT 'success',
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        prev_hash VARCHAR(64) NOT NULL,
        entry_hash VARCHAR(64) NOT NULL
      );

      CREATE TABLE IF NOT EXISTS user_passkeys (
        id VARCHAR(512) PRIMARY KEY,
        user_id VARCHAR(128) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(120) NOT NULL,
        public_key TEXT NOT NULL,
        counter BIGINT NOT NULL DEFAULT 0,
        device_type VARCHAR(32) NOT NULL DEFAULT 'singleDevice',
        backed_up BOOLEAN NOT NULL DEFAULT false,
        transports JSONB NOT NULL DEFAULT '[]'::jsonb,
        aaguid VARCHAR(64) DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_used_at TIMESTAMPTZ
      );

      CREATE TABLE IF NOT EXISTS trusted_devices (
        id VARCHAR(128) PRIMARY KEY,
        user_id VARCHAR(128) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash VARCHAR(64) UNIQUE NOT NULL,
        pin_hash TEXT NOT NULL,
        device_name VARCHAR(120) NOT NULL,
        failed_attempts INT NOT NULL DEFAULT 0,
        max_attempts INT NOT NULL DEFAULT 5,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_used_at TIMESTAMPTZ,
        expires_at TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS user_two_factor (
        user_id VARCHAR(128) PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        enabled BOOLEAN NOT NULL DEFAULT false,
        method VARCHAR(24) NOT NULL DEFAULT 'totp',
        totp_secret_enc TEXT DEFAULT '',
        recovery_code_hashes JSONB NOT NULL DEFAULT '[]'::jsonb,
        last_used_totp_step BIGINT,
        enabled_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // 2. Create indexes
    await p.query(`
      CREATE INDEX IF NOT EXISTS idx_users_email_lower ON users (LOWER(email));
      CREATE INDEX IF NOT EXISTS idx_bots_user_id ON bots (user_id);
      CREATE INDEX IF NOT EXISTS idx_bots_ticker ON bots (ticker);
      CREATE INDEX IF NOT EXISTS idx_verification_codes_expires ON verification_codes (expires_at);
      CREATE INDEX IF NOT EXISTS idx_pending_reg_expires ON pending_registrations (expires_at);
      CREATE INDEX IF NOT EXISTS idx_bonus_tx_user_id ON bonus_transactions(user_id);
      CREATE INDEX IF NOT EXISTS idx_bonus_tx_created_at ON bonus_transactions(created_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bonus_tx_idempotency ON bonus_transactions (idempotency_key) WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bonus_activities_user ON user_bonus_activities(user_id);
      CREATE INDEX IF NOT EXISTS idx_marketplace_presets_created ON marketplace_presets(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_marketplace_presets_author_id ON marketplace_presets(author_id);
      CREATE INDEX IF NOT EXISTS idx_preset_favorites_user ON preset_favorites(user_id);
      CREATE INDEX IF NOT EXISTS idx_preset_favorites_target ON preset_favorites(scope, preset_id);
      CREATE INDEX IF NOT EXISTS idx_bot_trades_user_id ON bot_trades(user_id);
      CREATE INDEX IF NOT EXISTS idx_bot_trades_bot_id ON bot_trades(bot_id);
      CREATE INDEX IF NOT EXISTS idx_bot_trades_created_at ON bot_trades(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_robokassa_orders_user_id ON robokassa_orders(user_id);
      CREATE INDEX IF NOT EXISTS idx_saved_backtests_user_id ON saved_backtests(user_id);
      CREATE INDEX IF NOT EXISTS idx_saved_backtests_share_token ON saved_backtests(share_token);
      CREATE INDEX IF NOT EXISTS idx_saved_backtests_created_at ON saved_backtests(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_market_candles_lookup ON market_candles(ticker, class_code, timeframe, open_ts_ms);
      CREATE INDEX IF NOT EXISTS idx_market_candle_coverage_lookup ON market_candle_coverage(ticker, class_code, timeframe, msk_date);
      CREATE INDEX IF NOT EXISTS idx_backtest_result_cache_expires ON backtest_result_cache(expires_at);
      CREATE INDEX IF NOT EXISTS idx_backtest_result_cache_lru ON backtest_result_cache(last_accessed_at);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs(actor_user_id);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action);
      CREATE INDEX IF NOT EXISTS idx_user_passkeys_user_id ON user_passkeys(user_id);
      CREATE INDEX IF NOT EXISTS idx_trusted_devices_user_id ON trusted_devices(user_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_trusted_devices_token_hash ON trusted_devices(token_hash);
      CREATE INDEX IF NOT EXISTS idx_trusted_devices_expires_at ON trusted_devices(expires_at);
      CREATE INDEX IF NOT EXISTS idx_user_two_factor_enabled ON user_two_factor(enabled);
    `);

    isConnected = true;
    isInitialized = true;
    console.log('[PostgreSQL] Database schema successfully verified and ready.');
    return true;
  } catch (err: any) {
    console.error('[PostgreSQL] Schema initialization error:', err.message);
    return false;
  }
}

export function isDbConnected(): boolean {
  return isConnected && isInitialized;
}
