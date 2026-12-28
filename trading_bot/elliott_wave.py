# -*- coding: utf-8 -*-
"""
trading_bot/elliott_wave.py
Математическое ядро волнового анализа Ральфа Нельсона Эллиотта по методичке Trader Evolution
(https://traderevolution.ru/guide-elliott-wave-theory и https://traderevolution.ru/elliott-tabs).

Реализует:
1. Построение свингов и Ортодоксальных точек (Swing & Orthodox Pivot Detector) без заглядывания в будущее (no look-ahead bias),
   с поддержкой усечений 5-й волны и пробоев волны B в расширенном/бегущем флете.
2. Чек-лист валидации 7 моделей из /elliott-tabs:
   - Импульс (1-2-3-4-5, проверка нерушимых аксиом, растяжения 1/3/5 и чередования 2/4)
   - Начальная диагональ (НДТ: нарушение перекрытия 4 и 1, сужающаяся 3<1, 5<3, 4<2 и расширяющаяся 3>1, 5>3, 4>2, без усечения)
   - Конечная диагональ (КДТ: нарушение перекрытия 4 и 1, сужающаяся/расширяющаяся, допускается усечение и выброс)
   - Зигзаг (A-B-C, B не пробивает начало A, C пробивает конец A)
   - Двойной зигзаг (W-X-Y, X не пробивает начало W, Y пробивает конец W)
   - Плоскость (Расширенный флет: B пробивает начало A, C пробивает конец A; Бегущий флет: B пробивает начало A, C не пробивает конец A)
   - Треугольник (A-B-C-D-E: симметричный, восходящий/нисходящий, расширяющийся)
3. Калькулятор 2-точечных сеток и 3-точечных расширений Фибоначчи и Кластерных зон (Fibonacci Cluster Engine).
4. Детектор волновой дивергенции MACD (пик на 3-й волне, дивергенция 3-5, A-C, W-Y) и Price Action подтверждения внутри кластера.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

try:
    from .candle_store import calculate_macd_series, candle_key, valid_indicator_candles
    from .utils import safe_float
except ImportError:
    from candle_store import calculate_macd_series, candle_key, valid_indicator_candles
    from utils import safe_float


# ======================================================================
# КОНСТАНТЫ И УРОВНИ ФИБОНАЧЧИ ПО МЕТОДИЧКЕ TRADER EVOLUTION
# ======================================================================

# Сетка Коррекции (2 точки: от начала до конца импульса)
FIBO_DEEP_CORRECTION_LEVELS: Dict[float, float] = {
    0.618: 1.0,   # Чаще всего для глубокой коррекции (Волна 2, B зигзага)
    0.500: 0.75,  # Реже
    0.786: 0.70,  # Реже
}

FIBO_FLAT_CORRECTION_LEVELS: Dict[float, float] = {
    0.382: 1.0,   # Чаще всего для плоской коррекции (Волна 4)
    0.236: 0.70,  # Реже
    0.500: 0.75,  # Реже
}

# Сетка Импульса по коррекции (2 точки: от вершины 1/A до дна 2/B)
FIBO_GRID_IMPULSE_WAVE3_LEVELS: Dict[float, float] = {
    1.618: 1.0,
    2.000: 0.90,
    2.618: 0.85,
}

FIBO_GRID_IMPULSE_WAVEC_LEVELS: Dict[float, float] = {
    1.272: 0.95,
    1.618: 1.0,
    2.000: 0.75,
}

# Расширение Коррекции (3 точки для Волны 4: т.0=конец W1, т.1=конец W2, т.2=конец W3)
FIBO_EXT_CORRECTION_WAVE4_LEVELS: Dict[float, float] = {
    0.618: 0.95,
    0.786: 0.90,
    1.000: 1.0,
    1.272: 0.80,
    1.618: 0.75,
}

# Расширение Импульса (3 точки: т.0=начало W1/A, т.1=конец W1/A, т.2=конец W2/B или W4)
FIBO_EXT_IMPULSE_WAVE3_LEVELS: Dict[float, float] = {
    1.618: 1.0,
    2.000: 0.90,
    2.618: 0.85,
}

FIBO_EXT_IMPULSE_WAVE5_LEVELS: Dict[float, float] = {
    0.618: 0.95,  # Часто при растянутой 1-й волне
    0.786: 0.85,
    1.000: 1.0,   # Чаще всего при растянутой 3-й волне (W5 ~ W1)
    1.618: 0.90,  # При растянутой 5-й волне
}

FIBO_EXT_IMPULSE_WAVEC_ZIGZAG_LEVELS: Dict[float, float] = {
    0.618: 0.80,
    1.000: 1.0,   # Чаще всего работает 1 к 1 (A == C, W == Y)
    1.272: 0.85,
    1.618: 0.90,
}

FIBO_EXT_EXPANDED_FLAT_WAVEC_LEVELS: Dict[float, float] = {
    1.618: 1.0,   # Для волны C расширенного флета чаще всего 161.8%
    1.272: 0.80,
    1.000: 0.75,
}

FIBO_EXT_RUNNING_FLAT_WAVEC_LEVELS: Dict[float, float] = {
    1.000: 1.0,   # Для волны C бегущего флета чаще всего 100%
    0.786: 0.80,
}

# Соотношения чередующихся волн для треугольников и диагоналей
FIBO_CONTRACTING_ALTERNATING_LEVELS: Tuple[float, ...] = (0.618, 0.786)
FIBO_EXPANDING_ALTERNATING_LEVELS: Tuple[float, ...] = (1.272, 1.618)


# ======================================================================
# СТРУКТУРЫ ДАННЫХ ВОЛН, ОРТОДОКСАЛЬНЫХ ТОЧЕК И КЛАСТЕРОВ
# ======================================================================

@dataclass
class WavePivot:
    """
    Узел (вершина/впадина) волновой структуры.
    Хранит как фактический ценовой экстремум (extremum_price), так и ортодоксальную точку
    окончания волны (orthodox_price), которая используется для построения сеток и расширений Фибоначчи.
    """
    index: int
    bar_key: str
    kind: str  # 'high' или 'low'
    extremum_price: float
    orthodox_price: float
    close_price: float
    macd_val: Optional[float] = None
    macd_hist: Optional[float] = None
    is_truncated: bool = False
    is_b_overshoot: bool = False
    wave_label: Optional[str] = None

    @property
    def price(self) -> float:
        """По правилам методички все измерения Фибоначчи и длины волн строятся от ортодоксальных точек."""
        return float(self.orthodox_price)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "index": self.index,
            "bar_key": self.bar_key,
            "kind": self.kind,
            "extremum_price": round(float(self.extremum_price), 6),
            "orthodox_price": round(float(self.orthodox_price), 6),
            "close_price": round(float(self.close_price), 6),
            "macd_val": round(float(self.macd_val), 6) if self.macd_val is not None else None,
            "macd_hist": round(float(self.macd_hist), 6) if self.macd_hist is not None else None,
            "is_truncated": bool(self.is_truncated),
            "is_b_overshoot": bool(self.is_b_overshoot),
            "wave_label": self.wave_label,
        }


@dataclass
class FiboLevelItem:
    """Отдельный уровень Фибоначчи (сетка или расширение)."""
    source_type: str       # 'grid_correction' | 'grid_impulse' | 'ext_correction' | 'ext_impulse'
    target_wave: str       # 'W2' | 'W3' | 'W4' | 'W5' | 'WC' | 'WY' | 'Triangle'
    ratio: float           # Например, 0.618, 1.0, 1.618
    price: float           # Расчётная цена уровня
    probability_weight: float = 1.0
    description: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return {
            "source_type": self.source_type,
            "target_wave": self.target_wave,
            "ratio": round(float(self.ratio), 4),
            "price": round(float(self.price), 6),
            "probability_weight": round(float(self.probability_weight), 3),
            "description": self.description,
        }


@dataclass
class FiboClusterZone:
    """
    Кластер Фибоначчи — зона, где сходятся 2–3 и более уровней от различных измерений Фибоначчи
    (включая сетку и расширение). Выделяется наиболее вероятный кластер по суммарному весу уровней.
    """
    center_price: float
    low_price: float
    high_price: float
    target_wave: str
    role: str  # 'entry' (окончание коррекции / вход) или 'exit' (окончание импульса / выход / разворот)
    levels: List[FiboLevelItem] = field(default_factory=list)
    total_weight: float = 0.0
    distinct_sources_count: int = 0
    is_primary: bool = False

    def contains_price(self, curr_price: float, extra_tolerance_pct: float = 0.0) -> bool:
        if curr_price <= 0 or self.center_price <= 0:
            return False
        pad = self.center_price * (max(0.0, float(extra_tolerance_pct)) / 100.0)
        return (self.low_price - pad) <= curr_price <= (self.high_price + pad)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "center_price": round(float(self.center_price), 6),
            "low_price": round(float(self.low_price), 6),
            "high_price": round(float(self.high_price), 6),
            "target_wave": self.target_wave,
            "role": self.role,
            "levels_count": len(self.levels),
            "distinct_sources_count": self.distinct_sources_count,
            "total_weight": round(float(self.total_weight), 3),
            "is_primary": bool(self.is_primary),
            "ratios": [round(lvl.ratio * 100.0, 1) for lvl in self.levels],
            "levels": [lvl.to_dict() for lvl in self.levels],
        }


@dataclass
class PatternValidationResult:
    """Результат проверки волновой структуры по чек-листу /elliott-tabs."""
    pattern_type: str
    direction: str  # 'up' (бычий) или 'down' (медвежий)
    is_valid: bool
    current_wave: str
    sub_type: str = ""
    score: float = 0.0
    checklist: Dict[str, bool] = field(default_factory=dict)
    invalidation_price: Optional[float] = None
    extended_wave: Optional[str] = None
    alternation_expected: Optional[str] = None  # 'flat' (после глубокой W2) или 'deep' (после плоской W2)
    pivots: List[WavePivot] = field(default_factory=list)
    notes: List[str] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "pattern_type": self.pattern_type,
            "direction": self.direction,
            "is_valid": bool(self.is_valid),
            "current_wave": self.current_wave,
            "sub_type": self.sub_type,
            "score": round(float(self.score), 3),
            "checklist": dict(self.checklist),
            "invalidation_price": round(float(self.invalidation_price), 6) if self.invalidation_price is not None else None,
            "extended_wave": self.extended_wave,
            "alternation_expected": self.alternation_expected,
            "pivots": [p.to_dict() for p in self.pivots],
            "notes": list(self.notes),
        }


# ======================================================================
# 1. ДЕТЕКТОР СВИНГОВ И ОРТОДОКСАЛЬНЫХ ТОЧЕК (БЕЗ LOOK-AHEAD BIAS)
# ======================================================================

class OrthodoxPivotDetector:
    """
    Строит цепочку чередующихся волновых пивотов (High <-> Low) строго по закрытым барам.
    Вычисляет ортодоксальные точки окончания моделей:
      - При усечении 5-й волны (когда 5-я волна не пробивает экстремум 3-й волны, формируя двойную вершину/дно),
        ортодоксальной точкой окончания импульса фиксируется именно вершина/дно усеченной 5-й волны.
      - В расширенном и бегущем флете (где волна B пробивает начало волны A), ортодоксальное начало
        коррекции сохраняется в точке начала волны A, а точка B помечается флагом is_b_overshoot=True.
    """

    def __init__(self, zigzag_pct: float = 0.8, pivot_bars: int = 3):
        self.zigzag_pct: float = max(0.05, float(zigzag_pct or 0.8))
        self.pivot_bars: int = max(1, int(pivot_bars or 3))

    def extract_pivots(
        self,
        candles: List[Dict[str, Any]],
        macd_series: Optional[List[Optional[float]]] = None,
        macd_hist_series: Optional[List[Optional[float]]] = None,
    ) -> List[WavePivot]:
        if not candles or len(candles) < max(3, self.pivot_bars):
            return []

        n = len(candles)
        pct_thresh = self.zigzag_pct / 100.0
        pivots: List[WavePivot] = []

        first_c = candles[0]
        first_h = safe_float(first_c.get("high"), safe_float(first_c.get("close"), 0.0))
        first_l = safe_float(first_c.get("low"), safe_float(first_c.get("close"), 0.0))
        first_close = safe_float(first_c.get("close"), first_h)
        first_key = candle_key(first_c) or "0"

        # Инициализация поиска первого направления свинга
        cur_dir: Optional[str] = None  # 'up' (ищем high) или 'down' (ищем low)
        extreme_idx = 0
        extreme_price = first_close
        bars_since_extreme = 0

        high_init_idx = 0
        high_init_val = first_h
        low_init_idx = 0
        low_init_val = first_l

        for i in range(1, n):
            c = candles[i]
            h = safe_float(c.get("high"), 0.0)
            l = safe_float(c.get("low"), 0.0)
            cl = safe_float(c.get("close"), 0.0)
            if min(h, l, cl) <= 0:
                continue

            if cur_dir is None:
                if h > high_init_val:
                    high_init_val = h
                    high_init_idx = i
                if l < low_init_val:
                    low_init_val = l
                    low_init_idx = i

                up_move = (high_init_val - first_l) / first_l if first_l > 0 else 0.0
                down_move = (first_h - low_init_val) / first_h if first_h > 0 else 0.0

                if up_move >= pct_thresh and (up_move >= down_move or high_init_idx > low_init_idx):
                    # Стартовый пивот — low, текущее движение — вверх
                    start_c = candles[low_init_idx] if low_init_idx < high_init_idx else first_c
                    start_idx = low_init_idx if low_init_idx < high_init_idx else 0
                    start_l = safe_float(start_c.get("low"), first_l)
                    pivots.append(
                        self._make_pivot(
                            start_idx,
                            candles,
                            "low",
                            start_l,
                            macd_series,
                            macd_hist_series,
                        )
                    )
                    cur_dir = "up"
                    extreme_idx = high_init_idx
                    extreme_price = high_init_val
                    bars_since_extreme = i - high_init_idx
                elif down_move >= pct_thresh:
                    # Стартовый пивот — high, текущее движение — вниз
                    start_c = candles[high_init_idx] if high_init_idx < low_init_idx else first_c
                    start_idx = high_init_idx if high_init_idx < low_init_idx else 0
                    start_h = safe_float(start_c.get("high"), first_h)
                    pivots.append(
                        self._make_pivot(
                            start_idx,
                            candles,
                            "high",
                            start_h,
                            macd_series,
                            macd_hist_series,
                        )
                    )
                    cur_dir = "down"
                    extreme_idx = low_init_idx
                    extreme_price = low_init_val
                    bars_since_extreme = i - low_init_idx
                continue

            if cur_dir == "up":
                if h >= extreme_price:
                    extreme_price = h
                    extreme_idx = i
                    bars_since_extreme = 0
                else:
                    bars_since_extreme += 1
                    pullback = (extreme_price - l) / extreme_price if extreme_price > 0 else 0.0
                    if pullback >= pct_thresh and bars_since_extreme >= self.pivot_bars:
                        pivots.append(
                            self._make_pivot(
                                extreme_idx,
                                candles,
                                "high",
                                extreme_price,
                                macd_series,
                                macd_hist_series,
                            )
                        )
                        cur_dir = "down"
                        extreme_idx = i
                        extreme_price = l
                        bars_since_extreme = 0
            else:  # cur_dir == "down"
                if l <= extreme_price:
                    extreme_price = l
                    extreme_idx = i
                    bars_since_extreme = 0
                else:
                    bars_since_extreme += 1
                    bounce = (h - extreme_price) / extreme_price if extreme_price > 0 else 0.0
                    if bounce >= pct_thresh and bars_since_extreme >= self.pivot_bars:
                        pivots.append(
                            self._make_pivot(
                                extreme_idx,
                                candles,
                                "low",
                                extreme_price,
                                macd_series,
                                macd_hist_series,
                            )
                        )
                        cur_dir = "up"
                        extreme_idx = i
                        extreme_price = h
                        bars_since_extreme = 0

        # Добавляем текущий формирующийся (но уже валидный по закрытому бару) последний экстремум,
        # чтобы робот видел окончание текущей волны без заглядывания в будущее
        if cur_dir is not None and (not pivots or pivots[-1].index != extreme_idx):
            kind = "high" if cur_dir == "up" else "low"
            if not pivots or pivots[-1].kind != kind:
                pivots.append(
                    self._make_pivot(
                        extreme_idx,
                        candles,
                        kind,
                        extreme_price,
                        macd_series,
                        macd_hist_series,
                    )
                )

        self._annotate_orthodox_points(pivots)
        return pivots

    def _make_pivot(
        self,
        idx: int,
        candles: List[Dict[str, Any]],
        kind: str,
        price: float,
        macd_series: Optional[List[Optional[float]]],
        macd_hist_series: Optional[List[Optional[float]]],
    ) -> WavePivot:
        c = candles[idx]
        cl = safe_float(c.get("close"), price)
        b_key = candle_key(c) or str(idx)

        # Берём пиковый MACD в окрестности [-1, +1] закрытых баров до idx (не заглядывая дальше текущего бара)
        macd_v: Optional[float] = None
        hist_v: Optional[float] = None
        if macd_series and idx < len(macd_series):
            win_start = max(0, idx - 1)
            vals = [macd_series[k] for k in range(win_start, idx + 1) if macd_series[k] is not None]
            if vals:
                macd_v = max(vals) if kind == "high" else min(vals)
        if macd_hist_series and idx < len(macd_hist_series):
            win_start = max(0, idx - 1)
            h_vals = [macd_hist_series[k] for k in range(win_start, idx + 1) if macd_hist_series[k] is not None]
            if h_vals:
                hist_v = max(h_vals) if kind == "high" else min(h_vals)

        return WavePivot(
            index=idx,
            bar_key=b_key,
            kind=kind,
            extremum_price=float(price),
            orthodox_price=float(price),
            close_price=float(cl),
            macd_val=macd_v,
            macd_hist=hist_v,
        )

    @staticmethod
    def _annotate_orthodox_points(pivots: List[WavePivot]) -> None:
        """
        Размечает ортодоксальные точки по правилам методички Trader Evolution:
        1. Усечение в 5-й волне (Truncation): когда 5-я волна не доходит до экстремума 3-й волны
           (формируя Двойную вершину / Двойное дно), но вся 5-волновая структура валидна,
           ортодоксальным окончанием импульса является именно точка p5 (p5.is_truncated = True).
        2. Пробой волны B в расширенном или бегущем флете (B-overshoot): когда волна B заходит
           за начало волны A, точка B помечается is_b_overshoot = True, но ортодоксальное начало
           коррекции остаётся в начале волны A.
        """
        if len(pivots) < 4:
            return

        # Проверка пробоя волны B (расширенный/бегущий флет на 4 пивотах: 0 -> A -> B -> C)
        for i in range(len(pivots) - 3):
            p0, pA, pB, pC = pivots[i], pivots[i + 1], pivots[i + 2], pivots[i + 3]
            if p0.kind == "high" and pA.kind == "low" and pB.kind == "high" and pC.kind == "low":
                # Нисходящая коррекция A-B-C после роста: B пробивает максимум p0
                if pB.extremum_price > p0.extremum_price:
                    pB.is_b_overshoot = True
            elif p0.kind == "low" and pA.kind == "high" and pB.kind == "low" and pC.kind == "high":
                # Восходящая коррекция A-B-C после падения: B пробивает минимум p0
                if pB.extremum_price < p0.extremum_price:
                    pB.is_b_overshoot = True

        # Проверка усечения 5-й волны на 6 пивотах (0 -> 1 -> 2 -> 3 -> 4 -> 5)
        if len(pivots) < 6:
            return
        for i in range(len(pivots) - 5):
            p0, p1, p2, p3, p4, p5 = pivots[i : i + 6]
            if p0.kind == "low" and p1.kind == "high" and p3.kind == "high" and p5.kind == "high":
                w1 = p1.extremum_price - p0.extremum_price
                w3 = p3.extremum_price - p2.extremum_price
                # Базовые правила импульса до 4-й волны выполнены, но 5-я не пробила 3-ю (и достигла хотя бы 70% высоты 3-й волны)
                if (
                    w1 > 0
                    and w3 > 0
                    and p2.extremum_price > p0.extremum_price
                    and p3.extremum_price > p1.extremum_price
                    and p4.extremum_price > p1.extremum_price
                    and p4.extremum_price > p2.extremum_price
                    and p4.extremum_price < p5.extremum_price <= p3.extremum_price
                    and (p5.extremum_price - p4.extremum_price) >= 0.382 * w1
                ):
                    p5.is_truncated = True
                    p5.orthodox_price = p5.extremum_price
            elif p0.kind == "high" and p1.kind == "low" and p3.kind == "low" and p5.kind == "low":
                w1 = p0.extremum_price - p1.extremum_price
                w3 = p2.extremum_price - p3.extremum_price
                if (
                    w1 > 0
                    and w3 > 0
                    and p2.extremum_price < p0.extremum_price
                    and p3.extremum_price < p1.extremum_price
                    and p4.extremum_price < p1.extremum_price
                    and p4.extremum_price < p2.extremum_price
                    and p3.extremum_price <= p5.extremum_price < p4.extremum_price
                    and (p4.extremum_price - p5.extremum_price) >= 0.382 * w1
                ):
                    p5.is_truncated = True
                    p5.orthodox_price = p5.extremum_price


# ======================================================================
# 2. ЧЕК-ЛИСТ ВАЛИДАЦИИ 7 МОДЕЛЕЙ ИЗ /elliott-tabs
# ======================================================================

class ElliottTabsValidator:
    """
    Проверяет последовательность пивотов строго по чек-листам страницы
    https://traderevolution.ru/elliott-tabs и правилам методички guide-elliott-wave-theory:
      1. Импульс (up / down)
      2. Начальная диагональ (НДТ, сужающаяся и расширяющаяся)
      3. Конечная диагональ (КДТ, сужающаяся и расширяющаяся, с поддержкой усечения)
      4. Зигзаг (A-B-C)
      5. Двойной зигзаг (W-X-Y)
      6. Плоскость (Расширенный флет и Бегущий флет)
      7. Треугольник (A-B-C-D-E: симметричный, восходящий/нисходящий, расширяющийся)
    """

    @staticmethod
    def validate_impulse_5wave(pivots: List[WavePivot], allow_truncation: bool = True) -> Optional[PatternValidationResult]:
        """
        Чек-лист Импульса (5 волн: p0 -> p1 -> p2 -> p3 -> p4 -> p5):
        - 3 пробивает экстремум 1
        - 2 не пробивает начало 1 (p0)
        - 4 не пробивает экстремум 3
        - 4 не заходит в зону 1 (не касается вершины/дна 1)
        - 3 не самая короткая среди (1, 3, 5)
        - 5 пробивает экстремум 3 (либо формирует редкое усечение)
        """
        if len(pivots) < 6:
            return None
        p0, p1, p2, p3, p4, p5 = pivots[-6:]

        is_bull = (
            p0.kind == "low"
            and p1.kind == "high"
            and p2.kind == "low"
            and p3.kind == "high"
            and p4.kind == "low"
            and p5.kind == "high"
        )
        is_bear = (
            p0.kind == "high"
            and p1.kind == "low"
            and p2.kind == "high"
            and p3.kind == "low"
            and p4.kind == "high"
            and p5.kind == "low"
        )
        if not (is_bull or is_bear):
            return None

        direction = "up" if is_bull else "down"
        if is_bull:
            w1 = p1.price - p0.price
            w2 = p1.price - p2.price
            w3 = p3.price - p2.price
            w4 = p3.price - p4.price
            w5 = p5.price - p4.price

            c_3_breaks_1 = p3.price > p1.price
            c_2_holds_0 = p2.price > p0.price
            c_4_holds_3 = p4.price < p3.price and p4.price > p2.price
            c_4_no_overlap_1 = p4.price > p1.price
            c_5_breaks_3 = p5.price > p3.price or (allow_truncation and p5.is_truncated)
            invalidation = p0.price
        else:
            w1 = p0.price - p1.price
            w2 = p2.price - p1.price
            w3 = p2.price - p3.price
            w4 = p4.price - p3.price
            w5 = p4.price - p5.price

            c_3_breaks_1 = p3.price < p1.price
            c_2_holds_0 = p2.price < p0.price
            c_4_holds_3 = p4.price > p3.price and p4.price < p2.price
            c_4_no_overlap_1 = p4.price < p1.price
            c_5_breaks_3 = p5.price < p3.price or (allow_truncation and p5.is_truncated)
            invalidation = p0.price

        if min(w1, w2, w3, w4, w5) <= 0:
            return None

        # Волна 3 никогда не самая короткая среди импульсных волн 1, 3, 5
        c_3_not_shortest = not (w3 < w1 and w3 < w5)

        checklist = {
            "has_5_waves": True,
            "wave3_breaks_wave1": bool(c_3_breaks_1),
            "wave2_holds_wave1_start": bool(c_2_holds_0),
            "wave4_holds_wave3_end": bool(c_4_holds_3),
            "wave4_no_overlap_wave1": bool(c_4_no_overlap_1),
            "wave3_not_shortest": bool(c_3_not_shortest),
            "wave5_valid_end": bool(c_5_breaks_3),
        }
        is_valid = all(checklist.values())

        # Определение растянутой волны по методичке
        extended_wave = None
        if w3 >= 1.618 * w1 and w3 > w5:
            extended_wave = "W3"
        elif w5 >= 1.618 * w1 and w5 > w3:
            extended_wave = "W5"
        elif w1 >= 1.618 * w3 and w1 > w5:
            extended_wave = "W1"

        # Проверка чередования коррекций 2 и 4
        w2_retrace = w2 / w1 if w1 > 0 else 0.0
        w4_retrace = w4 / w3 if w3 > 0 else 0.0
        alternation = "deep_w2_flat_w4" if (w2_retrace >= 0.50 and w4_retrace <= 0.50) else (
            "flat_w2_deep_w4" if (w2_retrace < 0.50 and w4_retrace > 0.50) else "neutral"
        )

        labeled = [
            WavePivot(**{**p0.__dict__, "wave_label": "0"}),
            WavePivot(**{**p1.__dict__, "wave_label": "1"}),
            WavePivot(**{**p2.__dict__, "wave_label": "2"}),
            WavePivot(**{**p3.__dict__, "wave_label": "3"}),
            WavePivot(**{**p4.__dict__, "wave_label": "4"}),
            WavePivot(**{**p5.__dict__, "wave_label": "5"}),
        ]

        sub_type = "truncated_w5" if (p5.is_truncated and not (p5.price > p3.price if is_bull else p5.price < p3.price)) else "standard"
        notes = []
        if extended_wave:
            notes.append(f"Растяжение в волне {extended_wave}")
        if sub_type == "truncated_w5":
            notes.append("Усечение в 5-й волне (ортодоксальная точка окончания)")

        return PatternValidationResult(
            pattern_type="impulse",
            direction=direction,
            is_valid=is_valid,
            current_wave="5",
            sub_type=sub_type,
            score=1.0 if is_valid else sum(1 for v in checklist.values() if v) / len(checklist),
            checklist=checklist,
            invalidation_price=invalidation,
            extended_wave=extended_wave,
            alternation_expected=alternation,
            pivots=labeled,
            notes=notes,
        )

    @staticmethod
    def validate_developing_impulse(pivots: List[WavePivot]) -> Optional[PatternValidationResult]:
        """
        Распознаёт развивающийся импульс на стадии:
        - окончания Волны 2 (вход в Волну 3 — самую мощную волну по Эллиотту): 3 пивота (p0 -> p1 -> p2)
        - окончания Волны 3 (пробой вершины Волны 1): 4 пивота (p0 -> p1 -> p2 -> p3)
        - окончания Волны 4 (вход в Волну 5): 5 пивотов (p0 -> p1 -> p2 -> p3 -> p4)
        """
        # 1. Сначала проверяем 5 пивотов (завершение Волны 4 -> подготовка к Волне 5)
        if len(pivots) >= 5:
            p0, p1, p2, p3, p4 = pivots[-5:]
            is_bull = p0.kind == "low" and p1.kind == "high" and p2.kind == "low" and p3.kind == "high" and p4.kind == "low"
            is_bear = p0.kind == "high" and p1.kind == "low" and p2.kind == "high" and p3.kind == "low" and p4.kind == "high"
            if is_bull or is_bear:
                direction = "up" if is_bull else "down"
                w1 = abs(p1.price - p0.price)
                w2 = abs(p1.price - p2.price)
                w3 = abs(p3.price - p2.price)
                w4 = abs(p3.price - p4.price)
                if min(w1, w2, w3, w4) > 0:
                    c_2_holds_0 = (p2.price > p0.price) if is_bull else (p2.price < p0.price)
                    c_3_breaks_1 = (p3.price > p1.price) if is_bull else (p3.price < p1.price)
                    c_4_holds_3 = (p2.price < p4.price < p3.price) if is_bull else (p3.price < p4.price < p2.price)
                    c_4_no_overlap_1 = (p4.price > p1.price) if is_bull else (p4.price < p1.price)
                    checklist = {
                        "wave2_holds_wave1_start": bool(c_2_holds_0),
                        "wave3_breaks_wave1": bool(c_3_breaks_1),
                        "wave4_holds_wave3_end": bool(c_4_holds_3),
                        "wave4_no_overlap_wave1": bool(c_4_no_overlap_1),
                    }
                    if all(checklist.values()):
                        w2_ret = w2 / w1
                        alt_exp = "flat" if w2_ret >= 0.50 else "deep"
                        ext_w = "W3" if w3 >= 1.55 * w1 else ("W1" if w1 >= 1.55 * w3 else None)
                        labeled = [
                            WavePivot(**{**p0.__dict__, "wave_label": "0"}),
                            WavePivot(**{**p1.__dict__, "wave_label": "1"}),
                            WavePivot(**{**p2.__dict__, "wave_label": "2"}),
                            WavePivot(**{**p3.__dict__, "wave_label": "3"}),
                            WavePivot(**{**p4.__dict__, "wave_label": "4"}),
                        ]
                        return PatternValidationResult(
                            pattern_type="impulse_developing",
                            direction=direction,
                            is_valid=True,
                            current_wave="4",
                            sub_type="wave4_complete_ready_for_wave5",
                            score=0.95,
                            checklist=checklist,
                            invalidation_price=p1.price,  # Отмена 4-й волны импульса — заход в зону 1-й волны
                            extended_wave=ext_w,
                            alternation_expected=alt_exp,
                            pivots=labeled,
                            notes=["Волна 4 завершена без перекрытия Волны 1, готовность к Волне 5"],
                        )

        # 2. Проверяем 4 пивота (активная Волна 3 пробила вершину Волны 1)
        if len(pivots) >= 4:
            p0, p1, p2, p3 = pivots[-4:]
            is_bull = p0.kind == "low" and p1.kind == "high" and p2.kind == "low" and p3.kind == "high"
            is_bear = p0.kind == "high" and p1.kind == "low" and p2.kind == "high" and p3.kind == "low"
            if is_bull or is_bear:
                direction = "up" if is_bull else "down"
                w1 = abs(p1.price - p0.price)
                w2 = abs(p1.price - p2.price)
                w3 = abs(p3.price - p2.price)
                if min(w1, w2, w3) > 0:
                    c_2_holds_0 = (p2.price > p0.price) if is_bull else (p2.price < p0.price)
                    c_3_breaks_1 = (p3.price > p1.price) if is_bull else (p3.price < p1.price)
                    w2_ret = w2 / w1
                    c_2_fibo = 0.20 <= w2_ret <= 0.95
                    if c_2_holds_0 and c_3_breaks_1 and c_2_fibo:
                        labeled = [
                            WavePivot(**{**p0.__dict__, "wave_label": "0"}),
                            WavePivot(**{**p1.__dict__, "wave_label": "1"}),
                            WavePivot(**{**p2.__dict__, "wave_label": "2"}),
                            WavePivot(**{**p3.__dict__, "wave_label": "3"}),
                        ]
                        return PatternValidationResult(
                            pattern_type="impulse_developing",
                            direction=direction,
                            is_valid=True,
                            current_wave="3",
                            sub_type="wave3_active",
                            score=0.90,
                            checklist={
                                "wave2_holds_wave1_start": True,
                                "wave3_breaks_wave1": True,
                                "wave2_fibo_retrace": True,
                            },
                            invalidation_price=p0.price,
                            extended_wave="W3" if w3 >= 1.618 * w1 else None,
                            alternation_expected="flat" if w2_ret >= 0.50 else "deep",
                            pivots=labeled,
                            notes=["Развивается импульсная Волна 3"],
                        )

        # 3. Проверяем 3 пивота (завершение отката Волны 2 в зоне Фибоначчи -> точка входа в Волну 3)
        if len(pivots) >= 3:
            p0, p1, p2 = pivots[-3:]
            is_bull = p0.kind == "low" and p1.kind == "high" and p2.kind == "low"
            is_bear = p0.kind == "high" and p1.kind == "low" and p2.kind == "high"
            if is_bull or is_bear:
                direction = "up" if is_bull else "down"
                w1 = abs(p1.price - p0.price)
                w2 = abs(p1.price - p2.price)
                if w1 > 0 and w2 > 0:
                    c_2_holds_0 = (p2.price > p0.price) if is_bull else (p2.price < p0.price)
                    w2_ret = w2 / w1
                    # По методичке: глубокая коррекция W2 откатывает 50%, 61.8%, 78.6% (реже 38.2%)
                    c_2_fibo = 0.30 <= w2_ret <= 0.88
                    if c_2_holds_0 and c_2_fibo:
                        labeled = [
                            WavePivot(**{**p0.__dict__, "wave_label": "0"}),
                            WavePivot(**{**p1.__dict__, "wave_label": "1"}),
                            WavePivot(**{**p2.__dict__, "wave_label": "2"}),
                        ]
                        return PatternValidationResult(
                            pattern_type="impulse_developing",
                            direction=direction,
                            is_valid=True,
                            current_wave="2",
                            sub_type="wave2_complete_ready_for_wave3",
                            score=0.88,
                            checklist={
                                "wave2_holds_wave1_start": True,
                                "wave2_fibo_retrace": True,
                            },
                            invalidation_price=p0.price,  # Волна 2 НИКОГДА не заходит за основание Волны 1
                            alternation_expected="flat" if w2_ret >= 0.50 else "deep",
                            pivots=labeled,
                            notes=[f"Коррекция Волны 2 ({w2_ret * 100:.1f}% от Волны 1), готовность к Волне 3"],
                        )

        return None

    @staticmethod
    def validate_diagonal(pivots: List[WavePivot], diagonal_role: str = "ending") -> Optional[PatternValidationResult]:
        """
        Чек-лист Начальной диагонали (НДТ, diagonal_role='leading') и Конечной диагонали (КДТ, diagonal_role='ending')
        по /elliott-tabs:
        - 3 пробивает экстремум 1
        - 2 не пробивает начало 1
        - 4 не пробивает экстремум 3 (и не заходит за окончание 2)
        - 4 ЗАХОДИТ в зону 1 (правило перекрытия ОБЯЗАНО нарушаться!)
        - Сужающаяся диагональ: |W3| < |W1|, |W4| < |W2|, |W5| < |W3|
        - Расширяющаяся диагональ: |W3| > |W1|, |W4| > |W2|, |W5| > |W3|
        - В НДТ и Расширенной диагонали усечения быть не может (5 обязана пробить 3);
          в сужающейся КДТ допускается усечение 5-й волны.
        """
        if len(pivots) < 6:
            return None
        p0, p1, p2, p3, p4, p5 = pivots[-6:]

        is_bull = (
            p0.kind == "low"
            and p1.kind == "high"
            and p2.kind == "low"
            and p3.kind == "high"
            and p4.kind == "low"
            and p5.kind == "high"
        )
        is_bear = (
            p0.kind == "high"
            and p1.kind == "low"
            and p2.kind == "high"
            and p3.kind == "low"
            and p4.kind == "high"
            and p5.kind == "low"
        )
        if not (is_bull or is_bear):
            return None

        direction = "up" if is_bull else "down"
        w1 = abs(p1.price - p0.price)
        w2 = abs(p1.price - p2.price)
        w3 = abs(p3.price - p2.price)
        w4 = abs(p3.price - p4.price)
        w5 = abs(p5.price - p4.price)
        if min(w1, w2, w3, w4, w5) <= 0:
            return None

        if is_bull:
            c_3_breaks_1 = p3.price > p1.price
            c_2_holds_0 = p2.price > p0.price
            c_4_holds_2_and_3 = p2.price < p4.price < p3.price
            # Правило перекрытия должно нарушаться: 4 заходит в зону 1 (касается или ниже максимума 1)
            c_4_overlaps_1 = p4.price <= p1.price
            c_5_breaks_3 = p5.price > p3.price
        else:
            c_3_breaks_1 = p3.price < p1.price
            c_2_holds_0 = p2.price < p0.price
            c_4_holds_2_and_3 = p3.price < p4.price < p2.price
            c_4_overlaps_1 = p4.price >= p1.price
            c_5_breaks_3 = p5.price < p3.price

        is_contracting = (w3 < w1) and (w4 < w2) and (w5 < w3)
        is_expanding = (w3 > w1) and (w4 > w2) and (w5 > w3)
        c_proportions = is_contracting or is_expanding

        # Усечение возможно только в сужающейся конечной диагонали
        if is_expanding or diagonal_role == "leading":
            c_5_valid = c_5_breaks_3
        else:
            c_5_valid = c_5_breaks_3 or p5.is_truncated

        checklist = {
            "wave3_breaks_wave1": bool(c_3_breaks_1),
            "wave2_holds_wave1_start": bool(c_2_holds_0),
            "wave4_holds_wave2_and_3": bool(c_4_holds_2_and_3),
            "wave4_overlaps_wave1": bool(c_4_overlaps_1),
            "diagonal_wave_proportions": bool(c_proportions),
            "wave5_valid_end": bool(c_5_valid),
        }
        is_valid = all(checklist.values())
        if not is_valid:
            return None

        sub_type = "contracting" if is_contracting else "expanding"
        pattern_name = "leading_diagonal" if diagonal_role == "leading" else "ending_diagonal"
        labeled = [
            WavePivot(**{**p0.__dict__, "wave_label": "0"}),
            WavePivot(**{**p1.__dict__, "wave_label": "1"}),
            WavePivot(**{**p2.__dict__, "wave_label": "2"}),
            WavePivot(**{**p3.__dict__, "wave_label": "3"}),
            WavePivot(**{**p4.__dict__, "wave_label": "4"}),
            WavePivot(**{**p5.__dict__, "wave_label": "5"}),
        ]

        notes = [
            f"{'Начальная' if diagonal_role == 'leading' else 'Конечная'} "
            f"{'сужающаяся' if is_contracting else 'расширяющаяся'} диагональ"
        ]
        if diagonal_role == "leading":
            notes.append("После НДТ в 1-й волне ожидается растянутая 3-я волна")

        return PatternValidationResult(
            pattern_type=pattern_name,
            direction=direction,
            is_valid=True,
            current_wave="5",
            sub_type=sub_type,
            score=0.92,
            checklist=checklist,
            invalidation_price=p0.price,
            pivots=labeled,
            notes=notes,
        )

    @staticmethod
    def validate_zigzag_or_double_zigzag(pivots: List[WavePivot]) -> Optional[PatternValidationResult]:
        """
        Чек-лист Зигзага (A-B-C) и Двойного зигзага (W-X-Y) по /elliott-tabs:
        - Волна B (или X) НЕ пробивает начало волны A (или W).
        - Волна C (или Y) ПРОБИВАЕТ окончание волны A (или W).
        - Волны A и C (W и Y) соизмеримы по длине (чаще всего 61.8% .. 161.8%, оптимум 1:1).
        Направление коррекции ('down' — нисходящий зигзаг после роста для входа в LONG;
        'up' — восходящий зигзаг после падения для входа в SHORT).
        """
        if len(pivots) < 4:
            return None
        p0, pA, pB, pC = pivots[-4:]

        is_down_corr = p0.kind == "high" and pA.kind == "low" and pB.kind == "high" and pC.kind == "low"
        is_up_corr = p0.kind == "low" and pA.kind == "high" and pB.kind == "low" and pC.kind == "high"
        if not (is_down_corr or is_up_corr):
            return None

        direction = "down" if is_down_corr else "up"
        len_A = abs(pA.price - p0.price)
        len_B = abs(pB.price - pA.price)
        len_C = abs(pC.price - pB.price)
        if min(len_A, len_B, len_C) <= 0:
            return None

        if is_down_corr:
            c_B_holds_start_A = pB.price < p0.price
            c_C_breaks_end_A = pC.price < pA.price
        else:
            c_B_holds_start_A = pB.price > p0.price
            c_C_breaks_end_A = pC.price > pA.price

        c_A_C_proportion = 0.45 <= (len_C / len_A) <= 2.20
        checklist = {
            "waveB_holds_start_A": bool(c_B_holds_start_A),
            "waveC_breaks_end_A": bool(c_C_breaks_end_A),
            "waveA_waveC_proportional": bool(c_A_C_proportion),
        }
        if not all(checklist.values()):
            return None

        # Если есть 8 пивотов и видна связка W-X-Y, классифицируем как double_zigzag
        is_double = False
        if len(pivots) >= 8:
            prev_sub = pivots[-8:-4]
            if len(prev_sub) == 4 and prev_sub[0].kind == p0.kind:
                is_double = True

        labels = ("0", "W", "X", "Y") if is_double else ("0", "A", "B", "C")
        labeled = [
            WavePivot(**{**p0.__dict__, "wave_label": labels[0]}),
            WavePivot(**{**pA.__dict__, "wave_label": labels[1]}),
            WavePivot(**{**pB.__dict__, "wave_label": labels[2]}),
            WavePivot(**{**pC.__dict__, "wave_label": labels[3]}),
        ]
        ratio_ca = len_C / len_A

        return PatternValidationResult(
            pattern_type="double_zigzag" if is_double else "zigzag",
            direction=direction,
            is_valid=True,
            current_wave=labels[3],
            sub_type=f"c_to_a_{ratio_ca:.2f}",
            score=0.92 if 0.85 <= ratio_ca <= 1.15 else 0.84,
            checklist=checklist,
            invalidation_price=p0.price,
            pivots=labeled,
            notes=[
                f"{'Двойной зигзаг (W-X-Y)' if is_double else 'Зигзаг (A-B-C)'}, "
                f"соотношение {labels[3]}/{labels[1]} = {ratio_ca * 100:.1f}%"
            ],
        )

    @staticmethod
    def validate_flat(pivots: List[WavePivot]) -> Optional[PatternValidationResult]:
        """
        Чек-лист Плоскости (Расширенный флет и Бегущий флет) по /elliott-tabs и методичке:
        (Обычный флет исключён согласно прямому указанию методички: «На практике не встречается никогда»).
        - Волна B ВСЕГДА пробивает начало (максимум/минимум) волны A!
        - Расширенный флет (Expanded Flat): Волна C пробивает окончание волны A (чаще всего 161.8% от A).
        - Бегущий флет (Running Flat): Волна C НЕ пробивает окончание волны A, формируя усечение (около 100% от A).
        """
        if len(pivots) < 4:
            return None
        p0, pA, pB, pC = pivots[-4:]

        is_down_corr = p0.kind == "high" and pA.kind == "low" and pB.kind == "high" and pC.kind == "low"
        is_up_corr = p0.kind == "low" and pA.kind == "high" and pB.kind == "low" and pC.kind == "high"
        if not (is_down_corr or is_up_corr):
            return None

        direction = "down" if is_down_corr else "up"
        len_A = abs(pA.price - p0.price)
        len_B = abs(pB.price - pA.price)
        len_C = abs(pC.price - pB.price)
        if min(len_A, len_B, len_C) <= 0:
            return None

        if is_down_corr:
            c_B_breaks_start_A = pB.price > p0.price
            c_C_breaks_end_A = pC.price < pA.price
            c_C_moves_beyond_0 = pC.price < p0.price
        else:
            c_B_breaks_start_A = pB.price < p0.price
            c_C_breaks_end_A = pC.price > pA.price
            c_C_moves_beyond_0 = pC.price > p0.price

        if not c_B_breaks_start_A:
            return None

        is_expanded_flat = c_C_breaks_end_A
        is_running_flat = (not c_C_breaks_end_A) and c_C_moves_beyond_0

        if not (is_expanded_flat or is_running_flat):
            return None

        sub_type = "expanded_flat" if is_expanded_flat else "running_flat"
        pB_copy = WavePivot(**{**pB.__dict__, "is_b_overshoot": True, "wave_label": "B"})
        labeled = [
            WavePivot(**{**p0.__dict__, "wave_label": "0"}),
            WavePivot(**{**pA.__dict__, "wave_label": "A"}),
            pB_copy,
            WavePivot(**{**pC.__dict__, "wave_label": "C"}),
        ]

        checklist = {
            "waveB_breaks_start_A": True,
            "waveC_breaks_end_A": bool(c_C_breaks_end_A),
            "is_expanded_or_running": True,
        }

        return PatternValidationResult(
            pattern_type="flat",
            direction=direction,
            is_valid=True,
            current_wave="C",
            sub_type=sub_type,
            score=0.88,
            checklist=checklist,
            invalidation_price=pB.price,
            pivots=labeled,
            notes=[
                "Расширенный флет (B пробила начало A, C пробила конец A)"
                if is_expanded_flat
                else "Бегущий флет (B пробила начало A, C не пробила конец A)"
            ],
        )

    @staticmethod
    def validate_triangle(pivots: List[WavePivot]) -> Optional[PatternValidationResult]:
        """
        Чек-лист Треугольника (A-B-C-D-E, 6 пивотов: p0 -> pA -> pB -> pC -> pD -> pE) по /elliott-tabs:
        - Всегда предпоследняя волна (Волна 4 импульса, Волна B зигзага, Волна X комбинации).
        - Симметричный (сужающийся): C не заходит за A, D не заходит за B, E не заходит за C.
          Чередующиеся волны (C/A, D/B, E/C) соотносятся около 61.8% – 78.6%.
        - Восходящий / Нисходящий (барьерный): C не заходит за A, E не заходит за C, а D останавливается на уровне B.
        - Расширяющийся: C заходит за A, D заходит за B, E заходит за C (соотношение 127.2% – 161.8%).
        """
        if len(pivots) < 6:
            return None
        p0, pA, pB, pC, pD, pE = pivots[-6:]

        # Если p0 == high -> волна A идёт вниз (треугольник после восходящего импульса — бычий выход вверх из E)
        is_bull_trend = (
            p0.kind == "high"
            and pA.kind == "low"
            and pB.kind == "high"
            and pC.kind == "low"
            and pD.kind == "high"
            and pE.kind == "low"
        )
        is_bear_trend = (
            p0.kind == "low"
            and pA.kind == "high"
            and pB.kind == "low"
            and pC.kind == "high"
            and pD.kind == "low"
            and pE.kind == "high"
        )
        if not (is_bull_trend or is_bear_trend):
            return None

        # Направление выхода ПОСЛЕ треугольника (так как треугольник — предпоследняя волна перед броском 5 или C)
        direction = "up" if is_bull_trend else "down"

        if is_bull_trend:
            # A, C, E — минимумы; B, D — максимумы
            c_above_a = pC.price > pA.price
            e_above_c = pE.price > pC.price
            d_below_b = pD.price < pB.price
            d_flat_b = abs(pD.price - pB.price) / max(1e-9, pB.price) <= 0.004

            c_below_a = pC.price < pA.price
            e_below_c = pE.price < pC.price
            d_above_b = pD.price > pB.price
        else:
            # A, C, E — максимумы; B, D — минимумы
            c_above_a = pC.price < pA.price
            e_above_c = pE.price < pC.price
            d_below_b = pD.price > pB.price
            d_flat_b = abs(pD.price - pB.price) / max(1e-9, pB.price) <= 0.004

            c_below_a = pC.price > pA.price
            e_below_c = pE.price > pC.price
            d_above_b = pD.price < pB.price

        is_symmetrical = c_above_a and e_above_c and d_below_b
        is_barrier = c_above_a and e_above_c and d_flat_b
        is_expanding = c_below_a and e_below_c and d_above_b

        if not (is_symmetrical or is_barrier or is_expanding):
            return None

        sub_type = (
            "symmetrical_triangle"
            if is_symmetrical
            else ("ascending_descending_triangle" if is_barrier else "expanding_triangle")
        )
        labeled = [
            WavePivot(**{**p0.__dict__, "wave_label": "0"}),
            WavePivot(**{**pA.__dict__, "wave_label": "A"}),
            WavePivot(**{**pB.__dict__, "wave_label": "B"}),
            WavePivot(**{**pC.__dict__, "wave_label": "C"}),
            WavePivot(**{**pD.__dict__, "wave_label": "D"}),
            WavePivot(**{**pE.__dict__, "wave_label": "E"}),
        ]

        checklist = {
            "has_5_waves_abcde": True,
            "waveC_vs_waveA_valid": True,
            "waveD_vs_waveB_valid": True,
            "waveE_vs_waveC_valid": True,
        }

        return PatternValidationResult(
            pattern_type="triangle",
            direction=direction,
            is_valid=True,
            current_wave="E",
            sub_type=sub_type,
            score=0.90,
            checklist=checklist,
            invalidation_price=pC.price if (is_symmetrical or is_barrier) else pE.price,
            pivots=labeled,
            notes=[f"Завершена волна E треугольника ({sub_type}) — готовность к финальному импульсу"],
        )


# ======================================================================
# 3. КАЛЬКУЛЯТОР ФИБОНАЧЧИ И КЛАСТЕРНЫХ ЗОН (FIBONACCI CLUSTER ENGINE)
# ======================================================================

class FibonacciClusterEngine:
    """
    Строит уровни Фибоначчи строго по ортодоксальным точкам (Orthodox Points) согласно разделу
    «Фибоначчи» методички Trader Evolution:
      1. Сетка Коррекции (2 точки: от начала до конца импульса):
         - Глубокая коррекция: 61.8% (чаще всего), 50%, 78.6%
         - Плоская коррекция: 38.2% (чаще всего), 23.6%, 50%
      2. Сетка Импульсы (2 точки: тянется от начала коррекции (конец 1 или A) до конца коррекции (конец 2 или B)):
         - Для окончания волны C зигзага: 127.2%, 161.8%, реже 200% (чем меньше откат B, тем дальше цель C)
         - Для окончания волны 3 импульса: 161.8%, 200%, 261.8%
      3. Расширение Коррекции (3 точки для Волны 4: т.0=конец W1, т.1=конец W2, т.2=конец W3):
         - Уровни 61.8%, 78.6%, 100%, 127.2%, 161.8% (глубокая W2 -> плоская W4 уменьшает уровни; плоская W2 -> глубокая W4 увеличивает)
      4. Расширение Импульсы (3 точки):
         - Для волны 3 или C: т.0=начало W1/A, т.1=конец W1/A, т.2=конец W2/B
         - Для волны 5: т.0=начало W1, т.1=конец W1, т.2=конец W4
      5. Кластер (Cluster):
         - Зона схождения 2–3 и более уровней от разных измерений Фибоначчи с выделением наиболее вероятного кластера.
    """

    def __init__(self, cluster_tolerance_pct: float = 0.45):
        self.cluster_tolerance_pct: float = max(0.05, float(cluster_tolerance_pct or 0.45))

    @staticmethod
    def calc_correction_grid(
        p_start: float,
        p_end: float,
        target_wave: str = "W2",
        expected_depth: str = "deep",
    ) -> List[FiboLevelItem]:
        """
        Сетка Коррекции (2 точки):
        Тянется от минимума (т.1) до максимума (т.2) восходящего импульса (или наоборот для нисходящего).
        """
        diff = p_end - p_start
        if abs(diff) <= 1e-12:
            return []

        levels_map = FIBO_DEEP_CORRECTION_LEVELS if expected_depth == "deep" else FIBO_FLAT_CORRECTION_LEVELS
        items: List[FiboLevelItem] = []
        for ratio, weight in levels_map.items():
            lvl_price = p_end - diff * ratio
            if lvl_price > 0:
                items.append(
                    FiboLevelItem(
                        source_type="grid_correction",
                        target_wave=target_wave,
                        ratio=ratio,
                        price=lvl_price,
                        probability_weight=weight,
                        description=f"Сетка коррекции {ratio * 100:.1f}% ({'глубокая' if expected_depth == 'deep' else 'плоская'})",
                    )
                )
        return items

    @staticmethod
    def calc_impulse_grid_across_correction(
        p_corr_start: float,
        p_corr_end: float,
        target_wave: str = "W3",
        wave_b_retrace_ratio: Optional[float] = None,
    ) -> List[FiboLevelItem]:
        """
        Сетка Импульсы (2 точки по методичке):
        Для определения окончания восходящего импульса (волна 3 или C) сетка тянется
        от максимума коррекции 1 или A (т.1) до минимума коррекции 2 или B (т.2).
        Чем меньше откатывает волна B зигзага по отношению к волне A, тем дальше оканчивается волна C (больше уровень Фибо).
        """
        corr_span = p_corr_start - p_corr_end  # > 0 для бычьего импульса (откат вниз), < 0 для медвежьего
        if abs(corr_span) <= 1e-12:
            return []

        base_map = dict(FIBO_GRID_IMPULSE_WAVE3_LEVELS if target_wave == "W3" else FIBO_GRID_IMPULSE_WAVEC_LEVELS)
        # Учет правила методички: если откат волны B мелкий (< 50%), повышаем вес дальних целей (161.8% и 200%)
        if target_wave in ("WC", "WY") and wave_b_retrace_ratio is not None and wave_b_retrace_ratio < 0.45:
            base_map[1.618] = 1.10
            base_map[2.000] = 0.95

        items: List[FiboLevelItem] = []
        for ratio, weight in base_map.items():
            lvl_price = p_corr_end + corr_span * ratio
            if lvl_price > 0:
                items.append(
                    FiboLevelItem(
                        source_type="grid_impulse",
                        target_wave=target_wave,
                        ratio=ratio,
                        price=lvl_price,
                        probability_weight=weight,
                        description=f"Сетка импульса по коррекции {ratio * 100:.1f}%",
                    )
                )
        return items

    @staticmethod
    def calc_correction_extension_wave4(
        p_end_w1: float,
        p_end_w2: float,
        p_end_w3: float,
        w2_was_deep: bool = True,
    ) -> List[FiboLevelItem]:
        """
        Расширение Коррекции (3 точки для определения окончания Волны 4):
        Точка 0 = окончание волны 1, Точка 1 = завершение волны 2, Точка 2 = завершение волны 3.
        Правило чередования из методички:
        «Глубокая коррекция к плоской уменьшает уровни (61.8%, 78.6%), плоская коррекция к глубокой увеличивает уровни (100%, 127.2%, 161.8%)».
        """
        w2_vec = p_end_w2 - p_end_w1  # Отрицательный для бычьего тренда (откат вниз), положительный для медвежьего
        if abs(w2_vec) <= 1e-12:
            return []

        items: List[FiboLevelItem] = []
        for ratio, base_weight in FIBO_EXT_CORRECTION_WAVE4_LEVELS.items():
            weight = base_weight
            if w2_was_deep and ratio in (0.618, 0.786):
                weight += 0.20
            elif (not w2_was_deep) and ratio in (1.000, 1.272, 1.618):
                weight += 0.20

            lvl_price = p_end_w3 + w2_vec * ratio
            if lvl_price > 0:
                items.append(
                    FiboLevelItem(
                        source_type="ext_correction",
                        target_wave="W4",
                        ratio=ratio,
                        price=lvl_price,
                        probability_weight=weight,
                        description=f"Расширение коррекции W4/W2 {ratio * 100:.1f}%",
                    )
                )
        return items

    @staticmethod
    def calc_impulse_extension(
        p0_start: float,
        p1_end: float,
        p2_anchor: float,
        target_wave: str = "W3",
        sub_context: str = "standard",
    ) -> List[FiboLevelItem]:
        """
        Расширение Импульсы (3 точки по методичке):
        - Для Волны 3 или C: т.0 = начало волны 1/A, т.1 = завершение волны 1/A, т.2 = завершение коррекции 2/B.
        - Для Волны 5: т.0 = начало волны 1, т.1 = окончание волны 1, т.2 = окончание волны 4.
        """
        imp_vec = p1_end - p0_start
        if abs(imp_vec) <= 1e-12:
            return []

        if target_wave == "W3":
            levels_map = dict(FIBO_EXT_IMPULSE_WAVE3_LEVELS)
        elif target_wave == "W5":
            levels_map = dict(FIBO_EXT_IMPULSE_WAVE5_LEVELS)
            # Учёт правил растяжения из методички:
            if sub_context == "w1_extended":
                levels_map[0.618] = 1.20  # При растянутой W1 волна 5 чаще всего заканчивается на 61.8% от W1
            elif sub_context == "w3_extended":
                levels_map[1.000] = 1.20  # При растянутой W3 волна 5 пропорциональна (равна 100%) W1
            elif sub_context == "w5_extended_expected":
                levels_map[1.618] = 1.20  # Если 1 и 3 не растянуты — ожидаем растяжение в 5 волне (161.8%)
        elif sub_context == "expanded_flat":
            levels_map = dict(FIBO_EXT_EXPANDED_FLAT_WAVEC_LEVELS)
        elif sub_context == "running_flat":
            levels_map = dict(FIBO_EXT_RUNNING_FLAT_WAVEC_LEVELS)
        else:
            levels_map = dict(FIBO_EXT_IMPULSE_WAVEC_ZIGZAG_LEVELS)

        items: List[FiboLevelItem] = []
        for ratio, weight in levels_map.items():
            lvl_price = p2_anchor + imp_vec * ratio
            if lvl_price > 0:
                items.append(
                    FiboLevelItem(
                        source_type="ext_impulse",
                        target_wave=target_wave,
                        ratio=ratio,
                        price=lvl_price,
                        probability_weight=weight,
                        description=f"Расширение импульса {target_wave} {ratio * 100:.1f}%",
                    )
                )
        return items

    def build_clusters(
        self,
        levels: List[FiboLevelItem],
        target_wave: str,
        role: str = "entry",
    ) -> List[FiboClusterZone]:
        """
        Объединяет уровни от различных измерений Фибоначчи (сетка + расширение) в Кластеры.
        По правилам методички:
        - В среднем кластер строится на основе 2–3 уровней Фибоначчи.
        - Выделяется один наиболее вероятный кластер (is_primary=True), складывающийся из наиболее вероятных значений уровней.
        """
        filtered = [lvl for lvl in levels if lvl.price > 0 and (not target_wave or lvl.target_wave == target_wave)]
        if not filtered:
            return []

        sorted_lvls = sorted(filtered, key=lambda x: x.price)
        tol_frac = self.cluster_tolerance_pct / 100.0
        clusters: List[FiboClusterZone] = []

        n = len(sorted_lvls)
        for i in range(n):
            seed = sorted_lvls[i]
            max_span = seed.price * tol_frac * 2.0
            group: List[FiboLevelItem] = [seed]
            for j in range(i + 1, n):
                cand = sorted_lvls[j]
                if (cand.price - seed.price) <= max_span:
                    group.append(cand)
                else:
                    break

            distinct_sources = len({g.source_type for g in group})
            # Бонус за схождение уровней из РАЗНЫХ типов измерений Фибоначчи (например, Сетка + Расширение)
            total_w = sum(g.probability_weight for g in group) + (0.50 * max(0, distinct_sources - 1))
            weighted_center = sum(g.price * g.probability_weight for g in group) / max(
                1e-9, sum(g.probability_weight for g in group)
            )
            pad = weighted_center * (tol_frac * 0.5)
            low_p = min(min(g.price for g in group), weighted_center - pad)
            high_p = max(max(g.price for g in group), weighted_center + pad)

            clusters.append(
                FiboClusterZone(
                    center_price=weighted_center,
                    low_price=low_p,
                    high_price=high_p,
                    target_wave=target_wave,
                    role=role,
                    levels=group,
                    total_weight=total_w,
                    distinct_sources_count=distinct_sources,
                    is_primary=False,
                )
            )

        # Дедупликация сильно перекрывающихся кластеров (оставляем кластер с наибольшим весом)
        clusters.sort(key=lambda c: (c.distinct_sources_count >= 2, len(c.levels) >= 2, c.total_weight), reverse=True)
        unique_clusters: List[FiboClusterZone] = []
        for cl in clusters:
            if not any(abs(cl.center_price - u.center_price) <= u.center_price * tol_frac for u in unique_clusters):
                unique_clusters.append(cl)

        if unique_clusters:
            unique_clusters[0].is_primary = True

        return unique_clusters


# ======================================================================
# 4. ДЕТЕКТОР ДИВЕРГЕНЦИИ MACD (W3-W5, A-C, W-Y) И PRICE ACTION В КЛАСТЕРЕ
# ======================================================================

class ClusterConfirmationDetector:
    """
    Реализует правила раздела «Дивергенция» и «Кластер» методички Trader Evolution:
      - Самый большой пик индикатора MACD говорит о том, что там закончилась третья волна.
      - Между 3 и 5 волнами чаще всего формируется дивергенция.
      - Дивергенция также формируется между волнами A и C зигзага или W и Y двойного зигзага.
      - В рамках кластера нужно получить подтверждение разворота (дивергенцию или паттерн Price Action).
    """

    @staticmethod
    def check_wave_macd_divergence(
        pivot_first: WavePivot,
        pivot_second: WavePivot,
        direction: str,
    ) -> Tuple[bool, str]:
        """
        Проверяет классическую дивергенцию MACD между двумя однонаправленными импульсными пиками:
        (Волна 3 и Волна 5, либо Волна A и Волна C, либо Волна W и Волна Y).
        Для восходящей модели ('up'): цена второго пика выше (или равна при усечении), а пик MACD ниже.
        Для нисходящей модели ('down'): цена второго дна ниже (или равна при усечении), а впадина MACD выше (ближе к 0).
        """
        m1 = pivot_first.macd_val if pivot_first.macd_val is not None else pivot_first.macd_hist
        m2 = pivot_second.macd_val if pivot_second.macd_val is not None else pivot_second.macd_hist
        if m1 is None or m2 is None:
            return False, ""

        if direction == "up":
            price_progressed = pivot_second.extremum_price >= pivot_first.extremum_price * 0.998 or pivot_second.is_truncated
            macd_diverged = float(m2) < float(m1) and float(m1) > 0
            if price_progressed and macd_diverged:
                return (
                    True,
                    f"Медвежья дивергенция MACD между волнами {pivot_first.wave_label or '3/A'} и {pivot_second.wave_label or '5/C'} "
                    f"(MACD: {m1:.4f} -> {m2:.4f})",
                )
        else:
            price_progressed = pivot_second.extremum_price <= pivot_first.extremum_price * 1.002 or pivot_second.is_truncated
            macd_diverged = float(m2) > float(m1) and float(m1) < 0
            if price_progressed and macd_diverged:
                return (
                    True,
                    f"Бычья дивергенция MACD между волнами {pivot_first.wave_label or '3/A'} и {pivot_second.wave_label or '5/C'} "
                    f"(MACD: {m1:.4f} -> {m2:.4f})",
                )

        return False, ""

    @staticmethod
    def verify_wave3_max_macd_peak(pivots_6: List[WavePivot], direction: str) -> bool:
        """
        Проверяет правило методички: «Самый большой пик индикатора MACD говорит о том, что там закончилась третья волна».
        """
        if len(pivots_6) < 6:
            return False
        p1, p3, p5 = pivots_6[1], pivots_6[3], pivots_6[5]
        m1 = p1.macd_val if p1.macd_val is not None else p1.macd_hist
        m3 = p3.macd_val if p3.macd_val is not None else p3.macd_hist
        m5 = p5.macd_val if p5.macd_val is not None else p5.macd_hist
        if m1 is None or m3 is None or m5 is None:
            return False
        if direction == "up":
            return float(m3) >= float(m1) and float(m3) > float(m5)
        return float(m3) <= float(m1) and float(m3) < float(m5)

    @staticmethod
    def check_price_action_reversal(candles: List[Dict[str, Any]], target_side: str) -> Tuple[bool, str]:
        """
        Проверяет разворотный паттерн Price Action на последних закрытых свечах внутри кластера Фибоначчи:
        - Бычье/медвежье поглощение (Engulfing)
        - Пин-бар (Pin Bar / Молот / Падающая звезда)
        - Пробой максимума/минимума предыдущего бара с закрытием по направлению импульса.
        """
        if not candles or len(candles) < 2:
            return False, ""

        curr = candles[-1]
        prev = candles[-2]
        c_open = safe_float(curr.get("open"))
        c_high = safe_float(curr.get("high"))
        c_low = safe_float(curr.get("low"))
        c_close = safe_float(curr.get("close"))

        p_open = safe_float(prev.get("open"))
        p_high = safe_float(prev.get("high"))
        p_low = safe_float(prev.get("low"))
        p_close = safe_float(prev.get("close"))

        c_range = max(1e-9, c_high - c_low)
        body = abs(c_close - c_open)

        if target_side == "BUY":
            # 1. Бычий пин-бар (нижняя тень >= 55% диапазона свечи и закрытие в верхней половине)
            lower_wick = min(c_open, c_close) - c_low
            if lower_wick >= 0.55 * c_range and c_close >= c_low + 0.55 * c_range:
                return True, "Бычий Pin-Bar в кластере Фибоначчи"
            # 2. Бычье поглощение или пробой максимума предыдущей свечи бычьим баром
            if c_close > c_open and (c_close > p_high or (p_close < p_open and c_close >= p_open and body >= abs(p_close - p_open))):
                return True, "Бычье поглощение / пробой Price Action в кластере"
        elif target_side == "SELL":
            # 1. Медвежий пин-бар (верхняя тень >= 55% диапазона свечи и закрытие в нижней половине)
            upper_wick = c_high - max(c_open, c_close)
            if upper_wick >= 0.55 * c_range and c_close <= c_high - 0.55 * c_range:
                return True, "Медвежий Pin-Bar в кластере Фибоначчи"
            # 2. Медвежье поглощение или пробой минимума предыдущей свечи медвежьим баром
            if c_close < c_open and (c_close < p_low or (p_close > p_open and c_close <= p_open and body >= abs(p_close - p_open))):
                return True, "Медвежье поглощение / пробой Price Action в кластере"

        return False, ""


# ======================================================================
# 5. ЕДИНЫЙ ТРЕКЕР СТРАТЕГИИ ВОЛН ЭЛЛИОТТА (ELLIOTT WAVE TRACKER)
# ======================================================================

class ElliottWaveTracker:
    """
    Главный класс стратегии волн Эллиотта для роботов Multik (MABot) и Futures (FuturesBot).
    На каждом обновлении свечей:
      1. Извлекает пивоты и ортодоксальные точки без заглядывания в будущее.
      2. Валидирует волновые паттерны по чек-листам /elliott-tabs.
      3. Строит кластерные зоны Фибоначчи (2-точечные сетки + 3-точечные расширения).
      4. Проверяет дивергенцию MACD (3-5, A-C, W-Y) и Price Action подтверждение в кластере.
      5. Выдаёт торговый сигнал ('BUY', 'SELL' или None), текущее фазовое состояние тренда
         и полную телеметрию для сохранения в state.json и отображения в UI.
    """

    def __init__(
        self,
        zigzag_pct: float = 0.8,
        pivot_bars: int = 3,
        cluster_tolerance_pct: float = 0.45,
        require_cluster_confirmation: bool = True,
        macd_fast: int = 12,
        macd_slow: int = 26,
        macd_signal: int = 9,
    ):
        self.zigzag_pct: float = max(0.05, float(zigzag_pct or 0.8))
        self.pivot_bars: int = max(1, int(pivot_bars or 3))
        self.cluster_tolerance_pct: float = max(0.05, float(cluster_tolerance_pct or 0.45))
        self.require_cluster_confirmation: bool = bool(require_cluster_confirmation)
        self.macd_fast: int = int(macd_fast or 12)
        self.macd_slow: int = int(macd_slow or 26)
        self.macd_signal: int = int(macd_signal or 9)

        self.pivot_detector = OrthodoxPivotDetector(zigzag_pct=self.zigzag_pct, pivot_bars=self.pivot_bars)
        self.cluster_engine = FibonacciClusterEngine(cluster_tolerance_pct=self.cluster_tolerance_pct)

        self._last_signal_bar_key: Optional[str] = None
        self._last_signal_value: Optional[str] = None
        self._last_status: Dict[str, Any] = self._empty_status()
        self._last_eval_fingerprint: Optional[Tuple[Any, ...]] = None

    def _empty_status(self) -> Dict[str, Any]:
        return {
            "signal": None,
            "trend_state": None,
            "pattern_type": None,
            "pattern_direction": None,
            "current_wave": None,
            "sub_type": None,
            "invalidation_price": None,
            "in_cluster": False,
            "primary_cluster": None,
            "clusters": [],
            "divergence_detected": False,
            "divergence_reason": "",
            "price_action_confirmed": False,
            "price_action_reason": "",
            "wave3_max_macd_confirmed": False,
            "pivots": [],
            "notes": [],
        }

    def reset(self) -> None:
        self._last_signal_bar_key = None
        self._last_signal_value = None
        self._last_status = self._empty_status()
        self._last_eval_fingerprint = None

    def get_status(self) -> Dict[str, Any]:
        return dict(self._last_status)

    def update(self, candles: List[Dict[str, Any]], closed_only: bool = True) -> Dict[str, Any]:
        """
        Анализирует массив свечей из CandleStore и возвращает сигнал и детальную волновую разметку.
        """
        valid = valid_indicator_candles(candles)
        eval_candles = valid

        if len(eval_candles) < max(10, self.pivot_bars * 3):
            self._last_eval_fingerprint = None
            self._last_status = self._empty_status()
            return self.get_status()

        # Точный слепок валидных OHLCV: при повторном вызове на неизменённой серии
        # пропускаем тяжёлый проход пивотов и всех 7 чек-листов (с сохранением дедупликации сигнала).
        fingerprint = tuple(
            (c.get("time"), c.get("open"), c.get("high"), c.get("low"), c.get("close"))
            for c in eval_candles
        )
        if self._last_eval_fingerprint is not None and fingerprint == self._last_eval_fingerprint:
            if self._last_status.get("signal") is not None:
                self._last_status = dict(self._last_status)
                self._last_status["signal"] = None
            return self.get_status()
        self._last_eval_fingerprint = fingerprint

        macd_data = calculate_macd_series(eval_candles, fast=self.macd_fast, slow=self.macd_slow, signal=self.macd_signal)
        macd_line_series = macd_data.get("macd") or []
        macd_hist_series = macd_data.get("macd_hist") or []

        pivots = self.pivot_detector.extract_pivots(
            eval_candles,
            macd_series=macd_line_series,
            macd_hist_series=macd_hist_series,
        )
        if len(pivots) < 3:
            self._last_status = self._empty_status()
            return self.get_status()

        curr_candle = eval_candles[-1]
        curr_price = safe_float(curr_candle.get("close"))
        curr_bar_key = candle_key(curr_candle) or str(len(eval_candles) - 1)

        # 1. Валидация всех 7 моделей по приоритету (завершённые 5-волновые, развивающиеся импульсы, коррекции)
        candidates: List[PatternValidationResult] = []

        imp_5 = ElliottTabsValidator.validate_impulse_5wave(pivots)
        if imp_5 and imp_5.is_valid:
            candidates.append(imp_5)

        end_diag = ElliottTabsValidator.validate_diagonal(pivots, diagonal_role="ending")
        if end_diag and end_diag.is_valid:
            candidates.append(end_diag)

        lead_diag = ElliottTabsValidator.validate_diagonal(pivots, diagonal_role="leading")
        if lead_diag and lead_diag.is_valid:
            candidates.append(lead_diag)

        tri = ElliottTabsValidator.validate_triangle(pivots)
        if tri and tri.is_valid:
            candidates.append(tri)

        dev_imp = ElliottTabsValidator.validate_developing_impulse(pivots)
        if dev_imp and dev_imp.is_valid:
            candidates.append(dev_imp)

        flat_res = ElliottTabsValidator.validate_flat(pivots)
        if flat_res and flat_res.is_valid:
            candidates.append(flat_res)

        zz_res = ElliottTabsValidator.validate_zigzag_or_double_zigzag(pivots)
        if zz_res and zz_res.is_valid:
            candidates.append(zz_res)

        if not candidates:
            self._last_status = self._empty_status()
            self._last_status["pivots"] = [p.to_dict() for p in pivots[-6:]]
            return self.get_status()

        # Выбираем модель, у которой последний пивот ближе всего к текущему бару и наибольший score
        candidates.sort(key=lambda r: (r.pivots[-1].index if r.pivots else 0, r.score), reverse=True)
        active_pattern = candidates[0]

        # 2. Построение уровней Фибоначчи и Кластеров по ортодоксальным точкам активной модели
        fibo_levels, target_wave, cluster_role = self._compute_fibo_levels_for_pattern(active_pattern)
        clusters = self.cluster_engine.build_clusters(fibo_levels, target_wave=target_wave, role=cluster_role)
        primary_cluster = clusters[0] if clusters else None

        in_cluster = any(cl.contains_price(curr_price, extra_tolerance_pct=0.25) for cl in clusters)
        matched_cluster = next(
            (cl for cl in clusters if cl.contains_price(curr_price, extra_tolerance_pct=0.25)),
            primary_cluster,
        )

        # 3. Проверка дивергенции MACD (W3-W5, A-C, W-Y) и пика MACD на 3-й волне
        div_detected = False
        div_reason = ""
        w3_max_macd = False

        if active_pattern.pattern_type in ("impulse", "ending_diagonal", "leading_diagonal") and len(active_pattern.pivots) >= 6:
            w3_max_macd = ClusterConfirmationDetector.verify_wave3_max_macd_peak(
                active_pattern.pivots, active_pattern.direction
            )
            div_detected, div_reason = ClusterConfirmationDetector.check_wave_macd_divergence(
                active_pattern.pivots[3],  # Волна 3
                active_pattern.pivots[5],  # Волна 5
                active_pattern.direction,
            )
        elif active_pattern.pattern_type in ("zigzag", "double_zigzag", "flat") and len(active_pattern.pivots) >= 4:
            div_detected, div_reason = ClusterConfirmationDetector.check_wave_macd_divergence(
                active_pattern.pivots[1],  # Волна A или W
                active_pattern.pivots[3],  # Волна C или Y
                active_pattern.direction,
            )

        # 4. Определение желаемого направления сделки и фазы тренда
        desired_side, trend_state = self._determine_desired_side_and_trend(active_pattern)

        # 5. Проверка подтверждения Price Action в кластере
        pa_confirmed, pa_reason = (
            ClusterConfirmationDetector.check_price_action_reversal(eval_candles, desired_side)
            if desired_side
            else (False, "")
        )

        # 6. Генерация итогового сигнала с учетом правил подтверждения в кластере
        signal: Optional[str] = None
        if desired_side:
            # Для развивающейся Волны 3 (пробой вершины Волны 1) сигнал идёт по тренду сразу
            if active_pattern.pattern_type == "impulse_developing" and active_pattern.current_wave == "3":
                signal = desired_side
            # Для входа на окончании Волны 2, Волны 4, Волны E треугольника или Волны C/Y коррекции:
            elif active_pattern.pattern_type in ("impulse_developing", "triangle", "zigzag", "double_zigzag", "flat"):
                if not self.require_cluster_confirmation:
                    signal = desired_side
                elif in_cluster or pa_confirmed or div_detected:
                    signal = desired_side
            # Для разворота на окончании 5-й волны импульса или конечной диагонали:
            elif active_pattern.pattern_type in ("impulse", "ending_diagonal"):
                if not self.require_cluster_confirmation:
                    signal = desired_side
                elif (in_cluster and (div_detected or pa_confirmed)) or (div_detected and pa_confirmed):
                    signal = desired_side
            elif active_pattern.pattern_type == "leading_diagonal":
                # После начальной диагонали в 1-й волне ждём коррекцию во 2-й или пробой в 3-ю
                if pa_confirmed or in_cluster:
                    signal = desired_side

        # Защита от повторной выдачи одного и того же сигнала на одном и том же баре
        if signal:
            if self._last_signal_bar_key == curr_bar_key and self._last_signal_value == signal:
                signal = None
            else:
                self._last_signal_bar_key = curr_bar_key
                self._last_signal_value = signal

        notes = list(active_pattern.notes)
        if div_detected and div_reason:
            notes.append(div_reason)
        if pa_confirmed and pa_reason:
            notes.append(pa_reason)

        self._last_status = {
            "signal": signal,
            "trend_state": trend_state,
            "pattern_type": active_pattern.pattern_type,
            "pattern_direction": active_pattern.direction,
            "current_wave": active_pattern.current_wave,
            "sub_type": active_pattern.sub_type,
            "score": round(float(active_pattern.score), 3),
            "checklist": dict(active_pattern.checklist),
            "invalidation_price": active_pattern.invalidation_price,
            "extended_wave": active_pattern.extended_wave,
            "alternation_expected": active_pattern.alternation_expected,
            "in_cluster": bool(in_cluster),
            "primary_cluster": matched_cluster.to_dict() if matched_cluster else None,
            "clusters": [c.to_dict() for c in clusters[:4]],
            "divergence_detected": bool(div_detected),
            "divergence_reason": div_reason,
            "price_action_confirmed": bool(pa_confirmed),
            "price_action_reason": pa_reason,
            "wave3_max_macd_confirmed": bool(w3_max_macd),
            "pivots": [p.to_dict() for p in active_pattern.pivots],
            "notes": notes,
        }
        return self.get_status()

    def _compute_fibo_levels_for_pattern(
        self, pattern: PatternValidationResult
    ) -> Tuple[List[FiboLevelItem], str, str]:
        """
        Вычисляет уровни Фибоначчи (сетку + расширение) по ортодоксальным точкам текущей модели.
        Возвращает (список уровней, целевую волну, роль кластера 'entry'/'exit').
        """
        p = pattern.pivots
        levels: List[FiboLevelItem] = []

        if pattern.pattern_type == "impulse_developing":
            if pattern.current_wave == "2" and len(p) >= 3:
                # Оценка кластера окончания Волны 2 (для входа в Волну 3)
                levels.extend(
                    self.cluster_engine.calc_correction_grid(
                        p[0].price, p[1].price, target_wave="W2", expected_depth="deep"
                    )
                )
                return levels, "W2", "entry"

            if pattern.current_wave == "3" and len(p) >= 4:
                # Оценка целей окончания Волны 3 (Сетка Импульса по W2 + Расширение Импульса от W1)
                levels.extend(
                    self.cluster_engine.calc_impulse_grid_across_correction(
                        p[1].price, p[2].price, target_wave="W3"
                    )
                )
                levels.extend(
                    self.cluster_engine.calc_impulse_extension(
                        p[0].price, p[1].price, p[2].price, target_wave="W3"
                    )
                )
                return levels, "W3", "exit"

            if pattern.current_wave == "4" and len(p) >= 5:
                # Оценка кластера окончания Волны 4 (Сетка Коррекции от W3 + Расширение Коррекции от W2)
                w2_deep = pattern.alternation_expected == "flat"
                exp_depth = "flat" if w2_deep else "deep"
                levels.extend(
                    self.cluster_engine.calc_correction_grid(
                        p[2].price, p[3].price, target_wave="W4", expected_depth=exp_depth
                    )
                )
                levels.extend(
                    self.cluster_engine.calc_correction_extension_wave4(
                        p[1].price, p[2].price, p[3].price, w2_was_deep=w2_deep
                    )
                )
                return levels, "W4", "entry"

        elif pattern.pattern_type in ("impulse", "ending_diagonal", "leading_diagonal") and len(p) >= 6:
            # Оценка кластера окончания Волны 5 (Расширение Импульса т.0=начало W1, т.1=конец W1, т.2=конец W4 + Сетка по W4)
            sub_ctx = "standard"
            if pattern.extended_wave == "W1":
                sub_ctx = "w1_extended"
            elif pattern.extended_wave == "W3":
                sub_ctx = "w3_extended"
            elif pattern.extended_wave is None:
                sub_ctx = "w5_extended_expected"

            levels.extend(
                self.cluster_engine.calc_impulse_extension(
                    p[0].price, p[1].price, p[4].price, target_wave="W5", sub_context=sub_ctx
                )
            )
            levels.extend(
                self.cluster_engine.calc_impulse_grid_across_correction(
                    p[3].price, p[4].price, target_wave="W5"
                )
            )
            return levels, "W5", "exit"

        elif pattern.pattern_type in ("zigzag", "double_zigzag", "flat") and len(p) >= 4:
            # Оценка кластера окончания Волны C (или Y): Сетка Импульса по волне B/X + Расширение Импульса от волны A/W
            target_w = "WY" if pattern.pattern_type == "double_zigzag" else "WC"
            len_a = abs(p[1].price - p[0].price)
            len_b = abs(p[2].price - p[1].price)
            b_retrace = (len_b / len_a) if len_a > 0 else 0.5

            sub_ctx = pattern.sub_type if pattern.pattern_type == "flat" else "zigzag"
            levels.extend(
                self.cluster_engine.calc_impulse_grid_across_correction(
                    p[1].price, p[2].price, target_wave=target_w, wave_b_retrace_ratio=b_retrace
                )
            )
            levels.extend(
                self.cluster_engine.calc_impulse_extension(
                    p[0].price, p[1].price, p[2].price, target_wave=target_w, sub_context=sub_ctx
                )
            )
            return levels, target_w, "entry"

        elif pattern.pattern_type == "triangle" and len(p) >= 6:
            # В треугольнике чередующиеся волны C и E соотносятся на 61.8% / 78.6% (сужающийся) или 127.2% / 161.8% (расширяющийся)
            ratios = (
                FIBO_EXPANDING_ALTERNATING_LEVELS
                if pattern.sub_type == "expanding_triangle"
                else FIBO_CONTRACTING_ALTERNATING_LEVELS
            )
            vec_c = p[3].price - p[2].price
            for r in ratios:
                lvl_p = p[4].price + vec_c * r
                if lvl_p > 0:
                    levels.append(
                        FiboLevelItem(
                            source_type="ext_correction",
                            target_wave="WE",
                            ratio=r,
                            price=lvl_p,
                            probability_weight=0.95,
                            description=f"Пропорция чередующихся волн треугольника E/C {r * 100:.1f}%",
                        )
                    )
            return levels, "WE", "entry"

        return levels, "W3", "entry"

    @staticmethod
    def _determine_desired_side_and_trend(pattern: PatternValidationResult) -> Tuple[Optional[str], Optional[str]]:
        """
        Определяет направление сигнала и фазу тренда по распознанной волне:
        - Если завершена Волна 2 или Волна 4 бычьего импульса (или идёт бычья Волна 3) -> BUY (тренд BUY).
        - Если завершена Волна 2 или Волна 4 медвежьего импульса (или идёт медвежья Волна 3) -> SELL (тренд SELL).
        - Если завершена нисходящая коррекция (Зигзаг A-B-C, Двойной зигзаг W-X-Y, Флет) вниз ('down') -> BUY (начало нового бычьего импульса).
        - Если завершена восходящая коррекция ('up') -> SELL (начало нового медвежьего импульса).
        - Если завершена Волна E треугольника с направлением прорыва 'up' -> BUY; 'down' -> SELL.
        - Если завершена 5-я волна бычьего импульса или КДТ вверх ('up') в кластере с дивергенцией -> SELL (разворот в A-B-C).
        - Если завершена 5-я волна медвежьего импульса или КДТ вниз ('down') в кластере с дивергенцией -> BUY.
        """
        pt = pattern.pattern_type
        d = pattern.direction

        if pt == "impulse_developing":
            side = "BUY" if d == "up" else "SELL"
            return side, side

        if pt == "triangle":
            side = "BUY" if d == "up" else "SELL"
            return side, side

        if pt in ("zigzag", "double_zigzag", "flat"):
            # Нисходящая коррекция ('down') завершается внизу -> сигнал BUY по основному тренду
            side = "BUY" if d == "down" else "SELL"
            return side, side

        if pt in ("impulse", "ending_diagonal"):
            # Завершение 5-й волны вверх -> сигнал разворота SELL
            reversal_side = "SELL" if d == "up" else "BUY"
            return reversal_side, reversal_side

        if pt == "leading_diagonal":
            # Начальная диагональ в 1-й волне задает основной тренд (после отката W2 ждём растянутую W3 в сторону d)
            trend_side = "BUY" if d == "up" else "SELL"
            return None, trend_side

        return None, None
