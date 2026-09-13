/**
 * Универсальный хелпер форматирования цен акций MOEX/БКС с поддержкой scale (точности котировок)
 * Для копеечных акций (TGKA, VTBR, FEES) отображает до 6 знаков, не превращая цену в "0.00 ₽".
 */

export function getPriceScale(price: number, explicitScale?: number): number {
  if (explicitScale !== undefined && explicitScale !== null && explicitScale >= 0) {
    return explicitScale;
  }
  if (!price || price === 0) return 2;
  const abs = Math.abs(price);
  if (abs < 0.0001) return 6;
  if (abs < 0.01) return 6;
  if (abs < 0.1) return 5;
  if (abs < 1) return 4;
  if (abs < 10) return 3;
  return 2;
}

export function formatMoexPrice(price: number | undefined | null, explicitScale?: number): string {
  if (price === undefined || price === null || isNaN(price)) {
    return '—';
  }
  const scale = getPriceScale(price, explicitScale);
  return price.toFixed(scale);
}

export function formatRub(price: number | undefined | null, explicitScale?: number): string {
  if (price === undefined || price === null || isNaN(price)) {
    return '—';
  }
  return `${formatMoexPrice(price, explicitScale)} ₽`;
}
