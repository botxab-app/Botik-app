# -*- coding: utf-8 -*-
"""
trading_bot.adapters
Пакет единого биржевого коннектора (Adapter / Facade pattern)
"""

from .base import (
    BaseExchangeAdapter,
    OrderSide,
    OrderType,
    OrderStatus,
    OrderResult,
    AccountBalance,
    Position,
    TickerInfo,
    CandleData,
)
from .factory import ExchangeAdapterFactory

__all__ = [
    "BaseExchangeAdapter",
    "OrderSide",
    "OrderType",
    "OrderStatus",
    "OrderResult",
    "AccountBalance",
    "Position",
    "TickerInfo",
    "CandleData",
    "BcsAdapter",
    "TinkoffAdapter",
    "FinamAdapter",
    "AlorAdapter",
    "PaperAdapter",
    "ExchangeAdapterFactory",
]


def __getattr__(name: str):
    """Ленивый импорт конкретного адаптера брокера по PEP 562 (не загружает чужие SDK в память)."""
    if name == "BcsAdapter":
        from .bcs_adapter import BcsAdapter
        return BcsAdapter
    if name == "TinkoffAdapter":
        from .tinkoff_adapter import TinkoffAdapter
        return TinkoffAdapter
    if name == "FinamAdapter":
        from .finam_adapter import FinamAdapter
        return FinamAdapter
    if name == "AlorAdapter":
        from .alor_adapter import AlorAdapter
        return AlorAdapter
    if name == "PaperAdapter":
        from .paper_adapter import PaperAdapter
        return PaperAdapter
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")

