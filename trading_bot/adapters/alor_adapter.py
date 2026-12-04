# -*- coding: utf-8 -*-
"""
Alor Open API v2 Adapter
Реализация адаптера для брокера Алор (Alor Open API v2).
Инкапсулирует работу с OAuth JWT авторизацией, управлением заявками и получением портфеля.
"""

import json
import logging
import threading
import time as time_module
import uuid
from datetime import datetime, timezone, timedelta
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
    OrderSide,
    OrderType,
    OrderStatus,
    OrderResult,
    AccountBalance,
    Position,
    TickerInfo,
    TradingSessionAvailability,
    classify_moex_msk_window,
    adjust_price_to_step_decimal,
    adjust_quantity_to_lot,
)

logger = logging.getLogger("AlorAdapter")


class AlorAdapter(BaseExchangeAdapter):
    OAUTH_URL = "https://oauth.alor.ru/refresh"
    BASE_URL = "https://api.alor.ru"

    def __init__(self, refresh_token: str, portfolio: Optional[str] = None, workdir: str = "."):
        self._broker_id = "alor"
        self._broker_name = "Алор Брокер (Open API v2)"
        self.refresh_token = (refresh_token or "").strip()
        self.portfolio = portfolio
        self.workdir = workdir

        self.jwt_token: Optional[str] = None
        self.jwt_expiry: float = 0.0

        self.session = requests.Session()
        retries = HTTPAdapter(max_retries=3)
        self.session.mount("https://", retries)
        self._ticker_info_cache: Dict[str, TickerInfo] = {}
        self.stream_subscriber: Optional[Any] = None
        self._price_cache_lock = threading.Lock()
        self._cached_stream_prices_by_ticker: Dict[str, Tuple[float, float]] = {}
        self._cached_stream_price: Optional[float] = None
        self._cached_stream_price_time: float = 0.0

        self._portfolio_cache_lock = threading.Lock()
        self._auth_lock = threading.Lock()
        self._balance_cache: Optional[AccountBalance] = None
        self._balance_cache_time: float = 0.0
        self._positions_cache: Optional[List[Position]] = None
        self._positions_cache_time: float = 0.0

    PORTFOLIO_CACHE_TTL = 2.5

    @property
    def broker_id(self) -> str:
        return self._broker_id

    @property
    def broker_name(self) -> str:
        return self._broker_name

    def authenticate(self) -> bool:
        if not self.refresh_token:
            return False
        now = time_module.time()
        if self.jwt_token and now < self.jwt_expiry - 60:
            return True
        with self._auth_lock:
            now = time_module.time()
            if self.jwt_token and now < self.jwt_expiry - 60:
                return True
            try:
                url = f"{self.OAUTH_URL}?token={self.refresh_token}"
                resp = requests.post(url, timeout=10)
                if resp.status_code == 200:
                    data = resp.json()
                    self.jwt_token = data.get("AccessToken")
                    self.jwt_expiry = now + 1800  # 30 min JWT lifetime
                    logger.info(f"🔑 [Алор Adapter] Авторизация успешна (JWT получен)")
                    return True
                else:
                    logger.error(f"[Алор Adapter] Ошибка обновления JWT: {resp.text[:200]}")
            except Exception as e:
                logger.error(f"[Алор Adapter] Сетевая ошибка авторизации: {e}")
            return False

    def get_jwt_token(self) -> Optional[str]:
        """Возвращает актуальный JWT токен, при необходимости обновляя его."""
        if self.authenticate():
            return self.jwt_token
        return None

    def update_cached_stream_price(self, price: float, ticker: Optional[str] = None):
        """Обновляет тиковую цену, полученную из WebSocket стрима (с изоляцией по тикеру)."""
        if not price or price <= 0:
            return
        now = time_module.time()
        val = float(price)
        clean = (ticker or "").strip().upper()
        with self._price_cache_lock:
            self._cached_stream_price_time = now
            if clean:
                self._cached_stream_prices_by_ticker[clean] = (val, now)
                if len(self._cached_stream_prices_by_ticker) > 1:
                    self._cached_stream_price = None
                else:
                    self._cached_stream_price = val
            elif not self._cached_stream_prices_by_ticker:
                self._cached_stream_price = val

    def get_cached_stream_price(self, ticker: Optional[str] = None, max_age: float = 15.0) -> Optional[float]:
        """Возвращает свежую потоковую цену строго для указанного тикера."""
        now = time_module.time()
        clean = (ticker or "").strip().upper()
        with self._price_cache_lock:
            if clean:
                rec = self._cached_stream_prices_by_ticker.get(clean)
                if rec and rec[0] > 0 and (now - rec[1]) <= max_age:
                    return rec[0]
                if self._cached_stream_prices_by_ticker:
                    return None
            if self._cached_stream_price and self._cached_stream_price > 0 and (now - self._cached_stream_price_time) <= max_age:
                return self._cached_stream_price
        return None

    def invalidate_portfolio_cache(self) -> None:
        """Сбрасывает TTL-кэш баланса и позиций."""
        with self._portfolio_cache_lock:
            self._balance_cache_time = 0.0
            self._positions_cache_time = 0.0

    def _headers(self, req_id: Optional[str] = None) -> Dict[str, str]:
        headers = {
            "Authorization": f"Bearer {self.jwt_token}",
            "Content-Type": "application/json"
        }
        if req_id:
            headers["X-REQID"] = str(req_id)
        return headers

    def get_balance(self, force_refresh: bool = False) -> Optional[AccountBalance]:
        if not force_refresh:
            with self._portfolio_cache_lock:
                if (
                    self._balance_cache is not None
                    and (time_module.time() - self._balance_cache_time) < self.PORTFOLIO_CACHE_TTL
                ):
                    return self._balance_cache

        if not self.authenticate() or not self.portfolio:
            return None
        try:
            url = f"{self.BASE_URL}/md/v2/Clients/MOEX/{self.portfolio}/summary"
            resp = self.session.get(url, headers=self._headers(), timeout=10)
            if resp.status_code == 200:
                data = resp.json()
                # В Alor Open API v2 доступные средства для покупок передаются в buyingPower (или buyingPowerAtMorning)
                buying_power = float(
                    data.get("buyingPower")
                    or data.get("buyingPowerAtMorning")
                    or data.get("portfolioEvaluation")
                    or data.get("portfolioLiquidationValue")
                    or 0.0
                )
                raw_free = data.get("freeMoney") or data.get("moneyFree")
                free_money = float(raw_free) if raw_free is not None and float(raw_free) > 0 else buying_power
                bal = AccountBalance(
                    currency="RUB",
                    available=free_money,
                    blocked=max(0.0, buying_power - free_money),
                    total=max(buying_power, free_money),
                    settle_terms={"T1": free_money},
                    broker=self._broker_id
                )
                with self._portfolio_cache_lock:
                    self._balance_cache = bal
                    self._balance_cache_time = time_module.time()
                return bal
            else:
                logger.warning(f"[Алор Adapter] Ответ баланса HTTP {resp.status_code}: {resp.text[:200]}")
        except Exception as e:
            logger.error(f"[Алор Adapter] Ошибка баланса: {e}")
        return None

    def get_position(self, ticker: str, force_refresh: bool = False) -> Tuple[float, float]:
        positions = self.get_positions(force_refresh=force_refresh)
        clean = ticker.strip().upper()
        for p in positions:
            if p.ticker == clean:
                return p.quantity, p.average_price
        return 0.0, 0.0

    def get_positions(self, force_refresh: bool = False) -> List[Position]:
        if not force_refresh:
            with self._portfolio_cache_lock:
                if (
                    self._positions_cache is not None
                    and (time_module.time() - self._positions_cache_time) < self.PORTFOLIO_CACHE_TTL
                ):
                    return list(self._positions_cache)

        if not self.authenticate() or not self.portfolio:
            return []
        try:
            url = f"{self.BASE_URL}/md/v2/Clients/MOEX/{self.portfolio}/positions"
            resp = self.session.get(url, headers=self._headers(), timeout=10)
            if resp.status_code == 200:
                items = resp.json()
                positions = []
                for item in items:
                    sym = str(item.get("symbol") or "").strip().upper()
                    if not sym:
                        continue
                    qty = float(item.get("qty", 0.0))
                    avg_p = float(item.get("avgPrice", 0.0))
                    cur_p = float(item.get("marketPrice", 0.0))
                    pnl = float(item.get("unrealisedPnL", 0.0))
                    positions.append(Position(
                        ticker=sym,
                        quantity=qty,
                        average_price=avg_p,
                        current_price=cur_p,
                        unrealized_pnl=pnl,
                        currency="RUB",
                        broker=self._broker_id
                    ))
                with self._portfolio_cache_lock:
                    self._positions_cache = list(positions)
                    self._positions_cache_time = time_module.time()
                return positions
        except Exception as e:
            logger.error(f"[Алор Adapter] Ошибка получения позиций: {e}")
        return []

    def get_ticker_info(self, ticker: str) -> Optional[TickerInfo]:
        clean = ticker.strip().upper()
        if clean in self._ticker_info_cache:
            return self._ticker_info_cache[clean]

        lot_size = 1
        price_step = 0.01
        price_scale = 2
        class_code = "TQBR"

        if self.authenticate():
            try:
                url = f"{self.BASE_URL}/md/v2/Securities/MOEX/{clean}"
                resp = self.session.get(url, headers=self._headers(), timeout=5)
                if resp.status_code == 200:
                    d = resp.json()
                    lot_size = int(d.get("lotsize") or d.get("lotSize") or 1)
                    price_step = float(d.get("minstep") or d.get("minStep") or 0.01)
                    price_scale = int(d.get("decimals") or 2)
                    class_code = str(d.get("board") or d.get("instrumentGroup") or "TQBR").strip().upper() or "TQBR"
            except Exception:
                pass

        info = TickerInfo(ticker=clean, lot_size=lot_size, price_step=price_step, price_scale=price_scale, class_code=class_code)
        self._ticker_info_cache[clean] = info
        return info

    def get_ticker_price(self, ticker: str) -> Optional[float]:
        clean = ticker.strip().upper()
        # 1. Если подключен WebSocket стрим, используем свежую тиковую цену строго по тикеру
        cached = self.get_cached_stream_price(clean, max_age=15.0)
        if cached and cached > 0:
            return cached

        # 2. Опрашиваем Alor Securities REST API (в реальном времени при наличии JWT)
        if self.authenticate():
            try:
                url = f"{self.BASE_URL}/md/v2/Securities/MOEX/{clean}"
                resp = self.session.get(url, headers=self._headers(), timeout=5)
                if resp.status_code == 200:
                    sec_data = resp.json()
                    p = sec_data.get("lastPrice") or sec_data.get("prevClosePrice")
                    if p and float(p) > 0:
                        return float(p)
            except Exception:
                pass

        # 3. Резервный опрос MOEX ISS
        try:
            url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}.json"
            resp = requests.get(url, timeout=5)
            if resp.status_code == 200:
                data = resp.json()
                md = data.get("marketdata", {}).get("data", [])
                cols = data.get("marketdata", {}).get("columns", [])
                if md and cols:
                    row = dict(zip(cols, md[0]))
                    p = row.get("LAST") or row.get("LCURRENTPRICE")
                    if p and float(p) > 0:
                        return float(p)
        except Exception:
            pass
        return None

    def get_candles(self, ticker: str, interval_minutes: int = 5, count: int = 100) -> Optional[List[Dict[str, Any]]]:
        clean = ticker.strip().upper()

        # 1. Загрузка через официальный Alor History API (/md/v2/history) с точным таймфреймом
        if self.authenticate():
            try:
                tf_map = {1: "60", 5: "300", 15: "900", 30: "1800", 60: "3600", 240: "14400", 1440: "D"}
                tf = tf_map.get(interval_minutes, str(interval_minutes * 60))
                now_ts = int(time_module.time())
                # Рассчитываем временной интервал с запасом на выходные и клиринг
                seconds_span = count * interval_minutes * 60 * 3 + 86400 * 4
                from_ts = now_ts - seconds_span
                url = f"{self.BASE_URL}/md/v2/history"
                params = {
                    "symbol": clean,
                    "exchange": "MOEX",
                    "tf": tf,
                    "from": from_ts,
                    "to": now_ts,
                    "format": "Simple"
                }
                resp = self.session.get(url, params=params, headers=self._headers(), timeout=10)
                if resp.status_code == 200:
                    data = resp.json()
                    history = data.get("history") if isinstance(data, dict) else (data if isinstance(data, list) else [])
                    if history and isinstance(history, list):
                        candles = []
                        for item in history:
                            t = item.get("time")
                            if not t:
                                continue
                            if isinstance(t, (int, float)):
                                dt_str = datetime.fromtimestamp(t, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                            else:
                                dt_str = str(t)
                            c = float(item.get("close") or item.get("c") or 0.0)
                            v_val = int(item.get("volume") or item.get("v") or 0)
                            if c <= 0 or v_val <= 0:
                                continue
                            candles.append({
                                "time": dt_str,
                                "open": float(item.get("open") or item.get("o") or c),
                                "high": float(item.get("high") or item.get("h") or c),
                                "low": float(item.get("low") or item.get("l") or c),
                                "close": c,
                                "volume": v_val
                            })
                        if candles:
                            candles.sort(key=lambda b: str(b.get("time") or ""))
                            logger.info(f"📊 [Алор Adapter] Успешно загружено {len(candles)} свечей из Alor History API (tf={tf})")
                            return candles[-count:] if len(candles) > count else candles
            except Exception as e:
                logger.debug(f"[Алор Adapter] Ошибка загрузки из Alor History API: {e}")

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
        if not self.authenticate():
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=client_order_id or "",
                status=OrderStatus.REJECTED,
                error_message="Не удалось авторизоваться в Алор API",
                broker=self._broker_id
            )

        cid = client_order_id or str(uuid.uuid4())
        clean = ticker.strip().upper()
        side_str = "buy" if side.is_buy() else "sell"
        endpoint = "limit" if order_type == OrderType.LIMIT else "market"
        url = f"{self.BASE_URL}/commandapi/warptrans/TRADE/v2/client/orders/actions/{endpoint}"

        board = "TQBR"
        info = None
        try:
            info = self.get_ticker_info(clean)
            if info and getattr(info, "class_code", None):
                board = info.class_code.strip().upper() or "TQBR"
        except Exception:
            pass

        lot_sz = int(getattr(info, "lot_size", 1) or 1) if info else 1
        step = float(getattr(info, "price_step", 0.01) or 0.01) if info else 0.01
        scale = int(getattr(info, "price_scale", 2) or 2) if info else 2
        adj_quantity = adjust_quantity_to_lot(quantity, lot_sz)
        adj_price = adjust_price_to_step_decimal(price, step, scale) if (order_type == OrderType.LIMIT and price is not None) else price

        payload: Dict[str, Any] = {
            "side": side_str,
            "type": endpoint,
            "quantity": adj_quantity,
            "instrument": {
                "symbol": clean,
                "exchange": "MOEX",
                "instrumentGroup": board
            },
            "user": {"portfolio": self.portfolio},
            "comment": cid
        }
        if order_type == OrderType.LIMIT and adj_price is not None:
            payload["price"] = adj_price

        req_id = str(uuid.uuid4())
        try:
            resp = self.session.post(url, json=payload, headers=self._headers(req_id=req_id), timeout=10)
            if resp.status_code == 200:
                res = resp.json()
                oid = str(res.get("orderNumber") or cid)
                logger.info(f"⚡ [Алор Adapter] Ордер {side.value} {adj_quantity} {clean} ({board}) отправлен! [ID: {oid}]")
                return OrderResult(
                    success=True,
                    order_id=oid,
                    client_order_id=cid,
                    status=OrderStatus.NEW,
                    executed_qty=0.0,
                    avg_price=adj_price or 0.0,
                    broker=self._broker_id,
                    raw_data=res
                )
            else:
                err_text = resp.text[:200]
                logger.error(f"❌ [Алор Adapter] Ошибка ордера (HTTP {resp.status_code}): {err_text}")
                return OrderResult(
                    success=False,
                    order_id="",
                    client_order_id=cid,
                    status=OrderStatus.REJECTED,
                    error_message=f"Ошибка Алор: {err_text}",
                    broker=self._broker_id
                )
        except Exception as e:
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=cid,
                status=OrderStatus.REJECTED,
                error_message=str(e),
                broker=self._broker_id
            )

    def cancel_order(self, order_id: str) -> bool:
        if not self.authenticate() or not self.portfolio:
            return False
        try:
            url = f"{self.BASE_URL}/commandapi/warptrans/TRADE/v2/client/orders/{order_id}?portfolio={self.portfolio}&exchange=MOEX"
            req_id = str(uuid.uuid4())
            resp = self.session.delete(url, headers=self._headers(req_id=req_id), timeout=10)
            return resp.status_code == 200
        except Exception:
            return False

    def get_order_status(self, order_id: str, client_order_id: Optional[str] = None) -> Optional[OrderResult]:
        return None

    def get_active_orders(self, ticker: Optional[str] = None) -> List[OrderResult]:
        if not self.authenticate() or not self.portfolio:
            return []
        try:
            url = f"{self.BASE_URL}/md/v2/clients/{self.portfolio}/orders"
            resp = self.session.get(url, headers=self._headers(), timeout=10)
            if resp.status_code == 200:
                orders = resp.json()
                clean = (ticker or "").strip().upper()
                results = []
                for o in (orders if isinstance(orders, list) else []):
                    t = str(o.get("symbol") or o.get("ticker") or "").strip().upper()
                    if clean and t != clean:
                        continue
                    st = str(o.get("status") or "").lower()
                    if st in ("filled", "canceled", "rejected"):
                        continue
                    oid = str(o.get("id") or o.get("orderId") or "")
                    results.append(OrderResult(
                        success=True,
                        order_id=oid,
                        client_order_id=oid,
                        status=OrderStatus.NEW,
                        broker=self._broker_id,
                        raw_data=o
                    ))
                return results
        except Exception as e:
            logger.debug(f"[Alor Adapter] Ошибка запроса активных заявок: {e}")
        return []

    def get_trading_availability(self, ticker: Optional[str] = None, order_type: str = "market") -> TradingSessionAvailability:
        """Проверяет доступность торговой сессии Алор по общим правилам MOEX (UTC<->МСК + MOEX ISS)."""
        clean = (ticker or "SBER").strip().upper()
        is_market = (order_type or "market").strip().lower() == "market"
        now_utc = datetime.now(timezone.utc)
        win_key, mkt_win, lim_win, win_label = classify_moex_msk_window(now_utc)

        if not lim_win:
            return TradingSessionAvailability(
                available=False,
                reason=f"Алор: ночной перерыв — {win_label}",
                market_available=False,
                limit_available=False,
                session_key=win_key,
            )

        try:
            from ..utils import get_moex_trading_status
        except ImportError:
            try:
                from utils import get_moex_trading_status
            except ImportError:
                get_moex_trading_status = None

        if get_moex_trading_status:
            moex_st, moex_sess = get_moex_trading_status(clean, "TQBR")
            if moex_st == "N":
                return TradingSessionAvailability(
                    available=False,
                    reason="MOEX ISS: торги закрыты (статус N)",
                    market_available=False,
                    limit_available=False,
                    session_key=f"{win_key}:CLOSED",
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
                )
            if moex_st == "T":
                avail = mkt_win if is_market else lim_win
                return TradingSessionAvailability(
                    available=avail,
                    reason=(
                        f"MOEX ISS: {win_label} — разрешены только лимитные заявки"
                        if not mkt_win
                        else f"MOEX ISS: торги активны (статус {moex_st}, сессия {moex_sess or '1'})"
                    ),
                    market_available=mkt_win,
                    limit_available=lim_win,
                    session_key=win_key,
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
        )

    def is_trading_available(self, ticker: Optional[str] = None, order_type: str = "market") -> Tuple[bool, str]:
        res = self.get_trading_availability(ticker, order_type=order_type)
        return res.available, res.reason


