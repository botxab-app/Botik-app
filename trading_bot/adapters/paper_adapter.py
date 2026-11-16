# -*- coding: utf-8 -*-
"""
Paper Simulation Adapter
Адаптер режима симуляции (Paper Trading): использует реальные котировки и свечи MOEX ISS,
эмулируя виртуальный кошелек, исполнение ордеров и учет позиций без риска реальных средств.
"""

import json
import os
import time as time_module
import uuid
from datetime import datetime, timezone, timedelta
from typing import Dict, List, Optional, Tuple, Any
try:
    import requests
except ImportError:
    try:
        from ..http_client import requests
    except ImportError:
        from trading_bot.http_client import requests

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


class PaperAdapter(BaseExchangeAdapter):
    def __init__(self, initial_balance: float = 100000.0, workdir: str = "."):
        self._broker_id = "paper"
        self._broker_name = "Симулятор торгов (MOEX ISS Demo)"
        self.workdir = workdir
        self.state_file = os.path.join(self.workdir, "paper_portfolio.json")
        self.session = requests.Session()

        self.cash = float(initial_balance)
        self.positions: Dict[str, Dict[str, float]] = {}  # ticker -> {'qty': float, 'avg_price': float}
        self.orders: Dict[str, OrderResult] = {}
        self._ticker_info_cache: Dict[str, TickerInfo] = {}

        self._load_state()

    @property
    def broker_id(self) -> str:
        return self._broker_id

    @property
    def broker_name(self) -> str:
        return self._broker_name

    def authenticate(self) -> bool:
        return True

    def _load_state(self):
        try:
            if os.path.exists(self.state_file):
                with open(self.state_file, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                    self.cash = float(data.get('cash', self.cash))
                    self.positions = data.get('positions', {})
        except Exception:
            pass

    def _save_state(self):
        try:
            os.makedirs(self.workdir, exist_ok=True)
            with open(self.state_file, 'w', encoding='utf-8') as f:
                json.dump({
                    'cash': round(self.cash, 2),
                    'positions': self.positions,
                    'updated_at': datetime.now().isoformat()
                }, f, indent=2)
        except Exception:
            pass

    def get_balance(self, force_refresh: bool = False) -> Optional[AccountBalance]:
        return AccountBalance(
            currency="RUB",
            available=self.cash,
            blocked=0.0,
            total=self.cash,
            settle_terms={"T0": self.cash, "T1": self.cash, "T365": self.cash},
            broker=self._broker_id
        )

    def get_position(self, ticker: str, force_refresh: bool = False) -> Tuple[float, float]:
        clean = ticker.strip().upper()
        pos = self.positions.get(clean)
        if pos:
            return float(pos.get('qty', 0.0)), float(pos.get('avg_price', 0.0))
        return 0.0, 0.0

    def get_positions(self, force_refresh: bool = False) -> List[Position]:
        result = []
        for ticker, data in self.positions.items():
            qty = float(data.get('qty', 0.0))
            if abs(qty) > 0.0001:
                cur_price = self.get_ticker_price(ticker) or float(data.get('avg_price', 0.0))
                avg_p = float(data.get('avg_price', 0.0))
                pnl = (cur_price - avg_p) * qty
                result.append(Position(
                    ticker=ticker,
                    quantity=qty,
                    average_price=avg_p,
                    current_price=cur_price,
                    unrealized_pnl=pnl,
                    currency="RUB",
                    broker=self._broker_id
                ))
        return result

    def get_ticker_info(self, ticker: str) -> Optional[TickerInfo]:
        clean = ticker.strip().upper()
        if clean in self._ticker_info_cache:
            return self._ticker_info_cache[clean]

        try:
            url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}.json"
            resp = self.session.get(url, timeout=5)
            if resp.status_code == 200:
                data = resp.json()
                sec = data.get('securities', {}).get('data', [])
                cols = data.get('securities', {}).get('columns', [])
                if sec and cols:
                    row = dict(zip(cols, sec[0]))
                    info = TickerInfo(
                        ticker=clean,
                        lot_size=int(row.get('LOTSIZE') or 1),
                        price_step=float(row.get('MINSTEP') or 0.01),
                        price_scale=int(row.get('DECIMALS') or 2),
                        can_short=True,
                        class_code="TQBR",
                        name=str(row.get('SECNAME') or clean)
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
        try:
            url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}.json"
            resp = self.session.get(url, timeout=5)
            if resp.status_code == 200:
                data = resp.json()
                md = data.get('marketdata', {}).get('data', [])
                cols = data.get('marketdata', {}).get('columns', [])
                if md and cols:
                    row = dict(zip(cols, md[0]))
                    price = row.get('LAST') or row.get('LCURRENTPRICE') or row.get('MARKETPRICE')
                    if price and float(price) > 0:
                        return float(price)
        except Exception:
            pass
        return None

    def get_candles(self, ticker: str, interval_minutes: int = 5, count: int = 100) -> Optional[List[Dict[str, Any]]]:
        clean = ticker.strip().upper()
        # MOEX ISS intervals: 1=1m, 10=10m, 60=1h, 24=1d, 7=1w, 31=1m
        interval_code = 1 if interval_minutes <= 1 else (10 if interval_minutes <= 10 else (24 if interval_minutes >= 1440 else 60))
        end_date = datetime.now(timezone.utc)
        start_date = end_date - timedelta(minutes=count * interval_minutes + 1440)
        from_str = start_date.strftime("%Y-%m-%d")
        try:
            url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}/candles.json"
            resp = self.session.get(url, params={'interval': interval_code, 'from': from_str}, timeout=10)
            if resp.status_code == 200:
                data = resp.json()
                cd = data.get('candles', {}).get('data', [])
                cols = data.get('candles', {}).get('columns', [])
                if cd and cols:
                    bars = []
                    for row in cd:
                        d = dict(zip(cols, row))
                        bars.append({
                            'time': d.get('begin'),
                            'open': float(d.get('open', 0)),
                            'high': float(d.get('high', 0)),
                            'low': float(d.get('low', 0)),
                            'close': float(d.get('close', 0)),
                            'volume': int(d.get('volume', 0))
                        })
                    if bars:
                        bars.sort(key=lambda b: str(b.get('time') or ''))
                        return bars[-count:] if len(bars) > count else bars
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
        price = self.get_ticker_price(ticker)
        if not price or price <= 0:
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=client_order_id or str(uuid.uuid4()),
                status=OrderStatus.REJECTED,
                error_message=f"Рыночная цена для {ticker} недоступна",
                broker=self._broker_id
            )
        return self._simulate_fill(ticker, side, OrderType.MARKET, quantity, price, client_order_id)

    def place_limit_order(
        self,
        ticker: str,
        side: OrderSide,
        quantity: int,
        price: float,
        client_order_id: Optional[str] = None
    ) -> OrderResult:
        return self._simulate_fill(ticker, side, OrderType.LIMIT, quantity, price, client_order_id)

    def _simulate_fill(
        self,
        ticker: str,
        side: OrderSide,
        order_type: OrderType,
        quantity: int,
        price: float,
        client_order_id: Optional[str] = None
    ) -> OrderResult:
        clean = ticker.strip().upper()
        info = self.get_ticker_info(clean)
        lot_sz = int(getattr(info, "lot_size", 1) or 1) if info else 1
        step = float(getattr(info, "price_step", 0.01) or 0.01) if info else 0.01
        scale = int(getattr(info, "price_scale", 2) or 2) if info else 2
        adj_qty = adjust_quantity_to_lot(quantity, lot_sz)
        adj_price = adjust_price_to_step_decimal(price, step, scale) if price and price > 0 else price

        cid = client_order_id or str(uuid.uuid4())
        oid = f"sim_{int(time_module.time()*1000)}"

        cost = adj_qty * adj_price
        commission = cost * 0.0004  # 0.04% commission simulation

        if side.is_buy():
            if self.cash < cost + commission:
                res = OrderResult(
                    success=False,
                    order_id=oid,
                    client_order_id=cid,
                    status=OrderStatus.REJECTED,
                    error_message=f"Недостаточно виртуальных средств: требуется {cost+commission:.2f} ₽, доступно {self.cash:.2f} ₽",
                    broker=self._broker_id
                )
                self.orders[cid] = res
                return res

            self.cash -= (cost + commission)
            pos = self.positions.get(clean, {'qty': 0.0, 'avg_price': 0.0})
            current_qty = pos['qty']
            if current_qty >= 0:
                new_qty = current_qty + adj_qty
                new_avg = ((current_qty * pos['avg_price']) + (adj_qty * adj_price)) / new_qty if new_qty > 0 else 0.0
            else:
                new_qty = current_qty + adj_qty
                new_avg = pos['avg_price'] if new_qty < 0 else (adj_price if new_qty > 0 else 0.0)

            self.positions[clean] = {'qty': new_qty, 'avg_price': new_avg}
        else:
            self.cash += (cost - commission)
            pos = self.positions.get(clean, {'qty': 0.0, 'avg_price': 0.0})
            current_qty = pos['qty']
            if current_qty <= 0:
                new_qty = current_qty - adj_qty
                new_avg = ((abs(current_qty) * pos['avg_price']) + (adj_qty * adj_price)) / abs(new_qty) if abs(new_qty) > 0 else 0.0
            else:
                new_qty = current_qty - adj_qty
                new_avg = pos['avg_price'] if new_qty > 0 else (adj_price if new_qty < 0 else 0.0)

            self.positions[clean] = {'qty': new_qty, 'avg_price': new_avg}

        self._save_state()

        res = OrderResult(
            success=True,
            order_id=oid,
            client_order_id=cid,
            status=OrderStatus.FILLED,
            executed_qty=float(adj_qty),
            avg_price=adj_price,
            commission=commission,
            broker=self._broker_id
        )
        self.orders[cid] = res
        return res

    def cancel_order(self, order_id: str) -> bool:
        if order_id in self.orders:
            self.orders[order_id].status = OrderStatus.CANCELLED
            return True
        return False

    def get_order_status(self, order_id: str, client_order_id: Optional[str] = None) -> Optional[OrderResult]:
        key = client_order_id or order_id
        return self.orders.get(key)

    def get_active_orders(self, ticker: Optional[str] = None) -> List[OrderResult]:
        clean = (ticker or "").strip().upper()
        res = []
        for ord_res in self.orders.values():
            if ord_res.is_active:
                if clean and ord_res.raw_data and str(ord_res.raw_data.get("ticker") or "").upper() != clean:
                    continue
                res.append(ord_res)
        return res

    def get_trading_availability(self, ticker: Optional[str] = None, order_type: str = "market") -> TradingSessionAvailability:
        """В режиме симуляции (Paper) статус торгов определяется общими правилами MOEX (UTC<->МСК + MOEX ISS)."""
        clean = (ticker or "SBER").strip().upper()
        is_market = (order_type or "market").strip().lower() == "market"
        now_utc = datetime.now(timezone.utc)
        win_key, mkt_win, lim_win, win_label = classify_moex_msk_window(now_utc)

        if not lim_win:
            return TradingSessionAvailability(
                available=False,
                reason=f"Paper: ночной перерыв — {win_label}",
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
