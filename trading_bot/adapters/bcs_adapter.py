# -*- coding: utf-8 -*-
"""
BCS Trade API Adapter
Реализация адаптера для брокера БКС (Мир Инвестиций) через REST API и WebSocket.
Инкапсулирует авторизацию Keycloak, нормализацию портфеля T365, обработку кодов ошибок биржи
и предохранители биржевых аукционов MOEX.
"""

import json
import logging
import os
import ssl
import threading
import time as time_module
from decimal import Decimal, ROUND_HALF_UP
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone, timedelta, time
from typing import Dict, List, Optional, Tuple, Any
try:
    import requests
    from requests.adapters import HTTPAdapter
except ImportError:
    try:
        from ..http_client import requests, HTTPAdapter
    except ImportError:
        from trading_bot.http_client import requests, HTTPAdapter

from .base import (
    BaseExchangeAdapter,
    MSK_TZ,
    OrderSide,
    OrderType,
    OrderStatus,
    OrderResult,
    AccountBalance,
    Position,
    TickerInfo,
    TradingSessionAvailability,
    is_futures_class_code,
    parse_broker_datetime,
    classify_moex_msk_window,
    classify_market_msk_window,
    adjust_price_to_step_decimal,
    adjust_quantity_to_lot,
)

logger = logging.getLogger("BCSAdapter")


KNOWN_LOT_SIZES: Dict[str, int] = {
    "SNGS": 100,
    "SNGSP": 10,
    "GAZP": 10,
    "VTBR": 1,
    "MOEX": 10,
    "ALRS": 10,
    "NLMK": 10,
    "TATN": 1,
    "TATNP": 1,
    "FLOT": 10,
    "MAGN": 10,
    "MTSS": 10,
    "AFLT": 10,
    "IRAO": 100,
    "FEES": 10000,
    "HYDR": 1000,
    "RUAL": 10,
    "SELG": 10,
    "SBER": 1,
    "SBERP": 1,
    "ROSN": 1,
    "LKOH": 1,
    "GMKN": 10,
    "YDEX": 1,
    "YNDX": 1,
    "NVTK": 1,
    "MGNT": 1,
    "PLZL": 1,
    "PIKK": 1,
    "OZON": 1,
    "VKCO": 1,
    "T": 1,
    "TCSG": 1,
}


class BcsAdapter(BaseExchangeAdapter):
    AUTH_URL = "https://be.broker.ru/trade-api-keycloak/realms/tradeapi/protocol/openid-connect/token"
    OPERATIONS_SYNC_URL = "https://be.broker.ru/trade-api-bff-operations/api/v1/orders/sync"
    OPERATIONS_URL = "https://be.broker.ru/trade-api-bff-operations/api/v1/orders"
    EDIT_SYNC_URL = "https://be.broker.ru/trade-api-bff-operations/api/v1/orders/edit/sync"
    EDIT_URL = "https://be.broker.ru/trade-api-bff-operations/api/v1/orders/edit"
    CANCEL_SYNC_URL = "https://be.broker.ru/trade-api-bff-operations/api/v1/orders/cancel/sync"
    CANCEL_URL = "https://be.broker.ru/trade-api-bff-operations/api/v1/orders/cancel"
    ORDER_STATUS_URL = "https://be.broker.ru/trade-api-bff-operations/api/v1/orders"
    ORDERS_SEARCH_URL = "https://be.broker.ru/trade-api-bff-order-details/api/v1/orders/search"
    TRADES_SEARCH_URL = "https://be.broker.ru/trade-api-bff-trade-details/api/v1/trades/search"
    INSTRUMENTS_URL = "https://be.broker.ru/trade-api-information-service/api/v1/instruments/by-tickers"
    PORTFOLIO_URL = "https://be.broker.ru/trade-api-bff-portfolio/api/v1/portfolio"
    PORTFOLIO_FALLBACK_URL = "https://be.broker.ru/trade-api-bff-operations/api/v1/portfolio"
    CANDLES_URL = "https://be.broker.ru/trade-api-market-data-connector/api/v1/candles-chart"
    ORDERBOOK_URL = "https://be.broker.ru/trade-api-market-data-connector/api/v1/orderbook"
    SCHEDULE_URL = "https://be.broker.ru/trade-api-information-service/api/v1/trading-schedule/daily-schedule"
    DISCOUNTS_URL = "https://be.broker.ru/trade-api-bff-marginal-indicators/api/v1/instruments-discounts"
    LIMITS_URL = "https://be.broker.ru/trade-api-bff-limit/api/v1/limits"

    # Статусы для сервиса trade-api-bff-operations (OrderData: 0=Новая, 1=Частично исполнена, 2=Исполнена, 4=Отменена, 5=Заменена, 6=Отменяется, 8=Отклонена, 9=Заменяется, 10=Ожидает подтверждения)
    STATUS_MAP = {
        0: OrderStatus.NEW,
        1: OrderStatus.PARTIALLY_FILLED,
        2: OrderStatus.FILLED,
        4: OrderStatus.CANCELLED,
        5: OrderStatus.CANCELLED,
        6: OrderStatus.PENDING,
        8: OrderStatus.REJECTED,
        9: OrderStatus.PENDING,
        10: OrderStatus.NEW,
        "0": OrderStatus.NEW,
        "1": OrderStatus.PARTIALLY_FILLED,
        "2": OrderStatus.FILLED,
        "4": OrderStatus.CANCELLED,
        "5": OrderStatus.CANCELLED,
        "6": OrderStatus.PENDING,
        "8": OrderStatus.REJECTED,
        "9": OrderStatus.PENDING,
        "10": OrderStatus.NEW,
        "NEW": OrderStatus.NEW,
        "PARTIALLY_FILLED": OrderStatus.PARTIALLY_FILLED,
        "FILLED": OrderStatus.FILLED,
        "CANCELLED": OrderStatus.CANCELLED,
        "CANCELED": OrderStatus.CANCELLED,
        "REJECTED": OrderStatus.REJECTED,
        "PENDING": OrderStatus.PENDING,
    }

    # Статусы для сервиса trade-api-bff-order-details (/api/v1/orders/search: 1=Снята, 2=Исполнена, 3=Активна)
    SEARCH_STATUS_MAP = {
        1: OrderStatus.CANCELLED,
        2: OrderStatus.FILLED,
        3: OrderStatus.NEW,
        "1": OrderStatus.CANCELLED,
        "2": OrderStatus.FILLED,
        "3": OrderStatus.NEW,
    }

    # Числовые коды OrdRejReason (стандарт FIX 4.4 / шлюз MOEX / БКС)
    REJECT_REASON_CODES: Dict[int, str] = {
        1: "Неизвестный инструмент (тикер не найден)",
        2: "Торговая сессия закрыта (биржа не принимает заявки)",
        3: "Заявка превышает лимит (слишком большой объём)",
        4: "Слишком поздно для ввода заявки",
        5: "Неизвестная заявка (OrderID не найден)",
        6: "Дубликат заявки (clientOrderId уже использовался)",
        7: "Цена вне допустимого диапазона",
        8: "Инструмент приостановлен / торги остановлены",
        9: "Торги по инструменту запрещены",
        10: "Неверный идентификатор пользователя / нет прав",
        11: "Неподдерживаемая характеристика заявки (тип, TIF и т.п.)",
        12: "Недостаточно средств / превышен лимит позиции",
        13: "Некорректное количество (не кратно лоту, 0 или отрицательное)",
        14: "Некорректная цена (не кратна шагу, отрицательная)",
        15: "Неизвестный счёт / счёт заблокирован",
        16: "Цена не соответствует текущей рыночной",
        17: "Кросс-сделка запрещена",
        18: "Заявка отклонена по правилам риск-менеджмента",
        99: "Другая причина от биржи",
    }

    TEXT_REASON_HINTS: Dict[str, str] = {
        "insufficient funds": "Недостаточно средств на счёте",
        "insufficient position": "Недостаточно бумаг в позиции",
        "invalid price": "Некорректная цена (не кратна шагу или вне диапазона)",
        "invalid quantity": "Некорректное количество (не кратно лоту)",
        "market closed": "Рынок закрыт / торговая сессия не активна",
        "trading session closed": "Торговая сессия закрыта",
        "transaction not available": "Биржа закрыта (вне торговой сессии MOEX TQBR)",
        "unknown instrument": "Неизвестный инструмент",
        "unknown ticker": "Тикер не найден на бирже",
        "duplicate": "Дубликат заявки (clientOrderId уже использовался)",
        "not authorized": "Нет прав на торговлю этим инструментом",
        "risk": "Отклонено риск-менеджментом",
        "limit exceeded": "Превышен лимит (объём или позиция)",
        "запрещен данный тип заявки": "Рыночные заявки запрещены биржей в текущей фазе торгов/аукциона MOEX",
        "запрещен тип заявки": "Рыночные заявки запрещены биржей в текущей фазе торгов/аукциона MOEX",
        "auction": "Период биржевого аукциона MOEX: данный тип заявки запрещен",
        "аукцион": "Период биржевого аукциона MOEX: данный тип заявки запрещен",
        "order type not supported": "Тип заявки не поддерживается биржей в текущем режиме торгов",
    }

    @classmethod
    def explain_reject_reason(cls, reason_raw: Any, order_data: Optional[Dict[str, Any]] = None) -> str:
        if reason_raw is None or reason_raw == "" or reason_raw == 0:
            return "Причина не указана брокером"
        if isinstance(reason_raw, (int, float)):
            code = int(reason_raw)
            if code in cls.REJECT_REASON_CODES:
                return f"{cls.REJECT_REASON_CODES[code]} (код {code})"
            return f"Числовой код ошибки биржи: {code}"
        if isinstance(reason_raw, str):
            stripped = reason_raw.strip()
            if stripped.isdigit():
                code = int(stripped)
                if code in cls.REJECT_REASON_CODES:
                    return f"{cls.REJECT_REASON_CODES[code]} (код {code})"
                return f"Числовой код ошибки биржи: {code}"
            lower = stripped.lower()
            for pattern, explanation in cls.TEXT_REASON_HINTS.items():
                if pattern in lower:
                    return f"{explanation} («{stripped}»)"
            return f"Причина от брокера: «{stripped}»"
        return f"Ответ брокера: {reason_raw!r}"

    def __init__(self, refresh_token: str, account_id: Optional[str] = None, workdir: str = "."):
        self._broker_id = "bcs"
        self._broker_name = "БКС Мир Инвестиций (Trade API)"
        token = (refresh_token or "").strip()
        if token.startswith(("enc:v1:", "enc:v2:")):
            env_tok = os.environ.get("BCS_TOKEN") or os.environ.get("TOKEN") or os.environ.get("REFRESH_TOKEN") or ""
            if env_tok and not env_tok.startswith(("enc:v1:", "enc:v2:")):
                token = env_tok.strip()
            else:
                token = ""
        self.refresh_token = token
        self.account_id = (account_id or "").strip()
        self.workdir = workdir
        self.access_token: Optional[str] = None
        self.token_expiry: float = 0
        self._lock = threading.Lock()
        self._portfolio_lock = threading.Lock()
        self._portfolio_cache: Optional[List[Dict[str, Any]]] = None
        self._portfolio_cache_time: float = 0.0

        self.session = requests.Session()
        retries = HTTPAdapter(max_retries=3)
        self.session.mount("https://", retries)

        self._ticker_info_cache: Dict[str, TickerInfo] = {}
        self._ticker_class_cache: Dict[str, str] = {}
        self._price_cache_lock = threading.Lock()
        self._cached_stream_prices_by_ticker: Dict[str, Tuple[float, float]] = {}
        self._margin_cache_lock = threading.Lock()
        self._broker_margin_cache: Dict[str, Dict[str, Any]] = {}
        self._discounts_cache: Dict[str, Dict[str, float]] = {}
        self._discounts_cache_time: float = 0.0
        self._futures_limits_cache: Optional[Dict[str, Any]] = None
        self._futures_limits_cache_time: float = 0.0
        self._margin_diag_log_ts: Dict[str, float] = {}

    def _resolve_class_code(self, ticker: Optional[str], class_code: Optional[str] = None) -> str:
        """Возвращает код режима торгов (TQBR или SPBFUT) для тикера с учетом хинта и кэша."""
        if class_code:
            cc_up = str(class_code).strip().upper()
            if is_futures_class_code(cc_up):
                return "SPBFUT"
            if cc_up:
                return cc_up
        clean = (ticker or "").strip().upper()
        if clean:
            cached_cc = self._ticker_class_cache.get(clean)
            if cached_cc:
                return "SPBFUT" if is_futures_class_code(cached_cc) else cached_cc
            cached_info = self._ticker_info_cache.get(clean)
            if cached_info and getattr(cached_info, "class_code", None):
                cc_up = str(cached_info.class_code).strip().upper()
                return "SPBFUT" if is_futures_class_code(cc_up) else cc_up
        return "TQBR"

    def update_cached_stream_price(self, price: float, ticker: Optional[str] = None) -> None:
        """Обновляет потоковую цену БКС строго для указанного тикера."""
        if not price or price <= 0:
            return
        clean = (ticker or "").strip().upper()
        if not clean:
            return
        with self._price_cache_lock:
            self._cached_stream_prices_by_ticker[clean] = (float(price), time_module.time())

    def get_cached_stream_price(self, ticker: Optional[str] = None, max_age: float = 15.0) -> Optional[float]:
        """Возвращает свежую потоковую цену БКС строго для указанного тикера."""
        clean = (ticker or "").strip().upper()
        if not clean:
            return None
        with self._price_cache_lock:
            rec = self._cached_stream_prices_by_ticker.get(clean)
            if rec and rec[0] > 0 and (time_module.time() - rec[1]) <= max_age:
                return rec[0]
        return None

    def update_broker_margin(
        self,
        ticker: str,
        buy_depo: Optional[float] = None,
        sell_depo: Optional[float] = None,
        source: str = "bcs_quotes_ws",
    ) -> bool:
        """
        Обновляет кэш брокерского ГО БКС (из Market Data WS Quotes dataType=3 `buyDepo`/`sellDepo`
        или калибровки Marginal Indicators WS `futuresCollateral`).
        """
        clean = (ticker or "").strip().upper()
        if not clean:
            return False
        b_val = self._to_float(buy_depo)
        s_val = self._to_float(sell_depo)
        if b_val <= 0 and s_val <= 0:
            return False
        now = time_module.time()
        with self._margin_cache_lock:
            prev = dict(self._broker_margin_cache.get(clean) or {})
            eff_buy = b_val if b_val > 0 else self._to_float(prev.get("buy"))
            eff_sell = s_val if s_val > 0 else self._to_float(prev.get("sell"))
            if eff_buy <= 0 and eff_sell > 0:
                eff_buy = eff_sell
            if eff_sell <= 0 and eff_buy > 0:
                eff_sell = eff_buy
            self._broker_margin_cache[clean] = {
                "buy": eff_buy if eff_buy > 0 else None,
                "sell": eff_sell if eff_sell > 0 else None,
                "source": str(source or "bcs_quotes_ws"),
                "ts": now,
            }
            cached_info = self._ticker_info_cache.get(clean)
            if cached_info is not None:
                if eff_buy > 0:
                    cached_info.initial_margin_buy = eff_buy
                if eff_sell > 0:
                    cached_info.initial_margin_sell = eff_sell
        return True

    def get_cached_broker_margin(
        self,
        ticker: str,
        max_age: float = 43200.0,
    ) -> Tuple[Optional[float], Optional[float], Optional[str]]:
        """Возвращает (buy_margin, sell_margin, source) из кэша потоков БКС."""
        clean = (ticker or "").strip().upper()
        if not clean:
            return None, None, None
        lock = getattr(self, "_margin_cache_lock", None)
        cache = getattr(self, "_broker_margin_cache", None)
        if lock is None or cache is None:
            return None, None, None
        with lock:
            rec = cache.get(clean)
            if not rec:
                return None, None, None
            ts = float(rec.get("ts") or 0.0)
            if max_age > 0 and (time_module.time() - ts) > max_age:
                return None, None, None
            b_val = self._to_float(rec.get("buy"))
            s_val = self._to_float(rec.get("sell"))
            return (
                b_val if b_val > 0 else None,
                s_val if s_val > 0 else None,
                str(rec.get("source") or "bcs_quotes_ws"),
            )

    def update_futures_limits(self, data: Any) -> Optional[Dict[str, float]]:
        """Сохраняет снимок лимитов срочного рынка FORTS (futuresLimits) из Limits API/WS БКС."""
        if not isinstance(data, dict):
            return None
        fl_list = data.get("futuresLimits")
        if not isinstance(fl_list, list) or not fl_list:
            return None
        total_avail = 0.0
        total_used = 0.0
        total_limit = 0.0
        parsed_any = False
        for entry in fl_list:
            if not isinstance(entry, dict):
                continue
            cbp_limit = self._to_float(entry.get("cbpLimit") or entry.get("cbplimit") or entry.get("limit"))
            cbp_planned = self._to_float(entry.get("cbplPlanned") or entry.get("cbplplanned") or entry.get("planned"))
            used_orders = self._to_float(entry.get("cbplUsedForOrders") or entry.get("cbplusedForOrders"))
            used_pos = self._to_float(entry.get("cbplUsedForPositions") or entry.get("cbplusedForPositions"))
            used = used_orders + used_pos
            if cbp_planned > 0 or cbp_limit > 0 or used > 0:
                parsed_any = True
                if cbp_planned > 0:
                    total_avail += cbp_planned
                elif cbp_limit > 0:
                    total_avail += max(0.0, cbp_limit - used)
                total_used += used
                total_limit += max(cbp_limit, cbp_planned + used)
        if not parsed_any:
            return None
        snapshot = {
            "available": total_avail,
            "used": total_used,
            "total": total_limit if total_limit > 0 else (total_avail + total_used),
        }
        lock = getattr(self, "_margin_cache_lock", None)
        if lock is not None:
            with lock:
                self._futures_limits_cache = snapshot
                self._futures_limits_cache_time = time_module.time()
        return snapshot

    def get_futures_limits(self, force_refresh: bool = False) -> Optional[Dict[str, float]]:
        """Запрашивает GET /trade-api-bff-limit/api/v1/limits (с кэшем 5с) для срочного рынка FORTS."""
        lock = getattr(self, "_margin_cache_lock", None)
        if not force_refresh and lock is not None:
            with lock:
                cached = getattr(self, "_futures_limits_cache", None)
                ts = float(getattr(self, "_futures_limits_cache_time", 0.0) or 0.0)
                if cached is not None and (time_module.time() - ts) < 5.0:
                    return dict(cached)
        if not self.authenticate():
            return None
        try:
            headers = {"Authorization": f"Bearer {self.access_token}", "Accept": "application/json"}
            resp = self.session.get(self.LIMITS_URL, headers=headers, timeout=8)
            if getattr(resp, "status_code", None) == 200:
                data = resp.json()
                snap = self.update_futures_limits(data)
                if snap is not None:
                    return snap
        except Exception as e:
            logger.debug(f"[BCS Adapter] Ошибка запроса limits БКС: {e}")
        return None

    def get_instrument_discounts(self, force_refresh: bool = False) -> Dict[str, Dict[str, float]]:
        """
        Запрашивает клиентские ставки риска (дисконты) БКС:
        GET /trade-api-bff-marginal-indicators/api/v1/instruments-discounts.
        Возвращает словарь {TICKER: {'discount_long': float, 'discount_short': float}} (доли 0..1).
        """
        lock = getattr(self, "_margin_cache_lock", None)
        now = time_module.time()
        if not force_refresh and lock is not None:
            with lock:
                cached = getattr(self, "_discounts_cache", None)
                ts = float(getattr(self, "_discounts_cache_time", 0.0) or 0.0)
                if cached and (now - ts) < 300.0:
                    return dict(cached)
        if not self.authenticate():
            return dict(getattr(self, "_discounts_cache", None) or {})
        try:
            headers = {"Authorization": f"Bearer {self.access_token}", "Accept": "application/json"}
            resp = self.session.get(self.DISCOUNTS_URL, headers=headers, timeout=10)
            status_code = getattr(resp, "status_code", None)
            if status_code == 200:
                raw = resp.json()
                items = raw if isinstance(raw, list) else (
                    raw.get("data") or raw.get("instruments") or raw.get("discounts") or []
                    if isinstance(raw, dict) else []
                )
                parsed: Dict[str, Dict[str, float]] = {}
                if isinstance(items, list):
                    for it in items:
                        if not isinstance(it, dict):
                            continue
                        t = str(it.get("ticker") or it.get("symbol") or "").strip().upper()
                        if not t:
                            continue
                        d_long = self._to_float(it.get("discountLong") if it.get("discountLong") is not None else it.get("discount_long"))
                        d_short = self._to_float(it.get("discountShort") if it.get("discountShort") is not None else it.get("discount_short"))
                        # Защита на случай возврата процентов (например, 20 вместо 0.20)
                        if d_long > 1.0 and d_long <= 100.0:
                            d_long /= 100.0
                        if d_short > 1.0 and d_short <= 100.0:
                            d_short /= 100.0
                        if 0.0 < d_long <= 1.0 or 0.0 < d_short <= 1.0:
                            parsed[t] = {
                                "discount_long": d_long if 0.0 < d_long <= 1.0 else d_short,
                                "discount_short": d_short if 0.0 < d_short <= 1.0 else d_long,
                            }
                if parsed and lock is not None:
                    with lock:
                        self._discounts_cache = parsed
                        self._discounts_cache_time = time_module.time()
                    return dict(parsed)
                if not parsed:
                    diag_map = getattr(self, "_margin_diag_log_ts", None)
                    if diag_map is None:
                        diag_map = {}
                        self._margin_diag_log_ts = diag_map
                    if now - diag_map.get("discounts_empty", 0.0) >= 300.0:
                        diag_map["discounts_empty"] = now
                        raw_keys = sorted(str(k) for k in raw.keys()) if isinstance(raw, dict) else type(raw).__name__
                        logger.warning(
                            f"⚠️ [BCS Adapter] instruments-discounts БКС вернул 0 ставок риска "
                            f"(HTTP 200, structure={raw_keys}, items={len(items) if isinstance(items, list) else 0})"
                        )
            else:
                diag_map = getattr(self, "_margin_diag_log_ts", None)
                if diag_map is None:
                    diag_map = {}
                    self._margin_diag_log_ts = diag_map
                if now - diag_map.get("discounts_http_err", 0.0) >= 300.0:
                    diag_map["discounts_http_err"] = now
                    body_preview = str(getattr(resp, "text", "") or "")[:200]
                    logger.warning(
                        f"⚠️ [BCS Adapter] instruments-discounts БКС вернул HTTP {status_code}: {body_preview}"
                    )
        except Exception as e:
            diag_map = getattr(self, "_margin_diag_log_ts", None)
            if diag_map is None:
                diag_map = {}
                self._margin_diag_log_ts = diag_map
            if now - diag_map.get("discounts_exc", 0.0) >= 300.0:
                diag_map["discounts_exc"] = now
                logger.warning(f"⚠️ [BCS Adapter] Ошибка запроса instruments-discounts БКС: {e}")
        return dict(getattr(self, "_discounts_cache", None) or {})

    def _estimate_margin_from_discounts(
        self,
        ticker: str,
        price_step: float,
        step_price: float,
        ref_price: Optional[float] = None,
        class_code: Optional[str] = None,
    ) -> Tuple[Optional[float], Optional[float]]:
        """
        Рассчитывает клиентское брокерское ГО БКС по ставке риска (instruments-discounts):
        notional = (ref_price / price_step) * step_price; ГО = notional * discount.
        Возвращает (None, None), если БКС не вернул ставку риска для тикера.
        """
        clean = (ticker or "").strip().upper()
        if not clean or price_step <= 0 or step_price <= 0:
            return None, None
        discounts = self.get_instrument_discounts(force_refresh=False)
        rec = discounts.get(clean)
        if not rec:
            now_ts = time_module.time()
            diag_map = getattr(self, "_margin_diag_log_ts", None)
            if diag_map is None:
                diag_map = {}
                self._margin_diag_log_ts = diag_map
            diag_key = f"discounts_missing:{clean}"
            if now_ts - diag_map.get(diag_key, 0.0) >= 300.0:
                diag_map[diag_key] = now_ts
                logger.warning(
                    f"⚠️ [BCS Adapter] instruments-discounts БКС не содержит ставку риска для {clean} "
                    f"(всего инструментов в кэше дисконтов: {len(discounts)})"
                )
            return None, None
        d_long = float(rec.get("discount_long") or 0.0)
        d_short = float(rec.get("discount_short") or 0.0)
        if d_long <= 0 and d_short <= 0:
            return None, None
        eff_price = self._to_float(ref_price)
        if eff_price <= 0:
            eff_price = self._to_float(self.get_cached_stream_price(clean, max_age=3600.0))
        if eff_price <= 0:
            ba = self.get_best_bid_ask(clean, class_code=class_code)
            if ba and ba[0] > 0 and ba[1] > 0:
                eff_price = (ba[0] + ba[1]) / 2.0
        if eff_price <= 0:
            return None, None
        notional = (eff_price / float(price_step)) * float(step_price)
        if notional <= 0:
            return None, None
        im_b = round(notional * d_long, 2) if d_long > 0 else None
        im_s = round(notional * d_short, 2) if d_short > 0 else None
        return im_b, im_s

    @property
    def broker_id(self) -> str:
        return self._broker_id

    @property
    def broker_name(self) -> str:
        return self._broker_name

    def authenticate(self) -> bool:
        if not self.refresh_token or self.refresh_token.startswith(("enc:v1:", "enc:v2:")):
            env_tok = os.environ.get("BCS_TOKEN") or os.environ.get("TOKEN") or os.environ.get("REFRESH_TOKEN") or ""
            if env_tok and not env_tok.startswith(("enc:v1:", "enc:v2:")):
                self.refresh_token = env_tok.strip()
            else:
                return False
        with self._lock:
            now = time_module.time()
            if self.access_token and now < self.token_expiry - 60:
                return True
            try:
                data = {
                    "grant_type": "refresh_token",
                    "refresh_token": self.refresh_token,
                    "client_id": "trade-api-write",
                }
                resp = requests.post(self.AUTH_URL, data=data, timeout=10)
                if resp.status_code == 200:
                    res = resp.json()
                    self.access_token = res.get("access_token")
                    new_refresh = res.get("refresh_token")
                    if new_refresh and isinstance(new_refresh, str):
                        self.refresh_token = new_refresh.strip()
                    expires_in = int(res.get("expires_in", 3600))
                    self.token_expiry = now + expires_in
                    logger.info(f"🔑 [BCS Adapter] Успешная авторизация в БКС Trade API (токен на {expires_in} с)")
                    return True
                else:
                    logger.error(f"❌ [BCS Adapter] Ошибка авторизации (HTTP {resp.status_code}): {resp.text[:200]}")
                    return False
            except Exception as e:
                logger.error(f"❌ [BCS Adapter] Сетевая ошибка авторизации: {e}")
                return False

    def get_valid_token(self) -> Optional[str]:
        """Возвращает актуальный JWT access_token БКС (при необходимости обновляет его)."""
        if self.authenticate():
            return self.access_token
        return None

    def _fetch_portfolio_items(self, force_refresh: bool = False) -> List[Dict[str, Any]]:
        if not force_refresh:
            with self._portfolio_lock:
                now = time_module.time()
                if self._portfolio_cache is not None and (now - self._portfolio_cache_time) < 2.0:
                    return self._portfolio_cache

        if not self.authenticate():
            with self._portfolio_lock:
                return self._portfolio_cache or []

        headers = {"Authorization": f"Bearer {self.access_token}", "Accept": "application/json"}
        for url in (self.PORTFOLIO_URL, self.PORTFOLIO_FALLBACK_URL):
            try:
                resp = self.session.get(url, headers=headers, timeout=10)
                if resp.status_code == 200:
                    data = resp.json()
                    items: List[Dict[str, Any]] = []
                    if isinstance(data, list):
                        items = data
                    elif isinstance(data, dict):
                        if isinstance(data.get("data"), list):
                            items = data["data"]
                        else:
                            for key in ("depoLimit", "moneyLimit", "portfolio", "positions", "limits"):
                                sub = data.get(key)
                                if isinstance(sub, list):
                                    items.extend(sub)
                    if items is not None:
                        with self._portfolio_lock:
                            self._portfolio_cache = items
                            self._portfolio_cache_time = time_module.time()
                        return items
            except Exception as e:
                logger.debug(f"[BCS Adapter] Ошибка опроса {url}: {e}")

        with self._portfolio_lock:
            return self._portfolio_cache or []

    def get_balance(self, force_refresh: bool = False) -> Optional[AccountBalance]:
        items = self._fetch_portfolio_items(force_refresh=force_refresh)
        if not items and not self.access_token:
            return None
        try:
            terms_qty: Dict[str, float] = {}
            terms_locked: Dict[str, float] = {}

            for item in items:
                if not isinstance(item, dict):
                    continue
                itype = str(item.get("type") or "")
                if itype == "moneyLimit":
                    curr = str(item.get("currency") or item.get("currencyCode") or "RUB").upper()
                    if curr in ("RUB", "SUR", "RUR"):
                        qty = self._to_float(item.get("quantity"))
                        locked = self._to_float(item.get("locked"))
                        term = self._normalize_settle_code(item.get("term") or "T0")
                        terms_qty[term] = terms_qty.get(term, 0.0) + qty
                        terms_locked[term] = terms_locked.get(term, 0.0) + locked

            terms_avail = {t: max(0.0, terms_qty[t] - terms_locked.get(t, 0.0)) for t in terms_qty}

            rub_available = 0.0
            rub_locked = 0.0
            if "T365" in terms_avail:
                rub_available = terms_avail["T365"]
                rub_locked = terms_locked.get("T365", 0.0)
            elif "T1" in terms_avail:
                rub_available = terms_avail["T1"]
                rub_locked = terms_locked.get("T1", 0.0)
            elif "T0" in terms_avail:
                rub_available = terms_avail["T0"]
                rub_locked = terms_locked.get("T0", 0.0)
            elif terms_avail:
                first_t = next(iter(terms_avail))
                rub_available = terms_avail[first_t]
                rub_locked = terms_locked.get(first_t, 0.0)

            if "T0" not in terms_avail and rub_available > 0:
                terms_avail["T0"] = rub_available

            # Если стандартный moneyLimit пуст (чисто срочный субсчёт FORTS), используем futuresLimits БКС
            if rub_available <= 0 and not terms_qty:
                fl_snap = None
                lock = getattr(self, "_margin_cache_lock", None)
                if lock is not None:
                    with lock:
                        cached_fl = getattr(self, "_futures_limits_cache", None)
                        ts_fl = float(getattr(self, "_futures_limits_cache_time", 0.0) or 0.0)
                        if cached_fl and (time_module.time() - ts_fl) < 60.0:
                            fl_snap = dict(cached_fl)
                if fl_snap is None:
                    fl_snap = self.get_futures_limits(force_refresh=force_refresh)
                if fl_snap and float(fl_snap.get("available") or 0.0) > 0:
                    rub_available = float(fl_snap["available"])
                    rub_locked = float(fl_snap.get("used") or 0.0)
                    terms_avail["T0"] = rub_available

            return AccountBalance(
                currency="RUB",
                available=rub_available,
                blocked=rub_locked,
                total=rub_available + rub_locked,
                settle_terms=terms_avail,
                broker=self._broker_id
            )
        except Exception as e:
            logger.error(f"[BCS Adapter] Ошибка расчета баланса: {e}")
        return None

    @staticmethod
    def _to_float(value: Any) -> float:
        if value is None or value == "":
            return 0.0
        if isinstance(value, dict):
            return BcsAdapter._to_float(value.get("value"))
        try:
            return float(value)
        except (TypeError, ValueError):
            return 0.0

    @staticmethod
    def _normalize_settle_code(value: Any) -> str:
        if value is None:
            return "T1"
        raw = str(value).strip().upper().replace(" ", "").replace("_", "").replace("-", "").replace("+", "")
        if raw.startswith("TPLUS"):
            raw = "T" + raw[5:]
        if raw in ("Y", "T365"):
            return "T365"
        if raw.startswith("T") and raw[1:].isdigit():
            return raw
        return raw or "T1"

    @classmethod
    def _normalize_position_qty(cls, item: Dict[str, Any]) -> float:
        try:
            qty = cls._to_float(item.get("quantity"))
            direction = str(item.get("direction") or "").strip().upper()
            side = str(item.get("side") or "").strip().upper()
            if qty < 0 or direction == "SHORT" or side in ("SELL", "SHORT", "2"):
                return -abs(qty)
            return qty
        except Exception:
            return 0.0

    def get_position(self, ticker: str, force_refresh: bool = False) -> Tuple[float, float]:
        positions = self.get_positions(force_refresh=force_refresh)
        clean = ticker.strip().upper()
        matched: List[Position] = []
        for p in positions:
            p_clean = p.ticker.strip().upper()
            if (
                p_clean == clean
                or p_clean.startswith(clean + "@")
                or p_clean.startswith(clean + ":")
                or p_clean.split("@")[0] == clean
                or p_clean.split(":")[0] == clean
            ):
                matched.append(p)
        if not matched:
            return 0.0, 0.0
        if len(matched) == 1:
            return matched[0].quantity, matched[0].average_price

        cached_info = self._ticker_info_cache.get(clean)
        target_settle = self._normalize_settle_code(getattr(cached_info, "settle_code", "T1")) if cached_info else "T1"

        # Группируем по расчетному горизонту (term), суммируя субсчета при необходимости
        by_term: Dict[str, List[Position]] = {}
        for p in matched:
            norm_t = self._normalize_settle_code(p.term)
            by_term.setdefault(norm_t, []).append(p)

        def _agg_term(pos_list: List[Position]) -> Tuple[float, float]:
            total_q = sum(x.quantity for x in pos_list)
            cost = sum(abs(x.quantity) * x.average_price for x in pos_list if x.average_price > 0 and x.quantity != 0)
            q_with_p = sum(abs(x.quantity) for x in pos_list if x.average_price > 0 and x.quantity != 0)
            avg_p = (cost / q_with_p) if q_with_p > 0 else 0.0
            if avg_p <= 0:
                for x in pos_list:
                    if x.average_price > 0:
                        avg_p = x.average_price
                        break
                    if x.current_price > 0:
                        avg_p = x.current_price
                        break
            return total_q, avg_p

        # В БКС плановый торговый портфель с учетом всех сделок дня всегда отражается в T365.
        # Приоритет: T365 -> target_settle (T1) -> T2 -> T0
        priority_terms = ["T365"]
        if target_settle and target_settle not in priority_terms:
            priority_terms.append(target_settle)
        for t_cand in ("T1", "T2", "T0"):
            if t_cand not in priority_terms:
                priority_terms.append(t_cand)

        # 1. В БКС плановый торговый портфель с учетом всех сделок дня всегда отражается в T365.
        # Если срез T365 явно присутствует, возвращаем его (даже если q_val == 0.0 после закрытия позиции!),
        # чтобы не подтягивать устаревшие нерассчитанные остатки из T0/T1 до вечернего клиринга.
        if "T365" in by_term:
            q_val, avg_val = _agg_term(by_term["T365"])
            return q_val, (avg_val if abs(q_val) > 0 else 0.0)

        # 2. Если T365 отсутствует в срезе — ищем ненулевую позицию по приоритету остальных горизонтов
        for t_cand in priority_terms:
            if t_cand in by_term:
                q_val, avg_val = _agg_term(by_term[t_cand])
                if abs(q_val) > 0:
                    return q_val, avg_val

        # 3. Fallback: любая ненулевая запись среди всех горизонтов
        for t_cand, p_list in by_term.items():
            q_val, avg_val = _agg_term(p_list)
            if abs(q_val) > 0:
                return q_val, avg_val

        return 0.0, 0.0

    def get_positions(self, force_refresh: bool = False) -> List[Position]:
        items = self._fetch_portfolio_items(force_refresh=force_refresh)
        if not items:
            return []
        try:
            positions: List[Position] = []
            for item in items:
                if not isinstance(item, dict):
                    continue
                itype = str(item.get("type") or "")
                utype = str(item.get("upperType") or "")
                if itype == "moneyLimit":
                    continue
                inst = str(
                    item.get("ticker")
                    or item.get("symbol")
                    or item.get("instrument")
                    or item.get("security")
                    or item.get("id")
                    or ""
                ).strip().upper()
                if not inst and itype not in ("security", "depoLimit") and utype != "security":
                    continue
                if not inst:
                    continue
                qty = self._normalize_position_qty(item)
                avg_p = self._to_float(item.get("balancePrice") or item.get("averagePrice"))
                cur_p = self._to_float(item.get("currentPrice"))
                pnl = self._to_float(item.get("unrealizedPL"))
                raw_term = item.get("term")
                if not raw_term and isinstance(item.get("quantity"), dict):
                    raw_term = item["quantity"].get("type")
                if not raw_term and itype in ("T0", "T1", "T2", "T365"):
                    raw_term = itype
                term = self._normalize_settle_code(raw_term or "T365")
                positions.append(Position(
                    ticker=inst,
                    quantity=qty,
                    average_price=avg_p,
                    current_price=cur_p,
                    unrealized_pnl=pnl,
                    currency="RUB",
                    broker=self._broker_id,
                    term=term
                ))
            return positions
        except Exception as e:
            logger.error(f"[BCS Adapter] Ошибка получения позиций: {e}")
        return []

    @staticmethod
    def _load_moex_futures_spec(ticker: str, force_refresh: bool = False) -> Optional[Dict[str, Any]]:
        try:
            from ..utils import get_futures_spec_moex
        except ImportError:
            try:
                from utils import get_futures_spec_moex
            except ImportError:
                return None
        try:
            return get_futures_spec_moex(ticker, force_refresh=force_refresh)
        except Exception as e:
            logger.debug(f"[BCS Adapter] Ошибка запроса MOEX ISS FORTS {ticker}: {e}")
            return None

    def _fetch_moex_instrument_info(
        self,
        ticker: str,
        class_code: Optional[str] = None,
        force_refresh: bool = False,
    ) -> Optional[Dict[str, Any]]:
        clean = ticker.strip().upper()
        if is_futures_class_code(class_code):
            spec = self._load_moex_futures_spec(clean, force_refresh=force_refresh)
            if spec:
                min_step = float(spec.get("price_step") or 0.0)
                if min_step > 0:
                    return {
                        "min_step": min_step,
                        "lot_size": max(1, int(spec.get("lot_size") or 1)),
                        "scale": int(spec.get("price_scale", 2)),
                        "name": str(spec.get("name") or clean),
                        "class_code": "SPBFUT",
                        "step_price": float(spec.get("step_price") or 0.0),
                        "initial_margin_buy": float(spec.get("initial_margin_buy") or 0.0),
                        "initial_margin_sell": float(spec.get("initial_margin_sell") or 0.0),
                        "expiration_date": spec.get("expiration_date"),
                        "basic_asset": spec.get("basic_asset"),
                    }
            return None

        try:
            url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}.json"
            resp = requests.get(url, timeout=5)
            if resp.status_code == 200:
                data = resp.json()
                sec_data = data.get("securities", {}).get("data", [])
                sec_cols = data.get("securities", {}).get("columns", [])
                if sec_data and sec_cols:
                    row = dict(zip(sec_cols, sec_data[0]))
                    min_step = float(row.get("MINSTEP") or 0.0)
                    lot_size = int(row.get("LOTSIZE") or 1)
                    decimals = int(row.get("DECIMALS") or 2)
                    name = str(row.get("SECNAME") or clean)
                    if min_step > 0:
                        return {
                            "min_step": min_step,
                            "lot_size": max(1, lot_size),
                            "scale": decimals,
                            "name": name,
                            "class_code": "TQBR",
                        }
        except Exception as e:
            logger.debug(f"[BCS Adapter] Ошибка запроса MOEX ISS спецификации {ticker}: {e}")

        if not class_code:
            spec = self._load_moex_futures_spec(clean, force_refresh=force_refresh)
            if spec:
                min_step = float(spec.get("price_step") or 0.0)
                if min_step > 0:
                    return {
                        "min_step": min_step,
                        "lot_size": max(1, int(spec.get("lot_size") or 1)),
                        "scale": int(spec.get("price_scale", 2)),
                        "name": str(spec.get("name") or clean),
                        "class_code": "SPBFUT",
                        "step_price": float(spec.get("step_price") or 0.0),
                        "initial_margin_buy": float(spec.get("initial_margin_buy") or 0.0),
                        "initial_margin_sell": float(spec.get("initial_margin_sell") or 0.0),
                        "expiration_date": spec.get("expiration_date"),
                        "basic_asset": spec.get("basic_asset"),
                    }
        return None

    @staticmethod
    def _extract_secondary_boards(item: Dict[str, Any]) -> List[str]:
        sb = item.get("secondaryBoards")
        if not sb:
            return []
        res = []
        if isinstance(sb, list):
            for entry in sb:
                if isinstance(entry, str):
                    s = entry.strip().upper()
                    if s:
                        res.append(s)
                elif isinstance(entry, dict):
                    val = entry.get("classCode") or entry.get("board") or entry.get("name") or entry.get("code") or entry.get("id") or ""
                    if val:
                        res.append(str(val).strip().upper())
        elif isinstance(sb, str) and sb.strip():
            parts = [p.strip().upper() for p in sb.replace(",", " ").split() if p.strip()]
            res.extend(parts)
        return res

    @staticmethod
    def _has_tqbr_board(item: Dict[str, Any]) -> bool:
        """
        Проверяет наличие торговой площадки TQBR (MOEX) в массиве 'boards' инструмента
        (структура БКС: boards: [{'classCode': 'TQBR', 'exchange': 'MOEX'}, ...]).
        """
        boards = item.get("boards")
        if isinstance(boards, list):
            for b in boards:
                if isinstance(b, dict):
                    cc = str(b.get("classCode") or "").strip().upper()
                    ex = str(b.get("exchange") or "").strip().upper()
                    if cc == "TQBR" and (not ex or "MOEX" in ex):
                        return True
                elif isinstance(b, str) and b.strip().upper() == "TQBR":
                    return True
        return False

    @staticmethod
    def _has_forts_board(item: Dict[str, Any]) -> bool:
        """Проверяет наличие фьючерсной площадки SPBFUT / RFUD / FORTS в инструменте БКС."""
        boards = item.get("boards")
        if isinstance(boards, list):
            for b in boards:
                if isinstance(b, dict):
                    cc = str(b.get("classCode") or "").strip().upper()
                    ex = str(b.get("exchange") or "").strip().upper()
                    if is_futures_class_code(cc) or ex == "FORTS":
                        return True
                elif isinstance(b, str) and is_futures_class_code(b.strip().upper()):
                    return True
        c_code = str(item.get("classCode") or "").strip().upper()
        board = str(item.get("board") or "").strip().upper()
        if is_futures_class_code(c_code) or is_futures_class_code(board):
            return True
        return False

    @classmethod
    def _extract_item_class_code(cls, item: Dict[str, Any], preferred_class_code: Optional[str] = None) -> str:
        if cls._has_forts_board(item):
            return "SPBFUT"
        if cls._has_tqbr_board(item):
            return "TQBR"
        for b_key in ("classCode", "board"):
            raw = str(item.get(b_key) or "").strip().upper()
            if is_futures_class_code(raw):
                return "SPBFUT"
            if raw == "TQBR":
                return "TQBR"
        for sb in cls._extract_secondary_boards(item):
            if is_futures_class_code(sb):
                return "SPBFUT"
            if sb == "TQBR":
                return "TQBR"
        itype = str(item.get("instrumentType") or item.get("type") or "").strip().upper()
        if "FUT" in itype:
            return "SPBFUT"
        if preferred_class_code and is_futures_class_code(preferred_class_code):
            return "SPBFUT"
        return "TQBR"

    @staticmethod
    def _is_small_or_spb(val: str) -> bool:
        v = str(val or "").upper().strip()
        return any(term in v for term in ("SMALL", "SMAL", "SPB", "SPBEX", "СПБ"))

    @classmethod
    def _is_pure_moex(cls, val: str) -> bool:
        v = str(val or "").upper().strip()
        if cls._is_small_or_spb(v):
            return False
        return v in ("MOEX", "TQBR") or "MOEX" in v.split("_") or "MOEX" in v.split()

    def _select_moex_instrument(
        self,
        items: List[Dict[str, Any]],
        preferred_class_code: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        """
        Выбирает спецификацию инструмента из ответа БКС /instruments/by-tickers:
        - При явном запросе фьючерса (SPBFUT/RFUD/FORTS) приоритет отдается срочному рынку.
        - По умолчанию для акций сохраняется приоритет TQBR (MOEX), с поддержкой SPBFUT если TQBR отсутствует.
        """
        if not items:
            return None
        if len(items) == 1:
            return items[0]

        if preferred_class_code and is_futures_class_code(preferred_class_code):
            for idx, it in enumerate(items, 1):
                if isinstance(it, dict) and self._has_forts_board(it):
                    logger.info(
                        f"[BCS Adapter] Из {len(items)} инструментов выбран фьючерс #{idx} (SPBFUT/FORTS)"
                    )
                    return it

        # 1. Главный приоритет: массив boards содержит {'classCode': 'TQBR', 'exchange': 'MOEX'}
        for idx, it in enumerate(items, 1):
            if not isinstance(it, dict):
                continue
            if self._has_tqbr_board(it):
                logger.info(
                    f"[BCS Adapter] Из {len(items)} инструментов выбран Инструмент #{idx} с площадкой TQBR (MOEX): "
                    f"lotSize={it.get('lotSize')}, scale={it.get('scale')}, minimumStep={it.get('minimumStep')}, settleCode={it.get('settleCode')}"
                )
                return it

        # 1b. Фьючерсный инструмент (если TQBR отсутствует)
        for idx, it in enumerate(items, 1):
            if isinstance(it, dict) and self._has_forts_board(it):
                logger.info(
                    f"[BCS Adapter] Из {len(items)} инструментов выбран срочный инструмент #{idx} (SPBFUT/FORTS)"
                )
                return it

        # 2. Поиск по secondaryBoards: строго MOEX / TQBR (без small moex и SPB)
        for it in items:
            if not isinstance(it, dict):
                continue
            boards = self._extract_secondary_boards(it)
            if boards:
                has_moex = any(self._is_pure_moex(b) for b in boards)
                has_small = any(self._is_small_or_spb(b) for b in boards)
                if has_moex and not has_small:
                    logger.info(f"[BCS Adapter] Найден инструмент по secondaryBoards: {boards} (MOEX)")
                    return it

        # 3. Поиск по верхнеуровневому classCode / board == TQBR или MOEX
        for it in items:
            if not isinstance(it, dict):
                continue
            c_code = str(it.get("classCode") or "").upper().strip()
            board = str(it.get("board") or "").upper().strip()
            if (c_code == "TQBR" or self._is_pure_moex(board)) and not self._is_small_or_spb(c_code) and not self._is_small_or_spb(board):
                logger.info(f"[BCS Adapter] Найден инструмент по classCode/board: {c_code or board} (TQBR/MOEX)")
                return it

        # 4. Отфильтровываем любые элементы со SMALL/SMAL или SPB (включая внутри массива boards)
        valid_items = []
        for it in items:
            if not isinstance(it, dict):
                continue
            c_code = str(it.get("classCode") or "").upper().strip()
            board = str(it.get("board") or "").upper().strip()
            s_boards = self._extract_secondary_boards(it)
            b_list = it.get("boards") if isinstance(it.get("boards"), list) else []
            b_codes = [str(b.get("classCode") or b.get("exchange") or "") for b in b_list if isinstance(b, dict)]
            if (
                self._is_small_or_spb(c_code)
                or self._is_small_or_spb(board)
                or any(self._is_small_or_spb(b) for b in s_boards)
                or (b_codes and all(self._is_small_or_spb(bc) for bc in b_codes))
            ):
                continue
            valid_items.append(it)

        if valid_items:
            logger.info("[BCS Adapter] Выбран стандартный инструмент MOEX (отфильтрованы small moex / SPB)")
            return valid_items[0]

        return items[0]

    def get_ticker_info(
        self,
        ticker: str,
        class_code: Optional[str] = None,
        force_refresh: bool = False,
    ) -> Optional[TickerInfo]:
        clean = ticker.strip().upper()
        hint_cc = "SPBFUT" if (class_code and is_futures_class_code(class_code)) else (str(class_code).strip().upper() if class_code else None)
        if not force_refresh and clean in self._ticker_info_cache:
            cached_info = self._ticker_info_cache[clean]
            if not hint_cc or cached_info.class_code == hint_cc or (is_futures_class_code(hint_cc) and cached_info.is_futures):
                return cached_info

        info = None
        if self.authenticate():
            try:
                headers = {
                    "Authorization": f"Bearer {self.access_token}",
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                }
                # BCS information-service endpoint: POST /instruments/by-tickers с телом {"tickers": [...]}
                resp = self.session.post(self.INSTRUMENTS_URL, headers=headers, json={"tickers": [clean]}, timeout=10)
                if resp.status_code == 200:
                    data = resp.json()
                    items = data if isinstance(data, list) else data.get("instruments", [])
                    if items:
                        item = self._select_moex_instrument(items, preferred_class_code=hint_cc) or items[0]
                        item_cc = self._extract_item_class_code(item, preferred_class_code=hint_cc)
                        raw_step = item.get("minimumStep") if item.get("minimumStep") is not None else item.get("priceStep")
                        step = float(raw_step or 0.0)
                        raw_scale = item.get("scale")
                        scale = int(raw_scale) if raw_scale is not None else -1
                        lot = int(item.get("lotSize") or 0)
                        settle_code = self._normalize_settle_code(item.get("settleCode") or ("T0" if is_futures_class_code(item_cc) else "T1"))
                        display_name = str(item.get("displayName") or item.get("shortName") or item.get("name") or clean)
                        # Сохраняем информационный флаг isCanShort, но НЕ используем его как блокировку шортов
                        is_can_short_raw = item.get("isCanShort") if item.get("isCanShort") is not None else item.get("canShort")
                        can_short_flag = bool(is_can_short_raw) if is_can_short_raw is not None else True

                        step_price = 0.0
                        im_buy = self._to_float(item.get("initialMarginOnBuy") or item.get("buyDepo") or item.get("initialMargin"))
                        im_sell = self._to_float(item.get("initialMarginOnSell") or item.get("sellDepo") or item.get("initialMargin"))
                        exp_date = str(item.get("expirationDate") or item.get("maturityDate") or "") or None
                        basic_asset = str(item.get("basicAsset") or item.get("baseAsset") or item.get("underlying") or "") or None

                        if is_futures_class_code(item_cc):
                            # На срочном рынке FORTS (SPBFUT) заявки выставляются в контрактах (1 контракт = 1 лот),
                            # даже если БКС в поле lotSize возвращает LOTVOLUME (например, 10 для IMOEXF).
                            lot = 1
                            moex_fut = self._load_moex_futures_spec(clean, force_refresh=force_refresh)
                            moex_ref_price = 0.0
                            if moex_fut:
                                # Из MOEX ISS добираем только биржевые константы контракта; ГО — строго от брокера БКС
                                if step <= 0 and float(moex_fut.get("price_step") or 0) > 0:
                                    step = float(moex_fut["price_step"])
                                if scale < 0 and moex_fut.get("price_scale") is not None:
                                    scale = int(moex_fut["price_scale"])
                                step_price = float(moex_fut.get("step_price") or 0.0)
                                moex_ref_price = self._to_float(
                                    moex_fut.get("last_price")
                                    or moex_fut.get("settle_price")
                                    or moex_fut.get("current_price")
                                )
                                if not exp_date:
                                    exp_date = moex_fut.get("expiration_date")
                                if not basic_asset:
                                    basic_asset = moex_fut.get("basic_asset")
                                if display_name == clean and moex_fut.get("name"):
                                    display_name = str(moex_fut["name"])

                            # Источник ГО №2 (приоритет после /instruments/by-tickers):
                            # живой поток БКС Quotes WS (dataType=3: buyDepo/sellDepo) или MarginalIndicators WS.
                            if im_buy <= 0 or im_sell <= 0:
                                cached_b, cached_s, cached_src = self.get_cached_broker_margin(clean)
                                if im_buy <= 0 and cached_b and cached_b > 0:
                                    im_buy = cached_b
                                if im_sell <= 0 and cached_s and cached_s > 0:
                                    im_sell = cached_s
                                if (cached_b or cached_s) and (im_buy > 0 or im_sell > 0):
                                    logger.debug(
                                        f"[BCS Adapter] ГО для {clean} получено из {cached_src}: "
                                        f"buy={im_buy:.2f} ₽, sell={im_sell:.2f} ₽"
                                    )

                            # Источник ГО №3: клиентские ставки риска БКС (/api/v1/instruments-discounts).
                            # Никогда не подставляет MOEX ISS INITIALMARGIN — только брокерский дисконт БКС!
                            if (im_buy <= 0 or im_sell <= 0) and step > 0 and step_price > 0:
                                disc_b, disc_s = self._estimate_margin_from_discounts(
                                    clean,
                                    price_step=step,
                                    step_price=step_price,
                                    ref_price=moex_ref_price if moex_ref_price > 0 else None,
                                    class_code=item_cc,
                                )
                                if im_buy <= 0 and disc_b and disc_b > 0:
                                    im_buy = disc_b
                                if im_sell <= 0 and disc_s and disc_s > 0:
                                    im_sell = disc_s
                                if (disc_b or disc_s) and (im_buy > 0 or im_sell > 0):
                                    logger.info(
                                        f"🛡️ [BCS Adapter] ГО для {clean} рассчитано по клиентским ставкам риска БКС "
                                        f"(instruments-discounts): buy={im_buy:,.2f} ₽, sell={im_sell:,.2f} ₽"
                                    )

                            if im_buy <= 0 and im_sell <= 0:
                                now_ts = time_module.time()
                                diag_map = getattr(self, "_margin_diag_log_ts", None)
                                if diag_map is None:
                                    diag_map = {}
                                    self._margin_diag_log_ts = diag_map
                                diag_key = f"by_tickers_no_margin:{clean}"
                                if now_ts - diag_map.get(diag_key, 0.0) >= 300.0:
                                    diag_map[diag_key] = now_ts
                                    item_keys = sorted(str(k) for k in item.keys())
                                    margin_like = {
                                        k: item.get(k)
                                        for k in item_keys
                                        if any(tok in k.lower() for tok in ("margin", "depo", "collat", "risk", "discount", "step", "lot", "go"))
                                    }
                                    logger.warning(
                                        f"⚠️ [BCS Adapter] БКС /instruments/by-tickers не вернул ГО для {clean} ({item_cc}): "
                                        f"keys={item_keys}, margin_fields={margin_like}"
                                    )
                        elif lot <= 0:
                            moex_meta = self._fetch_moex_instrument_info(clean, class_code=item_cc, force_refresh=force_refresh)
                            if moex_meta and int(moex_meta.get("lot_size") or 0) > 0:
                                lot = int(moex_meta["lot_size"])
                            else:
                                lot = KNOWN_LOT_SIZES.get(clean, 1)

                        if step <= 0:
                            step = 0.01
                        if scale < 0:
                            if step < 0.0001:
                                scale = 6
                            elif step < 0.001:
                                scale = 5
                            elif step < 0.01:
                                scale = 4
                            elif step < 0.1:
                                scale = 3
                            else:
                                scale = 2
                        info = TickerInfo(
                            ticker=clean,
                            lot_size=max(1, lot),
                            price_step=step,
                            price_scale=scale,
                            can_short=can_short_flag,
                            class_code=item_cc,
                            settle_code=settle_code,
                            name=display_name,
                            step_price=step_price,
                            initial_margin_buy=im_buy if im_buy > 0 else None,
                            initial_margin_sell=im_sell if im_sell > 0 else None,
                            expiration_date=exp_date,
                            basic_asset=basic_asset,
                        )
            except Exception as e:
                logger.debug(f"[BCS Adapter] Ошибка запроса инструментов БКС: {e}")

        # Fallback к MOEX ISS только если БКС API недоступен или не вернул инструмент
        if not info:
            moex_meta = self._fetch_moex_instrument_info(clean, class_code=hint_cc, force_refresh=force_refresh)
            if moex_meta:
                moex_step = float(moex_meta.get("min_step") or 0.0)
                moex_lot = int(moex_meta.get("lot_size") or 0)
                resolved_cc = str(moex_meta.get("class_code") or hint_cc or "TQBR")
                if moex_lot <= 0:
                    moex_lot = 1 if is_futures_class_code(resolved_cc) else KNOWN_LOT_SIZES.get(clean, 1)
                if moex_step > 0:
                    info = TickerInfo(
                        ticker=clean,
                        lot_size=max(1, moex_lot),
                        price_step=moex_step,
                        price_scale=moex_meta.get("scale", 2),
                        can_short=True,
                        class_code=resolved_cc,
                        settle_code="T0" if is_futures_class_code(resolved_cc) else "T1",
                        name=moex_meta.get("name", clean),
                        step_price=float(moex_meta.get("step_price") or 0.0),
                        initial_margin_buy=None,
                        initial_margin_sell=None,
                        expiration_date=moex_meta.get("expiration_date"),
                        basic_asset=moex_meta.get("basic_asset"),
                    )

        if not info:
            fallback_cc = hint_cc or "TQBR"
            default_lot = 1 if is_futures_class_code(fallback_cc) else KNOWN_LOT_SIZES.get(clean, 1)
            info = TickerInfo(
                ticker=clean,
                lot_size=default_lot,
                price_step=1.0 if is_futures_class_code(fallback_cc) else 0.01,
                price_scale=0 if is_futures_class_code(fallback_cc) else 2,
                class_code=fallback_cc,
                settle_code="T0" if is_futures_class_code(fallback_cc) else "T1",
            )

        self._ticker_class_cache[clean] = info.class_code
        self._ticker_info_cache[clean] = info
        return info

    def get_best_bid_ask(self, ticker: str, class_code: Optional[str] = None) -> Optional[Tuple[float, float]]:
        """Запрашивает свежие лучшие цены стакана (best_bid, best_ask) через REST API БКС."""
        clean = ticker.strip().upper()
        eff_cc = self._resolve_class_code(clean, class_code)
        if self.authenticate():
            try:
                headers = {"Authorization": f"Bearer {self.access_token}"}
                params = {"classCode": eff_cc, "ticker": clean, "depth": 1}
                resp = self.session.get(self.ORDERBOOK_URL, headers=headers, params=params, timeout=5)
                if resp.status_code == 200:
                    data = resp.json()
                    bids = data.get("bids", [])
                    asks = data.get("asks", [])
                    def _get_p(lvl):
                        if isinstance(lvl, dict):
                            return float(lvl.get("price") or lvl.get("p") or 0.0)
                        if isinstance(lvl, (list, tuple)) and len(lvl) > 0:
                            return float(lvl[0])
                        return 0.0
                    b_price = _get_p(bids[0]) if bids else 0.0
                    a_price = _get_p(asks[0]) if asks else 0.0
                    if b_price > 0 and a_price > 0 and a_price >= b_price:
                        return (b_price, a_price)
            except Exception as e:
                logger.debug(f"[БКС REST] get_best_bid_ask({clean}): {e}")
        return None

    def get_ticker_price(self, ticker: str, class_code: Optional[str] = None) -> Optional[float]:
        clean = ticker.strip().upper()
        eff_cc = self._resolve_class_code(clean, class_code)
        # Стакан БКС (Market Data Trade API, 0 сек задержки) через авторизованный токен
        if self.authenticate():
            try:
                headers = {"Authorization": f"Bearer {self.access_token}"}
                params = {"classCode": eff_cc, "ticker": clean, "depth": 1}
                resp = self.session.get(self.ORDERBOOK_URL, headers=headers, params=params, timeout=5)
                if resp.status_code == 200:
                    data = resp.json()
                    bids = data.get("bids", [])
                    asks = data.get("asks", [])
                    if bids or asks:
                        def _get_p(lvl):
                            if isinstance(lvl, dict):
                                return float(lvl.get("price") or lvl.get("p") or 0.0)
                            if isinstance(lvl, (list, tuple)) and len(lvl) > 0:
                                return float(lvl[0])
                            return 0.0
                        b_price = _get_p(bids[0]) if bids else 0.0
                        a_price = _get_p(asks[0]) if asks else 0.0
                        if b_price > 0 and a_price > 0 and a_price >= b_price and ((a_price - b_price) / b_price) <= 0.02:
                            return (b_price + a_price) / 2
            except Exception:
                pass

        # Резервный источник: MOEX ISS FORTS (RFUD) или TQBR
        try:
            if is_futures_class_code(eff_cc):
                url = f"https://iss.moex.com/iss/engines/futures/markets/forts/boards/RFUD/securities/{clean}.json"
            else:
                url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}.json"
            resp = requests.get(url, timeout=5)
            if resp.status_code == 200:
                data = resp.json()
                md = data.get("marketdata", {}).get("data", [])
                cols = data.get("marketdata", {}).get("columns", [])
                if md and cols:
                    row = dict(zip(cols, md[0]))
                    price = row.get("LAST") or row.get("LCURRENTPRICE") or row.get("CURRENTPRICE") or row.get("SETTLEPRICE")
                    if price and float(price) > 0:
                        return float(price)
        except Exception:
            pass

        return None

    @staticmethod
    def _resample_candles(bars: List[Dict[str, Any]], interval_minutes: int) -> List[Dict[str, Any]]:
        """Агрегирует 1-минутные свечи MOEX в заданный интервал (M5, M15, M30) с корректным OHLCV."""
        if not bars or interval_minutes <= 1:
            return bars
        buckets: Dict[str, Dict[str, Any]] = {}
        for b in bars:
            t_str = b.get("time")
            if not t_str:
                continue
            try:
                clean_t = str(t_str).replace("Z", "+00:00")
                dt = datetime.fromisoformat(clean_t)
                bucket_min = (dt.minute // interval_minutes) * interval_minutes
                b_dt = dt.replace(minute=bucket_min, second=0, microsecond=0)
                b_key = b_dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                o = float(b.get("open", 0.0))
                h = float(b.get("high", 0.0))
                l = float(b.get("low", 0.0))
                c = float(b.get("close", 0.0))
                v = int(b.get("volume", 0))
                if b_key not in buckets:
                    buckets[b_key] = {"time": b_key, "open": o, "high": h, "low": l, "close": c, "volume": v}
                else:
                    buckets[b_key]["high"] = max(buckets[b_key]["high"], h)
                    buckets[b_key]["low"] = min(buckets[b_key]["low"], l)
                    buckets[b_key]["close"] = c
                    buckets[b_key]["volume"] += v
            except Exception:
                continue
        res = list(buckets.values())
        res.sort(key=lambda x: str(x.get("time") or ""))
        return res

    # Безопасный предел ширины одного запроса к БКС /candles-chart (жёсткий лимит БКС — 1440 баров;
    # при превышении БКС возвращает HTTP 400 Bad Request без пагинации).
    MAX_CANDLE_BARS_PER_REQUEST = 1200

    def get_candles(
        self,
        ticker: str,
        interval_minutes: int = 5,
        count: int = 100,
        class_code: Optional[str] = None,
    ) -> Optional[List[Dict[str, Any]]]:
        clean = ticker.strip().upper()
        eff_cc = self._resolve_class_code(clean, class_code)
        interval_map = {1: "M1", 5: "M5", 15: "M15", 30: "M30", 60: "H1", 240: "H4", 1440: "D", 10080: "W"}
        tf = interval_map.get(interval_minutes, "M5")
        eff_interval = max(1, int(interval_minutes or 5))
        end_date = datetime.now(timezone.utc)
        if eff_interval >= 10080:
            count = min(max(1, int(count or 400)), 400)
        else:
            count = max(1, int(count or 100))

        # Оценка суммарного охвата дней под плотность таймфрейма (учитывая акции без вечерней сессии, выходные и праздники)
        if eff_interval <= 1:
            needed_calendar_days = max(2, min(14, int(count / 480.0 * 1.7) + 2))
        elif eff_interval <= 5:
            needed_calendar_days = max(3, min(25, int(count * 5 / 480.0 * 1.7) + 3))
        elif eff_interval <= 15:
            needed_calendar_days = max(5, min(45, int(count * 15 / 480.0 * 1.7) + 4))
        elif eff_interval <= 30:
            needed_calendar_days = max(7, min(80, int(count * 30 / 480.0 * 1.7) + 5))
        elif eff_interval <= 60:
            needed_calendar_days = max(12, min(160, int(count * 60 / 480.0 * 1.7) + 7))
        elif eff_interval <= 240:
            needed_calendar_days = max(30, min(540, int(count * 240 / 480.0 * 1.7) + 14))
        elif eff_interval <= 1440:
            needed_calendar_days = max(90, int(count * 1.75) + 30)
        else:
            needed_calendar_days = max(180, min(2950, int(count * 7) + 45))

        # Ширина одного чанка гарантированно <= 1200 баров (< лимита БКС 1440 баров на запрос)
        if eff_interval >= 10080:
            max_chunk_span = timedelta(days=min(3000, max(180, needed_calendar_days)))
        else:
            max_chunk_span = timedelta(minutes=eff_interval * self.MAX_CANDLE_BARS_PER_REQUEST)

        # Для малых доборов (например, 50 свечей) первый чанк сразу ограничиваем нужным охватом
        # (и <= 450 баров на внутридневных ТФ, чтобы не упираться в 500-барный лимит страницы),
        # чтобы укладываться ровно в 1 лёгкий HTTP-запрос.
        target_span = timedelta(days=needed_calendar_days)
        first_chunk_span = min(max_chunk_span, target_span) if target_span > timedelta(0) else max_chunk_span
        if eff_interval < 1440 and count <= 100:
            small_tail_cap = timedelta(minutes=eff_interval * 450)
            first_chunk_span = min(first_chunk_span, small_tail_cap)

        result: List[Dict[str, Any]] = []

        if self.authenticate():
            try:
                headers = {"Authorization": f"Bearer {self.access_token}"}
                by_time: Dict[str, Dict[str, Any]] = {}

                def _ingest(raw_list: List[Dict[str, Any]]) -> int:
                    added = 0
                    for b in raw_list:
                        t = b.get("time")
                        if t and b.get("open") is not None:
                            o_val = float(b.get("open", 0) or 0)
                            h_val = float(b.get("high", 0) or 0)
                            l_val = float(b.get("low", 0) or 0)
                            c_val = float(b.get("close", 0) or 0)
                            v_val = int(b.get("volume", 0) or 0)
                            if min(o_val, h_val, l_val, c_val) > 0 and v_val > 0:
                                key = str(t)
                                if key not in by_time:
                                    added += 1
                                by_time[key] = {
                                    "time": t,
                                    "open": o_val,
                                    "high": h_val,
                                    "low": l_val,
                                    "close": c_val,
                                    "volume": v_val,
                                }
                    return added

                def _fetch_chunk(win_start: datetime, win_end: datetime) -> Tuple[List[Dict[str, Any]], bool]:
                    collected: List[Dict[str, Any]] = []
                    cur_start = win_start
                    http_error = False
                    # Внутри чанка <= 1200 баров: при постраничной выдаче (например, по 500 баров) доходим до win_end
                    for _ in range(4):
                        start_iso = cur_start.strftime("%Y-%m-%dT%H:%M:%SZ")
                        end_iso = win_end.strftime("%Y-%m-%dT%H:%M:%SZ")
                        params = {
                            "classCode": eff_cc,
                            "ticker": clean,
                            "startDate": start_iso,
                            "endDate": end_iso,
                            "timeFrame": tf,
                        }
                        resp = self.session.get(self.CANDLES_URL, headers=headers, params=params, timeout=15)
                        if resp.status_code != 200:
                            http_error = True
                            body_snip = ""
                            try:
                                body_snip = str(getattr(resp, "text", "") or "")[:200]
                            except Exception:
                                pass
                            logger.warning(
                                f"⚠️ [BCS Adapter] HTTP {resp.status_code} при загрузке свечей {clean} "
                                f"({eff_cc}, {tf}, {start_iso}..{end_iso})"
                                + (f": {body_snip}" if body_snip else "")
                            )
                            break
                        bars = resp.json().get("bars", [])
                        if not bars:
                            break
                        collected.extend(bars)
                        if len(bars) < 500:
                            break
                        last_time = bars[-1].get("time")
                        if not last_time:
                            break
                        try:
                            clean_time = str(last_time).replace("Z", "+00:00")
                            dt_last = datetime.fromisoformat(clean_time)
                            if dt_last.tzinfo is None:
                                dt_last = dt_last.replace(tzinfo=timezone.utc)
                            else:
                                dt_last = dt_last.astimezone(timezone.utc)
                            if dt_last >= win_end - timedelta(minutes=eff_interval):
                                break
                            next_start = dt_last + timedelta(minutes=eff_interval)
                            if next_start <= cur_start:
                                break
                            cur_start = next_start
                        except Exception as e:
                            logger.debug(f"[BCS Adapter] Ошибка пагинации свечей БКС: {e}")
                            break
                    return collected, http_error

                # Обратный чанкинг от end_date в прошлое: каждый запрос строго <= 1200 баров.
                # Останавливаемся, как только набрали count валидных свечей или упёрлись в начало истории бумаги.
                cur_end = end_date
                max_chunks = 14 if eff_interval < 10080 else 2
                empty_streak = 0
                for chunk_idx in range(max_chunks):
                    span = first_chunk_span if chunk_idx == 0 else max_chunk_span
                    cur_start = cur_end - span
                    chunk_bars, had_err = _fetch_chunk(cur_start, cur_end)
                    added = _ingest(chunk_bars)

                    if len(by_time) >= count:
                        break
                    if had_err and not chunk_bars:
                        # При HTTP-ошибке (например, 401/429/5xx) не спамим лишними чанками
                        break
                    if added == 0:
                        empty_streak += 1
                        if empty_streak >= 3:
                            break
                    else:
                        empty_streak = 0

                    cur_end = cur_start

                if by_time:
                    result = sorted(by_time.values(), key=lambda x: str(x.get("time") or ""))
            except Exception as e:
                logger.error(f"[BCS Adapter] Ошибка свечей БКС: {e}")

        if result:
            return result[-count:] if len(result) > count else result
        return None

    @staticmethod
    def _is_uuid(value: Optional[str]) -> bool:
        """Проверяет, является ли строка валидным UUID (для определения orderIdType='1' или '2')."""
        if not value:
            return False
        s = str(value).strip()
        if len(s) != 36 or s.count("-") != 4:
            return False
        try:
            uuid.UUID(s)
            return True
        except (ValueError, TypeError, AttributeError):
            return False

    @classmethod
    def _ensure_uuid(cls, value: Optional[str]) -> str:
        """
        Гарантирует возврат строго валидного 36-символьного UUID с дефисами для поля clientOrderId БКС.
        Если передан короткий ключ (например, 16-символьный pre_cid), детерминированно преобразует его в UUIDv5.
        """
        if not value:
            return str(uuid.uuid4())
        s = str(value).strip()
        try:
            return str(uuid.UUID(s))
        except (ValueError, TypeError, AttributeError):
            return str(uuid.uuid5(uuid.NAMESPACE_OID, s))

    @classmethod
    def _extract_order_data_from_response(cls, raw_json: Any) -> Optional[Dict[str, Any]]:
        """
        Извлекает актуальный срез OrderData из ответа OrderResponse БКС:
        В методах /orders/sync, /orders/edit/sync, /orders/cancel/sync и GET /orders
        поле 'data' является массивом объектов OrderData (история отчетов исполнения по заявке).
        """
        if not isinstance(raw_json, dict):
            return None

        orig_cid = raw_json.get("originalClientOrderId") or raw_json.get("clientOrderId")
        data_field = raw_json.get("data")

        if isinstance(data_field, list):
            valid_items = [x for x in data_field if isinstance(x, dict)]
            if not valid_items:
                return None

            # Приоритет выбора актуального состояния из массива отчетов OrderData:
            # терминальные статусы (2=FILLED, 4=CANCELLED, 5=REPLACED, 8=REJECTED) и максимальный executedQuantity
            def _item_rank(it: Dict[str, Any], idx: int) -> Tuple[int, float, int]:
                st_raw = str(it.get("orderStatus") if it.get("orderStatus") is not None else it.get("status", "")).strip()
                if st_raw in ("2", "4", "5", "8"):
                    st_prio = 4
                elif st_raw in ("1", "6", "9"):
                    st_prio = 3
                elif st_raw == "0":
                    st_prio = 2
                elif st_raw == "10":
                    st_prio = 1
                else:
                    st_prio = 0
                exec_q = cls._to_float(it.get("executedQuantity") or it.get("filledQuantity"))
                return (st_prio, exec_q, idx)

            best_idx = max(range(len(valid_items)), key=lambda i: _item_rank(valid_items[i], i))
            merged: Dict[str, Any] = {}
            for it in valid_items:
                for k, v in it.items():
                    if v not in (None, ""):
                        merged[k] = v
            merged.update({k: v for k, v in valid_items[best_idx].items() if v is not None})
            if orig_cid and not merged.get("clientOrderId"):
                merged["clientOrderId"] = str(orig_cid)
            if orig_cid and not merged.get("originalClientOrderId"):
                merged["originalClientOrderId"] = str(orig_cid)
            return merged

        if isinstance(data_field, dict):
            merged = dict(data_field)
            if orig_cid and not merged.get("clientOrderId"):
                merged["clientOrderId"] = str(orig_cid)
            if orig_cid and not merged.get("originalClientOrderId"):
                merged["originalClientOrderId"] = str(orig_cid)
            return merged

        if raw_json.get("orderStatus") is not None or raw_json.get("status") is not None or raw_json.get("orderId") is not None:
            return dict(raw_json)

        return None

    def place_market_order(
        self,
        ticker: str,
        side: OrderSide,
        quantity: int,
        client_order_id: Optional[str] = None
    ) -> OrderResult:
        return self._send_order(ticker, side, OrderType.MARKET, quantity, price=None, client_order_id=client_order_id)

    def place_limit_order(
        self,
        ticker: str,
        side: OrderSide,
        quantity: int,
        price: float,
        client_order_id: Optional[str] = None
    ) -> OrderResult:
        return self._send_order(ticker, side, OrderType.LIMIT, quantity, price=price, client_order_id=client_order_id)

    def _send_order(
        self,
        ticker: str,
        side: OrderSide,
        order_type: OrderType,
        quantity: int,
        price: Optional[float] = None,
        client_order_id: Optional[str] = None
    ) -> OrderResult:
        cid = self._ensure_uuid(client_order_id)
        if not self.authenticate():
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=cid,
                status=OrderStatus.REJECTED,
                error_message="Не удалось авторизоваться в БКС Trade API",
                broker=self._broker_id
            )

        side_code = "1" if side.is_buy() else "2"
        type_code = "1" if order_type == OrderType.MARKET else "2"

        t_info = self.get_ticker_info(ticker)
        eff_cc = self._resolve_class_code(ticker, getattr(t_info, "class_code", None))
        lot_sz = int(getattr(t_info, "lot_size", 1) or 1) if t_info else 1
        adj_quantity = adjust_quantity_to_lot(quantity, lot_sz)

        # Строго по схеме CreateOrderRequest БКС (/http/operations/sync/create-order-sync и /http/operations/create)
        payload: Dict[str, Any] = {
            "clientOrderId": cid,
            "ticker": ticker.strip().upper(),
            "classCode": eff_cc,
            "side": side_code,
            "orderType": type_code,
            "orderQuantity": int(adj_quantity),
            "timeInForce": "1",
        }

        if price is not None:
            step = float(getattr(t_info, "price_step", 0.01) or 0.01) if t_info else 0.01
            scale = int(getattr(t_info, "price_scale", 2) or 2) if t_info else 2
            payload["price"] = adjust_price_to_step_decimal(price, step, scale)

        try:
            headers = {
                "Authorization": f"Bearer {self.access_token}",
                "Content-Type": "application/json",
                "Accept": "application/json",
                "User-Agent": "Botik-Adapter/3.0"
            }
            # Используем синхронный метод POST /api/v1/orders/sync, который сразу возвращает OrderResponse с массивом data
            resp = self.session.post(self.OPERATIONS_SYNC_URL, json=payload, headers=headers, timeout=15)
            if resp.status_code in (404, 502, 503, 504):
                # Fallback на асинхронный POST /api/v1/orders с тем же идемпотентным clientOrderId (UUID)
                resp = self.session.post(self.OPERATIONS_URL, json=payload, headers=headers, timeout=10)

            if resp.status_code == 200:
                res_data = resp.json()
                order_data = self._extract_order_data_from_response(res_data) or {}
                raw_status = order_data.get("orderStatus")
                if raw_status is None:
                    raw_status = order_data.get("status")

                st = OrderStatus.NEW
                if raw_status is not None and str(raw_status).upper() != "OK":
                    st = self.STATUS_MAP.get(raw_status)
                    if st is None:
                        try:
                            st = self.STATUS_MAP.get(int(raw_status), OrderStatus.NEW)
                        except (TypeError, ValueError):
                            st = self.STATUS_MAP.get(str(raw_status).upper(), OrderStatus.NEW)

                oid = str(
                    order_data.get("orderId")
                    or order_data.get("orderNumber")
                    or res_data.get("originalClientOrderId")
                    or res_data.get("clientOrderId")
                    or cid
                )
                actual_cid = str(
                    res_data.get("originalClientOrderId")
                    or order_data.get("clientOrderId")
                    or cid
                )
                executed_qty = self._to_float(order_data.get("executedQuantity") or order_data.get("filledQuantity"))
                avg_price = self._to_float(order_data.get("averagePrice") or order_data.get("price") or price or 0.0)
                order_qty = self._to_float(order_data.get("orderQuantity") or adj_quantity)
                commission = self._to_float(order_data.get("commission"))

                if executed_qty > 0 and st in (OrderStatus.UNKNOWN, OrderStatus.NEW, OrderStatus.PENDING):
                    st = OrderStatus.FILLED if executed_qty >= order_qty else OrderStatus.PARTIALLY_FILLED

                if st in (OrderStatus.REJECTED, OrderStatus.CANCELLED):
                    raw_r = (
                        order_data.get("rejectReason")
                        or order_data.get("rejectMessage")
                        or order_data.get("message")
                        or res_data.get("message")
                    )
                    human_err = self.explain_reject_reason(raw_r, order_data) if raw_r else f"Статус заявки БКС: {st.value}"
                    logger.error(f"❌ [BCS Adapter] Заявка {side.value} {adj_quantity} {ticker} отклонена биржей ({st.value}): {human_err}")
                    return OrderResult(
                        success=False,
                        order_id=oid,
                        client_order_id=actual_cid,
                        status=st,
                        executed_qty=executed_qty,
                        avg_price=avg_price,
                        commission=commission,
                        error_message=human_err,
                        broker=self._broker_id,
                        raw_data=res_data
                    )

                logger.info(
                    f"⚡ [BCS Adapter] Ордер {side.value} {adj_quantity} {ticker} зарегистрирован! "
                    f"[orderId: {oid}, clientOrderId: {actual_cid}, статус: {st.value}, исполнено: {executed_qty:g}]"
                )
                return OrderResult(
                    success=True,
                    order_id=oid,
                    client_order_id=actual_cid,
                    status=st,
                    executed_qty=executed_qty,
                    avg_price=avg_price,
                    commission=commission,
                    broker=self._broker_id,
                    raw_data=res_data
                )
            else:
                err_text = resp.text[:300]
                human_err = err_text
                try:
                    err_json = resp.json()
                    candidates = (
                        err_json.get("rejectReason"),
                        err_json.get("rejectMessage"),
                        err_json.get("message"),
                        err_json.get("error_description"),
                        err_json.get("error"),
                    )
                    raw_r = next((c for c in candidates if c), None)
                    if raw_r:
                        human_err = self.explain_reject_reason(raw_r, err_json)
                except Exception:
                    pass
                logger.error(f"❌ [BCS Adapter] Отклонение ордера (HTTP {resp.status_code}): {human_err}")
                return OrderResult(
                    success=False,
                    order_id="",
                    client_order_id=cid,
                    status=OrderStatus.REJECTED,
                    error_message=f"Ошибка БКС (HTTP {resp.status_code}): {human_err}",
                    broker=self._broker_id
                )
        except Exception as e:
            logger.error(f"❌ [BCS Adapter] Ошибка отправки ордера: {e}")
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=cid,
                status=OrderStatus.REJECTED,
                error_message=str(e),
                broker=self._broker_id
            )

    def update_order(
        self,
        order_id: str,
        quantity: int,
        price: Optional[float] = None,
        order_type: OrderType = OrderType.LIMIT,
        ticker: Optional[str] = None,
        client_order_id: Optional[str] = None,
        new_client_order_id: Optional[str] = None
    ) -> OrderResult:
        """
        Изменяет активную заявку через POST /api/v1/orders/edit/sync (с fallback на /api/v1/orders/edit).
        Поддерживает идентификацию как по UUID (orderIdType='1'), так и по биржевому orderId (orderIdType='2').
        """
        new_cid = self._ensure_uuid(new_client_order_id) if new_client_order_id else str(uuid.uuid4())
        if not self.authenticate() or (not order_id and not client_order_id):
            return OrderResult(
                success=False,
                order_id=str(order_id or ""),
                client_order_id=new_cid,
                status=OrderStatus.REJECTED,
                error_message="Не удалось авторизоваться или не указан ID изменяемой заявки",
                broker=self._broker_id
            )

        target_id = str(client_order_id or order_id).strip()
        if not self._is_uuid(target_id) and order_id:
            target_id = str(order_id).strip()
        id_type = "1" if self._is_uuid(target_id) else "2"
        type_code = "1" if order_type == OrderType.MARKET else "2"

        adj_quantity = int(quantity)
        t_info = self.get_ticker_info(ticker) if ticker else None
        if t_info:
            adj_quantity = adjust_quantity_to_lot(quantity, getattr(t_info, "lot_size", 1) or 1)

        payload: Dict[str, Any] = {
            "orderIdType": id_type,
            "orderId": target_id,
            "clientOrderId": new_cid,
            "orderType": type_code,
            "orderQuantity": int(adj_quantity),
            "timeInForce": "1",
        }

        if price is not None:
            if t_info:
                step = float(getattr(t_info, "price_step", 0.01) or 0.01)
                scale = int(getattr(t_info, "price_scale", 2) or 2)
                payload["price"] = adjust_price_to_step_decimal(price, step, scale)
            else:
                payload["price"] = round(float(price), 4)

        headers = {
            "Authorization": f"Bearer {self.access_token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "Botik-Adapter/3.0"
        }
        try:
            resp = self.session.post(self.EDIT_SYNC_URL, json=payload, headers=headers, timeout=15)
            if resp.status_code in (404, 502, 503, 504):
                resp = self.session.post(self.EDIT_URL, json=payload, headers=headers, timeout=10)
            if resp.status_code == 200:
                res_data = resp.json()
                order_data = self._extract_order_data_from_response(res_data) or {}
                raw_status = order_data.get("orderStatus") or order_data.get("status")
                st = self.STATUS_MAP.get(raw_status, OrderStatus.NEW)
                oid = str(order_data.get("orderId") or res_data.get("clientOrderId") or new_cid)
                return OrderResult(
                    success=st not in (OrderStatus.REJECTED, OrderStatus.CANCELLED),
                    order_id=oid,
                    client_order_id=new_cid,
                    status=st,
                    executed_qty=self._to_float(order_data.get("executedQuantity")),
                    avg_price=self._to_float(order_data.get("averagePrice") or order_data.get("price") or price or 0.0),
                    commission=self._to_float(order_data.get("commission")),
                    broker=self._broker_id,
                    raw_data=res_data
                )
            return OrderResult(
                success=False,
                order_id=target_id,
                client_order_id=new_cid,
                status=OrderStatus.REJECTED,
                error_message=f"HTTP {resp.status_code}: {resp.text[:200]}",
                broker=self._broker_id
            )
        except Exception as e:
            return OrderResult(
                success=False,
                order_id=target_id,
                client_order_id=new_cid,
                status=OrderStatus.REJECTED,
                error_message=str(e),
                broker=self._broker_id
            )

    def cancel_order(self, order_id: str, client_order_id: Optional[str] = None) -> bool:
        """
        Отменяет заявку через официальный метод POST /api/v1/orders/cancel/sync (с fallback на /api/v1/orders/cancel).
        По схеме CancelOrderRequest:
        - orderIdType: "1" (clientOrderId исходной заявки в формате UUID) или "2" (биржевой orderId вида ГГММДД-КодКласса-НомерЗаявки)
        - orderId: идентификатор отменяемой заявки
        - clientOrderId: новый сгенерированный UUID запроса на отмену
        """
        if not self.authenticate() or (not order_id and not client_order_id):
            return False

        headers = {
            "Authorization": f"Bearer {self.access_token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "Botik-Adapter/3.0"
        }

        candidates: List[Tuple[str, str]] = []

        def _add_candidate(raw_val: Optional[str]) -> None:
            if not raw_val:
                return
            s = str(raw_val).strip()
            if not s:
                return
            if self._is_uuid(s):
                pair = (s, "1")
            elif len(s) == 16 and all(c in "0123456789abcdefABCDEF" for c in s):
                # Если передан 16-символьный pre_cid, преобразуем в тот же UUIDv5, который отправлялся при создании
                pair = (self._ensure_uuid(s), "1")
            else:
                pair = (s, "2")
            if pair not in candidates:
                candidates.append(pair)

        _add_candidate(client_order_id)
        _add_candidate(order_id)

        for target_id, id_type in candidates:
            payload = {
                "orderIdType": id_type,
                "orderId": target_id,
                "clientOrderId": str(uuid.uuid4()),
            }
            for url in (self.CANCEL_SYNC_URL, self.CANCEL_URL):
                try:
                    resp = self.session.post(url, json=payload, headers=headers, timeout=10)
                    if resp.status_code == 200:
                        try:
                            res_json = resp.json()
                            order_data = self._extract_order_data_from_response(res_json)
                            if order_data:
                                raw_st = str(order_data.get("orderStatus") or "")
                                # Если заявка уже полностью исполнена (2 = FILLED), отмена не применилась
                                if raw_st == "2":
                                    return False
                        except Exception:
                            pass
                        return True
                    if resp.status_code not in (404, 502, 503, 504):
                        break
                except Exception as e:
                    logger.debug(f"[BCS Adapter] Ошибка отмены заявки {target_id} (type={id_type}) через {url}: {e}")

        return False

    def get_order_status(self, order_id: str, client_order_id: Optional[str] = None) -> Optional[OrderResult]:
        """
        Проверяет актуальный статус заявки:
        1. Выполняет запрос GET /trade-api-bff-operations/api/v1/orders с query-параметрами
           orderId и orderIdType ('1' для UUID, '2' для биржевого orderId вида ГГММДД-КодКласса-Номер).
        2. Корректно разбирает массив data: [OrderData] из OrderResponse.
        3. Если заявка не найдена в операционном кэше, выполняет поиск через
           POST /trade-api-bff-order-details/api/v1/orders/search (массив records, где 1=Снята, 2=Исполнена, 3=Активна).
        """
        if not self.authenticate() or (not order_id and not client_order_id):
            return None

        headers = {
            "Authorization": f"Bearer {self.access_token}",
            "Accept": "application/json",
            "User-Agent": "Botik-Adapter/3.0"
        }

        candidates: List[Tuple[str, str]] = []

        def _add_candidate(raw_val: Optional[str]) -> None:
            if not raw_val:
                return
            s = str(raw_val).strip()
            if not s:
                return
            if self._is_uuid(s):
                pair = (s, "1")
            elif len(s) == 16 and all(c in "0123456789abcdefABCDEF" for c in s):
                pair = (self._ensure_uuid(s), "1")
            else:
                pair = (s, "2")
            if pair not in candidates:
                candidates.append(pair)

        _add_candidate(client_order_id)
        _add_candidate(order_id)

        data: Optional[Dict[str, Any]] = None
        from_search_endpoint = False

        # 1. Прямой запрос GET /api/v1/orders?orderId=...&orderIdType=1|2
        for target_id, id_type in candidates:
            try:
                params = {"orderId": target_id, "orderIdType": id_type}
                resp = self.session.get(self.ORDER_STATUS_URL, headers=headers, params=params, timeout=6)
                if resp.status_code == 200:
                    raw_json = resp.json()
                    extracted = self._extract_order_data_from_response(raw_json)
                    if extracted and isinstance(extracted, dict):
                        data = extracted
                        break
            except Exception as e:
                logger.debug(f"[BCS Adapter] Ошибка GET /orders (orderId={target_id}, type={id_type}): {e}")

        # 2. Резервный поиск через POST /trade-api-bff-order-details/api/v1/orders/search
        if not data or not isinstance(data, dict):
            try:
                records = self.search_orders(size=100)
                target_keys = {t[0] for t in candidates if t[0]}
                if order_id:
                    target_keys.add(str(order_id).strip())
                if client_order_id:
                    target_keys.add(str(client_order_id).strip())
                for rec in records:
                    if not isinstance(rec, dict):
                        continue
                    rec_oid = str(rec.get("orderId") or "").strip()
                    rec_num = str(rec.get("orderNum") or "").strip()
                    rec_cid = str(rec.get("clientOrderId") or "").strip()
                    if (rec_oid and rec_oid in target_keys) or (rec_num and rec_num in target_keys) or (rec_cid and rec_cid in target_keys):
                        data = rec
                        from_search_endpoint = True
                        break
            except Exception as e:
                logger.debug(f"[BCS Adapter] Ошибка резервного поиска заявки в /orders/search: {e}")

        if not data or not isinstance(data, dict):
            return None

        raw_status = data.get("orderStatus")
        if raw_status is None:
            raw_status = data.get("status")

        executed_qty = self._to_float(data.get("executedQuantity") or data.get("filledQuantity"))
        avg_price = self._to_float(data.get("averagePrice") or data.get("price"))
        order_qty = self._to_float(data.get("orderQuantity") or data.get("quantity") or executed_qty)

        # Нормализация статуса с учетом разницы кодировок между /orders и /orders/search
        if from_search_endpoint:
            st = self.SEARCH_STATUS_MAP.get(raw_status)
            if st is None and raw_status is not None:
                try:
                    st = self.SEARCH_STATUS_MAP.get(int(raw_status), OrderStatus.UNKNOWN)
                except (TypeError, ValueError):
                    st = OrderStatus.UNKNOWN
            if st == OrderStatus.NEW and executed_qty > 0:
                st = OrderStatus.FILLED if (order_qty > 0 and executed_qty >= order_qty) else OrderStatus.PARTIALLY_FILLED
        else:
            st = self.STATUS_MAP.get(raw_status)
            if st is None and raw_status is not None:
                try:
                    st = self.STATUS_MAP.get(int(raw_status), OrderStatus.UNKNOWN)
                except (TypeError, ValueError):
                    st = self.STATUS_MAP.get(str(raw_status).upper(), OrderStatus.UNKNOWN)

        if st is None:
            st = OrderStatus.UNKNOWN

        if executed_qty > 0 and st in (OrderStatus.UNKNOWN, OrderStatus.NEW, OrderStatus.PENDING):
            st = OrderStatus.FILLED if (order_qty > 0 and executed_qty >= order_qty) else OrderStatus.PARTIALLY_FILLED

        err_message = None
        if st in (OrderStatus.REJECTED, OrderStatus.CANCELLED):
            candidates_err = (
                data.get("rejectReason"),
                data.get("rejectMessage"),
                data.get("message"),
                data.get("error_description"),
                data.get("error"),
                data.get("text"),
            )
            raw_r = next((c for c in candidates_err if c not in (None, "", 0)), None)
            if raw_r:
                err_message = self.explain_reject_reason(raw_r, data)

        clean_ref = str(order_id or client_order_id or "").strip()
        resolved_oid = str(data.get("orderId") or data.get("orderNum") or data.get("orderNumber") or clean_ref)
        resolved_cid = str(
            client_order_id
            or data.get("originalClientOrderId")
            or data.get("clientOrderId")
            or clean_ref
        )

        return OrderResult(
            success=st not in (OrderStatus.REJECTED, OrderStatus.CANCELLED),
            order_id=resolved_oid,
            client_order_id=resolved_cid,
            status=st,
            executed_qty=executed_qty,
            avg_price=avg_price,
            commission=self._to_float(data.get("commission")),
            error_message=err_message,
            broker=self._broker_id,
            raw_data=data
        )

    def get_trading_schedule(self, ticker: str, class_code: Optional[str] = None) -> Optional[Dict[str, Any]]:
        """Запрашивает официальное расписание торгов БКС для указанного инструмента (кэш 60 сек)"""
        clean = ticker.strip().upper()
        eff_cc = self._resolve_class_code(clean, class_code)
        now_ts = time_module.time()
        if not hasattr(self, "_schedule_cache"):
            self._schedule_cache = {}

        cache_key = f"{clean}:{eff_cc}"
        cached = self._schedule_cache.get(cache_key)
        if cached and (now_ts - cached[0] < 60.0):
            return cached[1]

        if not self.authenticate():
            return cached[1] if cached else None
        try:
            headers = {"Authorization": f"Bearer {self.access_token}"}
            params = {"classCode": eff_cc, "ticker": clean}
            resp = self.session.get(self.SCHEDULE_URL, headers=headers, params=params, timeout=6)
            if resp.status_code == 200:
                data = resp.json()
                self._schedule_cache[cache_key] = (now_ts, data)
                return data
        except Exception as e:
            logger.debug(f"[BCS Adapter] Ошибка получения расписания торгов {clean} ({eff_cc}): {e}")
        return cached[1] if cached else None

    def _normalize_schedule_data(self, sched: Optional[Dict[str, Any]], now_utc: Optional[datetime] = None) -> List[Dict[str, Any]]:
        if not sched or not isinstance(sched, dict):
            return []
        ref_utc = now_utc or datetime.now(timezone.utc)
        raw_sessions = sched.get("dailySchedule", []) or sched.get("sessions", []) or []
        closed_markers = ("CLOSED", "NON_TRADING", "HALT", "STANDBY", "NOT_AVAILABLE", "NIGHT", "НЕ РАБОЧЕЕ ВРЕМЯ")
        clearing_markers = ("CLEARING", "BREAK", "PAUSE")
        norm: List[Dict[str, Any]] = []
        for s in raw_sessions:
            if not isinstance(s, dict):
                continue
            st_raw = s.get("startDate") or s.get("start") or s.get("start_time")
            et_raw = s.get("endDate") or s.get("end") or s.get("end_time")
            st_dt = parse_broker_datetime(st_raw, now_utc=ref_utc, default_tz=timezone.utc)
            et_dt = parse_broker_datetime(et_raw, now_utc=ref_utc, default_tz=timezone.utc)
            if not st_dt or not et_dt:
                continue
            if et_dt < st_dt:
                et_dt = et_dt + timedelta(days=1)
            s_type = str(s.get("tradingSessionType") or s.get("type") or "Сессия").strip()
            s_status = str(s.get("tradingSessionStatus") or s.get("status") or "").strip().upper()
            upper_combo = f"{s_type.upper()} {s_status}"
            is_closed = (s_status in ("CLOSE", "CLOSED")) or any(m in upper_combo for m in closed_markers)
            is_clearing = any(m in upper_combo for m in clearing_markers)
            norm.append({
                "start": st_dt,
                "end": et_dt,
                "status": "CLOSED" if is_closed else "OPEN",
                "type": s_type,
                "raw_status": s_status,
                "raw_start": str(st_raw or ""),
                "raw_end": str(et_raw or ""),
                "is_clearing": is_clearing,
            })
        return norm

    def get_normalized_schedule(self, ticker: str, class_code: Optional[str] = None) -> Optional[Dict[str, Any]]:
        clean = (ticker or "SBER").strip().upper()
        eff_cc = self._resolve_class_code(clean, class_code)
        sched = self.get_trading_schedule(clean, eff_cc)
        if not sched or not isinstance(sched, dict):
            return None
        is_work_day = sched.get("isWorkDay", sched.get("isWorkingDay"))
        if is_work_day is False:
            return {"sessions": [], "isWorkDay": False}
        norm_sessions = self._normalize_schedule_data(sched)
        return {"sessions": norm_sessions, "isWorkDay": is_work_day}

    def get_trading_availability(
        self,
        ticker: Optional[str] = None,
        order_type: str = "market",
        class_code: Optional[str] = None,
    ) -> TradingSessionAvailability:
        """
        Унифицированная проверка доступности торговой сессии БКС (TQBR и FORTS SPBFUT):
        - Строгая конвертация UTC <-> МСК.
        - Ночной/межсессионный перерыв и нерабочие дни (isWorkDay=False) закрыты.
        - Аукционы и клиринг (14:00–14:05, 18:50–19:05) блокируют рыночные/торговые заявки.
        - Вечерняя сессия TQBR разрешает только лимитные, а вечерняя сессия FORTS — все типы заявок.
        """
        clean = (ticker or "SBER").strip().upper()
        eff_cc = self._resolve_class_code(clean, class_code)
        is_futures = is_futures_class_code(eff_cc)
        is_market = (order_type or "market").strip().lower() == "market"
        now_utc = datetime.now(timezone.utc)
        win_key, mkt_win, lim_win, win_label = classify_market_msk_window(now_utc, class_code=eff_cc)

        sched = self.get_trading_schedule(clean, eff_cc)
        norm_sessions = self._normalize_schedule_data(sched, now_utc=now_utc)

        if not lim_win:
            return TradingSessionAvailability(
                available=False,
                reason=f"БКС API: перерыв торгов — {win_label}",
                market_available=False,
                limit_available=False,
                session_key=win_key,
                sessions=norm_sessions,
            )

        if sched and isinstance(sched, dict):
            is_work_day = sched.get("isWorkDay", sched.get("isWorkingDay"))
            if is_work_day is False:
                return TradingSessionAvailability(
                    available=False,
                    reason="БКС API: выходной / неторговый день",
                    market_available=False,
                    limit_available=False,
                    session_key=f"{win_key}:HOLIDAY",
                    sessions=norm_sessions,
                )

            matched_session = None
            for s in norm_sessions:
                if s["start"] <= now_utc <= s["end"]:
                    matched_session = s
                    break

            if matched_session:
                s_type = matched_session["type"]
                s_status = matched_session["raw_status"]
                if matched_session["status"] == "CLOSED":
                    if lim_win:
                        diag_key = (clean, s_type, matched_session.get("raw_start"), matched_session.get("raw_end"))
                        diag_map = getattr(self, "_last_closed_diag_keys", None)
                        if not isinstance(diag_map, dict):
                            diag_map = {}
                            self._last_closed_diag_keys = diag_map
                        inst_key = (clean, eff_cc)
                        if diag_map.get(inst_key) != diag_key:
                            diag_map[inst_key] = diag_key
                            logger.info(
                                f"ℹ️ [BCS Schedule] {clean}: фаза '{s_type}' ({s_status or 'CLOSED'}) "
                                f"[{matched_session['start'].strftime('%H:%M:%S')}..{matched_session['end'].strftime('%H:%M:%S')} UTC | "
                                f"raw: {matched_session.get('raw_start')}..{matched_session.get('raw_end')}]"
                            )
                    return TradingSessionAvailability(
                        available=False,
                        reason=f"БКС API: '{s_type}' ({s_status or 'CLOSED'})",
                        market_available=False,
                        limit_available=False,
                        session_key=f"{win_key}:CLOSED",
                        sessions=norm_sessions,
                    )

                is_auction = any(k in s_type.lower() for k in ("аукцион", "auction"))
                is_clearing = bool(matched_session.get("is_clearing"))
                is_evening = ":EVENING" in win_key
                block_evening_mkt = is_evening and not is_futures

                if is_clearing and is_futures:
                    return TradingSessionAvailability(
                        available=False,
                        reason=f"БКС API: клиринг FORTS '{s_type}' ({s_status or 'CLEARING'}) — подача заявок приостановлена",
                        market_available=False,
                        limit_available=False,
                        session_key=f"{win_key}:CLEARING",
                        sessions=norm_sessions,
                    )

                if is_clearing and ("CLEARING" not in win_key and "CLEARING" not in s_type.upper() and "CLEARING" not in s_status):
                    return TradingSessionAvailability(
                        available=False,
                        reason=f"БКС API: приостановка торгов '{s_type}' ({s_status or 'BREAK'})",
                        market_available=False,
                        limit_available=False,
                        session_key=f"{win_key}:BREAK",
                        sessions=norm_sessions,
                    )

                if s_status in ("OPEN", "AVAILABLE", "ACTIVE", "") or is_clearing:
                    eff_mkt = bool(mkt_win and not is_auction and not is_clearing and not block_evening_mkt)
                    eff_lim = bool(lim_win)
                    avail = eff_mkt if is_market else eff_lim
                    if not eff_mkt:
                        reason = (
                            f"БКС API: '{s_type}' ({win_label}) — рыночные заявки недоступны, разрешены только лимитные"
                            if is_market
                            else f"БКС API: '{s_type}' ({win_label}) — лимитные заявки разрешены"
                        )
                    else:
                        reason = f"БКС API: '{s_type}' (OPEN)"
                    return TradingSessionAvailability(
                        available=avail,
                        reason=reason,
                        market_available=eff_mkt,
                        limit_available=eff_lim,
                        session_key=win_key,
                        sessions=norm_sessions,
                    )

                return TradingSessionAvailability(
                    available=False,
                    reason=f"БКС API: '{s_type}' ({s_status})",
                    market_available=False,
                    limit_available=False,
                    session_key=f"{win_key}:CLOSED",
                    sessions=norm_sessions,
                )

        # Fallback: дневной/вечерний пропуск в dailySchedule или недоступность БКС расписания -> MOEX ISS + МСК окна
        try:
            from ..utils import get_moex_trading_status
        except ImportError:
            try:
                from utils import get_moex_trading_status
            except ImportError:
                get_moex_trading_status = None

        if get_moex_trading_status:
            moex_st, moex_sess = get_moex_trading_status(clean, eff_cc)
            if moex_st == "N":
                return TradingSessionAvailability(
                    available=False,
                    reason="MOEX ISS: торги закрыты (статус N)",
                    market_available=False,
                    limit_available=False,
                    session_key=f"{win_key}:CLOSED",
                    sessions=norm_sessions,
                )
            if moex_st == "A":
                return TradingSessionAvailability(
                    available=(not is_market),
                    reason=(
                        "MOEX ISS: фаза дискретного аукциона (статус A) — рыночные заявки временно недоступны"
                        if is_market
                        else f"MOEX ISS: фаза дискретного аукциона (статус A, лимитные заявки разрешены, сессия {moex_sess or '1'})"
                    ),
                    market_available=False,
                    limit_available=True,
                    session_key=f"{win_key}:AUCTION_A",
                    sessions=norm_sessions,
                )
            if moex_st == "T":
                avail = mkt_win if is_market else lim_win
                return TradingSessionAvailability(
                    available=avail,
                    reason=(
                        f"MOEX ISS: {win_label} — разрешены только лимитные заявки"
                        if not mkt_win
                        else f"MOEX ISS: непрерывные торги активны (статус T, сессия {moex_sess or '1'})"
                    ),
                    market_available=mkt_win,
                    limit_available=lim_win,
                    session_key=win_key,
                    sessions=norm_sessions,
                )

        avail = mkt_win if is_market else lim_win
        return TradingSessionAvailability(
            available=avail,
            reason=(
                f"MOEX: {win_label} — разрешены только лимитные заявки"
                if not mkt_win
                else f"MOEX: {win_label}"
            ),
            market_available=mkt_win,
            limit_available=lim_win,
            session_key=win_key,
            sessions=norm_sessions,
        )

    def is_trading_available(
        self,
        ticker: Optional[str] = None,
        order_type: str = "market",
        class_code: Optional[str] = None,
    ) -> Tuple[bool, str]:
        res = self.get_trading_availability(ticker, order_type=order_type, class_code=class_code)
        return res.available, res.reason

    def search_orders(
        self,
        ticker: Optional[str] = None,
        order_status: Optional[List[int]] = None,
        side: Optional[int] = None,
        start_date_time: Optional[str] = None,
        end_date_time: Optional[str] = None,
        page: int = 0,
        size: int = 100
    ) -> List[Dict[str, Any]]:
        """
        Запрашивает список собственных заявок клиента по спецификации БКС (/http/operations/all-order-list):
        POST https://be.broker.ru/trade-api-bff-order-details/api/v1/orders/search
        Коды orderStatus в фильтре и ответе records: 1 - Снята, 2 - Исполнена, 3 - Активна.
        """
        if not self.authenticate():
            return []
        try:
            headers = {
                "Authorization": f"Bearer {self.access_token}",
                "Content-Type": "application/json",
                "Accept": "application/json",
                "User-Agent": "Botik-Adapter/3.0"
            }
            body: Dict[str, Any] = {}
            if ticker:
                clean = ticker.strip().upper()
                if clean:
                    body["tickers"] = [clean]
                    body["classCodes"] = [self._resolve_class_code(clean)]
            if order_status:
                body["orderStatus"] = [int(s) for s in order_status]
            if side in (1, 2):
                body["side"] = int(side)
            if start_date_time:
                body["startDateTime"] = start_date_time
            if end_date_time:
                body["endDateTime"] = end_date_time

            params = {"page": max(0, int(page)), "size": max(1, min(500, int(size)))}
            resp = self.session.post(self.ORDERS_SEARCH_URL, headers=headers, params=params, json=body, timeout=10)
            if resp.status_code == 200:
                data = resp.json()
                if isinstance(data, dict) and isinstance(data.get("records"), list):
                    return data["records"]
                if isinstance(data, list):
                    return data
        except Exception as e:
            logger.debug(f"[BCS Adapter] Ошибка поиска заявок (/orders/search): {e}")
        return []

    def get_active_orders(self, ticker: Optional[str] = None) -> List[OrderResult]:
        """
        Возвращает список активных неисполненных заявок по тикеру или всему портфелю
        через POST /trade-api-bff-order-details/api/v1/orders/search с фильтром orderStatus=[3] (Активна).
        """
        records = self.search_orders(ticker=ticker, order_status=[3], size=100)
        if not records:
            return []
        clean = (ticker or "").strip().upper()
        results: List[OrderResult] = []
        for item in records:
            if not isinstance(item, dict):
                continue
            t = str(item.get("ticker") or "").strip().upper()
            if clean and t and t != clean:
                continue
            raw_st = item.get("orderStatus") if item.get("orderStatus") is not None else item.get("status")
            st = self.SEARCH_STATUS_MAP.get(raw_st, OrderStatus.NEW)
            if st in (OrderStatus.FILLED, OrderStatus.CANCELLED, OrderStatus.REJECTED):
                continue
            exec_qty = self._to_float(item.get("executedQuantity"))
            ord_qty = self._to_float(item.get("orderQuantity") or exec_qty)
            if exec_qty > 0:
                st = OrderStatus.FILLED if (ord_qty > 0 and exec_qty >= ord_qty) else OrderStatus.PARTIALLY_FILLED
                if st == OrderStatus.FILLED:
                    continue
            oid = str(item.get("orderId") or item.get("orderNum") or "")
            cid = str(item.get("clientOrderId") or oid)
            results.append(OrderResult(
                success=True,
                order_id=oid,
                client_order_id=cid,
                status=st,
                executed_qty=exec_qty,
                avg_price=self._to_float(item.get("price") or item.get("averagePrice")),
                broker=self._broker_id,
                raw_data=item
            ))
        return results

    def get_trades(
        self,
        ticker: Optional[str] = None,
        side: Optional[str] = None,
        trade_nums: Optional[List[int]] = None,
        start_date_time: Optional[str] = None,
        end_date_time: Optional[str] = None,
        page: int = 0,
        size: int = 100
    ) -> List[Dict[str, Any]]:
        """
        Возвращает список собственных сделок клиента по спецификации БКС (/http/trades/get-trades):
        POST https://be.broker.ru/trade-api-bff-trade-details/api/v1/trades/search
        """
        if not self.authenticate():
            return []
        try:
            headers = {
                "Authorization": f"Bearer {self.access_token}",
                "Content-Type": "application/json",
                "Accept": "application/json",
                "User-Agent": "Botik-Adapter/3.0"
            }
            body: Dict[str, Any] = {}
            if ticker:
                clean = ticker.strip().upper()
                if clean:
                    body["tickers"] = [clean]
                    body["classCodes"] = [self._resolve_class_code(clean)]
            if side:
                s_norm = str(side).strip().lower()
                body["side"] = "1" if s_norm in ("1", "buy", "long") else "2"
            if trade_nums:
                body["tradeNums"] = [int(n) for n in trade_nums]
            if start_date_time:
                body["startDateTime"] = start_date_time
            if end_date_time:
                body["endDateTime"] = end_date_time

            params = {"page": max(0, int(page)), "size": max(1, min(500, int(size)))}
            resp = self.session.post(self.TRADES_SEARCH_URL, headers=headers, params=params, json=body, timeout=10)
            if resp.status_code == 200:
                data = resp.json()
                if isinstance(data, dict) and isinstance(data.get("records"), list):
                    return data["records"]
                if isinstance(data, list):
                    return data
        except Exception as e:
            logger.debug(f"[BCS Adapter] Ошибка поиска сделок (/trades/search): {e}")
        return []


