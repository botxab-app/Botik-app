# -*- coding: utf-8 -*-
"""
Finam Trade API Adapter
Реализация адаптера для брокера Финам на базе официального Finam Invest API (api.finam.ru/v1).
Спецификация: https://api.finam.ru/docs/rest/
Поддерживает двухэтапную JWT авторизацию через /v1/sessions,
управление портфелями (/v1/accounts/{id}), подачу и отмену заявок (/v1/accounts/{id}/orders).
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


def _to_decimal(val: Any, default: float = 0.0) -> float:
    """Безопасное извлечение вещественного числа из форматов Finam Invest API:
    число, строка, словарь вида {'value': '123.45'} или {'units': '100', 'nanos': 0}.
    """
    if val is None or val == "":
        return default
    if isinstance(val, (int, float)):
        return float(val)
    if isinstance(val, dict):
        if "value" in val:
            return _to_decimal(val.get("value"), default)
        if "units" in val:
            units = _to_decimal(val.get("units", 0), 0.0)
            nanos = _to_decimal(val.get("nanos", 0), 0.0) / 1e9
            return units + nanos
    try:
        return float(str(val).replace(",", ".").strip())
    except (ValueError, TypeError):
        return default


class FinamAdapter(BaseExchangeAdapter):
    """
    Адаптер для взаимодействия с брокером Финам (REST API v1 api.finam.ru).
    """
    BASE_URL = "https://api.finam.ru/v1"

    def __init__(self, api_token: str, client_id: Optional[str] = None, workdir: str = "."):
        self._broker_id = "finam"
        self._broker_name = "Финам (Trade API)"
        self.api_token = (api_token or "").strip()
        self.client_id = (client_id or "").strip()
        self.jwt_token: Optional[str] = None
        self._auth_verified: bool = False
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
        token = self.jwt_token or self.api_token
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "Botik-Trade/1.0"
        }
        if token:
            headers["Authorization"] = token
        return headers

    def authenticate(self) -> bool:
        """
        Выполняет авторизацию в Finam Invest API (https://api.finam.ru/docs/rest/#authservice_auth).
        1. Если переданный токен уже JWT (начинается с ey...) - использует напрямую.
        2. Если передан Secret Key - обменивает его через POST /v1/sessions на сессионный JWT токен.
        3. Если client_id не был указан, пытается автоматически получить его через /v1/sessions/details.
        """
        if not self.api_token:
            logger.error("❌ [Финам Adapter] API токен Финам не указан!")
            return False

        if self.jwt_token and self._auth_verified:
            return True

        # Случай 1: Передан уже готовый JWT токен
        if self.api_token.startswith("ey"):
            self.jwt_token = self.api_token
            self._auth_verified = True
            logger.info("🔑 [Финам Adapter] Использован JWT токен сессии Финам")
            return True

        # Случай 2: Секретный ключ (Secret Key) -> запрос сессии POST /v1/sessions
        try:
            url = f"{self.BASE_URL}/sessions"
            payload = {"secret": self.api_token}
            resp = self.session.post(
                url,
                json=payload,
                headers={"Content-Type": "application/json", "Accept": "application/json"},
                timeout=10
            )

            if resp.status_code == 200:
                raw_text = resp.text.strip()
                if raw_text:
                    data = resp.json()
                    token = data.get("token")
                    if token:
                        self.jwt_token = str(token).strip()
                        self._auth_verified = True
                        logger.info("🟢 [Финам Adapter] Сессионный JWT токен Финам успешно получен!")

                        # Запрашиваем детали сессии для валидации и авто-определения счета
                        try:
                            det_url = f"{self.BASE_URL}/sessions/details"
                            det_resp = self.session.post(
                                det_url,
                                json={"token": self.jwt_token},
                                headers={"Content-Type": "application/json", "Accept": "application/json"},
                                timeout=10
                            )
                            if det_resp.status_code == 200:
                                det_data = det_resp.json()
                                accounts = det_data.get("accounts", [])
                                if accounts and not self.client_id:
                                    self.client_id = str(accounts[0]).strip()
                                    logger.info(f"📋 [Финам Adapter] Автоматически определен счет клиента: {self.client_id}")
                        except Exception as det_err:
                            logger.debug(f"[Финам Adapter] Запрос деталей сессии: {det_err}")

                        return True
            else:
                err_text = resp.text[:300]
                logger.error(f"❌ [Финам Adapter] Ошибка авторизации в sessions (HTTP {resp.status_code}): {err_text}")
                return False
        except Exception as e:
            logger.error(f"❌ [Финам Adapter] Исключение при подключении к sessions: {e}")

        if not self.jwt_token:
            self.jwt_token = self.api_token
        return bool(self.jwt_token)

    def get_balance(self, force_refresh: bool = False) -> Optional[AccountBalance]:
        """
        Запрашивает актуальный портфель и доступные средства:
        GET /v1/accounts/{account_id}
        """
        if not self.authenticate():
            return None
        if not self.client_id:
            logger.warning("⚠️ [Финам Adapter] Не указан account_id для запроса баланса")
            return None

        try:
            url = f"{self.BASE_URL}/accounts/{self.client_id}"
            resp = self.session.get(url, headers=self._headers(), timeout=10)

            if resp.status_code == 200:
                raw_text = resp.text.strip() if resp.text else ""
                if not raw_text:
                    logger.warning("⚠️ [Финам Adapter] Пустой ответ (HTTP 200, 0 байт) при запросе баланса")
                    return None
                try:
                    data = resp.json()
                except Exception as json_err:
                    logger.error(f"[Финам Adapter] Ошибка парсинга JSON баланса: {json_err}. Ответ: {raw_text[:200]}")
                    return None

                rub_val = 0.0

                # 1. Раздел cash: [{"currency_code": "RUB", "units": "10000", "nanos": 0}]
                cash_items = data.get("cash", [])
                if isinstance(cash_items, list):
                    for c in cash_items:
                        if isinstance(c, dict):
                            cur = str(c.get("currency_code") or c.get("currency") or "").upper()
                            if cur == "RUB":
                                rub_val = _to_decimal(c)
                                break

                # 2. Раздел portfolio_mc / portfolio_forts (available_cash)
                if rub_val == 0.0:
                    mc = data.get("portfolio_mc", {})
                    if isinstance(mc, dict) and "available_cash" in mc:
                        rub_val = _to_decimal(mc.get("available_cash"))

                # 3. Общая оценка портфеля (equity)
                equity = _to_decimal(data.get("equity"))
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
            logger.error(f"[Финам Adapter] Исключение при получении баланса: {e}")
        return None

    def get_position(self, ticker: str, force_refresh: bool = False) -> Tuple[Optional[float], Optional[float]]:
        positions = self.get_positions(force_refresh=force_refresh)
        if positions is None:
            return None, None
        clean = ticker.split("@")[0].strip().upper()
        for p in positions:
            p_ticker = p.ticker.split("@")[0].strip().upper()
            if p_ticker == clean:
                return p.quantity, p.average_price
        return 0.0, 0.0

    def get_positions(self, force_refresh: bool = False) -> Optional[List[Position]]:
        """
        Запрашивает список открытых позиций по счету:
        GET /v1/accounts/{account_id}
        """
        if not self.authenticate():
            return None
        if not self.client_id:
            logger.warning("⚠️ [Финам Adapter] Не указан account_id для запроса позиций")
            return None

        try:
            url = f"{self.BASE_URL}/accounts/{self.client_id}"
            resp = self.session.get(url, headers=self._headers(), timeout=10)

            if resp.status_code == 200:
                raw_text = resp.text.strip() if resp.text else ""
                if not raw_text:
                    logger.warning("⚠️ [Финам Adapter] Пустой ответ (HTTP 200, 0 байт) при запросе позиций")
                    return None
                try:
                    data = resp.json()
                except Exception as json_err:
                    logger.error(f"[Финам Adapter] Ошибка парсинга JSON позиций: {json_err}. Ответ: {raw_text[:200]}")
                    return None

                positions_raw = data.get("positions", []) if isinstance(data, dict) else []
                positions = []
                for pos in (positions_raw if isinstance(positions_raw, list) else []):
                    if not isinstance(pos, dict):
                        continue
                    raw_sym = str(pos.get("symbol") or pos.get("securityCode") or "").strip().upper()
                    ticker = raw_sym.split("@")[0]
                    if not ticker:
                        continue
                    qty = _to_decimal(pos.get("quantity"))
                    avg_p = _to_decimal(pos.get("average_price"))
                    cur_p = _to_decimal(pos.get("current_price")) or avg_p
                    pnl = _to_decimal(pos.get("unrealized_pnl"))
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
            logger.error(f"[Финам Adapter] Исключение при получении позиций: {e}")
            return None

    def get_ticker_info(self, ticker: str) -> Optional[TickerInfo]:
        clean = ticker.split("@")[0].strip().upper()
        if clean in self._ticker_info_cache:
            return self._ticker_info_cache[clean]

        if self.authenticate():
            try:
                symbol = f"{clean}@MISX"
                url = f"{self.BASE_URL}/assets/{symbol}"
                resp = self.session.get(url, headers=self._headers(), timeout=10)
                if resp.status_code == 200:
                    raw_text = resp.text.strip() if resp.text else ""
                    if raw_text:
                        item = resp.json()
                        info = TickerInfo(
                            ticker=clean,
                            lot_size=max(1, int(_to_decimal(item.get("lot_size") or 1))),
                            price_step=float(_to_decimal(item.get("min_step") or 0.01)),
                            price_scale=int(_to_decimal(item.get("decimals") or 2)),
                            can_short=bool(item.get("short_enabled", True)),
                            class_code="TQBR",
                            name=str(item.get("name") or clean)
                        )
                        self._ticker_info_cache[clean] = info
                        return info
            except Exception:
                pass

        # Резервное получение спецификации через MOEX ISS
        try:
            url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}.json"
            resp = requests.get(url, timeout=5)
            if resp.status_code == 200:
                data = resp.json()
                sec = data.get("securities", {}).get("data", [])
                cols = data.get("securities", {}).get("columns", [])
                if sec and cols:
                    row = dict(zip(cols, sec[0]))
                    lot = int(row.get("LOTSIZE", 1))
                    step = float(row.get("MINSTEP", 0.01))
                    scale = int(row.get("DECIMALS", 2))
                    short_name = str(row.get("SHORTNAME") or clean)
                    info = TickerInfo(
                        ticker=clean,
                        lot_size=lot,
                        price_step=step,
                        price_scale=scale,
                        can_short=True,
                        class_code="TQBR",
                        name=short_name
                    )
                    self._ticker_info_cache[clean] = info
                    return info
        except Exception:
            pass

        default_info = TickerInfo(ticker=clean, lot_size=1, price_step=0.01, price_scale=2, class_code="TQBR")
        self._ticker_info_cache[clean] = default_info
        return default_info

    def get_ticker_price(self, ticker: str) -> Optional[float]:
        clean = ticker.split("@")[0].strip().upper()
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
        clean = ticker.split("@")[0].strip().upper()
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
        """
        Выставление торговой заявки в Finam Invest API:
        POST /v1/accounts/{account_id}/orders
        """
        if not self.authenticate():
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=client_order_id or "",
                status=OrderStatus.REJECTED,
                error_message="Не удалось авторизоваться в Финам Invest API",
                broker=self._broker_id
            )
        if not self.client_id:
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=client_order_id or "",
                status=OrderStatus.REJECTED,
                error_message="Не указан account_id для выставления заявки в Финам",
                broker=self._broker_id
            )

        cid = client_order_id or str(uuid.uuid4())
        clean = ticker.split("@")[0].strip().upper()
        symbol = f"{clean}@MISX" if "@" not in ticker else ticker
        side_val = "SIDE_BUY" if side.is_buy() else "SIDE_SELL"
        type_val = "ORDER_TYPE_LIMIT" if order_type == OrderType.LIMIT else "ORDER_TYPE_MARKET"

        info = self.get_ticker_info(clean)
        scale = info.price_scale if info else 2

        payload: Dict[str, Any] = {
            "symbol": symbol,
            "quantity": {"value": str(quantity)},
            "side": side_val,
            "type": type_val,
            "time_in_force": "TIME_IN_FORCE_DAY",
            "client_order_id": cid
        }
        if order_type == OrderType.LIMIT and price is not None:
            payload["limit_price"] = {"value": f"{price:.{scale}f}"}

        try:
            url = f"{self.BASE_URL}/accounts/{self.client_id}/orders"
            resp = self.session.post(url, json=payload, headers=self._headers(), timeout=10)

            if resp.status_code == 200:
                raw_text = resp.text.strip() if resp.text else ""
                res = {}
                if raw_text:
                    try:
                        res = resp.json()
                    except Exception:
                        pass
                oid = str(res.get("order_id") or res.get("orderId") or cid)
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
                err_text = resp.text[:300]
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
        """
        Отмена заявки:
        DELETE /v1/accounts/{account_id}/orders/{order_id}
        """
        if not self.authenticate() or not self.client_id:
            return False
        try:
            url = f"{self.BASE_URL}/accounts/{self.client_id}/orders/{order_id}"
            resp = self.session.delete(url, headers=self._headers(), timeout=10)
            return resp.status_code == 200
        except Exception:
            return False

    def get_order_status(self, order_id: str, client_order_id: Optional[str] = None) -> Optional[OrderResult]:
        """
        Проверка статуса заявки:
        GET /v1/accounts/{account_id}/orders/{order_id}
        """
        if not self.authenticate() or not self.client_id or not order_id:
            return None
        try:
            url = f"{self.BASE_URL}/accounts/{self.client_id}/orders/{order_id}"
            resp = self.session.get(url, headers=self._headers(), timeout=10)
            if resp.status_code == 200:
                raw_text = resp.text.strip() if resp.text else ""
                if not raw_text:
                    return None
                data = resp.json()
                raw_status = str(data.get("status") or "").upper()
                status = OrderStatus.UNKNOWN
                if "FILLED" in raw_status and "PARTIAL" not in raw_status:
                    status = OrderStatus.FILLED
                elif "PARTIAL" in raw_status:
                    status = OrderStatus.PARTIALLY_FILLED
                elif "CANCEL" in raw_status:
                    status = OrderStatus.CANCELLED
                elif "REJECT" in raw_status:
                    status = OrderStatus.REJECTED
                elif "NEW" in raw_status or "ACTIVE" in raw_status or "PLACED" in raw_status:
                    status = OrderStatus.NEW

                exec_qty = _to_decimal(data.get("executed_quantity") or data.get("filled_quantity") or 0.0)
                avg_p = _to_decimal(data.get("average_price") or data.get("price") or 0.0)

                return OrderResult(
                    success=True,
                    order_id=str(order_id),
                    client_order_id=str(client_order_id or data.get("client_order_id") or order_id),
                    status=status,
                    executed_qty=exec_qty,
                    avg_price=avg_p,
                    broker=self._broker_id,
                    raw_data=data
                )
        except Exception as e:
            logger.debug(f"[Финам Adapter] Ошибка проверки статуса заявки {order_id}: {e}")
        return None

    def get_active_orders(self, ticker: Optional[str] = None) -> List[OrderResult]:
        """
        Получение списка активных заявок по счету:
        GET /v1/accounts/{account_id}/orders
        """
        if not self.authenticate() or not self.client_id:
            return []
        try:
            url = f"{self.BASE_URL}/accounts/{self.client_id}/orders"
            resp = self.session.get(url, headers=self._headers(), timeout=10)
            if resp.status_code == 200:
                raw_text = resp.text.strip() if resp.text else ""
                if not raw_text:
                    return []
                try:
                    data = resp.json()
                except Exception:
                    return []
                orders = data.get("orders", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
                clean = (ticker or "").split("@")[0].strip().upper()
                results = []
                for o in (orders if isinstance(orders, list) else []):
                    sym = str(o.get("symbol") or "").split("@")[0].strip().upper()
                    if clean and sym != clean:
                        continue
                    oid = str(o.get("order_id") or o.get("orderId") or "")
                    results.append(OrderResult(
                        success=True,
                        order_id=oid,
                        client_order_id=str(o.get("client_order_id") or oid),
                        status=OrderStatus.NEW,
                        broker=self._broker_id,
                        raw_data=o
                    ))
                return results
        except Exception as e:
            logger.debug(f"[Финам Adapter] Ошибка запроса активных заявок: {e}")
        return []
