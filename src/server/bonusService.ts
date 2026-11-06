import fs from 'fs';
import path from 'path';
import { query, isPostgresConfigured } from './db';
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
   * Awards bonus points for completing a specified activity (Idempotent: executes only once per activity)
   */
  public async awardActivity(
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

    // 1. Check idempotency: already awarded?
    const alreadyDone = await this.isActivityCompleted(userId, activityCode);
    if (alreadyDone) {
      return { 
        awarded: false, 
        points: 0, 
        newBalance: user.bonusBalance || 0, 
        message: 'Баллы за это задание уже были начислены ранее' 
      };
    }

    const now = new Date().toISOString();
    const points = activityDef.rewardPoints;
    const currentBalance = typeof user.bonusBalance === 'number' ? user.bonusBalance : 0;
    const newBalance = Math.round((currentBalance + points) * 100) / 100;

    // 2. Mark activity as completed
    const actRecord: StoredActivityRecord = {
      userId,
      activityCode,
      rewardAmount: points,
      completed: true,
      completedAt: now
    };
    this.activitiesCache.set(`${userId}:${activityCode}`, actRecord);
    this.saveActivitiesJson();

    if (isPostgresConfigured()) {
      try {
        await query(
          `INSERT INTO user_bonus_activities (user_id, activity_code, reward_amount, completed, completed_at)
           VALUES ($1, $2, $3, true, $4)
           ON CONFLICT (user_id, activity_code) DO UPDATE SET
             completed = true,
             completed_at = EXCLUDED.completed_at`,
          [userId, activityCode, points, now]
        );
      } catch (err: any) {
        console.error(`[BonusService] PG activity insert error:`, err.message);
      }
    }

    // 3. Update user's aggregated bonus balance
    userStore.updateUserBonusBalance(userId, newBalance);

    // 4. Create ledger audit transaction record
    const txId = `tx-bonus-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const tx: BonusTransaction = {
      id: txId,
      userId,
      amount: points,
      balanceAfter: newBalance,
      type: 'credit',
      category: `onboarding_${activityCode.toLowerCase()}`,
      description: `Награда за задание: «${activityDef.title}» (+${points})`,
      metadata: metadata || {},
      createdAt: now
    };

    this.transactionsCache.unshift(tx);
    if (this.transactionsCache.length > 5000) {
      this.transactionsCache = this.transactionsCache.slice(0, 5000);
    }
    this.saveTransactionsJson();

    if (isPostgresConfigured()) {
      try {
        await query(
          `INSERT INTO bonus_transactions (id, user_id, amount, balance_after, type, category, description, metadata, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [tx.id, tx.userId, tx.amount, tx.balanceAfter, tx.type, tx.category, tx.description, JSON.stringify(tx.metadata || {}), tx.createdAt]
        );
      } catch (err: any) {
        console.error(`[BonusService] PG transaction insert error:`, err.message);
      }
    }

    console.log(`[BonusService] Awarded ${points} points to ${user.email} for ${activityCode}. New balance: ${newBalance}`);

    return {
      awarded: true,
      points,
      newBalance,
      message: `Вам начислено +${points} бонусных баллов за: «${activityDef.title}»!`
    };
  }

  /**
   * Spends bonus points from the user wallet with strict validation and audit logging
   */
  public async spendBonusPoints(
    userId: string,
    amount: number,
    category: string,
    description: string,
    metadata?: Record<string, any>
  ): Promise<{ success: boolean; balanceAfter: number; error?: string }> {
    const user = userStore.findById(userId);
    if (!user) {
      return { success: false, balanceAfter: 0, error: 'Пользователь не найден' };
    }

    const currentBalance = typeof user.bonusBalance === 'number' ? user.bonusBalance : 0;
    const cleanAmount = Math.round(amount * 100) / 100;

    if (cleanAmount <= 0) {
      return { success: false, balanceAfter: currentBalance, error: 'Сумма списания должна быть больше нуля' };
    }

    if (currentBalance < cleanAmount) {
      return { 
        success: false, 
        balanceAfter: currentBalance, 
        error: `Недостаточно баллов на балансе (доступно: ${currentBalance}, требуется: ${cleanAmount})` 
      };
    }

    const newBalance = Math.round((currentBalance - cleanAmount) * 100) / 100;
    const now = new Date().toISOString();

    // 1. Update user bonus balance
    userStore.updateUserBonusBalance(userId, newBalance);

    // 2. Insert debit transaction
    const txId = `tx-spend-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const tx: BonusTransaction = {
      id: txId,
      userId,
      amount: -cleanAmount,
      balanceAfter: newBalance,
      type: 'debit',
      category,
      description,
      metadata: metadata || {},
      createdAt: now
    };

    this.transactionsCache.unshift(tx);
    this.saveTransactionsJson();

    if (isPostgresConfigured()) {
      try {
        await query(
          `INSERT INTO bonus_transactions (id, user_id, amount, balance_after, type, category, description, metadata, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [tx.id, tx.userId, tx.amount, tx.balanceAfter, tx.type, tx.category, tx.description, JSON.stringify(tx.metadata || {}), tx.createdAt]
        );
      } catch (err: any) {
        console.error(`[BonusService] PG debit transaction insert error:`, err.message);
      }
    }

    console.log(`[BonusService] Deducted ${cleanAmount} points from ${user.email} (${category}). New balance: ${newBalance}`);

    return {
      success: true,
      balanceAfter: newBalance
    };
  }

  /**
   * Credits bonus points to a user's wallet (e.g. from selling a preset on the Marketplace)
   */
  public async creditBonusPoints(
    userId: string,
    amount: number,
    category: string,
    description: string,
    metadata?: Record<string, any>
  ): Promise<{ success: boolean; balanceAfter: number; error?: string }> {
    const user = userStore.findById(userId);
    if (!user) {
      return { success: false, balanceAfter: 0, error: 'Пользователь не найден' };
    }

    const currentBalance = typeof user.bonusBalance === 'number' ? user.bonusBalance : 0;
    const cleanAmount = Math.round(amount * 100) / 100;

    if (cleanAmount <= 0) {
      return { success: false, balanceAfter: currentBalance, error: 'Сумма начисления должна быть больше нуля' };
    }

    const newBalance = Math.round((currentBalance + cleanAmount) * 100) / 100;
    const now = new Date().toISOString();

    userStore.updateUserBonusBalance(userId, newBalance);

    const txId = `tx-credit-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const tx: BonusTransaction = {
      id: txId,
      userId,
      amount: cleanAmount,
      balanceAfter: newBalance,
      type: 'credit',
      category,
      description,
      metadata: metadata || {},
      createdAt: now
    };

    this.transactionsCache.unshift(tx);
    if (this.transactionsCache.length > 5000) {
      this.transactionsCache = this.transactionsCache.slice(0, 5000);
    }
    this.saveTransactionsJson();

    if (isPostgresConfigured()) {
      try {
        await query(
          `INSERT INTO bonus_transactions (id, user_id, amount, balance_after, type, category, description, metadata, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [tx.id, tx.userId, tx.amount, tx.balanceAfter, tx.type, tx.category, tx.description, JSON.stringify(tx.metadata || {}), tx.createdAt]
        );
      } catch (err: any) {
        console.error(`[BonusService] PG credit transaction insert error:`, err.message);
      }
    }

    console.log(`[BonusService] Credited +${cleanAmount} points to ${user.email} (${category}). New balance: ${newBalance}`);

    return {
      success: true,
      balanceAfter: newBalance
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
        error: `Недостаточно баллов на балансе (доступно: ${currentBalance}, требуется: ${effectiveCost}). Пополните баланс на недостающую сумму: ${missingPoints} ₽.` 
      };
    }

    const planName = targetRole === 'pro' ? 'PRO' : 'Plus (Расширенный)';
    const spendRes = await this.spendBonusPoints(
      userId,
      effectiveCost,
      'tariff_redemption',
      `Активация тарифа «${planName}» на 30 дней за баллы (-${effectiveCost})`,
      { targetRole, planName, welcomeDiscount: targetRole === 'plus' && effectiveCost === 250 }
    );

    if (!spendRes.success) {
      return { success: false, balanceAfter: currentBalance, message: '', error: spendRes.error };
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
      message: `Поздравляем! Тариф «${planName}» успешно подключен на 30 дней. Списано ${effectiveCost} баллов.`
    };
  }
}

export const bonusService = new BonusService();

