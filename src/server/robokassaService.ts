import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { query, isPostgresConfigured } from './db';
import { bonusService } from './bonusService';
import { userStore } from './userStore';
import { notificationDispatcher } from './notifications/notificationDispatcher';
import { auditLogService } from './auditLogService';
import { RobokassaOrderItem } from '../types/bonus';

const ALLOWED_HASH_ALGOS = new Set(['md5', 'ripemd160', 'sha1', 'sha256', 'sha384', 'sha512']);

/**
 * RFC 3986 strict URL-encoding matching Robokassa & Python urllib.parse.quote
 * (encodes !, ', (, ), * as %21, %27, %28, %29, %2A).
 */
export function robokassaUrlEncode(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) =>
    '%' + c.charCodeAt(0).toString(16).toUpperCase()
  );
}

export interface RobokassaRuntimeConfig {
  merchantLogin: string;
  password1: string;
  password2: string;
  isTest: boolean;
  hashAlgo: string;
  tax: string;
  sno: string;
  configured: boolean;
}

class RobokassaService {
  private ordersFilePath: string;
  private ordersCache: Map<number, RobokassaOrderItem> = new Map();
  private orderLocks: Map<number, Promise<void>> = new Map();
  private lastInvId = 100000;

  private async withOrderLock<T>(invId: number, fn: () => Promise<T>): Promise<T> {
    const prev = this.orderLocks.get(invId) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current, () => current);
    this.orderLocks.set(invId, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.orderLocks.get(invId) === tail) {
        this.orderLocks.delete(invId);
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
    this.ordersFilePath = path.join(stateDir, 'robokassa_orders.json');
    this.loadOrdersJson();
  }

  public getRuntimeConfig(): RobokassaRuntimeConfig {
    const merchantLogin = (process.env.ROBOKASSA_LOGIN || '').trim();
    const isTestRaw = (process.env.ROBOKASSA_IS_TEST ?? '0').trim().toLowerCase();
    const isTest = isTestRaw === '1' || isTestRaw === 'true' || isTestRaw === 'yes';

    const rawAlgo = (process.env.ROBOKASSA_HASH_ALGO || 'sha512').trim().toLowerCase();
    const hashAlgo = ALLOWED_HASH_ALGOS.has(rawAlgo) ? rawAlgo : 'sha512';

    const password1 = isTest
      ? (process.env.ROBOKASSA_TEST_PASSWORD_1 || process.env.ROBOKASSA_PASSWORD_1 || '').trim()
      : (process.env.ROBOKASSA_PASSWORD_1 || '').trim();

    const password2 = isTest
      ? (process.env.ROBOKASSA_TEST_PASSWORD_2 || process.env.ROBOKASSA_PASSWORD_2 || '').trim()
      : (process.env.ROBOKASSA_PASSWORD_2 || '').trim();

    const tax = (process.env.ROBOKASSA_TAX || 'none').trim();
    const sno = (process.env.ROBOKASSA_SNO || '').trim();

    const configured = Boolean(merchantLogin && password1 && password2);

    return {
      merchantLogin,
      password1,
      password2,
      isTest,
      hashAlgo,
      tax,
      sno,
      configured
    };
  }

  private loadOrdersJson(): void {
    try {
      if (fs.existsSync(this.ordersFilePath)) {
        const raw = fs.readFileSync(this.ordersFilePath, 'utf-8');
        const list: RobokassaOrderItem[] = JSON.parse(raw);
        if (Array.isArray(list)) {
          for (const item of list) {
            if (item && typeof item.invId === 'number') {
              this.ordersCache.set(item.invId, item);
              if (item.invId > this.lastInvId) {
                this.lastInvId = item.invId;
              }
            }
          }
        }
      }
    } catch (e: any) {
      console.error('[RobokassaService] Failed to load robokassa_orders.json:', e?.message);
    }
  }

  private saveOrdersJson(): void {
    const list = Array.from(this.ordersCache.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    const tempPath = `${this.ordersFilePath}.tmp.${Date.now()}`;
    try {
      fs.writeFileSync(tempPath, JSON.stringify(list.slice(0, 2000), null, 2), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tempPath, this.ordersFilePath);
    } catch (err: any) {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch (_) {}
      console.error('[RobokassaService] Failed to write robokassa_orders.json:', err?.message);
    }
  }

  private generateNextInvId(): number {
    // Robokassa InvId must be a unique positive 32-bit integer (1 .. 2147483647)
    const timePart = Math.floor((Date.now() % 1_000_000_000) / 100) + 100000;
    const candidate = Math.max(this.lastInvId + 1, timePart);
    this.lastInvId = candidate;
    return candidate;
  }

  /**
   * Builds compact 54-ФЗ Receipt JSON string for Robokassa
   */
  public buildReceiptJson(amountRub: number, pointsToCredit: number, customItemName?: string): string {
    const cfg = this.getRuntimeConfig();
    const cleanSum = Number(amountRub.toFixed(2));
    const itemName = (
      customItemName || `Пополнение бонусного кошелька BOTIK (${pointsToCredit} баллов)`
    ).slice(0, 128);

    const receiptObj: Record<string, any> = {};
    if (cfg.sno) {
      receiptObj.sno = cfg.sno;
    }
    receiptObj.items = [
      {
        name: itemName,
        quantity: 1,
        sum: cleanSum,
        tax: cfg.tax || 'none',
        payment_method: 'full_payment',
        payment_object: 'service'
      }
    ];
    return JSON.stringify(receiptObj);
  }

  /**
   * Computes SignatureValue for payment creation:
   * MerchantLogin:OutSum:InvId:EncodedReceipt:Password1[:Shp_a=1:Shp_b=2]
   */
  public calculatePaymentSignature(params: {
    merchantLogin: string;
    outSumFormatted: string;
    invId: number;
    encodedReceipt: string;
    password1: string;
    hashAlgo: string;
    shpParams?: Record<string, string>;
  }): { signature: string; signatureBaseWithoutPassword: string } {
    const { merchantLogin, outSumFormatted, invId, encodedReceipt, password1, hashAlgo, shpParams } = params;
    const shpTail = this.formatShpParams(shpParams);
    const baseString = `${merchantLogin}:${outSumFormatted}:${invId}:${encodedReceipt}:${password1}${shpTail ? `:${shpTail}` : ''}`;
    const maskedString = `${merchantLogin}:${outSumFormatted}:${invId}:${encodedReceipt}:<Пароль#1>${shpTail ? `:${shpTail}` : ''}`;

    const signature = crypto
      .createHash(hashAlgo)
      .update(baseString, 'utf8')
      .digest('hex');

    return { signature, signatureBaseWithoutPassword: maskedString };
  }

  /**
   * Verifies ResultURL SignatureValue in constant time using Password #2:
   * OutSum:InvId:Password2[:Shp_a=1:Shp_b=2]
   */
  public verifyResultSignature(params: {
    outSumRaw: string;
    invIdRaw: string;
    signatureValueRaw: string;
    shpParams?: Record<string, string>;
  }): boolean {
    const cfg = this.getRuntimeConfig();
    if (!cfg.configured || !cfg.password2) return false;

    const { outSumRaw, invIdRaw, signatureValueRaw, shpParams } = params;
    if (!outSumRaw || !invIdRaw || !signatureValueRaw) return false;

    const shpTail = this.formatShpParams(shpParams);
    const baseString = `${outSumRaw}:${invIdRaw}:${cfg.password2}${shpTail ? `:${shpTail}` : ''}`;

    const expectedHex = crypto
      .createHash(cfg.hashAlgo)
      .update(baseString, 'utf8')
      .digest('hex')
      .toLowerCase();

    const receivedHex = String(signatureValueRaw).trim().toLowerCase();

    const expectedBuf = Buffer.from(expectedHex, 'utf8');
    const receivedBuf = Buffer.from(receivedHex, 'utf8');

    if (expectedBuf.length !== receivedBuf.length) {
      return false;
    }

    return crypto.timingSafeEqual(expectedBuf, receivedBuf);
  }

  private formatShpParams(shpParams?: Record<string, string>): string {
    if (!shpParams) return '';
    const keys = Object.keys(shpParams)
      .filter((k) => k.startsWith('Shp_'))
      .sort();
    if (keys.length === 0) return '';
    return keys.map((k) => `${k}=${shpParams[k]}`).join(':');
  }

  /**
   * Creates a new top-up order and generates a signed Robokassa payment URL with 54-ФЗ Receipt
   */
  public async createTopUpOrder(params: {
    userId: string;
    amountRub: number;
    targetPlan?: 'plus' | 'pro' | null;
  }): Promise<{
    success: boolean;
    order?: RobokassaOrderItem;
    paymentUrl?: string;
    error?: string;
  }> {
    const cfg = this.getRuntimeConfig();
    if (!cfg.configured) {
      return {
        success: false,
        error: 'Сервис оплаты Робокасса не настроен на сервере (проверьте ROBOKASSA_LOGIN и пароли в окружении).'
      };
    }

    const user = userStore.findById(params.userId);
    if (!user) {
      return { success: false, error: 'Пользователь не найден' };
    }

    const cleanAmount = Math.round(Number(params.amountRub) * 100) / 100;
    if (!Number.isFinite(cleanAmount) || cleanAmount < 1 || cleanAmount > 500000) {
      return { success: false, error: 'Сумма пополнения должна быть от 1 до 500 000 ₽' };
    }

    const pointsToCredit = Math.round(cleanAmount);
    const invId = this.generateNextInvId();
    const outSumFormatted = cleanAmount.toFixed(2);
    const description = `Пополнение бонусного кошелька BOTIK (${pointsToCredit} баллов)`;
    const receiptJson = this.buildReceiptJson(cleanAmount, pointsToCredit, description);
    const encodedReceipt = robokassaUrlEncode(receiptJson);

    const { signature } = this.calculatePaymentSignature({
      merchantLogin: cfg.merchantLogin,
      outSumFormatted,
      invId,
      encodedReceipt,
      password1: cfg.password1,
      hashAlgo: cfg.hashAlgo
    });

    // Assemble GET URL for https://auth.robokassa.ru/Merchant/Index.aspx
    // Note: URLSearchParams automatically URL-encodes `encodedReceipt` a second time, as required by Robokassa GET links.
    const searchParams = new URLSearchParams();
    searchParams.set('MerchantLogin', cfg.merchantLogin);
    searchParams.set('OutSum', outSumFormatted);
    searchParams.set('InvId', String(invId));
    searchParams.set('Description', description);
    searchParams.set('Culture', 'ru');
    if (user.email) {
      searchParams.set('Email', user.email);
    }
    if (cfg.isTest) {
      searchParams.set('IsTest', '1');
    }
    searchParams.set('SignatureValue', signature);
    searchParams.set('Receipt', encodedReceipt);

    const paymentUrl = `https://auth.robokassa.ru/Merchant/Index.aspx?${searchParams.toString()}`;
    const now = new Date().toISOString();

    const order: RobokassaOrderItem = {
      invId,
      userId: user.id,
      amountRub: cleanAmount,
      pointsToCredit,
      status: 'pending',
      isTest: cfg.isTest,
      description,
      targetPlan: params.targetPlan || null,
      paymentUrl,
      createdAt: now
    };

    this.ordersCache.set(invId, order);
    this.saveOrdersJson();

    if (isPostgresConfigured()) {
      try {
        await query(
          `INSERT INTO robokassa_orders (inv_id, user_id, user_email, amount_rub, points_to_credit, status, is_test, description, target_plan, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            order.invId,
            order.userId,
            user.email,
            order.amountRub,
            order.pointsToCredit,
            order.status,
            order.isTest,
            order.description,
            order.targetPlan,
            order.createdAt
          ]
        );
      } catch (err: any) {
        console.error('[RobokassaService] PG order insert error:', err?.message);
      }
    }

    return {
      success: true,
      order,
      paymentUrl
    };
  }

  /**
   * Retrieves an order by InvId from memory or PostgreSQL
   */
  public async getOrderByInvId(invId: number): Promise<RobokassaOrderItem | null> {
    if (this.ordersCache.has(invId)) {
      return this.ordersCache.get(invId)!;
    }

    if (isPostgresConfigured()) {
      try {
        const res = await query<any>(
          `SELECT inv_id, user_id, amount_rub, points_to_credit, status, is_test, description, target_plan, created_at, paid_at
           FROM robokassa_orders WHERE inv_id = $1`,
          [invId]
        );
        if (res.rows.length > 0) {
          const r = res.rows[0];
          const item: RobokassaOrderItem = {
            invId: Number(r.inv_id),
            userId: r.user_id,
            amountRub: parseFloat(r.amount_rub),
            pointsToCredit: parseFloat(r.points_to_credit),
            status: r.status,
            isTest: Boolean(r.is_test),
            description: r.description,
            targetPlan: r.target_plan || null,
            createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
            paidAt: r.paid_at ? new Date(r.paid_at).toISOString() : undefined
          };
          // Пока шёл запрос к PG, параллельный вызов (ResultURL и проверка статуса из браузера) мог уже
          // положить этот заказ в кеш. Возвращаем ОДИН объект на счёт — иначе оба вызова видели
          // status='pending' на разных объектах и баллы зачислялись дважды.
          const raced = this.ordersCache.get(item.invId);
          if (raced) return raced;
          this.ordersCache.set(item.invId, item);
          return item;
        }
      } catch (err: any) {
        console.warn('[RobokassaService] PG getOrderByInvId error:', err?.message);
      }
    }

    return null;
  }

  /**
   * Lists recent orders for a user
   */
  public async getUserOrders(userId: string, limit = 10): Promise<RobokassaOrderItem[]> {
    if (isPostgresConfigured()) {
      try {
        const res = await query<any>(
          `SELECT inv_id, user_id, amount_rub, points_to_credit, status, is_test, description, target_plan, created_at, paid_at
           FROM robokassa_orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
          [userId, limit]
        );
        if (res.rows.length > 0) {
          return res.rows.map((r) => {
            const cached = this.ordersCache.get(Number(r.inv_id));
            return {
              invId: Number(r.inv_id),
              userId: r.user_id,
              amountRub: parseFloat(r.amount_rub),
              pointsToCredit: parseFloat(r.points_to_credit),
              status: r.status,
              isTest: Boolean(r.is_test),
              description: r.description,
              targetPlan: r.target_plan || null,
              paymentUrl: cached?.paymentUrl,
              createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
              paidAt: r.paid_at ? new Date(r.paid_at).toISOString() : undefined
            };
          });
        }
      } catch (_) {}
    }

    return Array.from(this.ordersCache.values())
      .filter((o) => o.userId === userId)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, limit);
  }

  /**
   * Idempotently marks an order as paid, credits bonus points to the user's wallet,
   * and optionally activates the target subscription if requested and balance is now sufficient.
   */
  public async fulfillPaidOrder(order: RobokassaOrderItem): Promise<{
    alreadyPaid: boolean;
    order: RobokassaOrderItem;
    newBalance: number;
    planActivated?: boolean;
    activatedPlanName?: string;
  }> {
    return this.withOrderLock(order.invId, async () => {
      const latestOrder = this.ordersCache.get(order.invId) || order;
      if (latestOrder.status === 'paid') {
        const user = userStore.findById(latestOrder.userId);
        return {
          alreadyPaid: true,
          order: latestOrder,
          newBalance: user?.bonusBalance || 0
        };
      }

      const now = new Date().toISOString();

      if (isPostgresConfigured()) {
        try {
          // Атомарно: только если заказ ещё не оплачен. Защищает от двойного зачисления, если запросы
          // обработали разные процессы Node (или объект заказа в памяти устарел).
          const upd = await query<any>(
            `UPDATE robokassa_orders SET status = 'paid', paid_at = $1 WHERE inv_id = $2 AND status <> 'paid' RETURNING inv_id`,
            [now, latestOrder.invId]
          );
          const rowExists = await query<any>(`SELECT 1 FROM robokassa_orders WHERE inv_id = $1`, [latestOrder.invId]);
          if (rowExists.rows.length > 0 && upd.rows.length === 0) {
            latestOrder.status = 'paid';
            const user = userStore.findById(latestOrder.userId);
            return { alreadyPaid: true, order: latestOrder, newBalance: user?.bonusBalance || 0 };
          }
        } catch (err: any) {
          console.error('[RobokassaService] PG update order paid error:', err?.message);
        }
      }

      latestOrder.status = 'paid';
      latestOrder.paidAt = now;
      this.ordersCache.set(latestOrder.invId, latestOrder);
      this.saveOrdersJson();

      // Credit bonus points to user's wallet with deterministic idempotency key
      const creditRes = await bonusService.creditBonusPoints(
        latestOrder.userId,
        latestOrder.pointsToCredit,
        'robokassa_topup',
        `Пополнение баланса через Робокассу (Счёт №${latestOrder.invId}, +${latestOrder.pointsToCredit} баллов)`,
        {
          invId: latestOrder.invId,
          amountRub: latestOrder.amountRub,
          isTest: latestOrder.isTest,
          targetPlan: latestOrder.targetPlan
        },
        `robokassa_topup:${latestOrder.invId}`
      );

      let finalBalance = creditRes.balanceAfter;
      let planActivated = false;
      let activatedPlanName: string | undefined;

      // If the user initiated top-up specifically to connect a subscription (Plus or PRO),
      // check if their balance now covers the subscription and auto-activate it!
      if (!creditRes.deduplicated && (latestOrder.targetPlan === 'plus' || latestOrder.targetPlan === 'pro')) {
        const redeemRes = await bonusService.redeemTariff(latestOrder.userId, latestOrder.targetPlan);
        if (redeemRes.success) {
          finalBalance = redeemRes.balanceAfter;
          planActivated = true;
          activatedPlanName = latestOrder.targetPlan === 'pro' ? 'PRO' : 'Plus (Расширенный)';
        }
      }

      auditLogService.record({
        action: 'robokassa.payment_confirmed',
        actorUserId: latestOrder.userId,
        targetId: String(latestOrder.invId),
        outcome: 'success',
        metadata: {
          amountRub: latestOrder.amountRub,
          pointsToCredit: latestOrder.pointsToCredit,
          isTest: latestOrder.isTest,
          planActivated,
          deduplicated: Boolean(creditRes.deduplicated),
        },
      });

      // Dispatch notification to user
      try {
        await notificationDispatcher.emitEvent({
          botId: 'system',
          userId: latestOrder.userId,
          category: 'system',
          severity: 'info',
          title: planActivated
            ? `Баланс пополнен и подключен тариф ${activatedPlanName}!`
            : `Бонусный кошелек пополнен (+${latestOrder.pointsToCredit} баллов)`,
          message: planActivated
            ? `Оплата по счёту №${latestOrder.invId} (${latestOrder.amountRub} ₽) успешно получена. Начислено +${latestOrder.pointsToCredit} баллов и автоматически подключена подписка «${activatedPlanName}» на 30 дней!`
            : `Оплата через Робокассу по счёту №${latestOrder.invId} на сумму ${latestOrder.amountRub} ₽ успешно зачислена. Ваш баланс: ${finalBalance} баллов.`,
          details: {
            'Номер счёта': String(latestOrder.invId),
            'Сумма': `${latestOrder.amountRub} ₽`,
            'Начислено': `+${latestOrder.pointsToCredit} баллов`,
            'Текущий баланс': `${finalBalance} баллов`
          }
        });
      } catch (_) {}

      return {
        alreadyPaid: false,
        order: latestOrder,
        newBalance: finalBalance,
        planActivated,
        activatedPlanName
      };
    });
  }

  /**
   * Handles incoming ResultURL notification from Robokassa
   */
  public async handleResultUrlWebhook(payload: Record<string, any>): Promise<{
    httpStatus: number;
    responseBody: string;
  }> {
    const outSumRaw = String(payload.OutSum ?? payload.out_sum ?? '').trim();
    const invIdRaw = String(payload.InvId ?? payload.inv_id ?? '').trim();
    const signatureValueRaw = String(payload.SignatureValue ?? payload.crc ?? '').trim();

    if (!outSumRaw || !invIdRaw || !signatureValueRaw) {
      return { httpStatus: 400, responseBody: 'Bad Request: Missing required parameters' };
    }

    const shpParams: Record<string, string> = {};
    for (const [k, v] of Object.entries(payload)) {
      if (k.startsWith('Shp_') && v !== undefined && v !== null) {
        shpParams[k] = String(v);
      }
    }

    // 1. Constant-time signature verification with Password #2
    const isValidSig = this.verifyResultSignature({
      outSumRaw,
      invIdRaw,
      signatureValueRaw,
      shpParams
    });

    if (!isValidSig) {
      console.warn(`[Robokassa ResultURL] Invalid signature for InvId=${invIdRaw}, OutSum=${outSumRaw}`);
      return { httpStatus: 400, responseBody: 'Bad sign' };
    }

    const invId = parseInt(invIdRaw, 10);
    if (!Number.isFinite(invId) || invId <= 0) {
      return { httpStatus: 400, responseBody: 'Invalid InvId' };
    }

    // 2. Find order by InvId and verify expected OutSum
    const order = await this.getOrderByInvId(invId);
    if (!order) {
      console.warn(`[Robokassa ResultURL] Order not found for InvId=${invId}`);
      return { httpStatus: 400, responseBody: 'Order not found' };
    }

    const receivedSum = parseFloat(outSumRaw);
    if (!Number.isFinite(receivedSum) || Math.abs(receivedSum - order.amountRub) > 0.01) {
      console.warn(
        `[Robokassa ResultURL] OutSum mismatch for InvId=${invId}: expected ${order.amountRub}, got ${outSumRaw}`
      );
      return { httpStatus: 400, responseBody: 'OutSum mismatch' };
    }

    // 3. Idempotently mark order paid and credit points
    await this.fulfillPaidOrder(order);

    // 4. Respond with exact string OK{InvId}
    return {
      httpStatus: 200,
      responseBody: `OK${invId}`
    };
  }

  /**
   * Queries Robokassa OpStateExt XML WebService to verify invoice status directly with Robokassa
   */
  public async verifyOrderWithRobokassaApi(invId: number): Promise<{
    paid: boolean;
    stateCode?: number;
    order?: RobokassaOrderItem | null;
    newBalance?: number;
    planActivated?: boolean;
    activatedPlanName?: string;
    error?: string;
  }> {
    const order = await this.getOrderByInvId(invId);
    if (!order) {
      return { paid: false, error: 'Заказ не найден' };
    }

    if (order.status === 'paid') {
      const user = userStore.findById(order.userId);
      return {
        paid: true,
        stateCode: 100,
        order,
        newBalance: user?.bonusBalance || 0
      };
    }

    const cfg = this.getRuntimeConfig();
    if (!cfg.configured) {
      return { paid: false, order, error: 'Робокасса не настроена' };
    }

    try {
      const sigBase = `${cfg.merchantLogin}:${invId}:${cfg.password2}`;
      const signature = crypto.createHash(cfg.hashAlgo).update(sigBase, 'utf8').digest('hex');

      const url = new URL('https://auth.robokassa.ru/Merchant/WebService/Service.asmx/OpStateExt');
      url.searchParams.set('MerchantLogin', cfg.merchantLogin);
      url.searchParams.set('InvoiceID', String(invId));
      url.searchParams.set('Signature', signature);
      if (order.isTest) {
        url.searchParams.set('IsTest', '1');
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      const response = await fetch(url.toString(), { method: 'GET', signal: controller.signal }).finally(() =>
        clearTimeout(timeout)
      );
      const xmlText = await response.text();

      // Parse <Result><Code>0</Code></Result> and <State><Code>100</Code></State>
      const stateMatch = xmlText.match(/<State>[\s\S]*?<Code>(\d+)<\/Code>[\s\S]*?<\/State>/i);
      const stateCode = stateMatch ? parseInt(stateMatch[1], 10) : undefined;

      // State Code 100 in Robokassa means payment succeeded and processed
      if (stateCode === 100) {
        const fulfilled = await this.fulfillPaidOrder(order);
        return {
          paid: true,
          stateCode,
          order: fulfilled.order,
          newBalance: fulfilled.newBalance,
          planActivated: fulfilled.planActivated,
          activatedPlanName: fulfilled.activatedPlanName
        };
      }

      return {
        paid: false,
        stateCode,
        order
      };
    } catch (err: any) {
      return {
        paid: false,
        order,
        error: err?.message || 'Ошибка запроса статуса в Робокассе'
      };
    }
  }
}

export const robokassaService = new RobokassaService();
