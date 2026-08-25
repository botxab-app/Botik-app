import { GridProjectionStep, SimulationResult } from '../types/bot';

/**
 * Calculates initial capital M in rubles based on wallet E, price, and lot size.
 * Matches Python LongBot.calculate_initial_capital()
 */
export function calculateInitialCapital(
  E: number,
  currentPrice: number,
  lotSize: number = 1
): number | null {
  if (E <= 0 || currentPrice <= 0 || lotSize <= 0) return null;

  let maxPercent = 5;
  if (E >= 50000) {
    maxPercent = 5;
  } else if (E >= 5000 && E < 50000) {
    maxPercent = 10;
  } else {
    maxPercent = 20;
  }

  const startPercent = Math.min(5, maxPercent);
  for (let p = startPercent; p <= maxPercent; p++) {
    const candidate = E * (p / 100.0);
    if (candidate >= lotSize * currentPrice) {
      return candidate;
    }
  }

  return null;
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
  lotSize: number = 1
): SimulationResult {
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
  const initialM = calculateInitialCapital(E, currentPrice, lotSize);

  if (!initialM) {
    return {
      maxSteps: 0,
      maxDropAllowedPct: 0,
      initialM: 0,
      firstQuantity: 0,
      firstCost: 0,
      steps: [],
      warning: `Бюджета ${E.toLocaleString('ru-RU')} ₽ недостаточно для покупки 1 лота (${lotSize} шт. = ${minLotCost.toFixed(2)} ₽) при стартовом лимите. Увеличьте бюджет минимум до ${(minLotCost * 5).toFixed(0)} ₽.`,
      isViable: false,
    };
  }

  const firstLots = Math.floor(initialM / minLotCost);
  const firstQuantity = firstLots * lotSize;
  const firstCost = firstQuantity * currentPrice;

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
  const maxSimulationIterations = 20;

  while (stepNumber <= maxSimulationIterations) {
    // Price drops by P% from last trade price
    simPrice = lastTradePrice * (1 - P / 100.0);
    const minRequiredInvest = lotSize * simPrice;

    if (lastTradeCapital <= 0) break;

    const C_min = minRequiredInvest / lastTradeCapital;
    let effective_C = C;

    if (C < C_min) {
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

  return {
    maxSteps: steps.length - 1,
    maxDropAllowedPct,
    initialM,
    firstQuantity,
    firstCost,
    steps,
    isViable: steps.length >= 2,
    warning:
      steps.length < 2
        ? 'Бюджета E хватит только на 1 покупку без усреднений. Рекомендуем увеличить кошелек E или уменьшить P/C.'
        : undefined,
  };
}
