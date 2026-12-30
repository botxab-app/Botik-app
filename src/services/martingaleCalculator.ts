import { AntigeilRiskMode, GridProjectionStep, SimulationResult } from '../types/bot';

export const ANTIGEIL_RISK_LIMITS = {
  low: {
    pMin: 0.5,
    pMax: 5.0,
    pDefault: 1.5,
    zMin: 0.2,
    zMax: 5.0,
    zDefault: 0.8,
    cMin: 0.1,
    cMax: 1.0,
    cDefault: 0.8,
    maxSteps: 0, // без искусственного ограничения — до исчерпания кошелька E
  },
  high: {
    pMin: 5.0,
    pMax: 20.0,
    pDefault: 5.0,
    zMin: 5.0,
    zMax: 30.0,
    zDefault: 5.0,
    cMin: 1.0,
    cMax: 1.0,
    cDefault: 1.0,
    maxSteps: 4, // Старт + 4 усреднения = 5 покупок по 20%
    startPct: 0.20,
  },
} as const;

export function normalizeAntigeilRiskMode(raw: unknown): AntigeilRiskMode {
  return String(raw ?? '').trim().toLowerCase() === 'high' ? 'high' : 'low';
}

export function getAntigeilStartPercent(E: number, riskMode: AntigeilRiskMode = 'low'): number {
  if (riskMode === 'high') {
    return ANTIGEIL_RISK_LIMITS.high.startPct;
  }
  if (E >= 50000) {
    return 0.05;
  }
  if (E >= 10000) {
    return 0.10;
  }
  return 0.20;
}

function clampRounded(val: number, min: number, max: number, decimals: number = 2): number {
  const clamped = Math.min(max, Math.max(min, val));
  const factor = 10 ** decimals;
  return Math.round(clamped * factor) / factor;
}

/**
 * Clamps and normalizes Antigeil P / C / Z parameters to the selected risk mode's bounds.
 * In 'high' mode, C is strictly locked to 1.0, P is within [5, 20], and Z is within [5, 30].
 */
export function normalizeAntigeilParamsForRiskMode(
  riskMode: AntigeilRiskMode,
  params: { P?: number; C?: number; Z?: number },
  options?: { resetLowCFromLocked?: boolean }
): { riskMode: AntigeilRiskMode; P: number; C: number; Z: number } {
  const mode = normalizeAntigeilRiskMode(riskMode);
  const limits = ANTIGEIL_RISK_LIMITS[mode];

  const rawP = Number.isFinite(Number(params.P)) ? Number(params.P) : limits.pDefault;
  const rawZ = Number.isFinite(Number(params.Z)) ? Number(params.Z) : limits.zDefault;
  const rawC = Number.isFinite(Number(params.C)) ? Number(params.C) : limits.cDefault;

  if (mode === 'high') {
    return {
      riskMode: 'high',
      P: clampRounded(rawP, limits.pMin, limits.pMax, 2),
      C: 1.0,
      Z: clampRounded(rawZ, limits.zMin, limits.zMax, 2),
    };
  }

  const nextC =
    options?.resetLowCFromLocked && Math.abs(rawC - 1.0) < 1e-6
      ? limits.cDefault
      : clampRounded(rawC, limits.cMin, limits.cMax, 2);

  return {
    riskMode: 'low',
    P: clampRounded(rawP, limits.pMin, limits.pMax, 2),
    C: nextC,
    Z: clampRounded(rawZ, limits.zMin, limits.zMax, 2),
  };
}

/**
 * Calculates initial capital M in rubles based on wallet E, price, lot size, and risk mode.
 * Matches Python LongBot.calculate_initial_m() internal Martingale mathematics.
 */
export function calculateInitialCapital(
  E: number,
  currentPrice: number,
  lotSize: number = 1,
  riskMode: AntigeilRiskMode = 'low'
): number | null {
  if (E <= 0 || currentPrice <= 0 || lotSize <= 0) return null;

  const pct = getAntigeilStartPercent(E, riskMode);
  const target = E * pct;
  const oneLotCost = lotSize * currentPrice;
  if (oneLotCost <= 0) return null;
  if (oneLotCost > E) return null;

  let lots = Math.max(1, Math.round(target / oneLotCost));
  if (lots * oneLotCost > E) {
    lots = Math.floor(E / oneLotCost);
    if (lots <= 0) return null;
  }
  return lots * oneLotCost;
}

/**
 * Calculates the exact minimum wallet budget E required to purchase at least 1 lot
 * within the strategy's risk rules.
 */
export function calculateMinRequiredBudget(
  currentPrice: number,
  lotSize: number = 1,
  riskMode: AntigeilRiskMode = 'low'
): number {
  const minLotCost = currentPrice * lotSize;
  if (minLotCost <= 0) return 0;

  if (riskMode === 'high') {
    return Math.ceil(minLotCost / ANTIGEIL_RISK_LIMITS.high.startPct);
  }

  // Tier 1: E < 10000, 20% limit -> requires E >= minLotCost / 0.20
  const reqTier1 = minLotCost / 0.20;
  if (reqTier1 < 10000) {
    return Math.ceil(reqTier1);
  }

  // Tier 2: 10000 <= E < 50000, 10% limit -> requires E >= minLotCost / 0.10
  const reqTier2 = minLotCost / 0.10;
  if (reqTier2 < 50000) {
    return Math.ceil(reqTier2);
  }

  // Tier 3: E >= 50000, 5% limit -> requires E >= minLotCost / 0.05
  const reqTier3 = minLotCost / 0.05;
  return Math.ceil(reqTier3);
}

/**
 * Generates a full grid projection of additions under the Martingale strategy.
 * Useful for user visual preview, safety checks, and step-by-step ladder view.
 */
export function simulateMartingaleGrid(
  ticker: string,
  E: number,
  C: number,
  P: number,
  Z: number,
  currentPrice: number,
  lotSize: number = 1,
  riskMode: AntigeilRiskMode = 'low'
): SimulationResult {
  const mode = normalizeAntigeilRiskMode(riskMode);

  if (E <= 0 || currentPrice <= 0 || lotSize <= 0) {
    return {
      maxSteps: 0,
      maxDropAllowedPct: 0,
      initialM: 0,
      firstQuantity: 0,
      firstCost: 0,
      steps: [],
      warning: 'Укажите корректный бюджет и цену акции',
      isViable: false,
    };
  }

  const minLotCost = lotSize * currentPrice;
  if (minLotCost > E) {
    return {
      maxSteps: 0,
      maxDropAllowedPct: 0,
      initialM: 0,
      firstQuantity: 0,
      firstCost: 0,
      steps: [],
      warning: `Бюджета ${E.toLocaleString('ru-RU')} ₽ недостаточно для покупки 1 лота (${lotSize} шт. = ${minLotCost.toFixed(2)} ₽).`,
      isViable: false,
    };
  }

  const pct = getAntigeilStartPercent(E, mode);
  const effectiveBaseC = mode === 'high' ? 1.0 : C;

  const target = E * pct;
  let firstLots = Math.max(1, Math.round(target / minLotCost));
  if (firstLots * minLotCost > E) {
    firstLots = Math.floor(E / minLotCost);
  }
  const firstQuantity = firstLots * lotSize;
  const firstCost = firstQuantity * currentPrice;
  const initialM = firstCost;

  if (firstQuantity <= 0 || firstCost > E) {
    return {
      maxSteps: 0,
      maxDropAllowedPct: 0,
      initialM,
      firstQuantity: 0,
      firstCost: 0,
      steps: [],
      warning: 'Не удалось рассчитать первый шаг покупки.',
      isViable: false,
    };
  }

  const steps: GridProjectionStep[] = [];

  // Step 0: Initial Entry
  let totalQuantity = firstQuantity;
  let totalInvested = firstCost;
  let averagePrice = currentPrice;
  let lastTradeCapital = firstCost;
  let lastTradePrice = currentPrice;
  let simPrice = currentPrice;

  steps.push({
    step: 0,
    label: 'Стартовая покупка',
    price: currentPrice,
    dropFromPrevPct: 0,
    totalDropPct: 0,
    buyLots: firstLots,
    buyQuantity: firstQuantity,
    buyCost: firstCost,
    totalQuantity,
    totalInvested,
    averagePrice,
    takeProfitPrice: averagePrice * (1 + Z / 100.0),
    profitIfHit: (averagePrice * (1 + Z / 100.0) - averagePrice) * totalQuantity,
    walletUsedPct: (totalInvested / E) * 100,
    isAffordable: true,
  });

  let stepNumber = 1;
  const maxSimulationIterations = mode === 'high' ? ANTIGEIL_RISK_LIMITS.high.maxSteps : 20;

  while (stepNumber <= maxSimulationIterations) {
    // Price drops by P% from last trade price
    simPrice = lastTradePrice * (1 - P / 100.0);
    if (simPrice <= 0) break;
    const minRequiredInvest = lotSize * simPrice;

    if (lastTradeCapital <= 0) break;

    const C_min = minRequiredInvest / lastTradeCapital;
    let effective_C = effectiveBaseC;

    if (effectiveBaseC < C_min) {
      if (C_min <= 1.0) {
        effective_C = C_min;
      } else {
        // Even C=1.0 is not enough to buy 1 lot
        break;
      }
    }

    let newCapital = lastTradeCapital * effective_C;
    if (newCapital < minRequiredInvest) {
      newCapital = minRequiredInvest;
    }

    const remainingWallet = E - totalInvested;
    const maxLotsByE = Math.floor(remainingWallet / (lotSize * simPrice));

    if (maxLotsByE <= 0) {
      // Out of wallet budget
      break;
    }

    let possibleLots = Math.floor(newCapital / (lotSize * simPrice));
    if (possibleLots <= 0) {
      possibleLots = 1;
    }
    possibleLots = Math.min(possibleLots, maxLotsByE);

    if (possibleLots <= 0) {
      break;
    }

    const newQuantity = possibleLots * lotSize;
    const actualInvest = newQuantity * simPrice;

    if (totalInvested + actualInvest > E) {
      break;
    }

    totalInvested += actualInvest;
    totalQuantity += newQuantity;
    averagePrice = totalInvested / totalQuantity;
    lastTradeCapital = actualInvest;
    lastTradePrice = simPrice;

    const totalDropPct = ((currentPrice - simPrice) / currentPrice) * 100;
    const targetTakeProfit = averagePrice * (1 + Z / 100.0);
    const profitIfHit = (targetTakeProfit - averagePrice) * totalQuantity;

    steps.push({
      step: stepNumber,
      label: `Усреднение #${stepNumber} (-${P}% падения)`,
      price: simPrice,
      dropFromPrevPct: P,
      totalDropPct,
      buyLots: possibleLots,
      buyQuantity: newQuantity,
      buyCost: actualInvest,
      totalQuantity,
      totalInvested,
      averagePrice,
      takeProfitPrice: targetTakeProfit,
      profitIfHit,
      walletUsedPct: (totalInvested / E) * 100,
      isAffordable: true,
    });

    stepNumber++;
  }

  const maxDropAllowedPct = steps.length > 1 ? steps[steps.length - 1].totalDropPct : 0;
  const firstCostPct = E > 0 ? (firstCost / E) * 100 : 0;
  const minSafeBudget = Math.ceil(minLotCost / 0.20);

  let warning: string | undefined;
  if (steps.length < 2) {
    warning = 'Бюджета E хватит только на 1 покупку без усреднений. Рекомендуем увеличить кошелек E.';
  } else if (firstCostPct > 20) {
    warning = `Внимание: 1 лот (${firstCost.toFixed(2)} ₽) составляет ${firstCostPct.toFixed(1)}% от бюджета ${E.toLocaleString('ru-RU')} ₽ (лимит 20%). Доступно шагов усреднения: ${steps.length - 1}. Для безопасной сетки рекомендуется бюджет от ${minSafeBudget.toLocaleString('ru-RU')} ₽.`;
  }

  return {
    maxSteps: steps.length - 1,
    maxDropAllowedPct,
    initialM,
    firstQuantity,
    firstCost,
    steps,
    isViable: steps.length >= 2,
    warning,
  };
}
