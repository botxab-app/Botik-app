# -*- coding: utf-8 -*-
"""
trading_bot/candle_store.py
Потокобезопасное хранилище свечей и эталонная фильтрация для индикаторов.
Исключает дубликаты, пустые свечи аукционов/клиринга и обеспечивает
точное совпадение расчёта MA, MACD и RSI с терминалом брокера.
"""

import threading
from collections import OrderedDict
from operator import itemgetter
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
    Потокобезопасное хранилище свечей фиксированного объема (по умолчанию 600 закрытых свечей):
      - потокобезопасный доступ через RLock
      - обновление/добавление ровно одной свечи на timestamp за O(1)
      - при allow_live_extra=True поддерживает модель «N закрытых + 1 открытая» (600 + 1 = 601; 400 + 1 для W):
        самая старая 1-я свеча удаляется только после формирования/закрытия 601-й, а 2-я становится 1-й
      - кэшированный отсортированный список для чтения за O(1) без повторных сортировок
      - исключение только свечей с нулевым объемом (volume <= 0)
    """

    def __init__(self, max_candles: int = 600, allow_live_extra: bool = False):
        self._lock = threading.RLock()
        self._by_time: Dict[str, Dict] = {}
        self._max = max(50, int(max_candles or 600))
        self._allow_live_extra: bool = bool(allow_live_extra)
        self._open_bar_key: Optional[str] = None
        self._sorted_keys: List[str] = []
        self._cached_valid: List[Dict] = []
        self._cache_dirty: bool = False

    def _effective_cap_locked(self, keys: List[str]) -> int:
        """Возвращает допустимый размер буфера: max_candles закрытых + 1 открытая (если последняя свеча открыта)."""
        if self._allow_live_extra and self._open_bar_key and keys and keys[-1] == self._open_bar_key:
            return self._max + 1
        if self._open_bar_key and (not keys or keys[-1] != self._open_bar_key):
            self._open_bar_key = None
        return self._max

    def _rebuild_cache_locked(self) -> None:
        """Перестраивает кэшированный отсортированный список и применяет FIFO-лимит закрытых свечей."""
        keys = sorted(self._by_time.keys())
        cap = self._effective_cap_locked(keys)
        if len(keys) > cap:
            excess = len(keys) - cap
            for k in keys[:excess]:
                self._by_time.pop(k, None)
            keys = keys[excess:]

        self._sorted_keys = keys
        self._cached_valid = [self._by_time[k] for k in keys]
        self._cache_dirty = False

    def _trim_fifo(self) -> None:
        """Удаляет самые старые свечи, поддерживая инвариант закрытых свечей self._max (+1 открытая)."""
        with self._lock:
            keys = sorted(self._by_time.keys())
            cap = self._effective_cap_locked(keys)
            if len(keys) > cap:
                self._rebuild_cache_locked()

    def upsert(self, candle_dict: Dict, is_open: Optional[bool] = None) -> bool:
        """
        Добавляет или обновляет свечу по временному ключу за O(1) для текущего/нового бара.
        Игнорирует пустые свечи с нулевым объемом (volume <= 0).
        Если is_open=True и allow_live_extra=True, свеча занимает дополнительный (601-й) слот открытого бара,
        а вытеснение 1-й (самой старой) закрытой свечи происходит строго при закрытии предыдущего открытого бара.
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
            prev_open_key = self._open_bar_key
            open_state_changed = False
            if self._allow_live_extra and is_open is True:
                if not self._sorted_keys or key >= self._sorted_keys[-1]:
                    if self._open_bar_key != key:
                        self._open_bar_key = key
                        open_state_changed = True
            elif is_open is False:
                if self._open_bar_key and key >= self._open_bar_key:
                    self._open_bar_key = None
                    open_state_changed = True
            elif self._open_bar_key and key > self._open_bar_key:
                # Пришла более новая свеча без явного флага is_open — прежний открытый бар уже закрылся
                self._open_bar_key = None
                open_state_changed = True

            old = self._by_time.get(key)
            same_ohlcv = old is not None and (
                old.get("open") == candle_dict.get("open")
                and old.get("high") == candle_dict.get("high")
                and old.get("low") == candle_dict.get("low")
                and old.get("close") == candle_dict.get("close")
                and old.get("volume") == candle_dict.get("volume")
            )
            if same_ohlcv:
                if open_state_changed:
                    self._rebuild_cache_locked()
                return False

            new_c = dict(candle_dict)
            self._by_time[key] = new_c

            if not self._cache_dirty and not open_state_changed:
                if self._sorted_keys and key == self._sorted_keys[-1]:
                    self._cached_valid[-1] = new_c
                    return True
                if not self._sorted_keys or key > self._sorted_keys[-1]:
                    self._sorted_keys.append(key)
                    self._cached_valid.append(new_c)
                    cap = self._effective_cap_locked(self._sorted_keys)
                    while len(self._sorted_keys) > cap:
                        oldest_key = self._sorted_keys.pop(0)
                        self._cached_valid.pop(0)
                        self._by_time.pop(oldest_key, None)
                    return True

            if prev_open_key != self._open_bar_key or self._cache_dirty or not self._sorted_keys or key != self._sorted_keys[-1]:
                self._rebuild_cache_locked()
            else:
                self._cached_valid[-1] = new_c
            return True

    def mark_open_bar_closed(self, bar_key: Optional[str] = None) -> bool:
        """
        Переводит текущую открытую (601-ю) свечу в статус закрытой и подрезает буфер до self._max
        (удаляя 1-ю свечу, чтобы 2-я стала 1-й). Возвращает True, если статус изменился.
        """
        norm_k = normalize_candle_time(bar_key) if bar_key else None
        with self._lock:
            if not self._open_bar_key:
                return False
            if norm_k and self._open_bar_key != norm_k:
                return False
            self._open_bar_key = None
            self._rebuild_cache_locked()
            return True

    def bulk_load(self, candles: List[Dict], open_bar_key: Optional[str] = None) -> int:
        """Массовая загрузка исторических свечей с фильтрацией и ограничением объема (max_candles закрытых + 1 открытая)."""
        if not candles:
            return 0
        valid_list = valid_indicator_candles(candles)
        if not valid_list:
            return 0
        norm_open = normalize_candle_time(open_bar_key) if open_bar_key else None
        loaded = 0
        with self._lock:
            for c in valid_list:
                k = candle_key(c)
                if k:
                    self._by_time[k] = dict(c)
                    loaded += 1

            if self._allow_live_extra and norm_open and norm_open in self._by_time:
                self._open_bar_key = norm_open
            else:
                self._open_bar_key = None

            self._rebuild_cache_locked()

        return loaded

    def replace_with_history(
        self,
        candles: List[Dict],
        preserve_last: Optional[Dict] = None,
        open_bar_key: Optional[str] = None,
    ) -> int:
        """
        Атомарная синхронизация хранилища с эталонной историей свечей брокера (полной или хвоста из 50 свечей).
        Сохраняет все уже накопленные валидные свечи с объемом > 0 (включая выходные, внебиржевые и бары,
        временно пропущенные в неполном ответе REST) и обновляет OHLCV по тем барам, которые реально пришли
        от брокера, поддерживая строго инвариант: self._max закрытых (+1 открытая при allow_live_extra=True).
        При закрытии 601-й свечи автоматически вытесняет 1-ю (самую старую), чтобы 2-я стала 1-й.
        """
        if not candles:
            return 0
        valid_list = valid_indicator_candles(candles)
        if not valid_list:
            return 0
        new_map: Dict[str, Dict] = {}
        norm_open = normalize_candle_time(open_bar_key) if open_bar_key else None

        with self._lock:
            # Сохраняем все уже накопленные валидные свечи (OHLC > 0 и volume > 0), чтобы:
            # 1) синхронизация хвоста (например, 50 свечей) сохраняла более раннюю историю;
            # 2) свечи выходного дня не терялись;
            # 3) неполный ответ REST брокера с временным «пробелом» (например, пропуск будних баров
            #    утром в выходной) не удалял уже имеющиеся валидные бары из буфера (защита от 600 -> 582).
            for existing_k, existing_c in self._by_time.items():
                try:
                    o_raw = existing_c.get("open")
                    h_raw = existing_c.get("high")
                    l_raw = existing_c.get("low")
                    c_raw = existing_c.get("close")
                    if o_raw is None or h_raw is None or l_raw is None or c_raw is None:
                        continue
                    if min(safe_float(o_raw), safe_float(h_raw), safe_float(l_raw), safe_float(c_raw)) <= 0.0:
                        continue
                    if safe_float(existing_c.get("volume", 0)) <= 0.0:
                        continue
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
            if self._allow_live_extra and norm_open and norm_open in self._by_time:
                self._open_bar_key = norm_open
            else:
                self._open_bar_key = None
            self._rebuild_cache_locked()
            return len(self._by_time)

    def open_bar_key(self) -> Optional[str]:
        """Нормализованный ключ текущей открытой (601-й) свечи, либо None."""
        with self._lock:
            if self._cache_dirty:
                self._rebuild_cache_locked()
            return self._open_bar_key

    def get_candle(self, bar_key: str) -> Optional[Dict]:
        """Возвращает копию свечи по её нормализованному временному ключу (O(1))."""
        k = normalize_candle_time(bar_key)
        if not k:
            return None
        with self._lock:
            c = self._by_time.get(k)
            return dict(c) if c is not None else None

    def has_overlap_with(self, candles: List[Dict]) -> bool:
        """
        Проверяет, перекрывается ли новый хвост свечей (например, 50 свечей) с уже накопленным хранилищем
        без временной «дыры» (т.е. самая старая свеча хвоста <= последней известной свечи в хранилище).
        """
        if not candles:
            return False
        first_k = ""
        for c in candles:
            k = candle_key(c)
            if k and (not first_k or k < first_k):
                first_k = k
        if not first_k:
            return False
        with self._lock:
            if self._cache_dirty:
                self._rebuild_cache_locked()
            if not self._sorted_keys:
                return False
            # Берём последнюю закрытую свечу (или последнюю в буфере, если закрытых нет)
            if self._open_bar_key and len(self._sorted_keys) >= 2 and self._sorted_keys[-1] == self._open_bar_key:
                ref_k = self._sorted_keys[-2]
            else:
                ref_k = self._sorted_keys[-1]
            return first_k <= ref_k

    def all_candles(self) -> List[Dict]:
        """Все свечи в хранилище, отсортированные по времени."""
        with self._lock:
            if self._cache_dirty:
                self._rebuild_cache_locked()
            return list(self._cached_valid)

    def valid_candles(self) -> List[Dict]:
        """Все валидные свечи с объемом торгов > 0 (до self._max закрытых + до 1 открытой), упорядоченные ASC."""
        with self._lock:
            if self._cache_dirty:
                self._rebuild_cache_locked()
            return list(self._cached_valid)

    def closed_candles(self) -> List[Dict]:
        """Только сформированные (закрытые) свечи (строго до self._max), без текущей открытой 601-й свечи."""
        with self._lock:
            if self._cache_dirty:
                self._rebuild_cache_locked()
            if self._open_bar_key and self._sorted_keys and self._sorted_keys[-1] == self._open_bar_key:
                return list(self._cached_valid[:-1])
            return list(self._cached_valid)

    def last_candle(self) -> Optional[Dict]:
        """Последняя (самая свежая) свеча в хранилище (O(1))."""
        with self._lock:
            if self._cache_dirty:
                self._rebuild_cache_locked()
            return self._cached_valid[-1] if self._cached_valid else None

    def stats(self) -> Dict[str, int]:
        """Статистика хранилища (всего, валидных, закрытых, открытая, отфильтровано)."""
        with self._lock:
            if self._cache_dirty:
                self._rebuild_cache_locked()
            total = len(self._by_time)
            valid = len(self._cached_valid)
            has_open = 1 if (self._open_bar_key and self._sorted_keys and self._sorted_keys[-1] == self._open_bar_key) else 0
            closed = max(0, valid - has_open)
            return {
                "total": total,
                "valid": valid,
                "closed": closed,
                "has_open": has_open,
                "filtered_out": max(0, total - valid),
            }


# ======================================================================
# ЭТАЛОННЫЕ ФУНКЦИИ РАСЧЁТА ИНДИКАТОРОВ
# ======================================================================

def calculate_sma(candles: List[Dict], period: int) -> Optional[float]:
    """SMA: rolling(window=period).mean() — последнее значение. Читаются только последние period свечей
    (раньше строился список цен всех ~600 свечей на каждом тике); порядок суммирования тот же — результат идентичен."""
    if len(candles) < period:
        return None
    return sum([float(c["close"]) for c in candles[-period:]]) / period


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


# ----------------------------------------------------------------------
# Кеш «префикса» для MACD и RSI.
#
# На каждом тике меняется только цена последней (формирующейся) свечи, а остальные ~600 свечей окна
# те же. Раньше MACD и RSI каждый раз пересчитывались по всему окну: в бэктесте это ~75% времени
# прогона, в боевом шарде — основная работа на тик. Теперь состояние рекуррентных формул после
# предпоследней свечи кешируется, а на тике применяется один шаг для последней свечи.
#
# Результат бит-в-бит совпадает с полным пересчётом: те же операции с плавающей точкой в том же
# порядке. Кеш используется, только если цены всех свечей, кроме последней, совпадают с
# закешированными (сравнение кортежей — в C, быстро). Любая правка истории, сдвиг окна или новая
# свеча дают промах и полный пересчёт, как раньше.
# ----------------------------------------------------------------------
_CS_CLOSE = itemgetter("close")
_PREFIX_CACHE: "OrderedDict[Any, Any]" = OrderedDict()
# LRU: для каждого ряда нужна только последняя запись (MACD + RSI), 1024 хватает на ~500 роботов в шарде
_PREFIX_CACHE_MAX = 1024
_PREFIX_LOCK = threading.Lock()


def _prefix_cache_get(key: Any, prefix_closes: tuple) -> Any:
    with _PREFIX_LOCK:
        hit = _PREFIX_CACHE.get(key)
        if hit is None:
            return None
        _PREFIX_CACHE.move_to_end(key)
    if hit[0] == prefix_closes:
        return hit[1]
    return None


def _prefix_cache_put(key: Any, prefix_closes: tuple, state: Any) -> None:
    with _PREFIX_LOCK:
        _PREFIX_CACHE[key] = (prefix_closes, state)
        _PREFIX_CACHE.move_to_end(key)
        while len(_PREFIX_CACHE) > _PREFIX_CACHE_MAX:
            _PREFIX_CACHE.popitem(last=False)


def _series_key(kind: str, params: tuple, candles: List[Dict], n: int) -> tuple:
    # Ключ отделяет ряды разных роботов/тикеров в одном процессе; точность обеспечивает сравнение цен префикса
    first = candles[0]
    prev = candles[n - 2]
    return (kind, params, n, first.get("time"), prev.get("time"), first.get("close"), prev.get("close"))


def calculate_macd_indicator(
    candles: List[Dict],
    fast: int = 12,
    slow: int = 26,
    signal: int = 9,
) -> Dict[str, Optional[float]]:
    """MACD с кешем префикса (см. выше). Формула и результат — как у _calculate_macd_indicator_full."""
    n = len(candles)
    fast_i = max(1, int(fast or 12))
    slow_i = max(fast_i + 1, int(slow or 26))
    sig_i = max(1, int(signal or 9))
    # Нужен префикс, в котором уже есть сигнальная линия; иначе — полный расчёт
    if n < slow_i + sig_i + 2:
        return _calculate_macd_indicator_full(candles, fast, slow, signal)
    try:
        raw = tuple(map(_CS_CLOSE, candles))
    except (KeyError, TypeError):
        return _calculate_macd_indicator_full(candles, fast, slow, signal)
    if None in raw:
        return _calculate_macd_indicator_full(candles, fast, slow, signal)
    key = _series_key("macd", (fast_i, slow_i, sig_i), candles, n)
    prefix = raw[:-1]
    state = _prefix_cache_get(key, prefix)
    if state is None:
        state = _macd_prefix_state([float(x) for x in prefix], fast_i, slow_i, sig_i)
        _prefix_cache_put(key, prefix, state)
    ema_f, ema_s, sig, hist_tail = state
    k_fast = 2.0 / (fast_i + 1.0)
    k_slow = 2.0 / (slow_i + 1.0)
    k_sig = 2.0 / (sig_i + 1.0)
    val = float(raw[-1])
    ema_f = val * k_fast + ema_f * (1.0 - k_fast)
    ema_s = val * k_slow + ema_s * (1.0 - k_slow)
    m = ema_f - ema_s
    sig = m * k_sig + sig * (1.0 - k_sig)
    curr_macd = float(m)
    curr_sig = float(sig)
    hist_series = hist_tail + [float(m - sig)]
    return {
        "macd_line": curr_macd,
        "signal_line": curr_sig,
        "histogram": float(curr_macd - curr_sig),
        "histogram_series": hist_series[-100:],
    }


def _macd_prefix_state(closes: List[float], fast: int, slow: int, signal: int):
    """Состояние после последней цены closes: (ema_fast, ema_slow, signal, хвост гистограммы до 99 точек)."""
    k_fast = 2.0 / (fast + 1.0)
    k_slow = 2.0 / (slow + 1.0)
    k_sig = 2.0 / (signal + 1.0)
    ema_f = sum(closes[:fast]) / float(fast)
    for val in closes[fast:slow]:
        ema_f = val * k_fast + ema_f * (1.0 - k_fast)
    ema_s = sum(closes[:slow]) / float(slow)
    macd_series: List[float] = [ema_f - ema_s]
    for val in closes[slow:]:
        ema_f = val * k_fast + ema_f * (1.0 - k_fast)
        ema_s = val * k_slow + ema_s * (1.0 - k_slow)
        macd_series.append(ema_f - ema_s)
    sig = sum(macd_series[:signal]) / float(signal)
    hist_series: List[float] = [float(macd_series[signal - 1] - sig)]
    for m in macd_series[signal:]:
        sig = m * k_sig + sig * (1.0 - k_sig)
        hist_series.append(float(m - sig))
    return (ema_f, ema_s, sig, hist_series[-99:])


def _calculate_macd_indicator_full(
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
    """RSI Уайлдера с кешем префикса (см. выше). Результат — как у _calculate_rsi_indicator_full."""
    n = len(candles)
    if period < 1 or n < period + 3:
        return _calculate_rsi_indicator_full(candles, period)
    try:
        raw = tuple(map(_CS_CLOSE, candles))
    except (KeyError, TypeError):
        return _calculate_rsi_indicator_full(candles, period)
    if None in raw:
        return _calculate_rsi_indicator_full(candles, period)
    key = _series_key("rsi", (period,), candles, n)
    prefix = raw[:-1]
    state = _prefix_cache_get(key, prefix)
    if state is None:
        closes = [float(x) for x in prefix]
        deltas = [closes[i] - closes[i - 1] for i in range(1, len(closes))]
        avg_gain = sum(max(d, 0.0) for d in deltas[:period]) / period
        avg_loss = sum(max(-d, 0.0) for d in deltas[:period]) / period
        for d in deltas[period:]:
            g = max(d, 0.0)
            l = max(-d, 0.0)
            avg_gain = (avg_gain * (period - 1) + g) / period
            avg_loss = (avg_loss * (period - 1) + l) / period
        state = (avg_gain, avg_loss, closes[-1])
        _prefix_cache_put(key, prefix, state)
    avg_gain, avg_loss, prev_close = state
    d = float(raw[-1]) - prev_close
    g = max(d, 0.0)
    l = max(-d, 0.0)
    avg_gain = (avg_gain * (period - 1) + g) / period
    avg_loss = (avg_loss * (period - 1) + l) / period
    if avg_loss == 0:
        return 100.0 if avg_gain > 0 else 50.0
    rs = avg_gain / avg_loss
    return float(100.0 - (100.0 / (1.0 + rs)))


def _calculate_rsi_indicator_full(candles: List[Dict], period: int = 14) -> Optional[float]:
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


# ----------------------------------------------------------------------
# Инкрементальный кеш серий для MACD (Elliott Wave) и TEMA.
#
# При шаговом прогоне бэктеста (или при каждом закрытии нового бара) серия
# закрытых свечей растёт на 1 бар: raw[:-1] == cached_raw, либо обновляется
# только последний формирующийся бар: raw[:-1] == cached_raw[:-1].
# Кешируя состояние рекуррентных EMA на предпоследней и последней свечах,
# мы выполняем O(1) операций на бар вместо O(N), сохраняя бит-в-бит
# идентичные операции с плавающей точкой и порядок вычислений.
# ----------------------------------------------------------------------
_SERIES_CACHE: "OrderedDict[Any, Any]" = OrderedDict()
_SERIES_CACHE_MAX = 256
_SERIES_LOCK = threading.Lock()


def _series_cache_get(key: Any) -> Any:
    with _SERIES_LOCK:
        hit = _SERIES_CACHE.get(key)
        if hit is not None:
            _SERIES_CACHE.move_to_end(key)
        return hit


def _series_cache_put(key: Any, value: Any) -> None:
    with _SERIES_LOCK:
        _SERIES_CACHE[key] = value
        _SERIES_CACHE.move_to_end(key)
        while len(_SERIES_CACHE) > _SERIES_CACHE_MAX:
            _SERIES_CACHE.popitem(last=False)


def _calculate_macd_series_full(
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


def calculate_macd_series(
    candles: List[Dict],
    fast: int = 12,
    slow: int = 26,
    signal: int = 9,
) -> Dict[str, List[Optional[float]]]:
    """
    Классический ряд MACD с инкрементальным кешем префикса.
    Результат бит-в-бит совпадает с _calculate_macd_series_full.
    """
    n = len(candles)
    fast_i = max(1, int(fast or 12))
    slow_i = max(fast_i + 1, int(slow or 26))
    sig_i = max(1, int(signal or 9))
    min_cached_len = slow_i + sig_i + 1

    if n < min_cached_len:
        return _calculate_macd_series_full(candles, fast_i, slow_i, sig_i)

    try:
        raw = tuple(map(_CS_CLOSE, candles))
    except (KeyError, TypeError):
        return _calculate_macd_series_full(candles, fast_i, slow_i, sig_i)
    if None in raw:
        return _calculate_macd_series_full(candles, fast_i, slow_i, sig_i)

    cache_key = ("macd_series", fast_i, slow_i, sig_i, candles[0].get("time"), raw[0])
    k_fast = 2.0 / (fast_i + 1.0)
    k_slow = 2.0 / (slow_i + 1.0)
    k_sig = 2.0 / (sig_i + 1.0)

    cached = _series_cache_get(cache_key)
    if cached is not None:
        c_raw, ema_f, ema_s, sig, prev_ema_f, prev_ema_s, prev_sig, m_out, s_out, h_out = cached
        c_len = len(c_raw)
        if n == c_len and raw == c_raw:
            return {"macd": list(m_out), "macd_signal": list(s_out), "macd_hist": list(h_out)}

        if n == c_len + 1 and raw[:-1] == c_raw:
            val = float(raw[-1])
            new_ef = val * k_fast + ema_f * (1.0 - k_fast)
            new_es = val * k_slow + ema_s * (1.0 - k_slow)
            new_m = float(new_ef - new_es)
            new_sig = new_m * k_sig + sig * (1.0 - k_sig)
            new_m_out = list(m_out)
            new_s_out = list(s_out)
            new_h_out = list(h_out)
            new_m_out.append(new_m)
            new_s_out.append(float(new_sig))
            new_h_out.append(float(new_m - new_sig))
            _series_cache_put(
                cache_key,
                (raw, new_ef, new_es, new_sig, ema_f, ema_s, sig, new_m_out, new_s_out, new_h_out),
            )
            return {
                "macd": list(new_m_out),
                "macd_signal": list(new_s_out),
                "macd_hist": list(new_h_out),
            }

        if n == c_len and raw[:-1] == c_raw[:-1]:
            val = float(raw[-1])
            new_ef = val * k_fast + prev_ema_f * (1.0 - k_fast)
            new_es = val * k_slow + prev_ema_s * (1.0 - k_slow)
            new_m = float(new_ef - new_es)
            new_sig = new_m * k_sig + prev_sig * (1.0 - k_sig)
            new_m_out = list(m_out)
            new_s_out = list(s_out)
            new_h_out = list(h_out)
            new_m_out[-1] = new_m
            new_s_out[-1] = float(new_sig)
            new_h_out[-1] = float(new_m - new_sig)
            _series_cache_put(
                cache_key,
                (raw, new_ef, new_es, new_sig, prev_ema_f, prev_ema_s, prev_sig, new_m_out, new_s_out, new_h_out),
            )
            return {
                "macd": list(new_m_out),
                "macd_signal": list(new_s_out),
                "macd_hist": list(new_h_out),
            }

    # Полный расчёт с сохранением рекуррентного состояния последних двух баров
    closes = [float(x) for x in raw]
    macd_out: List[Optional[float]] = [None] * n
    signal_out: List[Optional[float]] = [None] * n
    hist_out: List[Optional[float]] = [None] * n

    ema_f = sum(closes[:fast_i]) / float(fast_i)
    for val in closes[fast_i:slow_i]:
        ema_f = val * k_fast + ema_f * (1.0 - k_fast)

    ema_s = sum(closes[:slow_i]) / float(slow_i)

    first_macd = float(ema_f - ema_s)
    macd_out[slow_i - 1] = first_macd
    macd_series: List[float] = [first_macd]

    prev_ema_f = ema_f
    prev_ema_s = ema_s
    for idx in range(slow_i, n):
        if idx == n - 1:
            prev_ema_f = ema_f
            prev_ema_s = ema_s
        val = closes[idx]
        ema_f = val * k_fast + ema_f * (1.0 - k_fast)
        ema_s = val * k_slow + ema_s * (1.0 - k_slow)
        m = float(ema_f - ema_s)
        macd_out[idx] = m
        macd_series.append(m)

    sig = sum(macd_series[:sig_i]) / float(sig_i)
    c_idx = slow_i - 1 + (sig_i - 1)
    signal_out[c_idx] = float(sig)
    hist_out[c_idx] = float(macd_series[sig_i - 1] - sig)
    prev_sig = sig
    ms_len = len(macd_series)
    for j in range(sig_i, ms_len):
        if j == ms_len - 1:
            prev_sig = sig
        m = macd_series[j]
        sig = m * k_sig + sig * (1.0 - k_sig)
        c_idx = slow_i - 1 + j
        signal_out[c_idx] = float(sig)
        hist_out[c_idx] = float(m - sig)

    _series_cache_put(
        cache_key,
        (raw, ema_f, ema_s, sig, prev_ema_f, prev_ema_s, prev_sig, macd_out, signal_out, hist_out),
    )
    return {"macd": list(macd_out), "macd_signal": list(signal_out), "macd_hist": list(hist_out)}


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


def _calculate_tema_series_full(candles: List[Dict], period: int = 9) -> List[Optional[float]]:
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


def calculate_tema_series(candles: List[Dict], period: int = 9) -> List[Optional[float]]:
    """
    TEMA с инкрементальным кешем префикса (O(1) на новый закрытый бар при шаговом прогоне).
    Результат бит-в-бит совпадает с _calculate_tema_series_full.
    """
    n = len(candles)
    p = max(1, int(period if period is not None else 9))
    min_cached_len = 3 * p - 1  # минимум 2 рассчитанные точки TEMA для prev/curr состояния

    if p == 1 or n < min_cached_len:
        return _calculate_tema_series_full(candles, p)

    try:
        raw = tuple(map(_CS_CLOSE, candles))
    except (KeyError, TypeError):
        return _calculate_tema_series_full(candles, p)
    if None in raw:
        return _calculate_tema_series_full(candles, p)

    cache_key = ("tema_series", p, candles[0].get("time"), raw[0])
    k = 2.0 / (p + 1.0)
    one_minus_k = 1.0 - k

    cached = _series_cache_get(cache_key)
    if cached is not None:
        c_raw, e1, e2, e3, prev_e1, prev_e2, prev_e3, res_out = cached
        c_len = len(c_raw)
        if n == c_len and raw == c_raw:
            return list(res_out)

        if n == c_len + 1 and raw[:-1] == c_raw:
            c_val = float(raw[-1])
            new_e1 = c_val * k + e1 * one_minus_k
            new_e2 = float(new_e1) * k + e2 * one_minus_k
            new_e3 = float(new_e2) * k + e3 * one_minus_k
            new_tema = float(3.0 * float(new_e1) - 3.0 * float(new_e2) + new_e3)
            new_res = list(res_out)
            new_res.append(new_tema)
            _series_cache_put(cache_key, (raw, new_e1, new_e2, new_e3, e1, e2, e3, new_res))
            return list(new_res)

        if n == c_len and raw[:-1] == c_raw[:-1]:
            c_val = float(raw[-1])
            new_e1 = c_val * k + prev_e1 * one_minus_k
            new_e2 = float(new_e1) * k + prev_e2 * one_minus_k
            new_e3 = float(new_e2) * k + prev_e3 * one_minus_k
            new_tema = float(3.0 * float(new_e1) - 3.0 * float(new_e2) + new_e3)
            new_res = list(res_out)
            new_res[-1] = new_tema
            _series_cache_put(cache_key, (raw, new_e1, new_e2, new_e3, prev_e1, prev_e2, prev_e3, new_res))
            return list(new_res)

    closes = [float(x) for x in raw]
    result: List[Optional[float]] = [None] * n

    ema1_list: List[Optional[float]] = [None] * n
    e1 = sum(closes[:p]) / float(p)
    ema1_list[p - 1] = e1
    for i in range(p, n):
        e1 = closes[i] * k + e1 * one_minus_k
        ema1_list[i] = e1

    ema2_start = 2 * p - 2
    ema2_list: List[Optional[float]] = [None] * n
    e2 = sum(float(ema1_list[j]) for j in range(p - 1, ema2_start + 1)) / float(p)
    ema2_list[ema2_start] = e2
    for i in range(ema2_start + 1, n):
        e2 = float(ema1_list[i]) * k + e2 * one_minus_k
        ema2_list[i] = e2

    ema3_start = 3 * p - 3
    e3 = sum(float(ema2_list[j]) for j in range(ema2_start, ema3_start + 1)) / float(p)
    result[ema3_start] = float(3.0 * float(ema1_list[ema3_start]) - 3.0 * float(ema2_list[ema3_start]) + e3)
    prev_e3 = e3
    for i in range(ema3_start + 1, n):
        if i == n - 1:
            prev_e3 = e3
        e3 = float(ema2_list[i]) * k + e3 * one_minus_k
        result[i] = float(3.0 * float(ema1_list[i]) - 3.0 * float(ema2_list[i]) + e3)

    prev_e1 = float(ema1_list[n - 2])
    prev_e2 = float(ema2_list[n - 2])
    _series_cache_put(cache_key, (raw, float(ema1_list[n - 1]), float(ema2_list[n - 1]), e3, prev_e1, prev_e2, prev_e3, result))
    return list(result)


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




