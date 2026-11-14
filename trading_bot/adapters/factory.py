# -*- coding: utf-8 -*-
"""
Exchange Adapter Factory
Фабрика брокерских адаптеров: создает и настраивает изолированный адаптер
в зависимости от выбранного брокера (БКС, Т-Банк, Финам, Алор, Симулятор).
"""

import logging
from typing import Optional, Any
from .base import BaseExchangeAdapter

logger = logging.getLogger("AdapterFactory")


class ExchangeAdapterFactory:
    """Фабрика создания биржевых адаптеров (Unified Connector Pattern)."""

    SUPPORTED_BROKERS = {
        "bcs": "БКС Мир Инвестиций",
        "tinkoff": "Т-Банк (Т-Инвестиции)",
        "tbank": "Т-Банк (Т-Инвестиции)",
        "finam": "Финам",
        "alor": "Алор Брокер",
        "paper": "Симулятор / Paper Trading"
    }

    @classmethod
    def create(
        cls,
        broker: str = "bcs",
        token: Optional[str] = None,
        account_id: Optional[str] = None,
        workdir: str = ".",
        **kwargs: Any
    ) -> BaseExchangeAdapter:
        broker_key = (broker or "bcs").strip().lower()
        clean_token = (token or "").strip()

        # Если токен не указан и режим не paper — мягкий переход в симулятор
        if not clean_token and broker_key not in ("paper", "simulation", "demo"):
            from .paper_adapter import PaperAdapter
            logger.warning(
                f"⚠️ Токен для брокера '{broker_key}' не указан. "
                f"Активирован безопасный режим симуляции (Paper Trading на котировках MOEX)."
            )
            return PaperAdapter(workdir=workdir)

        if broker_key == "bcs":
            from .bcs_adapter import BcsAdapter
            logger.info("🔌 Инициализирован коннектор БКС Мир Инвестиций (Trade API)")
            return BcsAdapter(refresh_token=clean_token, account_id=account_id, workdir=workdir)

        elif broker_key in ("tinkoff", "tbank", "t-bank"):
            from .tinkoff_adapter import TinkoffAdapter
            logger.info("🔌 Инициализирован коннектор Т-Банк (Т-Инвестиции API v2)")
            return TinkoffAdapter(api_token=clean_token, account_id=account_id, workdir=workdir)

        elif broker_key == "finam":
            from .finam_adapter import FinamAdapter
            logger.info("🔌 Инициализирован коннектор Финам (Trade API)")
            return FinamAdapter(api_token=clean_token, client_id=account_id, workdir=workdir)

        elif broker_key == "alor":
            from .alor_adapter import AlorAdapter
            logger.info("🔌 Инициализирован коннектор Алор Брокер (Open API v2)")
            return AlorAdapter(refresh_token=clean_token, portfolio=account_id, workdir=workdir)

        elif broker_key in ("paper", "simulation", "demo"):
            from .paper_adapter import PaperAdapter
            logger.info("🎮 Инициализирован коннектор виртуального симулятора торгов (MOEX ISS)")
            return PaperAdapter(workdir=workdir)

        else:
            from .paper_adapter import PaperAdapter
            logger.warning(f"Неизвестный брокер '{broker_key}', используется симулятор торгов")
            return PaperAdapter(workdir=workdir)

