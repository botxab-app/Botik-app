import fs from 'fs';
import path from 'path';
import { query, withTransaction, isPostgresConfigured } from './db';
import { userStore } from './userStore';
import { 
  BonusActivityCode, 
  BONUS_ACTIVITIES_CATALOG, 
  TOTAL_BONUS_POOL, 
  BonusTransaction, 
  BonusWalletStatus, 
  UserBonusActivityItem 
} from '../types/bonus';

interface StoredActivityRecord {
  userId: string;
  activityCode: BonusActivityCode;
  rewardAmount: number;
  completed: boolean;
  completedAt: string;
}

class BonusService {
  private activitiesFilePath: string;
  private transactionsFilePath: string;
  private activitiesCache: Map<string, StoredActivityRecord> = new Map();
  private transactionsCache: BonusTransaction[] = [];
  private processedIdempotencyKeys: Map<string, number> = new Map();
  private userLocks: Map<string, Promise<void>> = new Map();

  private async withUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const key = String(userId || '').trim() || 'anonymous';
    const prev = this.userLocks.get(key) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current, () => current);
    this.userLocks.set(key, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.userLocks.get(key) === tail) {
        this.userLocks.delete(key);
      }
    }
  }

  constructor() {
    const stateDir = path.join(process.cwd(), 'state');
    if (!fs.existsSync(stateDir)) {
      try {
        fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      } catch (_) {}
    }
    this.activitiesFilePath = path.join(stateDir, 'bonus_activities.json');
    this.transactionsFilePath = path.join(stateDir, 'bonus_transactions.json');
    this.loadJsonData();
  }

  private atomicWriteJson(targetPath: string, data: any): void {
    const tempPath = `${targetPath}.tmp.${Date.now()}.${Math.random().toString(36).substring(2, 6)}`;
    try {
      fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tempPath, targetPath);
    } catch (err: any) {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch (_) {}
      console.error(`[BonusService] Failed to write ${targetPath}:`, err.message);
    }
  }

  private loadJsonData(): void {
    try {
      if (fs.existsSync(this.activitiesFilePath)) {
        const raw = fs.readFileSync(this.activitiesFilePath, 'utf-8');
        const list: StoredActivityRecord[] = JSON.parse(raw);
        if (Array.isArray(list)) {
          for (const item of list) {
            this.activitiesCache.set(`${item.userId}:${item.activityCode}`, item);
          }
        }
      }
    } catch (e) {
      console.error('[BonusService] Error loading bonus_activities.json:', e);
    }

    try {
      if (fs.existsSync(this.transactionsFilePath)) {
        const raw = fs.readFileSync(this.transactionsFilePath, 'utf-8');
        const list: BonusTransaction[] = JSON.parse(raw);
        if (Array.isArray(list)) {
          this.transactionsCache = list;
          for (const tx of list) {
            const idem = tx?.metadata?.idempotencyKey;
            if (typeof idem === 'string' && idem.trim()) {
              this.processedIdempotencyKeys.set(idem.trim(), Number(tx.balanceAfter) || 0);
            }
          }
        }
      }
    } catch (e) {
      console.error('[BonusService] Error loading bonus_transactions.json:', e);
    }
  }

  private saveActivitiesJson(): void {
    const list = Array.from(this.activitiesCache.values());
    this.atomicWriteJson(this.activitiesFilePath, list);
  }

  private saveTransactionsJson(): void {
    this.atomicWriteJson(this.transactionsFilePath, this.transactionsCache);
  }

  /**
   * Checks if an activity is already completed for a user
   */
  public async isActivityCompleted(userId: string, code: BonusActivityCode): Promise<boolean> {
    if (isPostgresConfigured()) {
      try {
        const res = await query<{ completed: boolean }>(
          `SELECT completed FROM user_bonus_activities WHERE user_id = $1 AND activity_code = $2`,
          [userId, code]
        );
        if (res.rows.length > 0 && res.rows[0].completed) {
          return true;
        }
      } catch (err: any) {
        console.warn(`[BonusService] PG check activity fallback to cache:`, err.message);
      }
    }
    const mem = this.activitiesCache.get(`${userId}:${code}`);
    return Boolean(mem && mem.completed);
  }

  /**
   * Awards bonus points for completing a specified activity (Idempotent & atomic: executes only once per activity)
   */
  public async awardActivity(
    userId: string,
    activityCode: BonusActivityCode,
    metadata?: Record<string, any>
  ): Promise<{ awarded: boolean; points: number; newBalance: number; message: string }> {
    return this.withUserLock(userId, () => this.awardActivityUnlocked(userId, activityCode, metadata));
  }

  private async awardActivityUnlocked(
    userId: string,
    activityCode: BonusActivityCode,
    metadata?: Record<string, any>
  ): Promise<{ awarded: boolean; points: number; newBalance: number; message: string }> {
    const user = userStore.findById(userId);
    if (!user) {
      return { awarded: false, points: 0, newBalance: 0, message: 'Пользователь не найден' };
    }

    const activityDef = BONUS_ACTIVITIES_CATALOG.find((a) => a.code === activityCode);
    if (!activityDef) {
      return { awarded: false, points: 0, newBalance: user.bonusBalance || 0, message: 'Неизвестная активность' };
    }

    const now = new Date().toISOString();
    const points = activityDef.rewardPoints;
    const idempotencyKey = `activity:${userId}:${activityCode}`;
    const txId = `tx-bonus-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const txMetadata = { ...(metadata || {}), idempotencyKey };
    let newBalance = 0;

    if (isPostgresConfigured()) {
      const pgResult = await withTransaction(async (client) => {
        const actInsert = await client.query(
          `INSERT INTO user_bonus_activities (user_id, activity_code, reward_amount, completed, completed_at)
           VALUES ($1, $2, $3, true, $4)
           ON CONFLICT (user_id, activity_code) DO NOTHING
           RETURNING activity_code`,
          [userId, activityCode, points, now]
        );
        if ((actInsert.rowCount || 0) === 0) {
          const balRes = await client.query<{ bonus_balance: string }>(
            `SELECT bonus_balance FROM users WHERE id = $1`,
            [userId]
          );
          return {
            awarded: false,
            balanceAfter: balRes.rows[0] ? Math.round(Number(balRes.rows[0].bonus_balance) * 100) / 100 : (user.bonusBalance || 0),
          };
        }

        const updRes = await client.query<{ bonus_balance: string }>(
          `UPDATE users SET bonus_balance = bonus_balance + $1, updated_at = NOW()
           WHERE id = $2
           RETURNING bonus_balance`,
          [points, userId]
        );
        if ((updRes.rowCount || 0) === 0) {
          throw new Error('Пользователь не найден в БД');
        }
        const updatedBalance = Math.round(Number(updRes.rows[0].bonus_balance) * 100) / 100;

        await client.query(
          `INSERT INTO bonus_transactions (id, user_id, amount, balance_after, type, category, description, metadata, idempotency_key, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            txId,
            userId,
            points,
            updatedBalance,
            'credit',
            `onboarding_${activityCode.toLowerCase()}`,
            `Награда за задание: «${activityDef.title}» (+${points})`,
            JSON.stringify(txMetadata),
            idempotencyKey,
            now,
          ]
        );

        return { awarded: true, balanceAfter: updatedBalance };
      });

      if (!pgResult.awarded) {
        this.activitiesCache.set(`${userId}:${activityCode}`, {
          userId,
          activityCode,
          rewardAmount: points,
          completed: true,
          completedAt: now,
        });
        return {
          awarded: false,
          points: 0,
          newBalance: pgResult.balanceAfter,
          message: 'Баллы за это задание уже были начислены ранее',
        };
      }

      newBalance = pgResult.balanceAfter;
      userStore.updateUserBonusBalance(userId, newBalance, { skipPostgresSync: true });
    } else {
      const mem = this.activitiesCache.get(`${userId}:${activityCode}`);
      if (mem && mem.completed) {
        return {
          awarded: false,
          points: 0,
          newBalance: user.bonusBalance || 0,
          message: 'Баллы за это задание уже были начислены ранее',
        };
      }
      const currentBalance = typeof user.bonusBalance === 'number' ? user.bonusBalance : 0;
      newBalance = Math.round((currentBalance + points) * 100) / 100;
      userStore.updateUserBonusBalance(userId, newBalance);
    }

    // Update local caches & JSON snapshots
    const actRecord: StoredActivityRecord = {
      userId,
      activityCode,
      rewardAmount: points,
      completed: true,
      completedAt: now,
    };
    this.activitiesCache.set(`${userId}:${activityCode}`, actRecord);
    this.saveActivitiesJson();

    const tx: BonusTransaction = {
      id: txId,
      userId,
      amount: points,
      balanceAfter: newBalance,
      type: 'credit',
      category: `onboarding_${activityCode.toLowerCase()}`,
      description: `Награда за задание: «${activityDef.title}» (+${points})`,
      metadata: txMetadata,
      createdAt: now,
    };
    this.processedIdempotencyKeys.set(idempotencyKey, newBalance);
    this.transactionsCache.unshift(tx);
    if (this.transactionsCache.length > 5000) {
      this.transactionsCache = this.transactionsCache.slice(0, 5000);
    }
    this.saveTransactionsJson();

    console.log(`[BonusService] Awarded ${points} points to ${user.email} for ${activityCode}. New balance: ${newBalance}`);

    return {
      awarded: true,
      points,
      newBalance,
      message: `Вам начислено +${points} бонусных баллов за: «${activityDef.title}»!`,
    };
  }

  /**
   * Spends bonus points from the user wallet with atomic balance check, mutex serialization, and optional idempotencyKey
   */
  public async spendBonusPoints(
    userId: string,
    amount: number,
    category: string,
    description: string,
    metadata?: Record<string, any>,
    idempotencyKey?: string
  ): Promise<{ success: boolean; balanceAfter: number; deduplicated?: boolean; error?: string }> {
    return this.withUserLock(userId, () =>
      this.spendBonusPointsUnlocked(userId, amount, category, description, metadata, idempotencyKey)
    );
  }

  private async spendBonusPointsUnlocked(
    userId: string,
    amount: number,
    category: string,
    description: string,
    metadata?: Record<string, any>,
    idempotencyKey?: string
  ): Promise<{ success: boolean; balanceAfter: number; deduplicated?: boolean; error?: string }> {
    const user = userStore.findById(userId);
    if (!user) {
      return { success: false, balanceAfter: 0, error: 'Пользователь не найден' };
    }

    const cleanIdem = typeof idempotencyKey === 'string' && idempotencyKey.trim() ? idempotencyKey.trim() : undefined;
    const currentBalance = typeof user.bonusBalance === 'number' ? user.bonusBalance : 0;
    const cleanAmount = Math.round(Number(amount) * 100) / 100;

    if (!Number.isFinite(cleanAmount) || cleanAmount <= 0) {
      return { success: false, balanceAfter: currentBalance, error: 'Сумма списания должна быть больше нуля' };
    }

    const now = new Date().toISOString();
    const txId = `tx-spend-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const txMetadata = cleanIdem ? { ...(metadata || {}), idempotencyKey: cleanIdem } : (metadata || {});
    let newBalance = currentBalance;

    if (isPostgresConfigured()) {
      const pgResult = await withTransaction(async (client) => {
        if (cleanIdem) {
          const dup = await client.query<{ balance_after: string }>(
            `SELECT balance_after FROM bonus_transactions WHERE idempotency_key = $1 LIMIT 1`,
            [cleanIdem]
          );
          if (dup.rows.length > 0) {
            return {
              success: true,
              deduplicated: true,
              balanceAfter: Math.round(Number(dup.rows[0].balance_after) * 100) / 100,
            };
          }
        }

        const updRes = await client.query<{ bonus_balance: string }>(
          `UPDATE users SET bonus_balance = bonus_balance - $1, updated_at = NOW()
           WHERE id = $2 AND bonus_balance >= $1
           RETURNING bonus_balance`,
          [cleanAmount, userId]
        );

        if ((updRes.rowCount || 0) === 0) {
          const balRes = await client.query<{ bonus_balance: string }>(
            `SELECT bonus_balance FROM users WHERE id = $1`,
            [userId]
          );
          const dbBal = balRes.rows[0] ? Math.round(Number(balRes.rows[0].bonus_balance) * 100) / 100 : 0;
          return {
            success: false,
            balanceAfter: dbBal,
            error: `Недостаточно баллов на балансе (доступно: ${dbBal}, требуется: ${cleanAmount})`,
          };
        }

        const updatedBalance = Math.round(Number(updRes.rows[0].bonus_balance) * 100) / 100;
        await client.query(
          `INSERT INTO bonus_transactions (id, user_id, amount, balance_after, type, category, description, metadata, idempotency_key, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            txId,
            userId,
            -cleanAmount,
            updatedBalance,
            'debit',
            category,
            description,
            JSON.stringify(txMetadata),
            cleanIdem || null,
            now,
          ]
        );
        return { success: true, deduplicated: false, balanceAfter: updatedBalance };
      });

      if (!pgResult.success) {
        return { success: false, balanceAfter: pgResult.balanceAfter, error: pgResult.error };
      }
      if (pgResult.deduplicated) {
        return { success: true, balanceAfter: pgResult.balanceAfter, deduplicated: true };
      }
      newBalance = pgResult.balanceAfter;
      userStore.updateUserBonusBalance(userId, newBalance, { skipPostgresSync: true });
    } else {
      if (cleanIdem && this.processedIdempotencyKeys.has(cleanIdem)) {
        return {
          success: true,
          balanceAfter: this.processedIdempotencyKeys.get(cleanIdem) ?? currentBalance,
          deduplicated: true,
        };
      }
      if (currentBalance < cleanAmount) {
        return {
          success: false,
          balanceAfter: currentBalance,
          error: `Недостаточно баллов на балансе (доступно: ${currentBalance}, требуется: ${cleanAmount})`,
        };
      }
      newBalance = Math.round((currentBalance - cleanAmount) * 100) / 100;
      userStore.updateUserBonusBalance(userId, newBalance);
    }

    const tx: BonusTransaction = {
      id: txId,
      userId,
      amount: -cleanAmount,
      balanceAfter: newBalance,
      type: 'debit',
      category,
      description,
      metadata: txMetadata,
      createdAt: now,
    };
    if (cleanIdem) {
      this.processedIdempotencyKeys.set(cleanIdem, newBalance);
    }
    this.transactionsCache.unshift(tx);
    if (this.transactionsCache.length > 5000) {
      this.transactionsCache = this.transactionsCache.slice(0, 5000);
    }
    this.saveTransactionsJson();

    console.log(`[BonusService] Deducted ${cleanAmount} points from ${user.email} (${category}). New balance: ${newBalance}`);

    return {
      success: true,
      balanceAfter: newBalance,
    };
  }

  /**
   * Credits bonus points to a user's wallet atomically with optional idempotencyKey
   */
  public async creditBonusPoints(
    userId: string,
    amount: number,
    category: string,
    description: string,
    metadata?: Record<string, any>,
    idempotencyKey?: string
  ): Promise<{ success: boolean; balanceAfter: number; deduplicated?: boolean; error?: string }> {
    return this.withUserLock(userId, () =>
      this.creditBonusPointsUnlocked(userId, amount, category, description, metadata, idempotencyKey)
    );
  }

  private async creditBonusPointsUnlocked(
    userId: string,
    amount: number,
    category: string,
    description: string,
    metadata?: Record<string, any>,
    idempotencyKey?: string
  ): Promise<{ success: boolean; balanceAfter: number; deduplicated?: boolean; error?: string }> {
    const user = userStore.findById(userId);
    if (!user) {
      return { success: false, balanceAfter: 0, error: 'Пользователь не найден' };
    }

    const cleanIdem = typeof idempotencyKey === 'string' && idempotencyKey.trim() ? idempotencyKey.trim() : undefined;
    const currentBalance = typeof user.bonusBalance === 'number' ? user.bonusBalance : 0;
    const cleanAmount = Math.round(Number(amount) * 100) / 100;

    if (!Number.isFinite(cleanAmount) || cleanAmount <= 0) {
      return { success: false, balanceAfter: currentBalance, error: 'Сумма начисления должна быть больше нуля' };
    }

    const now = new Date().toISOString();
    const txId = `tx-credit-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const txMetadata = cleanIdem ? { ...(metadata || {}), idempotencyKey: cleanIdem } : (metadata || {});
    let newBalance = currentBalance;

    if (isPostgresConfigured()) {
      const pgResult = await withTransaction(async (client) => {
        if (cleanIdem) {
          const dup = await client.query<{ balance_after: string }>(
            `SELECT balance_after FROM bonus_transactions WHERE idempotency_key = $1 LIMIT 1`,
            [cleanIdem]
          );
          if (dup.rows.length > 0) {
            return {
              deduplicated: true,
              balanceAfter: Math.round(Number(dup.rows[0].balance_after) * 100) / 100,
            };
          }
        }

        const updRes = await client.query<{ bonus_balance: string }>(
          `UPDATE users SET bonus_balance = bonus_balance + $1, updated_at = NOW()
           WHERE id = $2
           RETURNING bonus_balance`,
          [cleanAmount, userId]
        );
        if ((updRes.rowCount || 0) === 0) {
          throw new Error('Пользователь не найден в БД');
        }
        const updatedBalance = Math.round(Number(updRes.rows[0].bonus_balance) * 100) / 100;

        await client.query(
          `INSERT INTO bonus_transactions (id, user_id, amount, balance_after, type, category, description, metadata, idempotency_key, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            txId,
            userId,
            cleanAmount,
            updatedBalance,
            'credit',
            category,
            description,
            JSON.stringify(txMetadata),
            cleanIdem || null,
            now,
          ]
        );
        return { deduplicated: false, balanceAfter: updatedBalance };
      });

      if (pgResult.deduplicated) {
        return { success: true, balanceAfter: pgResult.balanceAfter, deduplicated: true };
      }
      newBalance = pgResult.balanceAfter;
      userStore.updateUserBonusBalance(userId, newBalance, { skipPostgresSync: true });
    } else {
      if (cleanIdem && this.processedIdempotencyKeys.has(cleanIdem)) {
        return {
          success: true,
          balanceAfter: this.processedIdempotencyKeys.get(cleanIdem) ?? currentBalance,
          deduplicated: true,
        };
      }
      newBalance = Math.round((currentBalance + cleanAmount) * 100) / 100;
      userStore.updateUserBonusBalance(userId, newBalance);
    }

    const tx: BonusTransaction = {
      id: txId,
      userId,
      amount: cleanAmount,
      balanceAfter: newBalance,
      type: 'credit',
      category,
      description,
      metadata: txMetadata,
      createdAt: now,
    };
    if (cleanIdem) {
      this.processedIdempotencyKeys.set(cleanIdem, newBalance);
    }
    this.transactionsCache.unshift(tx);
    if (this.transactionsCache.length > 5000) {
      this.transactionsCache = this.transactionsCache.slice(0, 5000);
    }
    this.saveTransactionsJson();

    console.log(`[BonusService] Credited +${cleanAmount} points to ${user.email} (${category}). New balance: ${newBalance}`);

    return {
      success: true,
      balanceAfter: newBalance,
    };
  }

  /**
   * Retrieves full bonus wallet status, activities completion and transaction history.
   * Also performs automatic recognition for existing activities (e.g. if email already verified or telegram linked).
   */
  public async getUserBonusStatus(userId: string): Promise<BonusWalletStatus> {
    const user = userStore.findById(userId);
    if (!user) {
      return {
        balance: 0,
        maxPossiblePoints: TOTAL_BONUS_POOL,
        earnedPoints: 0,
        completedCount: 0,
        totalActivitiesCount: BONUS_ACTIVITIES_CATALOG.length,
        activities: BONUS_ACTIVITIES_CATALOG.map((a) => ({ ...a, completed: false })),
        transactions: []
      };
    }

    // Auto-detect completed actions based on existing user data
    if (user.emailVerified) {
      await this.awardActivity(userId, 'VERIFY_EMAIL', { autoDetected: true });
    }
    if (user.name && user.avatar && user.avatar.length > 50) {
      await this.awardActivity(userId, 'COMPLETE_PROFILE', { autoDetected: true });
    }
    if (user.telegramChatId || user.notificationPreferences?.telegram?.chatId) {
      await this.awardActivity(userId, 'LINK_TELEGRAM', { autoDetected: true });
    }
    if (user.bcsConnected || (Array.isArray(user.brokerKeys) && user.brokerKeys.length > 0)) {
      await this.awardActivity(userId, 'CONNECT_BROKER', { autoDetected: true });
    }
    if (Array.isArray(user.customPresets) && user.customPresets.length > 0) {
      await this.awardActivity(userId, 'CREATE_PRESET', { autoDetected: true });
    }

    // Load completed activities from Postgres or memory
    const completedMap = new Map<BonusActivityCode, { completed: boolean; completedAt?: string }>();

    if (isPostgresConfigured()) {
      try {
        const res = await query<{ activity_code: string; completed: boolean; completed_at: string }>(
          `SELECT activity_code, completed, completed_at FROM user_bonus_activities WHERE user_id = $1`,
          [userId]
        );
        for (const row of res.rows) {
          completedMap.set(row.activity_code as BonusActivityCode, {
            completed: row.completed,
            completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : undefined
          });
        }
      } catch (err: any) {
        console.warn(`[BonusService] PG load activities fallback:`, err.message);
      }
    }

    // Fallback/merge with memory cache
    for (const def of BONUS_ACTIVITIES_CATALOG) {
      if (!completedMap.has(def.code)) {
        const mem = this.activitiesCache.get(`${userId}:${def.code}`);
        if (mem && mem.completed) {
          completedMap.set(def.code, { completed: true, completedAt: mem.completedAt });
        }
      }
    }

    const activities: UserBonusActivityItem[] = BONUS_ACTIVITIES_CATALOG.map((def) => {
      const state = completedMap.get(def.code);
      return {
        ...def,
        completed: Boolean(state?.completed),
        completedAt: state?.completedAt
      };
    });

    const completedCount = activities.filter((a) => a.completed).length;
    const earnedPoints = activities
      .filter((a) => a.completed)
      .reduce((sum, a) => sum + a.rewardPoints, 0);

    // Load transactions
    let transactions: BonusTransaction[] = [];
    if (isPostgresConfigured()) {
      try {
        const res = await query<any>(
          `SELECT id, user_id, amount, balance_after, type, category, description, metadata, created_at
           FROM bonus_transactions
           WHERE user_id = $1
           ORDER BY created_at DESC
           LIMIT 50`,
          [userId]
        );
        transactions = res.rows.map((r) => ({
          id: r.id,
          userId: r.user_id,
          amount: parseFloat(r.amount) || 0,
          balanceAfter: parseFloat(r.balance_after) || 0,
          type: r.type,
          category: r.category,
          description: r.description,
          metadata: typeof r.metadata === 'object' ? r.metadata : JSON.parse(r.metadata || '{}'),
          createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString()
        }));
      } catch (err: any) {
        console.warn(`[BonusService] PG load transactions fallback:`, err.message);
      }
    }

    if (transactions.length === 0) {
      transactions = this.transactionsCache
        .filter((t) => t.userId === userId)
        .slice(0, 50);
    }

    const currentBalance = typeof user.bonusBalance === 'number' ? user.bonusBalance : 0;

    return {
      balance: currentBalance,
      maxPossiblePoints: TOTAL_BONUS_POOL,
      earnedPoints,
      completedCount,
      totalActivitiesCount: BONUS_ACTIVITIES_CATALOG.length,
      activities,
      transactions
    };
  }

  /**
   * Computes required bonus points to activate/extend a tariff plan.
   * Trader -> Plus has a welcome promo price of 250 points (instead of 500).
   * Plus renewal is 500 points. PRO is 2490 points.
   */
  public getRequiredPointsForTariff(currentRole: string | undefined, targetRole: 'plus' | 'pro'): number {
    if (targetRole === 'pro') {
      return 2490;
    }
    // targetRole === 'plus'
    return (!currentRole || currentRole === 'trader') ? 250 : 500;
  }

  /**
   * Redeems bonus points to activate or extend a subscription plan (Plus or PRO)
   * Serialized per user so concurrent redemption requests cannot double-spend or stack unintended promo discounts.
   */
  public async redeemTariff(
    userId: string,
    targetRole: 'plus' | 'pro',
    pointsToSpend?: number
  ): Promise<{
    success: boolean;
    newRole?: string;
    planExpiresAt?: string | null;
    balanceAfter: number;
    requiredPoints?: number;
    missingPoints?: number;
    message: string;
    error?: string;
  }> {
    return this.withUserLock(userId, async () => {
      const user = userStore.findById(userId);
      if (!user) {
        return { success: false, balanceAfter: 0, message: '', error: 'Пользователь не найден' };
      }

      const requiredPoints = this.getRequiredPointsForTariff(user.role, targetRole);
      const effectiveCost = (typeof pointsToSpend === 'number' && pointsToSpend >= requiredPoints)
        ? pointsToSpend
        : requiredPoints;

      const currentBalance = typeof user.bonusBalance === 'number' ? user.bonusBalance : 0;
      if (currentBalance < effectiveCost) {
        const missingPoints = Math.ceil(effectiveCost - currentBalance);
        return {
          success: false,
          balanceAfter: currentBalance,
          requiredPoints: effectiveCost,
          missingPoints,
          message: '',
          error: `Недостаточно баллов на балансе (доступно: ${currentBalance}, требуется: ${effectiveCost}). Пополните баланс на недостающую сумму: ${missingPoints} ₽.`,
        };
      }

      const planName = targetRole === 'pro' ? 'PRO' : 'Plus (Расширенный)';
      const spendRes = await this.spendBonusPointsUnlocked(
        userId,
        effectiveCost,
        'tariff_redemption',
        `Активация тарифа «${planName}» на 30 дней за баллы (-${effectiveCost})`,
        { targetRole, planName, welcomeDiscount: targetRole === 'plus' && effectiveCost === 250 }
      );

      if (!spendRes.success) {
        return { success: false, balanceAfter: spendRes.balanceAfter, message: '', error: spendRes.error };
      }

      // Upgrade user role and activate 30-day subscription if not already admin
      let updatedExpiresAt: string | null = null;
      if (user.role !== 'admin') {
        const updatedUser = userStore.activateOrExtendSubscription(userId, targetRole, 30);
        updatedExpiresAt = updatedUser.planExpiresAt || null;
      }

      return {
        success: true,
        newRole: user.role === 'admin' ? 'admin' : targetRole,
        planExpiresAt: updatedExpiresAt,
        balanceAfter: spendRes.balanceAfter,
        requiredPoints: effectiveCost,
        missingPoints: 0,
        message: `Поздравляем! Тариф «${planName}» успешно подключен на 30 дней. Списано ${effectiveCost} баллов.`,
      };
    });
  }
}

export const bonusService = new BonusService();

