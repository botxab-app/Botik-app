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
      - правило отбрасывания свечей: если OHLC равны между собой с точностью до 8 знаков
        после запятой и объем равен нулю, тогда свеча отбрасывается
      - строго одна свеча на временную метку (дедупликация)
      - строгий хронологический порядок (ASC)
    """
    if not candles:
        return []

    filtered: List[Dict] = []
    for candle in candles:
        try:
            if any(candle.get(k) is None for k in ("open", "high", "low", "close")):
                continue
            o = safe_float(candle.get("open"))
            h = safe_float(candle.get("high"))
            l = safe_float(candle.get("low"))
            c = safe_float(candle.get("close"))
            if min(o, h, l, c) <= 0.0:
                continue
            vol = safe_float(candle.get("volume", 0))
            if (
                abs(o - h) < 1e-8
                and abs(o - l) < 1e-8
                and abs(o - c) < 1e-8
                and vol <= 0.0
            ):
                continue

            filtered.append(candle)
        except Exception:
            continue

    # Сортировка по времени
    filtered.sort(key=candle_key)

    # Дедупликация: последняя версия свечи для одного и того же timestamp
    by_key: Dict[str, Dict] = {}
    no_key: List[Dict] = []
    for candle in filtered:
        k = candle_key(candle)
        if not k:
            no_key.append(candle)
        else:
            by_key[k] = candle

    deduped = list(by_key.values()) + no_key
    deduped.sort(key=candle_key)
    return deduped


class CandleStore:
    """
    Потокобезопасное хранилище свечей:
      - потокобезопасный доступ через RLock
      - обновление/добавление ровно одной свечи на timestamp
      - автоматическое ограничение истории (rolling buffer)
      - мгновенное получение очищенного набора для индикаторов
    """

    def __init__(self, max_candles: int = 3000):
        self._lock = threading.RLock()
        self._by_time: Dict[str, Dict] = {}
        self._max = max(500, max_candles)

    def upsert(self, candle_dict: Dict) -> bool:
        """
        Добавляет или обновляет свечу по временному ключу.
        Возвращает True, если данные свечи изменились или свеча новая.
        """
        key = candle_key(candle_dict)
        if not key:
            return False

        with self._lock:
            old = self._by_time.get(key)
            if old is not None and all(
                old.get(k) == candle_dict.get(k)
                for k in ("open", "high", "low", "close", "volume")
            ):
                return False

            self._by_time[key] = dict(candle_dict)

            # Ограничение размера хранилища (удаляем самые старые)
            if len(self._by_time) > self._max:
                keys = sorted(self._by_time.keys())
                excess = len(keys) - self._max
                for k in keys[:excess]:
                    self._by_time.pop(k, None)

            return True

    def bulk_load(self, candles: List[Dict]) -> int:
        """Массовая загрузка исторических свечей."""
        if not candles:
            return 0
        loaded = 0
        with self._lock:
            for c in candles:
                k = candle_key(c)
                if k:
                    self._by_time[k] = dict(c)
                    loaded += 1

            if len(self._by_time) > self._max:
                keys = sorted(self._by_time.keys())
                excess = len(keys) - self._max
                for k in keys[:excess]:
                    self._by_time.pop(k, None)

        return loaded

    def replace_with_history(self, candles: List[Dict], preserve_last: Optional[Dict] = None) -> int:
        """
        Атомарная синхронизация хранилища с эталонной историей свечей брокера.
        Сохраняет свечи выходного дня и текущую формирующуюся живую свечу.
        """
        if not candles:
            return 0
        new_map: Dict[str, Dict] = {}
        msk_tz = timezone(timedelta(hours=3))

        with self._lock:
            # Сохраняем уже накопленные свечи выходного дня, чтобы они никогда не затирались
            for existing_k, existing_c in self._by_time.items():
                try:
                    dt_msk = datetime.fromisoformat(existing_k.replace("Z", "+00:00")).astimezone(msk_tz)
                    if dt_msk.weekday() >= 5:
                        new_map[existing_k] = dict(existing_c)
                except Exception:
                    pass

            for c in candles:
                k = candle_key(c)
                if k:
                    new_map[k] = dict(c)

            if preserve_last is not None:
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

            if len(new_map) > self._max:
                keys = sorted(new_map.keys())
                excess = len(keys) - self._max
                for k in keys[:excess]:
                    new_map.pop(k, None)
            self._by_time = new_map
            return len(self._by_time)

    def all_candles(self) -> List[Dict]:
        """Все свечи в хранилище (включая нефильтрованные), отсортированные по времени."""
        with self._lock:
            items = sorted(self._by_time.items(), key=lambda kv: kv[0])
            return [v for _, v in items]

    def valid_candles(self) -> List[Dict]:
        """Только валидные свечи без нулевых объёмов и пустых баров, упорядоченные ASC."""
        with self._lock:
            return valid_indicator_candles(list(self._by_time.values()))

    def last_candle(self) -> Optional[Dict]:
        """Последняя (самая свежая) свеча в хранилище."""
        with self._lock:
            if not self._by_time:
                return None
            items = sorted(self._by_time.items(), key=lambda kv: kv[0])
            return items[-1][1]

    def stats(self) -> Dict[str, int]:
        """Статистика хранилища (всего, валидных, отфильтровано)."""
        with self._lock:
            total = len(self._by_time)
            valid = len(valid_indicator_candles(list(self._by_time.values())))
            return {
                "total": total,
                "valid": valid,
                "filtered_out": total - valid,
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
    Не затирает и не отбрасывает свечи выходного дня, обеспечивая полное
    совпадение расчёта с графиком терминала брокера.
    """
    return [float(c["close"]) for c in candles if c.get("close") is not None]


def calculate_macd_indicator(
    candles: List[Dict],
    fast: int = 12,
    slow: int = 26,
    signal: int = 9,
) -> Dict[str, Optional[float]]:
    """
    MACD: EMA(fast) - EMA(slow), signal = EMA(MACD), hist = MACD - signal.
    Соответствует формуле pandas.Series.ewm(adjust=False) и терминалам брокеров.
    """
    closes = _extract_macd_closes(candles)
    if len(closes) < slow:
        return {"macd_line": None, "signal_line": None, "histogram": None}

    if pd is not None:
        series = pd.Series(closes, dtype="float64")
        exp1 = series.ewm(span=fast, adjust=False).mean()
        exp2 = series.ewm(span=slow, adjust=False).mean()
        macd = exp1 - exp2
        signal_series = macd.ewm(span=signal, adjust=False).mean()
        hist = macd - signal_series
        return {
            "macd_line": float(macd.iloc[-1]),
            "signal_line": float(signal_series.iloc[-1]),
            "histogram": float(hist.iloc[-1]),
            "histogram_series": [float(x) for x in hist.iloc[-100:].tolist()],
        }

    # 100% эквивалентная чистая реализация recursive EMA (adjust=False)
    k_fast = 2.0 / (fast + 1)
    k_slow = 2.0 / (slow + 1)
    k_sig = 2.0 / (signal + 1)

    ema_f = closes[0]
    ema_s = closes[0]
    macd_series = [ema_f - ema_s]

    for val in closes[1:]:
        ema_f = (1.0 - k_fast) * ema_f + k_fast * val
        ema_s = (1.0 - k_slow) * ema_s + k_slow * val
        macd_series.append(ema_f - ema_s)

    sig = macd_series[0]
    sig_series = [sig]
    for m in macd_series[1:]:
        sig = (1.0 - k_sig) * sig + k_sig * m
        sig_series.append(sig)

    curr_macd = macd_series[-1]
    curr_sig = sig_series[-1]
    hist = curr_macd - curr_sig
    hist_series = [float(m - s) for m, s in zip(macd_series[-100:], sig_series[-100:])]
    return {
        "macd_line": curr_macd,
        "signal_line": curr_sig,
        "histogram": hist,
        "histogram_series": hist_series,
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

