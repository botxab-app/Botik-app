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
    is_futures_class_code,
    classify_market_msk_window,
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
        self._ticker_class_cache: Dict[str, str] = {}
        self.stream_subscriber: Optional[Any] = None
        self._price_cache_lock = threading.Lock()
        self._cached_stream_prices_by_ticker: Dict[str, Tuple[float, float]] = {}
        self._cached_stream_price: Optional[float] = None
        self._cached_stream_price_time: float = 0.0

        self._portfolio_cache_lock = threading.Lock()
        self._auth_lock = threading.Lock()
        self._auth_fail_count: int = 0
        self._auth_backoff_until: float = 0.0
        self._last_auth_error_log_ts: float = 0.0
        self._suppressed_auth_errors: int = 0
        self._balance_cache: Optional[AccountBalance] = None
        self._balance_cache_time: float = 0.0
        self._positions_cache: Optional[List[Position]] = None
        self._positions_cache_time: float = 0.0

    PORTFOLIO_CACHE_TTL = 2.5
    AUTH_BACKOFF_STEPS = (5.0, 15.0, 30.0, 60.0)
    AUTH_ERROR_LOG_INTERVAL = 300.0

    @staticmethod
    def _to_alor_board(class_code: Optional[str]) -> str:
        cc = str(class_code or "TQBR").strip().upper() or "TQBR"
        return "RFUD" if is_futures_class_code(cc) else cc

    def _resolve_class_code(self, ticker: str, class_code: Optional[str] = None) -> str:
        clean = (ticker or "").strip().upper()
        if class_code and str(class_code).strip():
            cc = str(class_code).strip().upper()
            if clean:
                self._ticker_class_cache[clean] = cc
            return cc
        if clean:
            cached_info = self._ticker_info_cache.get(clean)
            if cached_info and getattr(cached_info, "class_code", None):
                return str(cached_info.class_code).strip().upper() or "TQBR"
            cached_cc = self._ticker_class_cache.get(clean)
            if cached_cc:
                return cached_cc
        return "TQBR"

    @staticmethod
    def _load_moex_futures_spec(ticker: str, force_refresh: bool = False) -> Optional[Dict[str, Any]]:
        try:
            from ..utils import get_futures_spec_moex
        except ImportError:
            try:
                from utils import get_futures_spec_moex
            except ImportError:
                try:
                    from trading_bot.utils import get_futures_spec_moex
                except ImportError:
                    return None
        try:
            return get_futures_spec_moex(ticker, force_refresh=force_refresh)
        except Exception:
            return None

    @property
    def broker_id(self) -> str:
        return self._broker_id

    @property
    def broker_name(self) -> str:
        return self._broker_name

    def _reset_auth_backoff(self) -> None:
        if self._auth_fail_count > 0:
            suppressed = self._suppressed_auth_errors
            extra = f" (после {self._auth_fail_count} неудач, подавлено {suppressed} повторных сообщений)" if suppressed > 0 else ""
            logger.info(f"🟢 [Алор Adapter] Связь с API авторизации восстановлена{extra}.")
        self._auth_fail_count = 0
        self._auth_backoff_until = 0.0
        self._last_auth_error_log_ts = 0.0
        self._suppressed_auth_errors = 0

    def _record_auth_failure(self, err_detail: str) -> None:
        now = time_module.time()
        self._auth_fail_count += 1
        step_idx = min(self._auth_fail_count - 1, len(self.AUTH_BACKOFF_STEPS) - 1)
        backoff_sec = self.AUTH_BACKOFF_STEPS[step_idx]
        self._auth_backoff_until = now + backoff_sec

        should_log = (
            self._auth_fail_count == 1
            or (now - self._last_auth_error_log_ts) >= self.AUTH_ERROR_LOG_INTERVAL
        )
        if should_log:
            suppressed = self._suppressed_auth_errors
            self._suppressed_auth_errors = 0
            self._last_auth_error_log_ts = now
            supp_txt = f" (подавлено {suppressed} повторных ошибок)" if suppressed > 0 else ""
            logger.error(f"[Алор Adapter] {err_detail}{supp_txt}. Повтор через {int(backoff_sec)}с...")
        else:
            self._suppressed_auth_errors += 1
            logger.debug(
                f"[Алор Adapter] Повторная ошибка авторизации (#{self._auth_fail_count}, пауза {int(backoff_sec)}с): {err_detail}"
            )

    def get_auth_backoff_remaining(self) -> float:
        rem = float(self._auth_backoff_until) - time_module.time()
        return max(0.0, rem)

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
            if self._auth_fail_count > 0 and now < self._auth_backoff_until:
                return False
            try:
                url = f"{self.OAUTH_URL}?token={self.refresh_token}"
                resp = requests.post(url, timeout=10)
                if resp.status_code == 200:
                    data = resp.json()
                    tok = data.get("AccessToken")
                    if tok:
                        self.jwt_token = tok
                        self.jwt_expiry = now + 1800  # 30 min JWT lifetime
                        self._reset_auth_backoff()
                        logger.info(f"🔑 [Алор Adapter] Авторизация успешна (JWT получен)")
                        return True
                    self._record_auth_failure("Ошибка обновления JWT: пустой AccessToken")
                else:
                    self._record_auth_failure(f"Ошибка обновления JWT (HTTP {resp.status_code}): {resp.text[:200]}")
            except Exception as e:
                self._record_auth_failure(f"Сетевая ошибка авторизации: {e}")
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
            if resp.status_code == 200 and isinstance(resp.json(), dict):
                data = resp.json()
                # В Alor Open API v2 доступные средства для покупок (включая FORTS портфель G-типа):
                # freeMoney / moneyFree / buyingPower, а заблокированное ГО — initialMargin / moneyBlocked
                portfolio_eval = float(
                    data.get("portfolioEvaluation")
                    or data.get("portfolioLiquidationValue")
                    or data.get("moneyAmount")
                    or 0.0
                )
                raw_bp = (
                    data.get("buyingPower")
                    if data.get("buyingPower") is not None
                    else data.get("buyingPowerAtMorning")
                )
                buying_power = float(raw_bp) if raw_bp is not None else portfolio_eval
                raw_free = (
                    data.get("freeMoney")
                    if data.get("freeMoney") is not None
                    else (
                        data.get("moneyFree")
                        if data.get("moneyFree") is not None
                        else (
                            data.get("openPlanPosition")
                            if data.get("openPlanPosition") is not None
                            else raw_bp
                        )
                    )
                )
                raw_blocked = (
                    data.get("initialMargin")
                    if data.get("initialMargin") is not None
                    else data.get("moneyBlocked")
                )
                blocked_val = float(raw_blocked) if raw_blocked is not None and float(raw_blocked) >= 0 else 0.0
                if raw_free is not None:
                    free_money = max(0.0, float(raw_free))
                elif blocked_val > 0 and portfolio_eval >= blocked_val:
                    free_money = max(0.0, portfolio_eval - blocked_val)
                else:
                    free_money = max(0.0, buying_power)

                # Если summary вернул нули для срочного портфеля G-типа, пробуем /fortsrisk
                if free_money <= 0 and buying_power <= 0 and blocked_val <= 0:
                    try:
                        fr_url = f"{self.BASE_URL}/md/v2/Clients/MOEX/{self.portfolio}/fortsrisk"
                        fr_resp = self.session.get(fr_url, headers=self._headers(), timeout=5)
                        if fr_resp.status_code == 200 and isinstance(fr_resp.json(), dict):
                            fr = fr_resp.json()
                            fr_free = fr.get("moneyFree") if fr.get("moneyFree") is not None else fr.get("freeMoney")
                            fr_blocked = fr.get("moneyBlocked") if fr.get("moneyBlocked") is not None else fr.get("initialMargin")
                            fr_total = fr.get("moneyAmount") or fr.get("balanceMoney") or fr.get("portfolioLiquidationValue")
                            if fr_free is not None:
                                free_money = max(0.0, float(fr_free))
                            if fr_blocked is not None:
                                blocked_val = max(0.0, float(fr_blocked))
                            if fr_total is not None:
                                portfolio_eval = max(portfolio_eval, float(fr_total))
                                buying_power = max(buying_power, float(fr_total))
                    except Exception:
                        pass

                if blocked_val <= 0 and max(portfolio_eval, buying_power) > free_money:
                    blocked_val = max(0.0, max(portfolio_eval, buying_power) - free_money)
                total_val = max(portfolio_eval, buying_power, free_money + blocked_val)
                bal = AccountBalance(
                    currency="RUB",
                    available=free_money,
                    blocked=blocked_val,
                    total=total_val,
                    settle_terms={"T0": free_money, "T1": free_money, "T365": free_money},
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
                    board = str(item.get("board") or item.get("instrumentGroup") or "").strip().upper()
                    is_fut = is_futures_class_code(board)
                    if is_fut:
                        self._ticker_class_cache[sym] = "SPBFUT"
                        pos_cc = "SPBFUT"
                    elif board:
                        self._ticker_class_cache.setdefault(sym, board)
                        pos_cc = board
                    else:
                        pos_cc = self._resolve_class_code(sym)
                    qty = float(item.get("qty") or item.get("qtyUnits") or 0.0)
                    avg_p = float(item.get("avgPrice") or 0.0)
                    cur_p = float(item.get("marketPrice") or item.get("currentPrice") or 0.0)
                    pnl = float(item.get("unrealisedPnL") or item.get("dailyUnrealisedPl") or 0.0)
                    positions.append(Position(
                        ticker=sym,
                        quantity=qty,
                        average_price=avg_p,
                        current_price=cur_p,
                        unrealized_pnl=pnl,
                        currency="RUB",
                        broker=self._broker_id,
                        class_code=pos_cc,
                    ))
                with self._portfolio_cache_lock:
                    self._positions_cache = list(positions)
                    self._positions_cache_time = time_module.time()
                return positions
        except Exception as e:
            logger.error(f"[Алор Adapter] Ошибка получения позиций: {e}")
        return []

    def get_ticker_info(
        self,
        ticker: str,
        class_code: Optional[str] = None,
        force_refresh: bool = False,
    ) -> Optional[TickerInfo]:
        clean = ticker.strip().upper()
        hint_cc = self._resolve_class_code(clean, class_code)
        want_futures = is_futures_class_code(hint_cc)

        if not force_refresh:
            cached = self._ticker_info_cache.get(clean)
            if cached is not None and not (want_futures and not cached.is_futures):
                return cached

        lot_size = 1
        price_step = 0.01
        price_scale = 2
        resolved_class = "SPBFUT" if want_futures else (hint_cc or "TQBR")
        step_price: Optional[float] = None
        initial_margin_buy: Optional[float] = None
        initial_margin_sell: Optional[float] = None
        expiration_date: Optional[str] = None
        basic_asset: Optional[str] = None
        name = clean

        if self.authenticate():
            try:
                url = f"{self.BASE_URL}/md/v2/Securities/MOEX/{clean}"
                resp = None
                if want_futures:
                    resp = self.session.get(url, params={"instrumentGroup": "RFUD"}, headers=self._headers(), timeout=5)
                    if resp.status_code != 200:
                        resp = self.session.get(url, headers=self._headers(), timeout=5)
                else:
                    resp = self.session.get(url, headers=self._headers(), timeout=5)
                if resp is not None and resp.status_code == 200:
                    d = resp.json()
                    raw_board = str(d.get("board") or d.get("instrumentGroup") or "").strip().upper()
                    is_fut = is_futures_class_code(raw_board) or want_futures
                    resolved_class = "SPBFUT" if is_fut else (raw_board or "TQBR")
                    lot_size = 1 if is_fut else int(d.get("lotsize") or d.get("lotSize") or 1)
                    price_step = float(d.get("minstep") or d.get("minStep") or 0.01)
                    if d.get("decimals") is not None:
                        price_scale = int(d.get("decimals"))
                    elif is_fut:
                        price_scale = 0
                    name = str(d.get("shortname") or d.get("shortName") or d.get("description") or clean)
                    if is_fut:
                        raw_sp = d.get("pricestep") or d.get("priceStep") or d.get("stepPrice")
                        if raw_sp is not None and float(raw_sp) > 0:
                            step_price = float(raw_sp)
                        raw_mb = d.get("marginbuy") or d.get("marginBuy") or d.get("initialMarginBuy")
                        if raw_mb is not None and float(raw_mb) > 0:
                            initial_margin_buy = float(raw_mb)
                        raw_ms = d.get("marginsell") or d.get("marginSell") or d.get("initialMarginSell")
                        if raw_ms is not None and float(raw_ms) > 0:
                            initial_margin_sell = float(raw_ms)
                        raw_exp = str(d.get("endExpiration") or d.get("cancellation") or "").strip()
                        if raw_exp:
                            expiration_date = raw_exp[:10]
                        raw_asset = str(d.get("underlyingSymbol") or d.get("basicAsset") or "").strip().upper()
                        if raw_asset:
                            basic_asset = raw_asset
            except Exception:
                pass

        if is_futures_class_code(resolved_class):
            spec = self._load_moex_futures_spec(clean, force_refresh=force_refresh)
            if spec:
                # Из MOEX ISS добираем только биржевые константы контракта; ГО (initial_margin) — строго от брокера
                if price_step <= 0 or price_step == 0.01:
                    price_step = float(spec.get("price_step") or price_step)
                if step_price is None or step_price <= 0:
                    step_price = spec.get("step_price")
                if not expiration_date:
                    expiration_date = spec.get("expiration_date")
                if not basic_asset:
                    basic_asset = spec.get("basic_asset")
                if name == clean and spec.get("shortname"):
                    name = str(spec["shortname"])
                if spec.get("price_scale") is not None and price_step >= 1.0:
                    price_scale = int(spec["price_scale"])

        self._ticker_class_cache[clean] = resolved_class
        info = TickerInfo(
            ticker=clean,
            lot_size=lot_size,
            price_step=price_step,
            price_scale=price_scale,
            can_short=True,
            class_code=resolved_class,
            name=name,
            step_price=step_price,
            initial_margin_buy=initial_margin_buy,
            initial_margin_sell=initial_margin_sell,
            expiration_date=expiration_date,
            basic_asset=basic_asset,
        )
        self._ticker_info_cache[clean] = info
        return info

    def get_best_bid_ask(self, ticker: str, class_code: Optional[str] = None) -> Optional[Tuple[float, float]]:
        """Запрашивает свежие лучшие цены стакана (best_bid, best_ask) через Alor REST API."""
        clean = ticker.strip().upper()
        eff_cc = self._resolve_class_code(clean, class_code)
        is_fut = is_futures_class_code(eff_cc)
        if self.authenticate():
            try:
                url = f"{self.BASE_URL}/md/v2/orderbooks/MOEX/{clean}"
                params: Dict[str, Any] = {"depth": 1}
                if is_fut:
                    params["instrumentGroup"] = "RFUD"
                resp = self.session.get(url, params=params, headers=self._headers(), timeout=5)
                if resp.status_code != 200 and is_fut:
                    resp = self.session.get(url, params={"depth": 1}, headers=self._headers(), timeout=5)
                if resp.status_code == 200:
                    data = resp.json()
                    bids = data.get("bids") or []
                    asks = data.get("asks") or []
                    b_price = float((bids[0].get("price") if isinstance(bids[0], dict) else 0.0) or 0.0) if bids else 0.0
                    a_price = float((asks[0].get("price") if isinstance(asks[0], dict) else 0.0) or 0.0) if asks else 0.0
                    if b_price > 0 and a_price > 0 and a_price >= b_price:
                        return (b_price, a_price)
            except Exception as e:
                logger.debug(f"[Алор REST] get_best_bid_ask({clean}): {e}")
        return None

    def get_ticker_price(self, ticker: str, class_code: Optional[str] = None) -> Optional[float]:
        clean = ticker.strip().upper()
        eff_cc = self._resolve_class_code(clean, class_code)
        is_fut = is_futures_class_code(eff_cc)

        # 1. Если подключен WebSocket стрим, используем свежую тиковую цену строго по тикеру
        cached = self.get_cached_stream_price(clean, max_age=15.0)
        if cached and cached > 0:
            return cached

        # 2. Опрашиваем Alor Securities REST API (в реальном времени при наличии JWT)
        if self.authenticate():
            try:
                url = f"{self.BASE_URL}/md/v2/Securities/MOEX/{clean}"
                if is_fut:
                    resp = self.session.get(url, params={"instrumentGroup": "RFUD"}, headers=self._headers(), timeout=5)
                    if resp.status_code != 200:
                        resp = self.session.get(url, headers=self._headers(), timeout=5)
                else:
                    resp = self.session.get(url, headers=self._headers(), timeout=5)
                if resp.status_code == 200:
                    sec_data = resp.json()
                    p = (
                        sec_data.get("lastPrice")
                        or sec_data.get("last_price")
                        or sec_data.get("prevClosePrice")
                        or sec_data.get("settlePrice")
                    )
                    if p and float(p) > 0:
                        return float(p)
            except Exception:
                pass

        # 3. Резервный опрос MOEX ISS (TQBR или FORTS RFUD)
        try:
            if is_fut:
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
                    p = row.get("LAST") or row.get("LCURRENTPRICE") or row.get("CURRENTPRICE") or row.get("SETTLEPRICE")
                    if p and float(p) > 0:
                        return float(p)
                if is_fut:
                    sec = data.get("securities", {}).get("data", [])
                    sec_cols = data.get("securities", {}).get("columns", [])
                    if sec and sec_cols:
                        srow = dict(zip(sec_cols, sec[0]))
                        p = srow.get("PREVSETTLEPRICE") or srow.get("SETTLEPRICE")
                        if p and float(p) > 0:
                            return float(p)
        except Exception:
            pass
        return None

    def get_candles(
        self,
        ticker: str,
        interval_minutes: int = 5,
        count: int = 100,
        class_code: Optional[str] = None,
    ) -> Optional[List[Dict[str, Any]]]:
        clean = ticker.strip().upper()
        eff_cc = self._resolve_class_code(clean, class_code)
        is_fut = is_futures_class_code(eff_cc)

        # 1. Загрузка через официальный Alor History API (/md/v2/history) с точным таймфреймом
        if self.authenticate():
            try:
                tf_map = {1: "60", 5: "300", 15: "900", 30: "1800", 60: "3600", 240: "14400", 1440: "D", 10080: "W"}
                tf = tf_map.get(interval_minutes, str(interval_minutes * 60))
                now_ts = int(time_module.time())
                # Рассчитываем временной интервал с запасом на выходные, праздники и акции без вечерней сессии
                if interval_minutes >= 10080:
                    count = min(max(1, int(count or 400)), 400)
                    seconds_span = max(180, min(2950, count * 7 + 45)) * 86400
                elif interval_minutes >= 1440:
                    seconds_span = max(90, int(count * 1.8) + 30) * 86400
                else:
                    seconds_span = max(3, int(count * interval_minutes / 480.0 * 1.75) + 6) * 86400

                url = f"{self.BASE_URL}/md/v2/history"
                by_time: Dict[str, Dict[str, Any]] = {}
                cur_to = now_ts
                cur_span = seconds_span

                for _ in range(4):
                    if len(by_time) >= count:
                        break
                    cur_from = cur_to - cur_span
                    params: Dict[str, Any] = {
                        "symbol": clean,
                        "exchange": "MOEX",
                        "tf": tf,
                        "from": cur_from,
                        "to": cur_to,
                        "format": "Simple"
                    }
                    if is_fut:
                        params["instrumentGroup"] = "RFUD"
                    resp = self.session.get(url, params=params, headers=self._headers(), timeout=10)
                    if resp.status_code != 200:
                        break
                    data = resp.json()
                    history = data.get("history") if isinstance(data, dict) else (data if isinstance(data, list) else [])
                    if not history or not isinstance(history, list):
                        break

                    earliest_ts: Optional[int] = None
                    added = 0
                    for item in history:
                        t = item.get("time")
                        if not t:
                            continue
                        if isinstance(t, (int, float)):
                            t_sec = int(t / 1000) if t > 1e11 else int(t)
                            dt_str = datetime.fromtimestamp(t_sec, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                        else:
                            dt_str = str(t)
                            try:
                                t_sec = int(datetime.fromisoformat(dt_str.replace("Z", "+00:00")).timestamp())
                            except Exception:
                                t_sec = cur_from
                        if earliest_ts is None or t_sec < earliest_ts:
                            earliest_ts = t_sec
                        c = float(item.get("close") or item.get("c") or 0.0)
                        v_val = int(item.get("volume") or item.get("v") or 0)
                        if c <= 0 or v_val <= 0:
                            continue
                        if dt_str not in by_time:
                            added += 1
                        by_time[dt_str] = {
                            "time": dt_str,
                            "open": float(item.get("open") or item.get("o") or c),
                            "high": float(item.get("high") or item.get("h") or c),
                            "low": float(item.get("low") or item.get("l") or c),
                            "close": c,
                            "volume": v_val
                        }
                    if len(by_time) >= count or added == 0:
                        break
                    prev_hint = data.get("prev") if isinstance(data, dict) else None
                    next_to = int(prev_hint) if isinstance(prev_hint, (int, float)) and prev_hint < cur_to else (
                        earliest_ts - 1 if earliest_ts is not None and earliest_ts <= cur_to else cur_from - 1
                    )
                    if next_to >= cur_to:
                        break
                    cur_to = next_to

                if by_time:
                    candles = sorted(by_time.values(), key=lambda b: str(b.get("time") or ""))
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

        board = self._to_alor_board(self._resolve_class_code(clean))
        info = None
        try:
            info = self.get_ticker_info(clean)
            if info and getattr(info, "class_code", None):
                board = self._to_alor_board(info.class_code.strip().upper() or board)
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

    @staticmethod
    def _parse_alor_order_dict(o: Dict[str, Any], fallback_oid: str = "", fallback_cid: str = "") -> OrderResult:
        oid = str(o.get("id") or o.get("orderId") or o.get("orderNumber") or fallback_oid or "")
        cid = str(o.get("comment") or o.get("clientOrderId") or fallback_cid or oid)
        st_raw = str(o.get("status") or "").strip().lower()
        filled_qty = float(
            o.get("filledQtyBatch")
            if o.get("filledQtyBatch") is not None
            else (
                o.get("filledQtyUnits")
                if o.get("filledQtyUnits") is not None
                else (o.get("filled") or 0.0)
            )
        )
        total_qty = float(
            o.get("qtyBatch")
            if o.get("qtyBatch") is not None
            else (o.get("qtyUnits") if o.get("qtyUnits") is not None else (o.get("qty") or 0.0))
        )
        avg_price = float(o.get("avgPrice") or o.get("price") or 0.0)

        if st_raw in ("filled", "executed"):
            status = OrderStatus.FILLED
            if filled_qty <= 0 and total_qty > 0:
                filled_qty = total_qty
        elif st_raw in ("working", "new", "active"):
            status = OrderStatus.PARTIALLY_FILLED if filled_qty > 0 else OrderStatus.NEW
        elif st_raw in ("partiallyfilled", "partially_filled"):
            status = OrderStatus.PARTIALLY_FILLED
        elif st_raw in ("canceled", "cancelled", "expired"):
            status = OrderStatus.CANCELLED
        elif st_raw in ("rejected", "refused", "error"):
            status = OrderStatus.REJECTED
        else:
            status = OrderStatus.PENDING if st_raw else OrderStatus.UNKNOWN

        return OrderResult(
            success=(status != OrderStatus.REJECTED),
            order_id=oid,
            client_order_id=cid,
            status=status,
            executed_qty=filled_qty,
            avg_price=avg_price,
            broker="alor",
            raw_data=o,
        )

    def get_order_status(self, order_id: str, client_order_id: Optional[str] = None) -> Optional[OrderResult]:
        if not self.authenticate() or not self.portfolio:
            return None
        oid = str(order_id or "").strip()
        cid = str(client_order_id or "").strip()
        try:
            if oid:
                url = f"{self.BASE_URL}/md/v2/Clients/MOEX/{self.portfolio}/orders/{oid}"
                resp = self.session.get(url, headers=self._headers(), timeout=8)
                if resp.status_code == 200 and isinstance(resp.json(), dict):
                    return self._parse_alor_order_dict(resp.json(), fallback_oid=oid, fallback_cid=cid)

            for list_url in (
                f"{self.BASE_URL}/md/v2/Clients/MOEX/{self.portfolio}/orders",
                f"{self.BASE_URL}/md/v2/clients/{self.portfolio}/orders",
            ):
                resp = self.session.get(list_url, headers=self._headers(), timeout=8)
                if resp.status_code == 200 and isinstance(resp.json(), list):
                    for item in resp.json():
                        if not isinstance(item, dict):
                            continue
                        item_oid = str(item.get("id") or item.get("orderId") or item.get("orderNumber") or "").strip()
                        item_cid = str(item.get("comment") or item.get("clientOrderId") or "").strip()
                        if (oid and item_oid == oid) or (cid and (item_cid == cid or item_oid == cid)):
                            return self._parse_alor_order_dict(item, fallback_oid=oid, fallback_cid=cid)
                    break
        except Exception as e:
            logger.debug(f"[Alor Adapter] Ошибка get_order_status({order_id}): {e}")
        return None

    def get_active_orders(self, ticker: Optional[str] = None) -> List[OrderResult]:
        if not self.authenticate() or not self.portfolio:
            return []
        try:
            for url in (
                f"{self.BASE_URL}/md/v2/Clients/MOEX/{self.portfolio}/orders",
                f"{self.BASE_URL}/md/v2/clients/{self.portfolio}/orders",
            ):
                resp = self.session.get(url, headers=self._headers(), timeout=10)
                if resp.status_code == 200 and isinstance(resp.json(), list):
                    orders = resp.json()
                    clean = (ticker or "").strip().upper()
                    results = []
                    for o in orders:
                        if not isinstance(o, dict):
                            continue
                        t = str(o.get("symbol") or o.get("ticker") or "").strip().upper()
                        if clean and t != clean:
                            continue
                        parsed = self._parse_alor_order_dict(o)
                        if not parsed.is_active:
                            continue
                        results.append(parsed)
                    return results
        except Exception as e:
            logger.debug(f"[Alor Adapter] Ошибка запроса активных заявок: {e}")
        return []

    def get_trading_availability(
        self,
        ticker: Optional[str] = None,
        order_type: str = "market",
        class_code: Optional[str] = None,
    ) -> TradingSessionAvailability:
        """Проверяет доступность торговой сессии Алор по общим правилам MOEX (TQBR/FORTS + MOEX ISS)."""
        clean = (ticker or "SBER").strip().upper()
        eff_cc = self._resolve_class_code(clean, class_code)
        is_fut = is_futures_class_code(eff_cc)
        moex_board = "RFUD" if is_fut else "TQBR"
        is_market = (order_type or "market").strip().lower() == "market"
        now_utc = datetime.now(timezone.utc)
        win_key, mkt_win, lim_win, win_label = classify_market_msk_window(now_utc, class_code=eff_cc)

        if not lim_win:
            return TradingSessionAvailability(
                available=False,
                reason=f"Алор: торги закрыты — {win_label}",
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
            moex_st, moex_sess = get_moex_trading_status(clean, moex_board)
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

    def is_trading_available(
        self,
        ticker: Optional[str] = None,
        order_type: str = "market",
        class_code: Optional[str] = None,
    ) -> Tuple[bool, str]:
        res = self.get_trading_availability(ticker, order_type=order_type, class_code=class_code)
        return res.available, res.reason


