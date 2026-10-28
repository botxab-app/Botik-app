import { BonusWalletStatus } from '../types/bonus';
import { User } from '../types/auth';

class BonusApiService {
  /**
   * Fetches full status of user's bonus wallet, activities and transactions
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
   * Redeems bonus points to activate or discount a subscription plan
   */
  public async redeemTariff(
    planId: 'plus' | 'pro',
    points: number
  ): Promise<{ success: boolean; message?: string; error?: string; user?: User; walletStatus?: BonusWalletStatus }> {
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
}

export const bonusApiService = new BonusApiService();
