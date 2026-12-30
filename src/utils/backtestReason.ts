import { BacktestClosedTrade } from '../types/backtest';

export const INDICATOR_SOURCE_LABELS: Record<string, string> = {
  ma_cross: 'MA Cross',
  ma_divergence_v2_price: 'MA Дивергенция',
  ma_divergence: 'MA Дивергенция',
  macd: 'MACD',
  macd_hist: 'MACD Hist',
  rsi: 'RSI',
  elliott_wave: 'Волны Эллиотта',
  tema: 'TEMA',
  expiration_guard: 'Защита экспирации',
};

const BASE_EXIT_REASON_LABELS: Record<string, string> = {
  take_profit: 'Тейк-профит',
  take_profit_partial: 'Частичный TP',
  breakeven: 'Breakeven',
  adverse_exit: 'Защитный стоп',
  trailing_stop: 'Трейлинг-стоп',
  breakdown_cross: 'Слом веера MA',
  elliott_invalidation: 'Отмена волны Эллиотта',
  elliott_target: 'Цель кластера Фибоначчи',
  tema_flat_exit: 'Флэт TEMA',
  indicator: 'Сигнал индикатора',
  reverse: 'Переворот позиции',
  expiration: 'Автозакрытие к экспирации',
  expiration_settlement: 'Принудительная экспирация',
};

export function formatIndicatorList(sources?: string[]): string {
  if (!sources || sources.length === 0) return '';
  const labels: string[] = [];
  for (const raw of sources) {
    const key = String(raw || '').trim();
    if (!key) continue;
    const label = INDICATOR_SOURCE_LABELS[key] || key;
    if (!labels.includes(label)) {
      labels.push(label);
    }
  }
  return labels.join(' + ');
}

export function formatExitReason(exitReason: string, exitSources?: string[]): string {
  const raw = String(exitReason || '').trim();
  if (!raw) return 'Сигнал индикатора';

  if (raw.startsWith('indicator:')) {
    const parsedSources = raw
      .slice('indicator:'.length)
      .split('+')
      .map((s) => s.trim())
      .filter(Boolean);
    const srcText = formatIndicatorList(parsedSources);
    return srcText ? `Сигнал: ${srcText}` : BASE_EXIT_REASON_LABELS.indicator;
  }

  if (raw === 'indicator') {
    const srcText = formatIndicatorList(exitSources);
    return srcText ? `Сигнал: ${srcText}` : BASE_EXIT_REASON_LABELS.indicator;
  }

  return BASE_EXIT_REASON_LABELS[raw] || raw;
}

export function formatEntrySource(entryReason?: string, entrySources?: string[]): string {
  const reason = String(entryReason || '').trim();
  const srcText = formatIndicatorList(entrySources);
  if (!reason && !srcText) return '';

  if (reason === 'bias') {
    return srcText ? `${srcText} (Bias)` : 'Bias';
  }
  if (reason === 'post_adverse_bias') {
    return srcText ? `${srcText} (Post-Adverse Bias)` : 'Post-Adverse Bias';
  }
  if (reason === 'catchup') {
    return srcText ? `${srcText} (вдогонку)` : 'Сигнал вдогонку';
  }
  if (reason === 'reverse') {
    return srcText ? `${srcText} (разворот)` : 'Разворот';
  }
  if (reason === 'indicator' || !reason) {
    return srcText;
  }

  return srcText || reason;
}

export function formatTradeReason(
  trade: Pick<BacktestClosedTrade, 'entry_reason' | 'entry_sources' | 'exit_reason' | 'exit_sources'>
): string {
  const exitText = formatExitReason(trade.exit_reason, trade.exit_sources);
  const entryText = formatEntrySource(trade.entry_reason, trade.entry_sources);
  return entryText ? `Вход: ${entryText} → Выход: ${exitText}` : exitText;
}
