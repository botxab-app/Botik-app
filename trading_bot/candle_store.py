# -*- coding: utf-8 -*-
"""
trading_bot/candle_store.py
Потокобезопасное хранилище свечей и эталонная фильтрация для индикаторов.
Исключает дубликаты, пустые свечи аукционов/клиринга и обеспечивает
точное совпадение расчёта MA, MACD и RSI с терминалом брокера.
"""

import threading
from typing import Dict, List, Optional, Any
from datetime import datetime, timezone, timedelta

try:
    import pandas as pd
except ImportError:
    pd = None

try:
    from .utils import safe_float, is_empty_candle
    from .common import logger
except ImportError:
    from utils import safe_float, is_empty_candle
    from common import logger


def normalize_candle_time(raw: Any) -> str:
    """
    Нормализует временную метку свечи в UTC ISO строку YYYY-MM-DDTHH:MM:SSZ.
    Обеспечивает строгое совпадение ключей дедупликации и правильный хронологический порядок.
    """
    if not raw:
        return ""
    if isinstance(raw, datetime):
        if raw.tzinfo is None:
            raw = raw.replace(tzinfo=timezone.utc)
        else:
            raw = raw.astimezone(timezone.utc)
        return raw.strftime("%Y-%m-%dT%H:%M:%SZ")

    s = str(raw).strip()
    if not s:
        return ""

    if s.isdigit():
        try:
            val = int(s)
            if val > 1e11:
                val /= 1000
            return datetime.fromtimestamp(val, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        except Exception:
            pass

    # Замена пробела на T: "2026-09-28 18:00:00" -> "2026-09-28T18:00:00"
    if " " in s and "T" not in s:
        s = s.replace(" ", "T")

    if not s.endswith("Z") and "+" not in s:
        if len(s) >= 19:
            return s[:19] + "Z"
        return s + "Z"
    elif s.endswith("Z"):
        return s[:19] + "Z"
    else:
        try:
            dt = datetime.fromisoformat(s)
            return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        except Exception:
            return s[:19] + "Z"


def candle_key(c: Dict) -> str:
    """Извлекает нормализованный строковый ключ времени свечи для дедупликации."""
    raw = c.get("time") or c.get("datetime_start") or c.get("timestamp") or ""
    return normalize_candle_time(raw)


def valid_indicator_candles(candles: List[Dict]) -> List[Dict]:
    """
    Единый эталонный набор свечей для всех индикаторов (MA, MACD, RSI):
      - не пустая OHLC (не нулевые цены)
      - корректные числовые значения (open, high, low, close > 0)
      - правило отбрасывания свечей: отбрасываются только те свечи, в которых
        объем торгов равен 0 (volume <= 0). Нельзя исключать из расчета свечи
        или бары, в которых присутствует реальный объем торгов (volume > 0),
        включая плоские свечи (O == H == L == C), свечи выходного дня и
        внебиржевых сессий брокера.
      - строго одна свеча на временную метку (дедупликация)
      - строгий хронологический порядок (ASC)
    """
    if not candles:
        return []

    by_key: Dict[str, Dict] = {}
    no_key: List[Dict] = []
    for candle in candles:
        try:
            o_raw = candle.get("open")
            h_raw = candle.get("high")
            l_raw = candle.get("low")
            c_raw = candle.get("close")
            if o_raw is None or h_raw is None or l_raw is None or c_raw is None:
                continue
            o = safe_float(o_raw)
            h = safe_float(h_raw)
            l = safe_float(l_raw)
            c = safe_float(c_raw)
            if min(o, h, l, c) <= 0.0:
                continue
            vol = safe_float(candle.get("volume", 0))
            if vol <= 0.0:
                continue

            k = candle_key(candle)
            if not k:
                no_key.append(candle)
            else:
                by_key[k] = candle
        except Exception:
            continue

    if not by_key:
        return no_key

    deduped = [by_key[k] for k in sorted(by_key.keys())]
    if no_key:
        deduped.extend(no_key)
    return deduped


class CandleStore:
    """
    Потокобезопасное хранилище свечей фиксированного объема (по умолчанию 600 свечей):
      - потокобезопасный доступ через RLock
      - обновление/добавление ровно одной свечи на timestamp за O(1)
      - постоянный размер истории по принципу FIFO (+1 новая свеча -> -1 самая старая свеча)
      - кэшированный отсортированный список для чтения за O(1) без повторных сортировок
      - исключение только свечей с нулевым объемом (volume <= 0)
    """

    def __init__(self, max_candles: int = 600):
        self._lock = threading.RLock()
        self._by_time: Dict[str, Dict] = {}
        self._max = max(50, int(max_candles or 600))
        self._sorted_keys: List[str] = []
        self._cached_valid: List[Dict] = []
        self._cache_dirty: bool = False

    def _rebuild_cache_locked(self) -> None:
        """Перестраивает кэшированный отсортированный список и применяет FIFO-лимит."""
        if len(self._by_time) > self._max:
            keys = sorted(self._by_time.keys())
            excess = len(keys) - self._max
            for k in keys[:excess]:
                self._by_time.pop(k, None)
            keys = keys[excess:]
        else:
            keys = sorted(self._by_time.keys())

        self._sorted_keys = keys
        self._cached_valid = [self._by_time[k] for k in keys]
        self._cache_dirty = False

    def _trim_fifo(self) -> None:
        """Удаляет самые старые свечи, поддерживая строго постоянный объем self._max."""
        if len(self._by_time) > self._max:
            self._rebuild_cache_locked()

    def upsert(self, candle_dict: Dict) -> bool:
        """
        Добавляет или обновляет свечу по временному ключу за O(1) для текущего/нового бара.
        Игнорирует пустые свечи с нулевым объемом (volume <= 0).
        При добавлении новой свечи сверх лимита удаляет самую старую (FIFO).
        Возвращает True, если данные свечи изменились или свеча новая.
        """
        key = candle_key(candle_dict)
        if not key:
            return False

        o = safe_float(candle_dict.get("open"))
        h = safe_float(candle_dict.get("high"))
        l = safe_float(candle_dict.get("low"))
        c = safe_float(candle_dict.get("close"))
        vol = safe_float(candle_dict.get("volume", 0))
        if min(o, h, l, c) <= 0.0 or vol <= 0.0:
            return False

        with self._lock:
            old = self._by_time.get(key)
            if old is not None and (
                old.get("open") == candle_dict.get("open")
                and old.get("high") == candle_dict.get("high")
                and old.get("low") == candle_dict.get("low")
                and old.get("close") == candle_dict.get("close")
                and old.get("volume") == candle_dict.get("volume")
            ):
                return False

            new_c = dict(candle_dict)
            self._by_time[key] = new_c

            if not self._cache_dirty:
                if self._sorted_keys and key == self._sorted_keys[-1]:
                    self._cached_valid[-1] = new_c
                    return True
                if not self._sorted_keys or key > self._sorted_keys[-1]:
                    self._sorted_keys.append(key)
                    self._cached_valid.append(new_c)
                    if len(self._sorted_keys) > self._max:
                        oldest_key = self._sorted_keys.pop(0)
                        self._cached_valid.pop(0)
                        self._by_time.pop(oldest_key, None)
                    return True

            self._rebuild_cache_locked()
            return True

    def bulk_load(self, candles: List[Dict]) -> int:
        """Массовая загрузка исторических свечей с фильтрацией и ограничением объема."""
        if not candles:
            return 0
        valid_list = valid_indicator_candles(candles)
        if not valid_list:
            return 0
        loaded = 0
        with self._lock:
            for c in valid_list:
                k = candle_key(c)
                if k:
                    self._by_time[k] = dict(c)
                    loaded += 1

            self._rebuild_cache_locked()

        return loaded

    def replace_with_history(self, candles: List[Dict], preserve_last: Optional[Dict] = None) -> int:
        """
        Атомарная синхронизация хранилища с эталонной историей свечей брокера.
        Сохраняет свечи с объемом > 0 (включая выходные и внебиржевые) и текущую живую свечу,
        поддерживая строго постоянный объем истории self._max (600 свечей / 400 для W).
        При аномально коротком ответе брокера сохраняет более ранние свечи из буфера до self._max.
        """
        if not candles:
            return 0
        valid_list = valid_indicator_candles(candles)
        if not valid_list:
            return 0
        new_map: Dict[str, Dict] = {}
        msk_tz = timezone(timedelta(hours=3))
        first_new_k = candle_key(valid_list[0])

        with self._lock:
            # Сохраняем уже накопленные свечи выходного дня с реальным объемом, чтобы они не терялись,
            # а также более ранние свечи (< first_new_k), чтобы временный неполный ответ API не сжимал 600-свечное окно.
            for existing_k, existing_c in self._by_time.items():
                try:
                    if safe_float(existing_c.get("volume", 0)) <= 0.0:
                        continue
                    if first_new_k and existing_k < first_new_k:
                        new_map[existing_k] = dict(existing_c)
                        continue
                    dt_msk = datetime.fromisoformat(existing_k.replace("Z", "+00:00")).astimezone(msk_tz)
                    if dt_msk.weekday() >= 5:
                        new_map[existing_k] = dict(existing_c)
                except Exception:
                    pass

            for c in valid_list:
                k = candle_key(c)
                if k:
                    new_map[k] = dict(c)

            if preserve_last is not None and safe_float(preserve_last.get("volume", 0)) > 0.0:
                pk = candle_key(preserve_last)
                if pk:
                    if pk in new_map:
                        merged = dict(new_map[pk])
                        p_close = safe_float(preserve_last.get("close"), 0.0)
                        if p_close > 0:
                            merged["close"] = p_close
                            merged["high"] = max(safe_float(merged.get("high"), p_close), safe_float(preserve_last.get("high"), p_close), p_close)
                            merged_low = safe_float(merged.get("low"), p_close)
                            p_low = safe_float(preserve_last.get("low"), p_close)
                            merged["low"] = min(merged_low if merged_low > 0 else p_close, p_low if p_low > 0 else p_close, p_close)
                        merged["volume"] = max(int(safe_float(merged.get("volume"), 0)), int(safe_float(preserve_last.get("volume"), 0)))
                        new_map[pk] = merged
                    else:
                        new_map[pk] = dict(preserve_last)

            if not new_map:
                return 0

            self._by_time = new_map
            self._rebuild_cache_locked()
            return len(self._by_time)

    def all_candles(self) -> List[Dict]:
        """Все свечи в хранилище, отсортированные по времени."""
        with self._lock:
            if self._cache_dirty:
                self._rebuild_cache_locked()
            return list(self._cached_valid)

    def valid_candles(self) -> List[Dict]:
        """Только валидные свечи с объемом торгов > 0 (не более self._max), упорядоченные ASC."""
        with self._lock:
            if self._cache_dirty:
                self._rebuild_cache_locked()
            return list(self._cached_valid)

    def last_candle(self) -> Optional[Dict]:
        """Последняя (самая свежая) свеча в хранилище (O(1))."""
        with self._lock:
            if self._cache_dirty:
                self._rebuild_cache_locked()
            return self._cached_valid[-1] if self._cached_valid else None

    def stats(self) -> Dict[str, int]:
        """Статистика хранилища (всего, валидных, отфильтровано)."""
        with self._lock:
            if self._cache_dirty:
                self._rebuild_cache_locked()
            total = len(self._by_time)
            valid = len(self._cached_valid)
            return {
                "total": total,
                "valid": valid,
                "filtered_out": max(0, total - valid),
            }


# ======================================================================
# ЭТАЛОННЫЕ ФУНКЦИИ РАСЧЁТА ИНДИКАТОРОВ
# ======================================================================

def calculate_sma(candles: List[Dict], period: int) -> Optional[float]:
    """SMA: rolling(window=period).mean() — быстрое вычисление последнего значения O(1)."""
    if len(candles) < period:
        return None
    closes = [float(c["close"]) for c in candles]
    return sum(closes[-period:]) / period


def calculate_sma_series(candles: List[Dict], period: int) -> List[Optional[float]]:
    """SMA по всей серии (для графиков и истории)."""
    closes = [float(c["close"]) for c in candles]
    result: List[Optional[float]] = [None] * len(closes)
    if len(closes) < period:
        return result
    for i in range(period - 1, len(closes)):
        result[i] = sum(closes[i - period + 1 : i + 1]) / period
    return result


def _extract_macd_closes(candles: List[Dict]) -> List[float]:
    """
    Извлекает ряд цен закрытия для расчёта EMA/MACD.
    Сохраняет все свечи с реальным объёмом торгов (включая выходные и внебиржевые),
    обеспечивая полное совпадение расчёта с графиком терминала брокера.
    """
    return [float(c["close"]) for c in candles if c.get("close") is not None]


def calculate_macd_indicator(
    candles: List[Dict],
    fast: int = 12,
    slow: int = 26,
    signal: int = 9,
) -> Dict[str, Optional[float]]:
    """
    Классический расчёт MACD (по Джеральду Аппелю), используемый всеми брокерами:
      1. EMA_fast: первое значение на индексе (fast - 1) равно простой скользящей средней SMA(fast),
         далее рекуррентно: EMA_t = Цена_t * k_fast + EMA_{t-1} * (1 - k_fast), где k_fast = 2 / (fast + 1).
      2. EMA_slow: первое значение на индексе (slow - 1) равно простой скользящей средней SMA(slow),
         далее рекуррентно: EMA_t = Цена_t * k_slow + EMA_{t-1} * (1 - k_slow), где k_slow = 2 / (slow + 1).
      3. Линия MACD (начиная строго с индекса slow - 1): MACD = EMA_fast - EMA_slow.
      4. Сигнальная линия: первое значение равно SMA(signal) от первых signal значений самой линии MACD,
         далее рекуррентно: Signal_t = MACD_t * k_sig + Signal_{t-1} * (1 - k_sig), где k_sig = 2 / (signal + 1).
      5. Гистограмма: Histogram = MACD - Signal.
    """
    closes = _extract_macd_closes(candles)
    fast = max(1, int(fast or 12))
    slow = max(fast + 1, int(slow or 26))
    signal = max(1, int(signal or 9))

    if len(closes) < slow:
        return {"macd_line": None, "signal_line": None, "histogram": None}

    k_fast = 2.0 / (fast + 1.0)
    k_slow = 2.0 / (slow + 1.0)
    k_sig = 2.0 / (signal + 1.0)

    # 1. Инициализация EMA_fast через SMA за первые fast свечей (индекс fast - 1)
    ema_f = sum(closes[:fast]) / float(fast)
    # Проводим EMA_fast по рекуррентной формуле до индекса slow - 1
    for val in closes[fast:slow]:
        ema_f = val * k_fast + ema_f * (1.0 - k_fast)

    # 2. Инициализация EMA_slow через SMA за первые slow свечей (индекс slow - 1)
    ema_s = sum(closes[:slow]) / float(slow)

    # 3. Первая точка линии MACD на индексе slow - 1 и дальнейший рекуррентный расчёт
    macd_series: List[float] = [ema_f - ema_s]
    for val in closes[slow:]:
        ema_f = val * k_fast + ema_f * (1.0 - k_fast)
        ema_s = val * k_slow + ema_s * (1.0 - k_slow)
        macd_series.append(ema_f - ema_s)

    # 4. Сигнальная линия EMA(signal) от ряда значений MACD (первая точка — SMA за период signal)
    if len(macd_series) >= signal:
        sig = sum(macd_series[:signal]) / float(signal)
        hist_series: List[float] = [float(macd_series[signal - 1] - sig)]
        for m in macd_series[signal:]:
            sig = m * k_sig + sig * (1.0 - k_sig)
            hist_series.append(float(m - sig))
    else:
        sig = sum(macd_series) / float(len(macd_series))
        hist_series = [float(macd_series[-1] - sig)]

    curr_macd = float(macd_series[-1])
    curr_sig = float(sig)
    hist = float(curr_macd - curr_sig)
    return {
        "macd_line": curr_macd,
        "signal_line": curr_sig,
        "histogram": hist,
        "histogram_series": hist_series[-100:],
    }



def calculate_rsi_indicator(candles: List[Dict], period: int = 14) -> Optional[float]:
    """
    RSI: стандартное экспоненциальное сглаживание Уайлдера (Wilder's RSI).
    Точно соответствует индикатору RSI в TradingView и мобильных терминалах брокеров.
    """
    closes = [float(c["close"]) for c in candles]
    if len(closes) < period + 1:
        return None

    deltas = [closes[i] - closes[i - 1] for i in range(1, len(closes))]
    if len(deltas) < period:
        return None

    # Инициализация первого среднего по первым period изменениям
    avg_gain = sum(max(d, 0.0) for d in deltas[:period]) / period
    avg_loss = sum(max(-d, 0.0) for d in deltas[:period]) / period

    # Рекурсивное сглаживание Уайлдера
    for d in deltas[period:]:
        g = max(d, 0.0)
        l = max(-d, 0.0)
        avg_gain = (avg_gain * (period - 1) + g) / period
        avg_loss = (avg_loss * (period - 1) + l) / period

    if avg_loss == 0:
        return 100.0 if avg_gain > 0 else 50.0

    rs = avg_gain / avg_loss
    return float(100.0 - (100.0 / (1.0 + rs)))


def calculate_macd_series(
    candles: List[Dict],
    fast: int = 12,
    slow: int = 26,
    signal: int = 9,
) -> Dict[str, List[Optional[float]]]:
    """
    Классический ряд MACD (линия MACD, сигнальная линия, гистограмма) по всей серии свечей.
    Формула полностью совпадает с calculate_macd_indicator.
    """
    closes = _extract_macd_closes(candles)
    n = len(closes)
    macd_out: List[Optional[float]] = [None] * n
    signal_out: List[Optional[float]] = [None] * n
    hist_out: List[Optional[float]] = [None] * n

    fast = max(1, int(fast or 12))
    slow = max(fast + 1, int(slow or 26))
    signal = max(1, int(signal or 9))

    if n < slow:
        return {"macd": macd_out, "macd_signal": signal_out, "macd_hist": hist_out}

    k_fast = 2.0 / (fast + 1.0)
    k_slow = 2.0 / (slow + 1.0)
    k_sig = 2.0 / (signal + 1.0)

    ema_f = sum(closes[:fast]) / float(fast)
    for val in closes[fast:slow]:
        ema_f = val * k_fast + ema_f * (1.0 - k_fast)

    ema_s = sum(closes[:slow]) / float(slow)

    first_macd = float(ema_f - ema_s)
    macd_out[slow - 1] = first_macd
    macd_series: List[float] = [first_macd]

    for idx in range(slow, n):
        val = closes[idx]
        ema_f = val * k_fast + ema_f * (1.0 - k_fast)
        ema_s = val * k_slow + ema_s * (1.0 - k_slow)
        m = float(ema_f - ema_s)
        macd_out[idx] = m
        macd_series.append(m)

    if len(macd_series) >= signal:
        sig = sum(macd_series[:signal]) / float(signal)
        c_idx = slow - 1 + (signal - 1)
        signal_out[c_idx] = float(sig)
        hist_out[c_idx] = float(macd_series[signal - 1] - sig)
        for j in range(signal, len(macd_series)):
            m = macd_series[j]
            sig = m * k_sig + sig * (1.0 - k_sig)
            c_idx = slow - 1 + j
            signal_out[c_idx] = float(sig)
            hist_out[c_idx] = float(m - sig)

    return {"macd": macd_out, "macd_signal": signal_out, "macd_hist": hist_out}


def calculate_rsi_series(candles: List[Dict], period: int = 14) -> List[Optional[float]]:
    """
    Классический ряд Wilder's RSI по всей серии свечей.
    Формула полностью совпадает с calculate_rsi_indicator.
    """
    closes = [float(c["close"]) for c in candles]
    n = len(closes)
    period = max(1, int(period or 14))
    result: List[Optional[float]] = [None] * n
    if n < period + 1:
        return result

    deltas = [closes[i] - closes[i - 1] for i in range(1, n)]
    if len(deltas) < period:
        return result

    avg_gain = sum(max(d, 0.0) for d in deltas[:period]) / period
    avg_loss = sum(max(-d, 0.0) for d in deltas[:period]) / period

    def _rsi_from_avgs(g_avg: float, l_avg: float) -> float:
        if l_avg == 0:
            return 100.0 if g_avg > 0 else 50.0
        rs = g_avg / l_avg
        return float(100.0 - (100.0 / (1.0 + rs)))

    result[period] = _rsi_from_avgs(avg_gain, avg_loss)
    for k in range(period, len(deltas)):
        d = deltas[k]
        g = max(d, 0.0)
        l = max(-d, 0.0)
        avg_gain = (avg_gain * (period - 1) + g) / period
        avg_loss = (avg_loss * (period - 1) + l) / period
        result[k + 1] = _rsi_from_avgs(avg_gain, avg_loss)

    return result


def calculate_tema_series(candles: List[Dict], period: int = 9) -> List[Optional[float]]:
    """
    Тройное экспоненциальное скользящее среднее (TEMA по Патрику Маллою):
      EMA1 = EMA(close, period)  (инициализация через SMA первых period свечей, индекс period - 1)
      EMA2 = EMA(EMA1, period)   (инициализация через SMA первых period значений EMA1, индекс 2*period - 2)
      EMA3 = EMA(EMA2, period)   (инициализация через SMA первых period значений EMA2, индекс 3*period - 3)
      TEMA = 3 * EMA1 - 3 * EMA2 + EMA3
    При period == 1 коэффициент k = 1.0, поэтому TEMA(1) тождественно равна ряду цен закрытия.
    """
    closes = [float(c["close"]) for c in candles if c.get("close") is not None]
    n = len(closes)
    p = max(1, int(period if period is not None else 9))
    result: List[Optional[float]] = [None] * n
    if n == 0:
        return result
    if p == 1:
        return [float(x) for x in closes]

    min_required = 3 * p - 2
    if n < min_required:
        return result

    k = 2.0 / (p + 1.0)
    one_minus_k = 1.0 - k

    # 1. EMA1 по всем ценам начиная с индекса p - 1
    ema1_list: List[Optional[float]] = [None] * n
    e1 = sum(closes[:p]) / float(p)
    ema1_list[p - 1] = e1
    for i in range(p, n):
        e1 = closes[i] * k + e1 * one_minus_k
        ema1_list[i] = e1

    # 2. EMA2 по значениям EMA1 начиная с индекса 2*p - 2
    ema2_start = 2 * p - 2
    ema2_list: List[Optional[float]] = [None] * n
    e2 = sum(float(ema1_list[j]) for j in range(p - 1, ema2_start + 1)) / float(p)
    ema2_list[ema2_start] = e2
    for i in range(ema2_start + 1, n):
        e2 = float(ema1_list[i]) * k + e2 * one_minus_k
        ema2_list[i] = e2

    # 3. EMA3 по значениям EMA2 начиная с индекса 3*p - 3 и расчёт TEMA
    ema3_start = 3 * p - 3
    e3 = sum(float(ema2_list[j]) for j in range(ema2_start, ema3_start + 1)) / float(p)
    result[ema3_start] = float(3.0 * float(ema1_list[ema3_start]) - 3.0 * float(ema2_list[ema3_start]) + e3)
    for i in range(ema3_start + 1, n):
        e3 = float(ema2_list[i]) * k + e3 * one_minus_k
        result[i] = float(3.0 * float(ema1_list[i]) - 3.0 * float(ema2_list[i]) + e3)

    return result


def calculate_tema_indicator(candles: List[Dict], period: int = 9) -> Dict[str, Any]:
    """Возвращает последнее и предыдущее значения TEMA, а также валидный ряд значений."""
    series = calculate_tema_series(candles, period=period)
    valid_vals = [float(v) for v in series if v is not None]
    if not valid_vals:
        return {"tema": None, "prev_tema": None, "series": series, "valid_series": []}
    return {
        "tema": valid_vals[-1],
        "prev_tema": valid_vals[-2] if len(valid_vals) >= 2 else None,
        "series": series,
        "valid_series": valid_vals,
    }



