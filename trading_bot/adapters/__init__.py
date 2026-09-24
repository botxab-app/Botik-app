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
from .bcs_adapter import BcsAdapter
from .tinkoff_adapter import TinkoffAdapter
from .finam_adapter import FinamAdapter
from .alor_adapter import AlorAdapter
from .paper_adapter import PaperAdapter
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
