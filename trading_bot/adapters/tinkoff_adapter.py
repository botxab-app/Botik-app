# -*- coding: utf-8 -*-
"""
T-Bank (Tinkoff Invest API v2) Adapter
Реализация адаптера для Т-Банка (Т-Инвестиции) через официальный REST API v2.
Инкапсулирует работу с FIGI/UID, перевод форматов Quotation (units/nano),
получение баланса, позиций и исполнение ордеров.
"""

import json
import logging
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
)

logger = logging.getLogger("TinkoffAdapter")


def float_to_quotation(value: float) -> Dict[str, Any]:
    units = int(value)
    nano = int(round((value - units) * 1e9))
    return {"units": str(units), "nano": nano}


def quotation_to_float(q: Optional[Dict[str, Any]]) -> float:
    if not q:
        return 0.0
    units = int(q.get("units", 0))
    nano = int(q.get("nano", 0))
    return units + (nano / 1e9)


class TinkoffAdapter(BaseExchangeAdapter):
    BASE_URL = "https://invest-public-api.tinkoff.ru/rest"

    STATUS_MAP = {
        "EXECUTION_REPORT_STATUS_NEW": OrderStatus.NEW,
        "EXECUTION_REPORT_STATUS_PARTIALLYFILL": OrderStatus.PARTIALLY_FILLED,
        "EXECUTION_REPORT_STATUS_FILL": OrderStatus.FILLED,
        "EXECUTION_REPORT_STATUS_CANCELLED": OrderStatus.CANCELLED,
        "EXECUTION_REPORT_STATUS_REJECTED": OrderStatus.REJECTED,
        "EXECUTION_REPORT_STATUS_UNSPECIFIED": OrderStatus.UNKNOWN,
    }

    def __init__(self, api_token: str, account_id: Optional[str] = None, workdir: str = "."):
        self._broker_id = "tinkoff"
        self._broker_name = "Т-Банк (Т-Инвестиции API v2)"
        self.api_token = (api_token or "").strip()
        self.account_id = account_id
        self.workdir = workdir

        self.session = requests.Session()
        retries = HTTPAdapter(max_retries=3)
        self.session.mount("https://", retries)

        self._figi_cache: Dict[str, str] = {}
        self._ticker_info_cache: Dict[str, TickerInfo] = {}

    @property
    def broker_id(self) -> str:
        return self._broker_id

    @property
    def broker_name(self) -> str:
        return self._broker_name

    def _headers(self) -> Dict[str, str]:
        return {
            "Authorization": f"Bearer {self.api_token}",
            "Content-Type": "application/json",
            "x-app-name": "botik.martingale"
        }

    def authenticate(self) -> bool:
        if not self.api_token:
            return False
        if not self.account_id:
            try:
                url = f"{self.BASE_URL}/tinkoff.public.invest.api.contract.v1.UsersService/GetAccounts"
                resp = self.session.post(url, json={}, headers=self._headers(), timeout=10)
                if resp.status_code == 200:
                    accounts = resp.json().get("accounts", [])
                    if accounts:
                        # Берем первый открытый брокерский или ИИС счет
                        self.account_id = accounts[0].get("id")
                        logger.info(f"🔑 [Т-Банк Adapter] Авторизация успешна. Выбран счёт: {self.account_id} ({accounts[0].get('name', 'Основной')})")
                        return True
            except Exception as e:
                logger.error(f"[Т-Банк Adapter] Ошибка авторизации: {e}")
                return False
        return bool(self.account_id)

    def _resolve_figi(self, ticker: str) -> Optional[str]:
        clean = ticker.strip().upper()
        if clean in self._figi_cache:
            return self._figi_cache[clean]

        try:
            url = f"{self.BASE_URL}/tinkoff.public.invest.api.contract.v1.InstrumentsService/FindInstrument"
            resp = self.session.post(url, json={"query": clean}, headers=self._headers(), timeout=10)
            if resp.status_code == 200:
                instruments = resp.json().get("instruments", [])
                for inst in instruments:
                    if inst.get("ticker") == clean and inst.get("classCode") in ("TQBR", "TQTF", "SPBFUT", ""):
                        figi = inst.get("figi")
                        if figi:
                            self._figi_cache[clean] = figi
                            lot = int(inst.get("lot", 1))
                            min_price_increment = quotation_to_float(inst.get("minPriceIncrement"))
                            self._ticker_info_cache[clean] = TickerInfo(
                                ticker=clean,
                                lot_size=lot,
                                price_step=min_price_increment or 0.01,
                                price_scale=2,
                                can_short=bool(inst.get("shortEnabledFlag", True)),
                                class_code=inst.get("classCode", "TQBR"),
                                name=inst.get("name", clean)
                            )
                            return figi
        except Exception as e:
            logger.error(f"[Т-Банк Adapter] Ошибка разрешения FIGI для {clean}: {e}")
        return None

    def get_balance(self, force_refresh: bool = False) -> Optional[AccountBalance]:
        if not self.authenticate():
            return None
        try:
            url = f"{self.BASE_URL}/tinkoff.public.invest.api.contract.v1.OperationsService/GetPositions"
            resp = self.session.post(url, json={"accountId": self.account_id}, headers=self._headers(), timeout=10)
            if resp.status_code == 200:
                data = resp.json()
                money = data.get("money", [])
                rub_val = 0.0
                blocked_val = 0.0
                for m in money:
                    if m.get("currency") in ("rub", "RUB"):
                        rub_val += quotation_to_float(m)
                
                blocked = data.get("blocked", [])
                for b in blocked:
                    if b.get("currency") in ("rub", "RUB"):
                        blocked_val += quotation_to_float(b)

                return AccountBalance(
                    currency="RUB",
                    available=max(0.0, rub_val - blocked_val),
                    blocked=blocked_val,
                    total=rub_val,
                    settle_terms={"T1": rub_val},
                    broker=self._broker_id
                )
        except Exception as e:
            logger.error(f"[Т-Банк Adapter] Ошибка баланса: {e}")
        return None

    def get_position(self, ticker: str, force_refresh: bool = False) -> Tuple[float, float]:
        positions = self.get_positions(force_refresh=force_refresh)
        clean = ticker.strip().upper()
        for p in positions:
            if p.ticker == clean:
                return p.quantity, p.average_price
        return 0.0, 0.0

    def get_positions(self, force_refresh: bool = False) -> List[Position]:
        if not self.authenticate():
            return []
        try:
            url = f"{self.BASE_URL}/tinkoff.public.invest.api.contract.v1.OperationsService/GetPortfolio"
            resp = self.session.post(url, json={"accountId": self.account_id}, headers=self._headers(), timeout=10)
            if resp.status_code == 200:
                data = resp.json()
                positions = []
                for pos in data.get("positions", []):
                    qty = quotation_to_float(pos.get("quantity"))
                    avg_p = quotation_to_float(pos.get("averagePositionPrice"))
                    cur_p = quotation_to_float(pos.get("currentPrice"))
                    exp_yield = quotation_to_float(pos.get("expectedYield"))
                    ticker_name = pos.get("figi", "")

                    # Пытаемся найти тикер по кэшу
                    for t, f in self._figi_cache.items():
                        if f == ticker_name:
                            ticker_name = t
                            break

                    positions.append(Position(
                        ticker=ticker_name,
                        quantity=qty,
                        average_price=avg_p,
                        current_price=cur_p,
                        unrealized_pnl=exp_yield,
                        currency="RUB",
                        broker=self._broker_id
                    ))
                return positions
        except Exception as e:
            logger.error(f"[Т-Банк Adapter] Ошибка позиций портфеля: {e}")
        return []

    def get_ticker_info(self, ticker: str) -> Optional[TickerInfo]:
        clean = ticker.strip().upper()
        if clean in self._ticker_info_cache:
            return self._ticker_info_cache[clean]
        self._resolve_figi(clean)
        return self._ticker_info_cache.get(clean) or TickerInfo(ticker=clean, lot_size=1, price_step=0.01)

    def get_ticker_price(self, ticker: str) -> Optional[float]:
        clean = ticker.strip().upper()
        figi = self._resolve_figi(clean)
        if figi and self.authenticate():
            try:
                url = f"{self.BASE_URL}/tinkoff.public.invest.api.contract.v1.MarketDataService/GetLastPrices"
                resp = self.session.post(url, json={"figi": [figi]}, headers=self._headers(), timeout=5)
                if resp.status_code == 200:
                    prices = resp.json().get("lastPrices", [])
                    if prices:
                        return quotation_to_float(prices[0].get("price"))
            except Exception:
                pass

        # Fallback to MOEX ISS
        try:
            url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}.json"
            resp = requests.get(url, timeout=5)
            if resp.status_code == 200:
                data = resp.json()
                md = data.get("marketdata", {}).get("data", [])
                cols = data.get("marketdata", {}).get("columns", [])
                if md and cols:
                    row = dict(zip(cols, md[0]))
                    price = row.get("LAST") or row.get("LCURRENTPRICE")
                    if price and float(price) > 0:
                        return float(price)
        except Exception:
            pass
        return None

    def get_candles(self, ticker: str, interval_minutes: int = 5, count: int = 100) -> Optional[List[Dict[str, Any]]]:
        clean = ticker.strip().upper()
        figi = self._resolve_figi(clean)
        if figi and self.authenticate():
            try:
                # CANDLE_INTERVAL_1_MIN = 1, CANDLE_INTERVAL_5_MIN = 2, CANDLE_INTERVAL_15_MIN = 3, CANDLE_INTERVAL_HOUR = 4, CANDLE_INTERVAL_DAY = 5
                interval_map = {1: "CANDLE_INTERVAL_1_MIN", 5: "CANDLE_INTERVAL_5_MIN", 15: "CANDLE_INTERVAL_15_MIN", 60: "CANDLE_INTERVAL_HOUR", 1440: "CANDLE_INTERVAL_DAY"}
                tf = interval_map.get(interval_minutes, "CANDLE_INTERVAL_5_MIN")

                # Лимиты T-Bank Invest API для GetCandles:
                # 1m, 5m, 15m - максимум 1 день на запрос.
                # 1h - максимум 7 дней на запрос.
                # 1d - максимум 365 дней на запрос.
                chunk_days = 1 if interval_minutes <= 15 else (7 if interval_minutes <= 60 else 30)

                url = f"{self.BASE_URL}/tinkoff.public.invest.api.contract.v1.MarketDataService/GetCandles"
                all_candles: List[Dict[str, Any]] = []
                seen_times = set()

                current_to = datetime.now(timezone.utc)
                max_iterations = 35  # До 35 дней назад для набора необходимого числа свечей

                for _ in range(max_iterations):
                    if len(all_candles) >= count:
                        break
                    current_from = current_to - timedelta(days=chunk_days)
                    payload = {
                        "figi": figi,
                        "from": current_from.isoformat(),
                        "to": current_to.isoformat(),
                        "interval": tf
                    }
                    try:
                        resp = self.session.post(url, json=payload, headers=self._headers(), timeout=10)
                        if resp.status_code == 200:
                            chunk = resp.json().get("candles", [])
                            for c in chunk:
                                t = c.get("time")
                                if t and t not in seen_times:
                                    seen_times.add(t)
                                    all_candles.append({
                                        "time": t,
                                        "open": quotation_to_float(c.get("open")),
                                        "high": quotation_to_float(c.get("high")),
                                        "low": quotation_to_float(c.get("low")),
                                        "close": quotation_to_float(c.get("close")),
                                        "volume": int(c.get("volume", 0))
                                    })
                    except Exception as chunk_err:
                        logger.debug(f"[Т-Банк Adapter] Ошибка чанка свечей: {chunk_err}")
                    current_to = current_from

                if all_candles:
                    all_candles.sort(key=lambda b: str(b.get("time") or ""))
                    return all_candles[-count:] if len(all_candles) > count else all_candles
            except Exception as e:
                logger.error(f"[Т-Банк Adapter] Ошибка запроса свечей: {e}")

        # Fallback to MOEX ISS with iss.reverse=true to always get the most recent candles
        try:
            if interval_minutes == 5:
                # На MOEX нет 5-минутных свечей, берем 1-минутные и корректно агрегируем в M5
                url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}/candles.json"
                params = {"interval": 1, "iss.reverse": "true"}
                resp = requests.get(url, params=params, timeout=10)
                if resp.status_code == 200:
                    data = resp.json()
                    cd = data.get("candles", {}).get("data", [])
                    cols = data.get("candles", {}).get("columns", [])
                    if cd and cols:
                        raw_1m = [{
                            "time": dict(zip(cols, row)).get("begin"),
                            "open": float(dict(zip(cols, row)).get("open", 0)),
                            "high": float(dict(zip(cols, row)).get("high", 0)),
                            "low": float(dict(zip(cols, row)).get("low", 0)),
                            "close": float(dict(zip(cols, row)).get("close", 0)),
                            "volume": int(dict(zip(cols, row)).get("volume", 0))
                        } for row in cd]
                        raw_1m.sort(key=lambda b: str(b.get("time") or ""))
                        m5_bars = []
                        current_bucket = None
                        b_open, b_high, b_low, b_close, b_vol = 0.0, 0.0, 0.0, 0.0, 0
                        for bar in raw_1m:
                            t_str = bar["time"]
                            try:
                                dt = datetime.strptime(t_str, "%Y-%m-%d %H:%M:%S")
                                bucket_dt = dt.replace(minute=(dt.minute // 5) * 5, second=0)
                                bucket_str = bucket_dt.strftime("%Y-%m-%d %H:%M:%S")
                            except Exception:
                                bucket_str = t_str
                            if bucket_str != current_bucket:
                                if current_bucket is not None:
                                    m5_bars.append({
                                        "time": current_bucket,
                                        "open": b_open, "high": b_high, "low": b_low, "close": b_close, "volume": b_vol
                                    })
                                current_bucket = bucket_str
                                b_open = bar["open"]
                                b_high = bar["high"]
                                b_low = bar["low"]
                                b_close = bar["close"]
                                b_vol = bar["volume"]
                            else:
                                b_high = max(b_high, bar["high"])
                                b_low = min(b_low, bar["low"])
                                b_close = bar["close"]
                                b_vol += bar["volume"]
                        if current_bucket is not None:
                            m5_bars.append({
                                "time": current_bucket,
                                "open": b_open, "high": b_high, "low": b_low, "close": b_close, "volume": b_vol
                            })
                        if m5_bars:
                            return m5_bars[-count:] if len(m5_bars) > count else m5_bars
            else:
                interval_code = 1 if interval_minutes <= 1 else (10 if interval_minutes <= 10 else (24 if interval_minutes >= 1440 else 60))
                url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}/candles.json"
                params = {"interval": interval_code, "iss.reverse": "true"}
                resp = requests.get(url, params=params, timeout=10)
                if resp.status_code == 200:
                    data = resp.json()
                    cd = data.get("candles", {}).get("data", [])
                    cols = data.get("candles", {}).get("columns", [])
                    if cd and cols:
                        moex_bars = [{
                            "time": dict(zip(cols, row)).get("begin"),
                            "open": float(dict(zip(cols, row)).get("open", 0)),
                            "high": float(dict(zip(cols, row)).get("high", 0)),
                            "low": float(dict(zip(cols, row)).get("low", 0)),
                            "close": float(dict(zip(cols, row)).get("close", 0)),
                            "volume": int(dict(zip(cols, row)).get("volume", 0))
                        } for row in cd]
                        if moex_bars:
                            moex_bars.sort(key=lambda b: str(b.get("time") or ""))
                            return moex_bars[-count:] if len(moex_bars) > count else moex_bars
        except Exception:
            pass
        return None

    def place_market_order(
        self,
        ticker: str,
        side: OrderSide,
        quantity: int,
        client_order_id: Optional[str] = None
    ) -> OrderResult:
        return self._post_order(ticker, side, OrderType.MARKET, quantity, price=None, client_order_id=client_order_id)

    def place_limit_order(
        self,
        ticker: str,
        side: OrderSide,
        quantity: int,
        price: float,
        client_order_id: Optional[str] = None
    ) -> OrderResult:
        return self._post_order(ticker, side, OrderType.LIMIT, quantity, price=price, client_order_id=client_order_id)

    def _post_order(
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
                error_message="Не удалось авторизоваться в Т-Банк Invest API",
                broker=self._broker_id
            )

        clean = ticker.strip().upper()
        figi = self._resolve_figi(clean)
        if not figi:
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=client_order_id or "",
                status=OrderStatus.REJECTED,
                error_message=f"Не найден FIGI для инструмента {clean}",
                broker=self._broker_id
            )

        cid = client_order_id or str(uuid.uuid4())
        direction = "ORDER_DIRECTION_BUY" if side.is_buy() else "ORDER_DIRECTION_SELL"
        t_order_type = "ORDER_TYPE_MARKET" if order_type == OrderType.MARKET else "ORDER_TYPE_LIMIT"

        info = self.get_ticker_info(clean)
        lot_size = info.lot_size if info else 1
        lots = max(1, quantity // lot_size)

        payload: Dict[str, Any] = {
            "figi": figi,
            "quantity": str(lots),
            "direction": direction,
            "accountId": self.account_id,
            "orderType": t_order_type,
            "orderId": cid
        }
        if price is not None and order_type == OrderType.LIMIT:
            payload["price"] = float_to_quotation(price)

        try:
            url = f"{self.BASE_URL}/tinkoff.public.invest.api.contract.v1.OrdersService/PostOrder"
            resp = self.session.post(url, json=payload, headers=self._headers(), timeout=10)
            if resp.status_code == 200:
                res = resp.json()
                oid = res.get("orderId") or cid
                raw_st = res.get("executionReportStatus", "")
                st = self.STATUS_MAP.get(raw_st, OrderStatus.NEW)
                exec_qty = int(res.get("lotsExecuted", 0)) * lot_size
                avg_p = quotation_to_float(res.get("executedOrderPrice"))
                logger.info(f"⚡ [Т-Банк Adapter] Ордер {side.value} {quantity} {clean} размещен! [ID: {oid}]")
                return OrderResult(
                    success=True,
                    order_id=oid,
                    client_order_id=cid,
                    status=st,
                    executed_qty=float(exec_qty),
                    avg_price=avg_p or (price or 0.0),
                    broker=self._broker_id,
                    raw_data=res
                )
            else:
                err_text = resp.text[:200]
                logger.error(f"❌ [Т-Банк Adapter] Ошибка ордера (HTTP {resp.status_code}): {err_text}")
                return OrderResult(
                    success=False,
                    order_id="",
                    client_order_id=cid,
                    status=OrderStatus.REJECTED,
                    error_message=f"Ошибка Т-Банк API: {err_text}",
                    broker=self._broker_id
                )
        except Exception as e:
            logger.error(f"❌ [Т-Банк Adapter] Сетевая ошибка ордера: {e}")
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=cid,
                status=OrderStatus.REJECTED,
                error_message=str(e),
                broker=self._broker_id
            )

    def cancel_order(self, order_id: str) -> bool:
        if not self.authenticate():
            return False
        try:
            url = f"{self.BASE_URL}/tinkoff.public.invest.api.contract.v1.OrdersService/CancelOrder"
            resp = self.session.post(url, json={"accountId": self.account_id, "orderId": order_id}, headers=self._headers(), timeout=10)
            return resp.status_code == 200
        except Exception:
            return False

    def get_order_status(self, order_id: str, client_order_id: Optional[str] = None) -> Optional[OrderResult]:
        if not self.authenticate():
            return None
        try:
            url = f"{self.BASE_URL}/tinkoff.public.invest.api.contract.v1.OrdersService/GetOrderState"
            resp = self.session.post(url, json={"accountId": self.account_id, "orderId": order_id}, headers=self._headers(), timeout=5)
            if resp.status_code == 200:
                res = resp.json()
                raw_st = res.get("executionReportStatus", "")
                st = self.STATUS_MAP.get(raw_st, OrderStatus.UNKNOWN)
                return OrderResult(
                    success=st not in (OrderStatus.REJECTED, OrderStatus.CANCELLED),
                    order_id=order_id,
                    client_order_id=client_order_id or order_id,
                    status=st,
                    executed_qty=float(res.get("lotsExecuted", 0)),
                    avg_price=quotation_to_float(res.get("averagePositionPrice")),
                    broker=self._broker_id,
                    raw_data=res
                )
        except Exception:
            pass
        return None

    def get_active_orders(self, ticker: Optional[str] = None) -> List[OrderResult]:
        if not self.authenticate():
            return []
        clean = (ticker or "").strip().upper()
        target_figi = self._resolve_figi(clean) if clean else None
        try:
            url = f"{self.BASE_URL}/tinkoff.public.invest.api.contract.v1.OrdersService/GetOrders"
            resp = self.session.post(url, json={"accountId": self.account_id}, headers=self._headers(), timeout=10)
            if resp.status_code == 200:
                data = resp.json()
                orders = data.get("orders", [])
                results = []
                for o in orders:
                    figi = str(o.get("figi") or "")
                    if target_figi and figi and figi != target_figi:
                        continue
                    raw_st = o.get("executionReportStatus", "")
                    st = self.STATUS_MAP.get(raw_st, OrderStatus.NEW)
                    if st in (OrderStatus.FILLED, OrderStatus.CANCELLED, OrderStatus.REJECTED):
                        continue
                    oid = str(o.get("orderId") or "")
                    results.append(OrderResult(
                        success=True,
                        order_id=oid,
                        client_order_id=oid,
                        status=st,
                        executed_qty=float(o.get("lotsExecuted", 0)),
                        avg_price=quotation_to_float(o.get("averagePositionPrice")),
                        broker=self._broker_id,
                        raw_data=o
                    ))
                return results
        except Exception as e:
            logger.debug(f"[Т-Банк Adapter] Ошибка запроса активных заявок: {e}")
        return []

    def get_trading_status(self, ticker: str) -> Optional[Dict[str, Any]]:
        """
        Запрашивает актуальный торговый статус инструмента в Т-Банке (GetTradingStatus).
        Возвращает tradingStatus, apiTradeAvailableFlag, limitOrderAvailableFlag и др.
        Кэшируется на 30 секунд.
        """
        if not self.authenticate():
            return None
        clean = ticker.strip().upper()
        now_ts = time_module.time()
        if not hasattr(self, "_status_cache"):
            self._status_cache = {}

        cached = self._status_cache.get(clean)
        if cached and (now_ts - cached[0] < 30.0):
            return cached[1]

        figi = self._resolve_figi(clean)
        if not figi:
            return cached[1] if cached else None

        try:
            url = f"{self.BASE_URL}/tinkoff.public.invest.api.contract.v1.MarketDataService/GetTradingStatus"
            resp = self.session.post(url, json={"figi": figi}, headers=self._headers(), timeout=5)
            if resp.status_code == 200:
                data = resp.json()
                self._status_cache[clean] = (now_ts, data)
                return data
        except Exception as e:
            logger.debug(f"[Т-Банк Adapter] Ошибка GetTradingStatus {clean}: {e}")
        return cached[1] if cached else None

    def get_trading_schedule(self, ticker: str, class_code: str = "TQBR") -> Optional[Dict[str, Any]]:
        """Запрашивает календарь торговых сессий Т-Банка (GetTradingSchedules, кэш 300 сек)."""
        if not self.authenticate():
            return None
        now_ts = time_module.time()
        if not hasattr(self, "_schedule_cache"):
            self._schedule_cache = {}

        cached = self._schedule_cache.get("MOEX")
        if cached and (now_ts - cached[0] < 300.0):
            return cached[1]

        try:
            url = f"{self.BASE_URL}/tinkoff.public.invest.api.contract.v1.InstrumentsService/GetTradingSchedules"
            resp = self.session.post(url, json={"exchange": "MOEX"}, headers=self._headers(), timeout=6)
            if resp.status_code == 200:
                data = resp.json()
                self._schedule_cache["MOEX"] = (now_ts, data)
                return data
        except Exception as e:
            logger.debug(f"[Т-Банк Adapter] Ошибка GetTradingSchedules: {e}")
        return cached[1] if cached else None

    def is_trading_available(self, ticker: Optional[str] = None) -> Tuple[bool, str]:
        """
        Проверяет доступность торговой сессии через T-Bank GetTradingStatus.
        Определяет статус выходных торгов и сессий в реальном времени.
        """
        clean = (ticker or "SBER").strip().upper()
        status_data = self.get_trading_status(clean)
        if status_data and isinstance(status_data, dict):
            st = str(status_data.get("tradingStatus") or "").upper()
            api_avail = status_data.get("apiTradeAvailableFlag", True)

            if st in (
                "SECURITY_TRADING_STATUS_NORMAL_TRADING",
                "SECURITY_TRADING_STATUS_DEALER_NORMAL_TRADING",
                "SECURITY_TRADING_STATUS_SESSION_OPEN"
            ):
                return True, f"Т-Банк API: {st} (торги активны)"

            if st in (
                "SECURITY_TRADING_STATUS_OPENING_PERIOD",
                "SECURITY_TRADING_STATUS_CLOSING_PERIOD",
                "SECURITY_TRADING_STATUS_DISCRETE_AUCTION"
            ):
                return True, f"Т-Банк API: {st} (период аукциона)"

            if st in (
                "SECURITY_TRADING_STATUS_NOT_AVAILABLE_FOR_TRADING",
                "SECURITY_TRADING_STATUS_SESSION_CLOSE",
                "SECURITY_TRADING_STATUS_BREAK_IN_TRADING"
            ) or not api_avail:
                return False, f"Т-Банк API: {st} (торги закрыты)"

        # Резервный источник: проверка через MOEX ISS
        try:
            from ..utils import get_moex_trading_status
        except ImportError:
            try:
                from utils import get_moex_trading_status
            except ImportError:
                get_moex_trading_status = None

        if get_moex_trading_status:
            moex_st, moex_sess = get_moex_trading_status(clean, "TQBR")
            if moex_st in ("T", "A"):
                return True, f"MOEX ISS: торги активны (статус {moex_st}, сессия {moex_sess or '1'})"
            elif moex_st == "N":
                return False, "MOEX ISS: торги закрыты (статус N)"

        return True, "Сессия открыта"
