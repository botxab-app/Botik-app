# -*- coding: utf-8 -*-
"""
Internal Exchange Protocol / Unified Connector Interface
Определяет абстрактный интерфейс брокерского коннектора (Adapter / Facade)
и стандартизированные DTO-модели для торгового ядра.
"""

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from datetime import datetime, timezone, timedelta, time as dt_time
from decimal import Decimal, ROUND_HALF_UP
from enum import Enum
from typing import Dict, List, Optional, Tuple, Any


MSK_TZ = timezone(timedelta(hours=3))


def parse_broker_datetime(raw_val: Any, now_utc: Optional[datetime] = None, default_tz: timezone = MSK_TZ) -> Optional[datetime]:
    """
    Надёжный двусторонний парсер времени из расписания брокера:
    - ISO-строка с 'Z' или '+HH:MM' -> переводится в timezone-aware UTC.
    - Наивная ISO-строка без часового пояса -> привязывается к default_tz (по умолчанию MSK UTC+3) и переводится в UTC.
    - Строка 'HH:MM[:SS]' -> привязывается к текущим суткам в default_tz (по умолчанию MSK UTC+3) и переводится в UTC.
    """
    if raw_val is None:
        return None
    tz_target = default_tz or MSK_TZ
    if isinstance(raw_val, datetime):
        if raw_val.tzinfo is None:
            return raw_val.replace(tzinfo=tz_target).astimezone(timezone.utc)
        return raw_val.astimezone(timezone.utc)

    s = str(raw_val).strip()
    if not s:
        return None

    ref_utc = now_utc or datetime.now(timezone.utc)
    if ref_utc.tzinfo is None:
        ref_utc = ref_utc.replace(tzinfo=timezone.utc)

    if "T" in s or " " in s or "-" in s:
        try:
            norm_s = s.replace("Z", "+00:00")
            dt = datetime.fromisoformat(norm_s)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=tz_target)
            return dt.astimezone(timezone.utc)
        except Exception:
            pass

    if ":" in s:
        try:
            parts = s.split(":")
            hh = int(parts[0])
            mm = int(parts[1]) if len(parts) > 1 else 0
            ss = int(parts[2].split(".")[0]) if len(parts) > 2 else 0
            target_date = ref_utc.astimezone(tz_target).date()
            local_dt = datetime(target_date.year, target_date.month, target_date.day, hh, mm, ss, tzinfo=tz_target)
            return local_dt.astimezone(timezone.utc)
        except Exception:
            pass

    return None


FUTURES_CLASS_CODES = ("SPBFUT", "RFUD", "FORTS", "FUT")


def is_futures_class_code(class_code: Optional[str]) -> bool:
    """Возвращает True, если код площадки относится к срочному рынку FORTS."""
    return str(class_code or "").strip().upper() in FUTURES_CLASS_CODES


def classify_moex_msk_window(now_utc: Optional[datetime] = None) -> Tuple[str, bool, bool, str]:
    """
    Классифицирует текущее время по официальным фазам торгов MOEX TQBR в МСК (UTC+3).
    Возвращает: (window_code, market_allowed, limit_allowed, human_label)
      - Ночь (23:50–06:50 МСК): закрыто для всех заявок
      - Аукционы (06:50–07:00, 09:50–10:00, 18:40–18:50, 19:00–19:05 МСК): только лимитные заявки
      - Клиринг (18:50–19:00 МСК): только лимитные заявки
      - Вечерняя сессия (19:05–23:50 МСК): принудительно только лимитные заявки
      - Утренняя (07:00–09:50 МСК) и Основная (10:00–18:40 МСК): доступны рыночные и лимитные
    """
    ref_utc = now_utc or datetime.now(timezone.utc)
    if ref_utc.tzinfo is None:
        ref_utc = ref_utc.replace(tzinfo=timezone.utc)
    msk_now = ref_utc.astimezone(MSK_TZ)
    t = msk_now.time()
    msk_day = msk_now.strftime("%Y-%m-%d")

    if t < dt_time(6, 50) or t >= dt_time(23, 50):
        return f"{msk_day}:NIGHT", False, False, "ночной перерыв MOEX (23:50–06:50 МСК)"
    if dt_time(6, 50) <= t < dt_time(7, 0):
        return f"{msk_day}:MORNING_AUCTION", False, True, "аукцион открытия утренней сессии (06:50–07:00 МСК)"
    if dt_time(7, 0) <= t < dt_time(9, 50):
        return f"{msk_day}:MORNING", True, True, "утренняя торговая сессия (07:00–09:50 МСК)"
    if dt_time(9, 50) <= t < dt_time(10, 0):
        return f"{msk_day}:MAIN_AUCTION", False, True, "аукцион открытия основной сессии (09:50–10:00 МСК)"
    if dt_time(10, 0) <= t < dt_time(18, 40):
        return f"{msk_day}:MAIN", True, True, "основная торговая сессия (10:00–18:40 МСК)"
    if dt_time(18, 40) <= t < dt_time(18, 50):
        return f"{msk_day}:CLOSING_AUCTION", False, True, "аукцион закрытия основной сессии (18:40–18:50 МСК)"
    if dt_time(18, 50) <= t < dt_time(19, 0):
        return f"{msk_day}:CLEARING", False, True, "вечерний клиринг MOEX (18:50–19:00 МСК)"
    if dt_time(19, 0) <= t < dt_time(19, 5):
        return f"{msk_day}:EVENING_AUCTION", False, True, "аукцион открытия вечерней сессии (19:00–19:05 МСК)"
    return f"{msk_day}:EVENING", False, True, "вечерняя торговая сессия (19:05–23:50 МСК)"


def classify_forts_msk_window(now_utc: Optional[datetime] = None) -> Tuple[str, bool, bool, str]:
    """
    Классифицирует текущее время по официальным фазам торгов срочного рынка MOEX FORTS (SPBFUT/RFUD) в МСК (UTC+3).
    Возвращает: (window_code, market_allowed, limit_allowed, human_label)
      - Ночь (23:50–08:50 МСК): закрыто для всех заявок
      - Предторговый период (08:50–09:00 МСК): только лимитные заявки
      - Утренняя сессия (09:00–10:00 МСК): доступны рыночные и лимитные
      - Основная сессия ч.1 (10:00–14:00 МСК): доступны рыночные и лимитные
      - Дневной промежуточный клиринг (14:00–14:05 МСК): торги приостановлены
      - Основная сессия ч.2 (14:05–18:50 МСК): доступны рыночные и лимитные
      - Вечерний клиринг (18:50–19:05 МСК): торги приостановлены
      - Вечерняя сессия (19:05–23:50 МСК): доступны рыночные и лимитные
    """
    ref_utc = now_utc or datetime.now(timezone.utc)
    if ref_utc.tzinfo is None:
        ref_utc = ref_utc.replace(tzinfo=timezone.utc)
    msk_now = ref_utc.astimezone(MSK_TZ)
    t = msk_now.time()
    msk_day = msk_now.strftime("%Y-%m-%d")

    if t < dt_time(8, 50) or t >= dt_time(23, 50):
        return f"{msk_day}:FORTS_NIGHT", False, False, "ночной перерыв FORTS (23:50–08:50 МСК)"
    if dt_time(8, 50) <= t < dt_time(9, 0):
        return f"{msk_day}:FORTS_MORNING_AUCTION", False, True, "аукцион открытия утренней сессии FORTS (08:50–09:00 МСК)"
    if dt_time(9, 0) <= t < dt_time(10, 0):
        return f"{msk_day}:FORTS_MORNING", True, True, "утренняя торговая сессия FORTS (09:00–10:00 МСК)"
    if dt_time(10, 0) <= t < dt_time(14, 0):
        return f"{msk_day}:FORTS_MAIN", True, True, "основная торговая сессия FORTS (10:00–14:00 МСК)"
    if dt_time(14, 0) <= t < dt_time(14, 5):
        return f"{msk_day}:FORTS_DAY_CLEARING", False, False, "дневной клиринг FORTS (14:00–14:05 МСК)"
    if dt_time(14, 5) <= t < dt_time(18, 50):
        return f"{msk_day}:FORTS_MAIN", True, True, "основная торговая сессия FORTS (14:05–18:50 МСК)"
    if dt_time(18, 50) <= t < dt_time(19, 5):
        return f"{msk_day}:FORTS_EVENING_CLEARING", False, False, "вечерний клиринг FORTS (18:50–19:05 МСК)"
    return f"{msk_day}:FORTS_EVENING", True, True, "вечерняя торговая сессия FORTS (19:05–23:50 МСК)"


def get_forts_clearing_window_end_utc(
    now_utc: Optional[datetime] = None,
    pre_buffer_minutes: int = 2,
) -> Tuple[bool, str, Optional[datetime]]:
    """
    Определяет статус клиринга FORTS (14:00–14:05 и 18:50–19:05 МСК) и возвращает:
      (in_actual_clearing, reason, clearing_end_utc).
    В предклиринговом буфере (за pre_buffer_minutes до старта) возвращает in_actual_clearing=False,
    непустой reason ("pre_*_clearing_buffer_*m") и время окончания предстоящего клиринга в UTC.
    """
    ref_utc = now_utc or datetime.now(timezone.utc)
    if ref_utc.tzinfo is None:
        ref_utc = ref_utc.replace(tzinfo=timezone.utc)
    msk_now = ref_utc.astimezone(MSK_TZ)
    day_base = datetime(msk_now.year, msk_now.month, msk_now.day, tzinfo=MSK_TZ)
    day_clr_start = day_base + timedelta(hours=14, minutes=0)
    day_clr_end = day_base + timedelta(hours=14, minutes=5)
    evn_clr_start = day_base + timedelta(hours=18, minutes=50)
    evn_clr_end = day_base + timedelta(hours=19, minutes=5)

    if day_clr_start <= msk_now < day_clr_end:
        return True, "day_clearing", day_clr_end.astimezone(timezone.utc)
    if evn_clr_start <= msk_now < evn_clr_end:
        return True, "evening_clearing", evn_clr_end.astimezone(timezone.utc)

    buf_min = max(0, int(pre_buffer_minutes or 0))
    if buf_min > 0:
        buf_delta = timedelta(minutes=buf_min)
        if (day_clr_start - buf_delta) <= msk_now < day_clr_start:
            return False, f"pre_day_clearing_buffer_{buf_min}m", day_clr_end.astimezone(timezone.utc)
        if (evn_clr_start - buf_delta) <= msk_now < evn_clr_start:
            return False, f"pre_evening_clearing_buffer_{buf_min}m", evn_clr_end.astimezone(timezone.utc)

    return False, "", None


def classify_market_msk_window(
    now_utc: Optional[datetime] = None,
    class_code: Optional[str] = "TQBR",
) -> Tuple[str, bool, bool, str]:
    """Диспетчер расписания MOEX: FORTS (SPBFUT/RFUD) или фондовая секция (TQBR)."""
    if is_futures_class_code(class_code):
        return classify_forts_msk_window(now_utc)
    return classify_moex_msk_window(now_utc)


def adjust_price_to_step_decimal(price: float, price_step: float = 0.01, scale: Optional[int] = None) -> float:
    """Выравнивает цену строго по шагу цены (price_step) через Decimal без float-погрешностей."""
    p = float(price or 0.0)
    if p <= 0:
        return 0.0
    step = float(price_step or 0.0)
    if step <= 0:
        dec_scale = int(scale if scale is not None else 2)
        return round(p, dec_scale)
    try:
        p_dec = Decimal(str(p))
        s_dec = Decimal(str(step))
        ticks = (p_dec / s_dec).quantize(Decimal("1"), rounding=ROUND_HALF_UP)
        res = float(ticks * s_dec)
        if res <= 0:
            res = step
        if scale is None:
            exp = s_dec.normalize().as_tuple().exponent
            dec_scale = max(0, -exp) if isinstance(exp, int) else 2
        else:
            dec_scale = max(0, int(scale))
        return round(res, dec_scale)
    except Exception:
        return round(round(p / step) * step, int(scale if scale is not None else 6))


def adjust_quantity_to_lot(quantity: int, lot_size: int = 1) -> int:
    """Выравнивает количество акций вниз до кратности лоту (минимум 1 лот при quantity > 0)."""
    lot = max(1, int(lot_size or 1))
    qty = max(0, int(quantity or 0))
    if qty <= 0:
        return 0
    lots = max(1, qty // lot)
    return lots * lot


@dataclass
class TradingSessionAvailability:
    """Расширенный статус доступности торгов с раздельными флагами market/limit и нормализованным расписанием."""
    available: bool
    reason: str
    market_available: bool = False
    limit_available: bool = False
    session_key: str = ""
    is_otc_blocked: bool = False
    sessions: Optional[List[Dict[str, Any]]] = None

    @property
    def limit_only(self) -> bool:
        return bool(self.limit_available and not self.market_available)


class OrderSide(str, Enum):
    BUY = "BUY"
    SELL = "SELL"

    @classmethod
    def from_str(cls, value: str) -> "OrderSide":
        val = str(value).strip().upper()
        if val in ("BUY", "1", "B", "LONG", "ПОКУПКА"):
            return cls.BUY
        return cls.SELL

    def is_buy(self) -> bool:
        return self == OrderSide.BUY

    def is_sell(self) -> bool:
        return self == OrderSide.SELL


class OrderType(str, Enum):
    MARKET = "MARKET"
    LIMIT = "LIMIT"

    @classmethod
    def from_str(cls, value: str) -> "OrderType":
        val = str(value).strip().upper()
        if val in ("MARKET", "1", "M", "РЫНОЧНАЯ"):
            return cls.MARKET
        return cls.LIMIT


class OrderStatus(str, Enum):
    NEW = "NEW"
    PENDING = "PENDING"
    PARTIALLY_FILLED = "PARTIALLY_FILLED"
    FILLED = "FILLED"
    CANCELLED = "CANCELLED"
    REJECTED = "REJECTED"
    UNKNOWN = "UNKNOWN"

    def is_terminal(self) -> bool:
        return self in (OrderStatus.FILLED, OrderStatus.CANCELLED, OrderStatus.REJECTED)

    def is_filled(self) -> bool:
        return self == OrderStatus.FILLED


@dataclass
class OrderResult:
    """Унифицированный результат отправки/исполнения торговой заявки."""
    success: bool
    order_id: str
    client_order_id: str
    status: OrderStatus
    executed_qty: float = 0.0
    avg_price: float = 0.0
    commission: float = 0.0
    error_message: Optional[str] = None
    broker: str = ""
    timestamp: datetime = field(default_factory=datetime.utcnow)
    raw_data: Optional[Dict[str, Any]] = None

    @property
    def is_active(self) -> bool:
        return self.status in (OrderStatus.NEW, OrderStatus.PENDING, OrderStatus.PARTIALLY_FILLED)


@dataclass
class AccountBalance:
    """Унифицированная структура баланса счёта."""
    currency: str = "RUB"
    available: float = 0.0
    blocked: float = 0.0
    total: float = 0.0
    settle_terms: Dict[str, float] = field(default_factory=dict)  # например {'T0': 1000, 'T1': 2000, 'T365': 2000}
    broker: str = ""
    timestamp: datetime = field(default_factory=datetime.utcnow)


@dataclass
class Position:
    """Унифицированная структура открытой позиции по инструменту."""
    ticker: str
    quantity: float
    average_price: float
    current_price: float = 0.0
    unrealized_pnl: float = 0.0
    daily_pnl: float = 0.0
    currency: str = "RUB"
    broker: str = ""
    term: str = "T1"
    class_code: str = "TQBR"


@dataclass
class TickerInfo:
    """Спецификация торгового инструмента на бирже (акции TQBR и фьючерсы FORTS/SPBFUT)."""
    ticker: str
    lot_size: int = 1
    price_step: float = 0.01
    price_scale: int = 2
    can_short: bool = True
    class_code: str = "TQBR"
    settle_code: str = "T1"
    name: str = ""
    currency: str = "RUB"
    # Поля срочного рынка (FORTS / SPBFUT):
    step_price: Optional[float] = None
    initial_margin_buy: Optional[float] = None
    initial_margin_sell: Optional[float] = None
    expiration_date: Optional[str] = None
    basic_asset: Optional[str] = None

    @property
    def is_futures(self) -> bool:
        return is_futures_class_code(self.class_code)

    def effective_initial_margin(self, side: str = "buy") -> Optional[float]:
        """Возвращает ГО (в рублях) для указанной стороны сделки (buy/sell)."""
        s = str(side or "buy").strip().lower()
        primary = self.initial_margin_sell if s in ("sell", "short", "2") else self.initial_margin_buy
        secondary = self.initial_margin_buy if s in ("sell", "short", "2") else self.initial_margin_sell
        val = primary if (primary is not None and primary > 0) else secondary
        return float(val) if (val is not None and val > 0) else None


@dataclass
class CandleData:
    """Унифицированная свеча для индикаторов и стратегий."""
    time: str
    open: float
    high: float
    low: float
    close: float
    volume: int


class BaseExchangeAdapter(ABC):
    """
    Абстрактный базовый класс коннектора к брокеру (Adapter / Facade).
    Все брокерские модули (БКС, Т-Банк, Финам, Алор, Симулятор) реализуют этот интерфейс.
    """

    @property
    @abstractmethod
    def broker_id(self) -> str:
        """Уникальный строковый идентификатор брокера (e.g. 'bcs', 'tinkoff', 'finam', 'alor', 'paper')."""
        pass

    @property
    @abstractmethod
    def broker_name(self) -> str:
        """Отображаемое человекочитаемое название брокера."""
        pass

    @abstractmethod
    def authenticate(self) -> bool:
        """Выполняет проверку или обновление авторизационных токенов."""
        pass

    @abstractmethod
    def get_balance(self, force_refresh: bool = False) -> Optional[AccountBalance]:
        """Возвращает доступный баланс денежных средств."""
        pass

    @abstractmethod
    def get_position(self, ticker: str, force_refresh: bool = False) -> Tuple[float, float]:
        """
        Возвращает текущую позицию по указанному тикеру: (количество_штук, средняя_цена).
        Положительное количество - лонг, отрицательное - шорт, 0 - отсутствие позиции.
        """
        pass

    @abstractmethod
    def get_positions(self, force_refresh: bool = False) -> List[Position]:
        """Возвращает список всех позиций портфеля."""
        pass

    @abstractmethod
    def place_market_order(
        self,
        ticker: str,
        side: OrderSide,
        quantity: int,
        client_order_id: Optional[str] = None
    ) -> OrderResult:
        """Отправляет рыночный ордер на биржу."""
        pass

    @abstractmethod
    def place_limit_order(
        self,
        ticker: str,
        side: OrderSide,
        quantity: int,
        price: float,
        client_order_id: Optional[str] = None
    ) -> OrderResult:
        """Отправляет лимитный ордер на биржу."""
        pass

    @abstractmethod
    def cancel_order(self, order_id: str) -> bool:
        """Отменяет активный ордер по его ID."""
        pass

    @abstractmethod
    def get_order_status(self, order_id: str, client_order_id: Optional[str] = None) -> Optional[OrderResult]:
        """Запрашивает актуальный статус исполнения ордера."""
        pass

    @abstractmethod
    def get_ticker_price(self, ticker: str) -> Optional[float]:
        """Возвращает актуальную рыночную цену инструмента (last price / mid-spread)."""
        pass

    def get_best_bid_ask(self, ticker: str, class_code: Optional[str] = None) -> Optional[Tuple[float, float]]:
        """Возвращает актуальные лучшие цены стакана (best_bid, best_ask) для выставления/перестановки лимитных заявок."""
        return None

    @abstractmethod
    def get_ticker_info(self, ticker: str) -> Optional[TickerInfo]:
        """Возвращает спецификацию инструмента: шаг цены, лотность, режим торгов."""
        pass

    @abstractmethod
    def get_candles(self, ticker: str, interval_minutes: int = 5, count: int = 100) -> Optional[List[Dict[str, Any]]]:
        """Загружает исторические свечи для расчета индикаторов."""
        pass

    def get_trading_schedule(self, ticker: str, class_code: str = "TQBR") -> Optional[Dict[str, Any]]:
        """Запрашивает официальное расписание торгов инструмента у брокера (кэшируется адаптером)."""
        return None

    def get_normalized_schedule(self, ticker: str, class_code: str = "TQBR") -> Optional[Dict[str, Any]]:
        """Возвращает нормализованное расписание для _trading_schedule_cache: {'sessions': [{'start': dt_utc, 'end': dt_utc, 'status': 'OPEN'|'CLOSED', 'type': str}]}."""
        return None

    def get_trading_availability(self, ticker: Optional[str] = None, order_type: str = "market") -> TradingSessionAvailability:
        """
        Расширенная проверка торговой сессии:
        возвращает доступность для выбранного типа заявки, а также раздельные флаги market_available/limit_available
        и ключ текущей сессии для автоматического сессионного переключения market -> limit.
        """
        is_mkt = (order_type or "market").strip().lower() == "market"
        if type(self).is_trading_available is not BaseExchangeAdapter.is_trading_available:
            avail, reason = self.is_trading_available(ticker, order_type=order_type)
            win_key, mkt_win, lim_win, _ = classify_moex_msk_window()
            if avail:
                return TradingSessionAvailability(
                    available=True,
                    reason=reason,
                    market_available=mkt_win if is_mkt else False,
                    limit_available=True,
                    session_key=win_key,
                    sessions=self._default_sessions_from_schedule(ticker),
                )
            return TradingSessionAvailability(
                available=False,
                reason=reason,
                market_available=False,
                limit_available=False,
                session_key=win_key,
                sessions=self._default_sessions_from_schedule(ticker),
            )
        win_key, mkt_win, lim_win, win_label = classify_moex_msk_window()
        avail = mkt_win if is_mkt else lim_win
        return TradingSessionAvailability(
            available=avail,
            reason=f"Сессия открыта: {win_label}" if avail else f"Торги закрыты: {win_label}",
            market_available=mkt_win,
            limit_available=lim_win,
            session_key=win_key,
            sessions=self._default_sessions_from_schedule(ticker),
        )

    def _default_sessions_from_schedule(self, ticker: Optional[str] = None) -> Optional[List[Dict[str, Any]]]:
        norm = self.get_normalized_schedule(ticker or "SBER", "TQBR")
        if norm and isinstance(norm, dict):
            return norm.get("sessions")
        return None

    def is_trading_available(self, ticker: Optional[str] = None, order_type: str = "market") -> Tuple[bool, str]:
        """Проверяет доступность торговой сессии на бирже для инструмента с учётом типа заявки (market/limit)."""
        res = self.get_trading_availability(ticker, order_type=order_type)
        return res.available, res.reason

    def get_active_orders(self, ticker: Optional[str] = None) -> List[OrderResult]:
        """Возвращает список активных неисполненных ордеров по тикеру или всему портфелю."""
        return []

    def close(self) -> None:
        """Освобождает сетевые подключения и WebSocket-сессии."""
        pass
