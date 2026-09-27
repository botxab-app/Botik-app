/**
 * Универсальный хелпер форматирования цен акций MOEX/БКС с поддержкой scale (точности котировок).
 * Для копеечных акций (OAK/UNAC, VTBR, TGKA, FEES) сохраняет полную точность до 6 знаков,
 * предотвращая искажение данных и обнуление до "0.00".
 */

export function getPriceScale(price: number, explicitScale?: number): number {
  const abs = Math.abs(price);
  let autoScale = 2;
  if (abs > 0) {
    if (abs < 0.0001) autoScale = 6;
    else if (abs < 0.01) autoScale = 6;
    else if (abs < 0.1) autoScale = 5;
    else if (abs < 1) autoScale = 4;
    else if (abs < 10) autoScale = 3;
  }
  if (explicitScale !== undefined && explicitScale !== null && explicitScale >= 0) {
    // Если передан explicitScale (например дефолтный 2), но цена инструмента требует
    // большей точности (например OAK 0.3870 ₽ требует 4 знака), используем большую точность
    return Math.max(explicitScale, autoScale);
  }
  return autoScale;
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

/**
 * Адаптивное форматирование индикаторов (MACD, MA Spread, и др.)
 * Предотвращает превращение мелких показателей дешевых акций в "0.00".
 */
export function formatIndicatorValue(
  val: number | undefined | null,
  basePrice?: number,
  explicitDecimals?: number
): string {
  if (val === undefined || val === null || isNaN(val)) {
    return '—';
  }
  if (explicitDecimals !== undefined && explicitDecimals !== null && explicitDecimals >= 0) {
    return val.toFixed(explicitDecimals);
  }
  const absVal = Math.abs(val);
  const absPrice = basePrice ? Math.abs(basePrice) : 100;

  // Если акция дешевая (< 1 ₽, как OAK 0.38 ₽, VTBR 0.02 ₽)
  // или само значение индикатора меньше 0.01
  if (absPrice < 0.01 || (absVal > 0 && absVal < 0.0001)) {
    return val.toFixed(6);
  }
  if (absPrice < 0.1 || (absVal > 0 && absVal < 0.001)) {
    return val.toFixed(5);
  }
  if (absPrice < 1.0 || (absVal > 0 && absVal < 0.01)) {
    return val.toFixed(4);
  }
  if (absPrice < 10.0 || (absVal > 0 && absVal < 0.1)) {
    return val.toFixed(3);
  }
  return val.toFixed(2);
}
