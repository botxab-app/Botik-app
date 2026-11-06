import { BonusWalletStatus, RobokassaOrderItem } from '../types/bonus';
import { User } from '../types/auth';

class BonusApiService {
  /**
   * Fetches full status of user's bonus wallet, activities, transactions and Robokassa orders
   */
  public async getStatus(): Promise<BonusWalletStatus | null> {
    try {
      const res = await fetch('/api/bonus/status', {
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include'
      });
      if (!res.ok) return null;
      const json = await res.json();
      return json.success ? json.data : null;
    } catch (e) {
      console.warn('[BonusApi] getStatus error:', e);
      return null;
    }
  }

  /**
   * Completes the "READ_GUIDE" activity (+30 points) upon studying the Knowledge Base
   */
  public async readGuide(): Promise<{
    success: boolean;
    message?: string;
    user?: User;
    data?: BonusWalletStatus;
    result?: { awarded: boolean; points: number; newBalance: number; message: string };
  }> {
    try {
      const res = await fetch('/api/bonus/read-guide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include'
      });
      const json = await res.json();
      return json;
    } catch (e: any) {
      return { success: false, message: e.message || 'Ошибка соединения' };
    }
  }

  /**
   * Redeems bonus points to activate or extend a subscription plan (Plus or PRO)
   */
  public async redeemTariff(
    planId: 'plus' | 'pro',
    points?: number
  ): Promise<{
    success: boolean;
    message?: string;
    error?: string;
    requiredPoints?: number;
    missingPoints?: number;
    user?: User;
    walletStatus?: BonusWalletStatus;
  }> {
    try {
      const res = await fetch('/api/bonus/redeem-tariff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ planId, points })
      });
      const json = await res.json();
      return json;
    } catch (e: any) {
      return { success: false, error: e.message || 'Ошибка соединения' };
    }
  }

  /**
   * Creates a Robokassa top-up order with 54-ФЗ Receipt and SHA512 SignatureValue
   */
  public async createTopUpOrder(
    amountRub: number,
    targetPlan?: 'plus' | 'pro' | null
  ): Promise<{
    success: boolean;
    order?: RobokassaOrderItem;
    paymentUrl?: string;
    error?: string;
  }> {
    try {
      const res = await fetch('/api/bonus/topup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ amountRub, targetPlan: targetPlan || null })
      });
      const json = await res.json();
      return json;
    } catch (e: any) {
      return { success: false, error: e.message || 'Ошибка соединения с сервером' };
    }
  }

  /**
   * Verifies the status of a Robokassa order by InvId
   */
  public async verifyOrder(
    invId: number,
    simulateTestConfirm = false
  ): Promise<{
    success: boolean;
    paid?: boolean;
    stateCode?: number;
    order?: RobokassaOrderItem;
    planActivated?: boolean;
    activatedPlanName?: string;
    message?: string;
    error?: string;
    user?: User;
    walletStatus?: BonusWalletStatus;
  }> {
    try {
      const res = await fetch('/api/bonus/verify-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ invId, simulateTestConfirm })
      });
      const json = await res.json();
      return json;
    } catch (e: any) {
      return { success: false, error: e.message || 'Ошибка проверки статуса платежа' };
    }
  }
}

export const bonusApiService = new BonusApiService();
