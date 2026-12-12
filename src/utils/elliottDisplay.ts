export const ELLIOTT_PATTERN_LABELS: Record<string, string> = {
  impulse: 'Импульс 1-2-3-4-5',
  impulse_developing: 'Развивающийся импульс',
  leading_diagonal: 'Начальная диагональ',
  ending_diagonal: 'Конечная диагональ',
  zigzag: 'Зигзаг A-B-C',
  double_zigzag: 'Двойной зигзаг W-X-Y',
  flat: 'Флет A-B-C',
  triangle: 'Треугольник A-B-C-D-E',
};

export const ELLIOTT_SUBTYPE_LABELS: Record<string, string> = {
  regular: 'обычный',
  expanded: 'расширенный',
  running: 'бегущий',
  contracting: 'сходящийся',
  barrier: 'барьерный',
  expanding: 'расширяющийся',
};

export function formatElliottPatternName(
  patternType?: string | null,
  subType?: string | null
): string {
  if (!patternType) return 'Поиск структуры';
  const base = ELLIOTT_PATTERN_LABELS[patternType] || patternType;
  if (subType && ELLIOTT_SUBTYPE_LABELS[subType]) {
    return `${base} (${ELLIOTT_SUBTYPE_LABELS[subType]})`;
  }
  return base;
}

export function formatStrategyTag(strategy: string): string {
  const s = String(strategy || '').trim();
  if (s === 'ma_cross') return 'MA Cross';
  if (s.startsWith('ma_divergence')) return 'MA Расхождение';
  if (s === 'macd') return 'MACD';
  if (s === 'macd_hist') return 'MACD Hist';
  if (s === 'rsi') return 'RSI';
  if (s === 'elliott_wave' || s === 'elliott') return 'Волны Эллиотта';
  if (s === 'tema') return 'TEMA';
  return s;
}

export function formatStrategyList(strategies?: string[]): string {
  if (!strategies || strategies.length === 0) return 'MA Cross';
  return strategies.map(formatStrategyTag).join(' + ');
}
