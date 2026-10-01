# -*- coding: utf-8 -*-
"""
Finam Trade API Adapter
Реализация адаптера для брокера Финам (Trade API v1).
Инкапсулирует работу с X-Api-Key авторизацией, портфелями, заявками и инструментами.
"""

import json
import logging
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

logger = logging.getLogger("FinamAdapter")


class FinamAdapter(BaseExchangeAdapter):
    BASE_URL = "https://trade-api.finam.ru/api/v1"

    def __init__(self, api_token: str, client_id: Optional[str] = None, workdir: str = "."):
        self._broker_id = "finam"
        self._broker_name = "Финам (Trade API)"
        self.api_token = (api_token or "").strip()
        self.client_id = client_id
        self.workdir = workdir

        self.session = requests.Session()
        retries = HTTPAdapter(max_retries=3)
        self.session.mount("https://", retries)
        self._ticker_info_cache: Dict[str, TickerInfo] = {}

    @property
    def broker_id(self) -> str:
        return self._broker_id

    @property
    def broker_name(self) -> str:
        return self._broker_name

    def _headers(self) -> Dict[str, str]:
        headers = {
            "X-Api-Key": self.api_token,
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "Botik-Trade/1.0"
        }
        if self.api_token.startswith("ey"):
            headers["Authorization"] = f"Bearer {self.api_token}"
        return headers

    def authenticate(self) -> bool:
        if not self.api_token:
            logger.error("❌ [Финам Adapter] API токен Финам не указан!")
            return False
        if getattr(self, '_auth_verified', False):
            return True

        try:
            url = f"{self.BASE_URL}/portfolio"
            params = {}
            if self.client_id:
                params["ClientId"] = self.client_id
                params["clientId"] = self.client_id
            resp = self.session.get(url, headers=self._headers(), params=params, timeout=10)
            if resp.status_code == 200:
                raw_text = resp.text.strip() if resp.text else ""
                if raw_text:
                    try:
                        resp_json = resp.json()
                        data = resp_json.get("data", {}) if isinstance(resp_json, dict) else {}
                        cid = data.get("clientId")
                        if cid and not self.client_id:
                            self.client_id = str(cid).strip()
                    except Exception:
                        pass
                self._auth_verified = True
                logger.info(f"🔑 [Финам Adapter] Авторизация подтверждена. Client ID: {self.client_id or 'не указан'}")
                return True
            elif resp.status_code in (401, 403):
                logger.error(f"❌ [Финам Adapter] Ошибка авторизации (HTTP {resp.status_code}): недействительный токен или отсутствуют права доступа. Ответ: {resp.text[:200]}")
                return False
            else:
                logger.warning(f"⚠️ [Финам Adapter] Ответ сервера при проверке авторизации: HTTP {resp.status_code} ({resp.text[:200]})")
                if self.client_id:
                    self._auth_verified = True
                    return True
                return False
        except Exception as e:
            logger.error(f"[Финам Adapter] Ошибка при проверке авторизации: {e}")
            if self.client_id:
                self._auth_verified = True
                return True
            return False

    def get_balance(self, force_refresh: bool = False) -> Optional[AccountBalance]:
        if not self.authenticate():
            return None
        try:
            url = f"{self.BASE_URL}/portfolio"
            params = {
                "ClientId": self.client_id,
                "clientId": self.client_id,
                "Content.IncludeMoney": "true",
                "Content.IncludeCurrencies": "true",
            }
            resp = self.session.get(url, headers=self._headers(), params=params, timeout=10)
            if resp.status_code == 200:
                raw_text = resp.text.strip() if resp.text else ""
                if not raw_text:
                    logger.warning("⚠️ [Финам Adapter] Сервер Финам вернул пустой ответ (HTTP 200, 0 байт) при запросе баланса")
                    return None
                try:
                    resp_json = resp.json()
                except Exception as json_err:
                    logger.error(f"[Финам Adapter] Не удалось распарсить JSON баланса: {json_err}. Ответ: {raw_text[:200]}")
                    return None

                data = resp_json.get("data", {}) if isinstance(resp_json, dict) else (resp_json if isinstance(resp_json, dict) else {})
                rub_val = 0.0

                # 1. Прямое поле 'rub'
                if "rub" in data and isinstance(data["rub"], (int, float)):
                    rub_val = float(data["rub"])

                # 2. Поле 'money' (может быть числом, словарем или списком записей)
                money_data = data.get("money")
                if isinstance(money_data, (int, float)):
                    if rub_val == 0.0:
                        rub_val = float(money_data)
                elif isinstance(money_data, list):
                    for m in money_data:
                        if isinstance(m, dict):
                            cur = str(m.get("currency") or "").upper()
                            market = str(m.get("market") or "").lower()
                            if cur == "RUB" or market in ("stock", "tqbr"):
                                rub_val = float(m.get("balance", m.get("currentBalance", 0.0)))
                                break
                elif isinstance(money_data, dict):
                    rub_val = float(money_data.get("balance", money_data.get("rub", 0.0)))

                # 3. Поле 'currencies'
                if rub_val == 0.0 and isinstance(data.get("currencies"), list):
                    for c in data["currencies"]:
                        if isinstance(c, dict) and str(c.get("name") or "").upper() == "RUB":
                            rub_val = float(c.get("balance", 0.0))
                            break

                # 4. Поле 'equity' / 'balance'
                equity = float(data.get("equity", 0.0)) if isinstance(data.get("equity"), (int, float)) else 0.0
                if rub_val == 0.0 and equity > 0:
                    rub_val = equity
                if equity == 0.0 and rub_val > 0:
                    equity = rub_val

                return AccountBalance(
                    currency="RUB",
                    available=rub_val,
                    blocked=max(0.0, equity - rub_val),
                    total=equity,
                    settle_terms={"T1": rub_val},
                    broker=self._broker_id
                )
            else:
                logger.error(f"[Финам Adapter] Ошибка получения баланса (HTTP {resp.status_code}): {resp.text[:300]}")
        except Exception as e:
            logger.error(f"[Финам Adapter] Ошибка получения баланса: {e}")
        return None

    def get_position(self, ticker: str, force_refresh: bool = False) -> Tuple[Optional[float], Optional[float]]:
        positions = self.get_positions(force_refresh=force_refresh)
        if positions is None:
            return None, None
        clean = ticker.strip().upper()
        for p in positions:
            if p.ticker == clean:
                return p.quantity, p.average_price
        return 0.0, 0.0

    def get_positions(self, force_refresh: bool = False) -> Optional[List[Position]]:
        if not self.authenticate():
            return None
        try:
            url = f"{self.BASE_URL}/portfolio"
            params = {
                "ClientId": self.client_id,
                "clientId": self.client_id,
                "Content.IncludePositions": "true"
            }
            resp = self.session.get(url, headers=self._headers(), params=params, timeout=10)
            if resp.status_code == 200:
                raw_text = resp.text.strip() if resp.text else ""
                if not raw_text:
                    logger.warning("⚠️ [Финам Adapter] Сервер Финам вернул пустой ответ (HTTP 200, 0 байт) при запросе позиций")
                    return None
                try:
                    resp_json = resp.json()
                except Exception as json_err:
                    logger.error(f"[Финам Adapter] Не удалось распарсить JSON позиций: {json_err}. Ответ: {raw_text[:200]}")
                    return None

                data = resp_json.get("data", {}) if isinstance(resp_json, dict) else (resp_json if isinstance(resp_json, dict) else {})
                positions_raw = data.get("positions", []) if isinstance(data, dict) else []
                positions = []
                for pos in (positions_raw if isinstance(positions_raw, list) else []):
                    if not isinstance(pos, dict):
                        continue
                    ticker = str(pos.get("securityCode") or pos.get("ticker") or "").strip().upper()
                    if not ticker:
                        continue
                    qty = float(pos.get("balance", pos.get("quantity", 0.0)))
                    avg_p = float(pos.get("averagePrice", pos.get("avgPrice", 0.0)))
                    cur_p = float(pos.get("currentPrice", avg_p))
                    pnl = float(pos.get("unrealizedProfit", 0.0))
                    positions.append(Position(
                        ticker=ticker,
                        quantity=qty,
                        average_price=avg_p,
                        current_price=cur_p,
                        unrealized_pnl=pnl,
                        currency="RUB",
                        broker=self._broker_id
                    ))
                return positions
            else:
                logger.error(f"[Финам Adapter] Ошибка получения позиций (HTTP {resp.status_code}): {resp.text[:300]}")
                return None
        except Exception as e:
            logger.error(f"[Финам Adapter] Ошибка получения позиций: {e}")
            return None

    def get_ticker_info(self, ticker: str) -> Optional[TickerInfo]:
        clean = ticker.strip().upper()
        if clean in self._ticker_info_cache:
            return self._ticker_info_cache[clean]

        if self.authenticate():
            try:
                url = f"{self.BASE_URL}/securities"
                params = {"board": "TQBR", "securities": clean}
                resp = self.session.get(url, headers=self._headers(), params=params, timeout=10)
                if resp.status_code == 200:
                    items = resp.json().get("data", {}).get("securities", [])
                    if items:
                        item = items[0]
                        info = TickerInfo(
                            ticker=clean,
                            lot_size=int(item.get("lotSize", 1)),
                            price_step=float(item.get("minStep", 0.01)),
                            price_scale=int(item.get("decimals", 2)),
                            can_short=bool(item.get("shortSellEnabled", True)),
                            class_code="TQBR",
                            name=str(item.get("shortName") or clean)
                        )
                        self._ticker_info_cache[clean] = info
                        return info
            except Exception:
                pass

        default_info = TickerInfo(ticker=clean, lot_size=1, price_step=0.01, price_scale=2, class_code="TQBR")
        self._ticker_info_cache[clean] = default_info
        return default_info

    def get_ticker_price(self, ticker: str) -> Optional[float]:
        clean = ticker.strip().upper()
        # По умолчанию берем из MOEX ISS для оперативности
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
        try:
            interval_code = 1 if interval_minutes <= 1 else (10 if interval_minutes <= 10 else (24 if interval_minutes >= 1440 else 60))
            end_date = datetime.now(timezone.utc)
            start_date = end_date - timedelta(minutes=count * interval_minutes + 1440)
            from_str = start_date.strftime("%Y-%m-%d")
            url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}/candles.json"
            resp = requests.get(url, params={"interval": interval_code, "from": from_str}, timeout=10)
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
                error_message="Не удалось авторизоваться в Финам Trade API",
                broker=self._broker_id
            )

        cid = client_order_id or str(uuid.uuid4())
        clean = ticker.strip().upper()
        prop = "Buy" if side.is_buy() else "Sell"

        payload = {
            "clientId": self.client_id,
            "securityBoard": "TQBR",
            "securityCode": clean,
            "buySell": prop,
            "quantity": quantity,
            "useCredit": True,
            "clientOrderId": cid
        }
        if order_type == OrderType.LIMIT and price is not None:
            payload["price"] = price

        try:
            url = f"{self.BASE_URL}/orders"
            resp = self.session.post(url, json=payload, headers=self._headers(), timeout=10)
            if resp.status_code == 200:
                raw_text = resp.text.strip() if resp.text else ""
                res = {}
                if raw_text:
                    try:
                        res = resp.json().get("data", {})
                    except Exception:
                        pass
                oid = str(res.get("transactionId") or cid)
                logger.info(f"⚡ [Финам Adapter] Заявка {side.value} {quantity} {clean} отправлена! [ID: {oid}]")
                return OrderResult(
                    success=True,
                    order_id=oid,
                    client_order_id=cid,
                    status=OrderStatus.NEW,
                    executed_qty=0.0,
                    avg_price=price or 0.0,
                    broker=self._broker_id,
                    raw_data=res
                )
            else:
                err_text = resp.text[:200]
                logger.error(f"❌ [Финам Adapter] Ошибка создания заявки (HTTP {resp.status_code}): {err_text}")
                return OrderResult(
                    success=False,
                    order_id="",
                    client_order_id=cid,
                    status=OrderStatus.REJECTED,
                    error_message=f"Ошибка Финам: {err_text}",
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
        if not self.authenticate():
            return False
        try:
            url = f"{self.BASE_URL}/orders/{order_id}"
            params = {"ClientId": self.client_id, "clientId": self.client_id}
            resp = self.session.delete(url, headers=self._headers(), params=params, timeout=10)
            return resp.status_code == 200
        except Exception:
            return False

    def get_order_status(self, order_id: str, client_order_id: Optional[str] = None) -> Optional[OrderResult]:
        return None

    def get_active_orders(self, ticker: Optional[str] = None) -> List[OrderResult]:
        if not self.authenticate():
            return []
        try:
            url = f"{self.BASE_URL}/orders"
            params = {"ClientId": self.client_id, "clientId": self.client_id}
            resp = self.session.get(url, headers=self._headers(), params=params, timeout=10)
            if resp.status_code == 200:
                raw_text = resp.text.strip() if resp.text else ""
                if not raw_text:
                    return []
                try:
                    data = resp.json()
                except Exception:
                    return []
                orders = data.get("data", {}).get("orders", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
                clean = (ticker or "").strip().upper()
                results = []
                for o in (orders if isinstance(orders, list) else []):
                    t = str(o.get("securityCode") or o.get("ticker") or "").strip().upper()
                    if clean and t != clean:
                        continue
                    oid = str(o.get("transactionId") or o.get("orderId") or "")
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
            logger.debug(f"[Финам Adapter] Ошибка запроса активных заявок: {e}")
        return []

