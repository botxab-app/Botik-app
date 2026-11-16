# -*- coding: utf-8 -*-
"""
Internal Exchange Protocol / Unified Connector Interface
Определяет абстрактный интерфейс брокерского коннектора (Adapter / Facade)
и стандартизированные DTO-модели для торгового ядра.
"""

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from datetime import datetime
from enum import Enum
from typing import Dict, List, Optional, Tuple, Any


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


@dataclass
class TickerInfo:
    """Спецификация торгового инструмента на бирже."""
    ticker: str
    lot_size: int = 1
    price_step: float = 0.01
    price_scale: int = 2
    can_short: bool = True
    class_code: str = "TQBR"
    settle_code: str = "T1"
    name: str = ""
    currency: str = "RUB"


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

    def is_trading_available(self, ticker: Optional[str] = None, order_type: str = "market") -> Tuple[bool, str]:
        """Проверяет доступность торговой сессии на бирже для инструмента с учётом типа заявки (market/limit)."""
        return True, "Сессия открыта"

    def get_active_orders(self, ticker: Optional[str] = None) -> List[OrderResult]:
        """Возвращает список активных неисполненных ордеров по тикеру или всему портфелю."""
        return []

    def close(self) -> None:
        """Освобождает сетевые подключения и WebSocket-сессии."""
        pass
