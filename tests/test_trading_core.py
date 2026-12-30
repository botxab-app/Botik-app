# -*- coding: utf-8 -*-
import contextlib
import json
import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple
from unittest.mock import patch

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from trading_bot.adapters.base import (
    AccountBalance,
    BaseExchangeAdapter,
    OrderResult,
    OrderSide,
    OrderStatus,
    Position,
    TickerInfo,
    TradingSessionAvailability,
    adjust_price_to_step_decimal,
    adjust_quantity_to_lot,
    classify_moex_msk_window,
    parse_broker_datetime,
)
from trading_bot.adapters.bcs_adapter import BcsAdapter
from trading_bot.adapters.tinkoff_adapter import TinkoffAdapter
from trading_bot.base_bot import BCSBaseBot
from trading_bot.utils import get_market_availability
import martingale_v3


class FakeBrokerAdapter(BaseExchangeAdapter):
    """In-memory mock broker adapter for deterministic unit tests."""

    def __init__(self, broker_id_val: str = "bcs", price: float = 100.0):
        self._broker_id = broker_id_val
        self.price = price
        self.balance_available = 100000.0
        self.pos_qty = 0.0
        self.pos_avg = 0.0
        self.lot_size = 1
        self.price_step = 0.01
        self.price_scale = 2
        self.availability = TradingSessionAvailability(
            available=True,
            reason="Основная сессия открыта",
            market_available=True,
            limit_available=True,
            session_key="2026-11-16:MAIN",
        )
        self.sent_orders: List[Dict[str, Any]] = []
        self.order_statuses: Dict[str, OrderResult] = {}
        self.active_orders: List[OrderResult] = []
        self.cancelled_ids: List[str] = []
        self.cancel_succeeds = True
        self.next_send_behavior: Optional[Tuple[bool, OrderStatus, float, Optional[str]]] = None
        self.rest_calls = 0

    @property
    def broker_id(self) -> str:
        return self._broker_id

    @property
    def broker_name(self) -> str:
        return f"Fake({self._broker_id})"

    def authenticate(self) -> bool:
        return True

    def get_balance(self, force_refresh: bool = False) -> Optional[AccountBalance]:
        self.rest_calls += 1
        return AccountBalance(available=self.balance_available, total=self.balance_available, broker=self._broker_id)

    def get_position(self, ticker: str, force_refresh: bool = False) -> Tuple[float, float]:
        self.rest_calls += 1
        return self.pos_qty, self.pos_avg

    def get_positions(self, force_refresh: bool = False) -> List[Position]:
        return []

    def place_market_order(self, ticker: str, side: OrderSide, quantity: int, client_order_id: Optional[str] = None) -> OrderResult:
        return self._place("market", ticker, side, quantity, self.price, client_order_id)

    def place_limit_order(self, ticker: str, side: OrderSide, quantity: int, price: float, client_order_id: Optional[str] = None) -> OrderResult:
        return self._place("limit", ticker, side, quantity, price, client_order_id)

    def _place(self, otype: str, ticker: str, side: OrderSide, quantity: int, price: float, cid: Optional[str]) -> OrderResult:
        oid = f"ord_{len(self.sent_orders) + 1}"
        cid_val = cid or f"cid_{oid}"
        self.sent_orders.append({
            "order_id": oid,
            "client_order_id": cid_val,
            "order_type": otype,
            "ticker": ticker,
            "side": side.value,
            "quantity": quantity,
            "price": price,
        })
        if self.next_send_behavior is not None:
            ok, status, exec_qty, err = self.next_send_behavior
            res = OrderResult(
                success=ok,
                order_id=oid,
                client_order_id=cid_val,
                status=status,
                executed_qty=exec_qty,
                avg_price=price,
                error_message=err,
                broker=self._broker_id,
            )
        else:
            res = OrderResult(
                success=True,
                order_id=oid,
                client_order_id=cid_val,
                status=OrderStatus.NEW,
                executed_qty=0.0,
                avg_price=price,
                broker=self._broker_id,
            )
        if res.success and res.status in (OrderStatus.FILLED, OrderStatus.PARTIALLY_FILLED) and res.executed_qty > 0:
            if side == OrderSide.BUY:
                self.pos_qty += float(res.executed_qty)
            else:
                self.pos_qty = max(0.0, self.pos_qty - float(res.executed_qty))
        if res.success and res.status in (OrderStatus.NEW, OrderStatus.PARTIALLY_FILLED):
            self.order_statuses[oid] = res
            self.order_statuses[cid_val] = res
            self.active_orders = [o for o in self.active_orders if o.order_id != oid] + [res]
        return res

    def cancel_order(self, order_id: str) -> bool:
        self.cancelled_ids.append(order_id)
        if not self.cancel_succeeds:
            return False
        st = self.order_statuses.get(order_id)
        if st:
            cancelled = OrderResult(
                success=True,
                order_id=st.order_id,
                client_order_id=st.client_order_id,
                status=OrderStatus.CANCELLED,
                executed_qty=st.executed_qty,
                avg_price=st.avg_price,
                broker=self._broker_id,
            )
            self.order_statuses[st.order_id] = cancelled
            if st.client_order_id:
                self.order_statuses[st.client_order_id] = cancelled
            self.active_orders = [o for o in self.active_orders if o.order_id != st.order_id]
        return True

    def get_order_status(self, order_id: str, client_order_id: Optional[str] = None) -> Optional[OrderResult]:
        return self.order_statuses.get(order_id) or (self.order_statuses.get(client_order_id) if client_order_id else None)

    def get_active_orders(self, ticker: Optional[str] = None) -> List[OrderResult]:
        return list(self.active_orders)

    def get_ticker_price(self, ticker: str) -> Optional[float]:
        self.rest_calls += 1
        return self.price

    def get_ticker_info(self, ticker: str) -> Optional[TickerInfo]:
        return TickerInfo(
            ticker=ticker,
            lot_size=self.lot_size,
            price_step=self.price_step,
            price_scale=self.price_scale,
        )

    def get_candles(self, ticker: str, interval_minutes: int = 5, count: int = 100) -> Optional[List[Dict[str, Any]]]:
        return []

    def get_trading_availability(self, ticker: Optional[str] = None, order_type: str = "market") -> TradingSessionAvailability:
        return self.availability


class TestDecimalAndScheduleHelpers(unittest.TestCase):
    def test_decimal_price_step_and_lot_alignment(self):
        self.assertEqual(adjust_price_to_step_decimal(100.1234, 0.05, 2), 100.10)
        self.assertEqual(adjust_price_to_step_decimal(100.126, 0.05, 2), 100.15)
        self.assertEqual(adjust_price_to_step_decimal(0.03476, 0.0005, 4), 0.035)
        self.assertEqual(adjust_price_to_step_decimal(0.0, 0.01, 2), 0.0)
        self.assertEqual(adjust_quantity_to_lot(25, 10), 20)
        self.assertEqual(adjust_quantity_to_lot(3, 10), 10)
        self.assertEqual(adjust_quantity_to_lot(0, 10), 0)

    def test_utc_and_msk_window_classification(self):
        # 02:30 UTC == 05:30 MSK -> Night closed
        key, mkt, lim, _ = classify_moex_msk_window(datetime(2026, 11, 16, 2, 30, tzinfo=timezone.utc))
        self.assertIn("NIGHT", key)
        self.assertFalse(mkt)
        self.assertFalse(lim)

        # 03:55 UTC == 06:55 MSK -> Morning auction (limit-only)
        key, mkt, lim, _ = classify_moex_msk_window(datetime(2026, 11, 16, 3, 55, tzinfo=timezone.utc))
        self.assertIn("MORNING_AUCTION", key)
        self.assertFalse(mkt)
        self.assertTrue(lim)

        # 08:00 UTC == 11:00 MSK -> Main session (market + limit)
        key, mkt, lim, _ = classify_moex_msk_window(datetime(2026, 11, 16, 8, 0, tzinfo=timezone.utc))
        self.assertIn("MAIN", key)
        self.assertTrue(mkt)
        self.assertTrue(lim)

        # 15:55 UTC == 18:55 MSK -> Clearing (limit-only)
        key, mkt, lim, _ = classify_moex_msk_window(datetime(2026, 11, 16, 15, 55, tzinfo=timezone.utc))
        self.assertIn("CLEARING", key)
        self.assertFalse(mkt)
        self.assertTrue(lim)

        # 17:30 UTC == 20:30 MSK -> Evening session (forced limit-only!)
        key, mkt, lim, _ = classify_moex_msk_window(datetime(2026, 11, 16, 17, 30, tzinfo=timezone.utc))
        self.assertIn("EVENING", key)
        self.assertFalse(mkt)
        self.assertTrue(lim)

    def test_parse_broker_datetime_msk_utc_bidirectional(self):
        # Explicit UTC 'Z'
        dt1 = parse_broker_datetime("2026-11-16T16:05:00Z")
        self.assertEqual(dt1, datetime(2026, 11, 16, 16, 5, tzinfo=timezone.utc))
        # Naive string treated as MSK (UTC+3) -> 19:05 MSK == 16:05 UTC
        dt2 = parse_broker_datetime("2026-11-16T19:05:00")
        self.assertEqual(dt2, datetime(2026, 11, 16, 16, 5, tzinfo=timezone.utc))
        # HH:MM string treated as MSK by default, and as UTC when default_tz=timezone.utc
        ref = datetime(2026, 11, 16, 10, 0, tzinfo=timezone.utc)
        dt3 = parse_broker_datetime("19:05", now_utc=ref)
        self.assertEqual(dt3, datetime(2026, 11, 16, 16, 5, tzinfo=timezone.utc))
        dt4 = parse_broker_datetime("20:50:00", now_utc=ref, default_tz=timezone.utc)
        self.assertEqual(dt4, datetime(2026, 11, 16, 20, 50, tzinfo=timezone.utc))
        # Boundary across UTC/MSK midnight (21:30 UTC == 00:30 MSK next day)
        ref_late_utc = datetime(2026, 11, 16, 21, 30, tzinfo=timezone.utc)
        dt5 = parse_broker_datetime("20:50:00", now_utc=ref_late_utc, default_tz=timezone.utc)
        self.assertEqual(dt5, datetime(2026, 11, 16, 20, 50, tzinfo=timezone.utc))

    def test_tinkoff_clearing_and_dealer_flags(self):
        adapter = TinkoffAdapter(api_token="test_token_1234567890")
        with patch("trading_bot.adapters.tinkoff_adapter.classify_moex_msk_window", return_value=("2026-11-16:MAIN", True, True, "Основная сессия")), \
             patch.object(adapter, "get_normalized_schedule", return_value={"sessions": [], "isWorkDay": True}), \
             patch.object(adapter, "get_trading_status", return_value={
                 "tradingStatus": "SECURITY_TRADING_STATUS_BREAK_IN_TRADING",
                 "apiTradeAvailableFlag": True,
                 "marketOrderAvailableFlag": False,
                 "limitOrderAvailableFlag": False,
             }):
            avail = get_market_availability(ticker="SBER", adapter=adapter, order_type="limit")
            self.assertFalse(avail.available)
            self.assertFalse(avail.limit_available)

        with patch("trading_bot.adapters.tinkoff_adapter.classify_moex_msk_window", return_value=("2026-11-16:MAIN", True, True, "Основная сессия")), \
             patch.object(adapter, "get_normalized_schedule", return_value={"sessions": [], "isWorkDay": True}), \
             patch.object(adapter, "get_trading_status", return_value={
                 "tradingStatus": "SECURITY_TRADING_STATUS_DEALER_NORMAL_TRADING",
                 "apiTradeAvailableFlag": True,
                 "marketOrderAvailableFlag": True,
                 "limitOrderAvailableFlag": True,
             }):
            avail = get_market_availability(ticker="SBER", adapter=adapter, order_type="limit")
            self.assertFalse(avail.available)
            self.assertTrue(avail.is_otc_blocked)

    def test_tinkoff_evening_session_and_schedule_date_matching(self):
        # 16:44:56 UTC == 19:44:56 MSK (evening session)
        evening_utc = datetime(2026, 11, 16, 16, 44, 56, tzinfo=timezone.utc)
        adapter = TinkoffAdapter(api_token="test_token_1234567890")
        adapter._auth_verified = True
        adapter.account_id = "acc_1"
        adapter._use_grpc = False

        # Even if TradingSchedules("MOEX") returned only daytime 10:00-18:40 MSK (no evening session),
        # live GetTradingStatus=NORMAL_TRADING during evening session must keep sessions consistent
        daytime_only_sessions = [{
            "start": datetime(2026, 11, 16, 7, 0, tzinfo=timezone.utc),
            "end": datetime(2026, 11, 16, 15, 40, tzinfo=timezone.utc),
            "status": "OPEN",
            "type": "Основная торговая сессия (MOEX)",
        }]
        with patch("trading_bot.adapters.tinkoff_adapter.datetime") as mock_dt, \
             patch.object(adapter, "get_normalized_schedule", return_value={"sessions": daytime_only_sessions, "isWorkDay": True}), \
             patch.object(adapter, "get_trading_status", return_value={
                 "tradingStatus": "SECURITY_TRADING_STATUS_NORMAL_TRADING",
                 "apiTradeAvailableFlag": True,
                 "marketOrderAvailableFlag": True,
                 "limitOrderAvailableFlag": True,
             }):
            mock_dt.now.return_value = evening_utc
            mock_dt.side_effect = lambda *a, **kw: datetime(*a, **kw)
            avail = get_market_availability(ticker="RAGR", adapter=adapter, order_type="market")
            self.assertFalse(avail.available)
            self.assertTrue(avail.limit_available)
            self.assertTrue(avail.limit_only)
            self.assertTrue(
                any(s["start"] <= evening_utc <= s["end"] and s["status"] == "OPEN" for s in (avail.sessions or []))
            )

        # _fetch_exchange_schedule must NOT pick tomorrow (2026-11-16T21:00:00Z -> 2026-11-17 MSK) as today
        with patch("trading_bot.adapters.tinkoff_adapter.datetime") as mock_dt, \
             patch.object(adapter, "_rest_post", return_value=(200, {
                 "exchanges": [{
                     "exchange": "MOEX",
                     "days": [{
                         "date": "2026-11-16T21:00:00Z",
                         "isTradingDay": True,
                         "startTime": "2026-11-17T07:00:00Z",
                         "endTime": "2026-11-17T15:40:00Z",
                     }],
                 }]
             }, "")):
            mock_dt.now.return_value = evening_utc
            mock_dt.fromisoformat.side_effect = datetime.fromisoformat
            mock_dt.side_effect = lambda *a, **kw: datetime(*a, **kw)
            sched = adapter._fetch_exchange_schedule("MOEX")
            self.assertIsNone(sched)

    def test_bcs_schedule_naive_utc_does_not_shift_minus_3h(self):
        adapter = BcsAdapter(refresh_token="dummy_refresh_token_over_20_chars")
        sched = {
            "isWorkDay": True,
            "dailySchedule": [
                {
                    "startDate": "2026-11-16T16:05:00",
                    "endDate": "2026-11-16T20:50:00",
                    "tradingSessionType": "Вечерняя торговая сессия",
                    "tradingSessionStatus": "OPEN",
                },
                {
                    "startDate": "2026-11-16T20:50:00",
                    "endDate": "2026-11-17T03:50:00",
                    "tradingSessionType": "Не рабочее время/Выходной/Праздник",
                    "tradingSessionStatus": "CLOSE",
                },
            ],
        }
        ref_utc = datetime(2026, 11, 16, 17, 50, 12, tzinfo=timezone.utc)
        norm = adapter._normalize_schedule_data(sched, now_utc=ref_utc)
        self.assertEqual(len(norm), 2)
        self.assertEqual(norm[0]["start"], datetime(2026, 11, 16, 16, 5, tzinfo=timezone.utc))
        self.assertEqual(norm[0]["end"], datetime(2026, 11, 16, 20, 50, tzinfo=timezone.utc))
        self.assertEqual(norm[1]["status"], "CLOSED")

        with patch("trading_bot.adapters.bcs_adapter.datetime") as mock_dt, \
             patch.object(adapter, "get_trading_schedule", return_value=sched):
            mock_dt.now.return_value = ref_utc
            mock_dt.side_effect = lambda *a, **kw: datetime(*a, **kw)
            avail = adapter.get_trading_availability("SGZH", order_type="market")
            self.assertFalse(avail.available)
            self.assertTrue(avail.limit_available)
            self.assertIn("Вечерняя торговая сессия", avail.reason)

        # Also verify pure HH:MM:SS UTC strings returned by BCS API (e.g. "20:50:00".."01:00:00")
        sched_hhmmss = {
            "isWorkDay": True,
            "dailySchedule": [
                {
                    "startDate": "16:05:00",
                    "endDate": "20:50:00",
                    "tradingSessionType": "Вечерняя торговая сессия",
                    "tradingSessionStatus": "OPEN",
                },
                {
                    "startDate": "20:50:00",
                    "endDate": "01:00:00",
                    "tradingSessionType": "Не рабочее время/Выходной/Праздник",
                    "tradingSessionStatus": "CLOSE",
                },
            ],
        }
        norm_hhmmss = adapter._normalize_schedule_data(sched_hhmmss, now_utc=ref_utc)
        self.assertEqual(len(norm_hhmmss), 2)
        self.assertEqual(norm_hhmmss[0]["start"], datetime(2026, 11, 16, 16, 5, tzinfo=timezone.utc))
        self.assertEqual(norm_hhmmss[0]["end"], datetime(2026, 11, 16, 20, 50, tzinfo=timezone.utc))
        self.assertEqual(norm_hhmmss[1]["start"], datetime(2026, 11, 16, 20, 50, tzinfo=timezone.utc))
        self.assertEqual(norm_hhmmss[1]["end"], datetime(2026, 11, 17, 1, 0, tzinfo=timezone.utc))
        self.assertEqual(norm_hhmmss[1]["status"], "CLOSED")

        with patch("trading_bot.adapters.bcs_adapter.datetime") as mock_dt, \
             patch.object(adapter, "get_trading_schedule", return_value=sched_hhmmss):
            mock_dt.now.return_value = ref_utc
            mock_dt.side_effect = lambda *a, **kw: datetime(*a, **kw)
            avail_hhmmss = adapter.get_trading_availability("SGZH", order_type="limit")
            self.assertTrue(avail_hhmmss.available)
            self.assertTrue(avail_hhmmss.limit_available)
            self.assertIn("Вечерняя торговая сессия", avail_hhmmss.reason)


class TestMartingaleBotCore(unittest.TestCase):
    @contextlib.contextmanager
    def _isolated_dir(self):
        prev_cwd = os.getcwd()
        with tempfile.TemporaryDirectory() as tmpdir:
            os.chdir(tmpdir)
            try:
                yield tmpdir
            finally:
                os.chdir(prev_cwd)

    def _create_bot(self, tmpdir: str, fake_adapter: FakeBrokerAdapter, order_type: str = "market") -> martingale_v3.LongBot:
        cfg = {
            "id": "test_bot_1",
            "name": "TestLongBot",
            "ticker": "SBER",
            "broker": "bcs",
            "E": 50000.0,
            "P": 2.0,
            "Z": 1.0,
            "C": 0.8,
            "orderType": order_type,
            "startAmount": 5000.0,
            "workdir": tmpdir,
        }
        with patch.object(martingale_v3.ExchangeAdapterFactory, "create", return_value=fake_adapter), \
             patch.object(martingale_v3.LongBot, "start_bcs_websocket", return_value=None):
            bot = martingale_v3.LongBot(config=cfg, token="dummy_refresh_token_over_20_chars", bot_id="test_bot_1", workdir=tmpdir)
        bot.paper_mode = False
        bot.preflight_passed = True
        bot.free_cash = 100000.0
        bot._last_cash_check_time = 9e18  # bypass live balance rest spam inside tight tick unit tests
        return bot

    def test_session_mode_switching_and_3_rejects(self):
        fake = FakeBrokerAdapter()
        with self._isolated_dir() as tmpdir:
            bot = self._create_bot(tmpdir, fake, order_type="market")
            self.assertEqual(bot.effective_order_type(), "market")

            # 1. Evening limit-only session switches market -> limit automatically
            bot._sync_session_order_mode(TradingSessionAvailability(
                available=True,
                reason="Вечерняя сессия (19:05–23:50 МСК)",
                market_available=False,
                limit_available=True,
                session_key="2026-11-16:EVENING",
            ))
            self.assertEqual(bot.effective_order_type(), "limit")

            # 2. Next morning session with market_available=True switches back to market
            bot._sync_session_order_mode(TradingSessionAvailability(
                available=True,
                reason="Основная сессия",
                market_available=True,
                limit_available=True,
                session_key="2026-11-17:MAIN",
            ))
            self.assertEqual(bot.effective_order_type(), "market")

            # 3. Non-mode rejects (insufficient funds, qualification) do NOT increment 3-reject counter
            self.assertFalse(bot._record_market_order_reject_if_applicable("Недостаточно средств на счёте (код 12)"))
            self.assertFalse(bot._record_market_order_reject_if_applicable("30079: Требуется тестирование квалификации"))
            self.assertEqual(bot._market_reject_count, 0)

            # 4. Two mode rejects keep market; 3rd switches to limit for session; fill/session resets counter
            self.assertFalse(bot._record_market_order_reject_if_applicable("Рыночные заявки запрещены в текущей фазе"))
            self.assertEqual(bot._market_reject_count, 1)
            self.assertEqual(bot.effective_order_type(), "market")

            self.assertFalse(bot._record_market_order_reject_if_applicable("market order not allowed"))
            self.assertEqual(bot._market_reject_count, 2)
            self.assertEqual(bot.effective_order_type(), "market")

            self.assertTrue(bot._record_market_order_reject_if_applicable("OrdRejReason=11 only limit orders"))
            self.assertEqual(bot._market_reject_count, 3)
            self.assertEqual(bot.effective_order_type(), "limit")

            bot._reset_market_reject_counter_on_fill()
            self.assertEqual(bot._market_reject_count, 0)

    def test_night_block_and_closed_schedule_suppresses_rest(self):
        fake = FakeBrokerAdapter()
        with self._isolated_dir() as tmpdir:
            bot = self._create_bot(tmpdir, fake, order_type="market")
            # Night window: 22:00 UTC (01:00 MSK)
            night_dt = datetime(2026, 11, 16, 22, 0, tzinfo=timezone.utc)
            self.assertTrue(bot._is_rest_night_blocked(night_dt))
            self.assertFalse(bot._rest_request_allowed(night_dt))

            # Closed schedule cache during daytime (08:30 UTC) also blocks non-forced REST
            day_dt = datetime(2026, 11, 16, 8, 30, tzinfo=timezone.utc)
            bot._trading_schedule_cache = {
                "sessions": [{
                    "start": datetime(2026, 11, 16, 10, 0, tzinfo=timezone.utc),
                    "end": datetime(2026, 11, 16, 15, 0, tzinfo=timezone.utc),
                    "status": "OPEN",
                }]
            }
            bot._trading_schedule_cache_key = ("TQBR", "SBER", "2026-11-16")
            self.assertEqual(bot._cached_schedule_has_open_session(day_dt), False)
            self.assertFalse(bot._rest_request_allowed(day_dt))

    def test_check_schedule_does_not_lock_out_on_incomplete_sessions(self):
        fake = FakeBrokerAdapter()
        evening_dt = datetime(2026, 11, 16, 16, 44, 56, tzinfo=timezone.utc)
        # Simulates an adapter returning live limit_available=True during evening session,
        # while sessions only lists daytime 10:00-18:40 MSK (or empty [])
        fake.availability = TradingSessionAvailability(
            available=False,
            reason="Т-Банк API: RAGR (вечерняя торговая сессия (19:05–23:50 МСК)) — рыночные заявки недоступны, разрешены только лимитные",
            market_available=False,
            limit_available=True,
            session_key="2026-11-16:EVENING",
            sessions=[{
                "start": datetime(2026, 11, 16, 7, 0, tzinfo=timezone.utc),
                "end": datetime(2026, 11, 16, 15, 40, tzinfo=timezone.utc),
                "status": "OPEN",
            }],
        )
        with self._isolated_dir() as tmpdir:
            bot = self._create_bot(tmpdir, fake, order_type="market")
            current_now = [evening_dt]

            class FixedDatetime(datetime):
                @classmethod
                def now(cls, tz=None):
                    dt = current_now[0]
                    return dt.astimezone(tz) if tz is not None else dt

            with patch("martingale_v3.datetime", FixedDatetime):
                # Tick 1: switches to limit and returns True
                ok1, reason1 = bot.check_schedule()
                self.assertTrue(ok1, f"Expected Tick 1 open, got closed: {reason1}")
                self.assertEqual(bot.effective_order_type(), "limit")

                # Tick 2 (3 seconds later): must STILL return True, not lock out via schedule cache!
                bot._avail_cache = None
                current_now[0] = datetime(2026, 11, 16, 16, 44, 59, tzinfo=timezone.utc)
                ok2, reason2 = bot.check_schedule()
                self.assertTrue(ok2, f"Expected Tick 2 open, got closed: {reason2}")
                self.assertTrue(bot._rest_request_allowed(current_now[0]))

    @staticmethod
    def _fixed_daytime_datetime(fixed_dt: datetime = datetime(2026, 11, 16, 10, 0, 0, tzinfo=timezone.utc)):
        class FixedDatetime(datetime):
            @classmethod
            def now(cls, tz=None):
                return fixed_dt.astimezone(tz) if tz is not None else fixed_dt
        return FixedDatetime

    def test_pending_averaging_order_blocks_duplicates_and_cancels_before_tp(self):
        fake = FakeBrokerAdapter(price=100.0)
        fake.lot_size = 1
        fake.price_step = 0.05
        with self._isolated_dir() as tmpdir, patch("martingale_v3.datetime", self._fixed_daytime_datetime()):
            bot = self._create_bot(tmpdir, fake, order_type="limit")
            # Existing step-0 open position: 10 shares @ 100.00 (in both bot and broker)
            bot.position_open = True
            bot.current_step = 0
            bot.current_quantity = 10
            bot.average_price = 100.0
            bot.current_invested = 1000.0
            bot.last_trade_price = 100.0
            bot.last_trade_quantity = 10
            fake.pos_qty = 10.0
            fake.pos_avg = 100.0

            # Drop to 97.52 (< 98.0 drop threshold): places NEW limit buy at 97.50 (rounded to step 0.05), stays pending
            fake.price = 97.52
            fake.next_send_behavior = (True, OrderStatus.NEW, 0.0, None)
            with patch.object(bot, "check_schedule", return_value=(True, "MAIN")), \
                 patch("time.sleep", return_value=None):
                bot.run_tick()

            self.assertEqual(len(fake.sent_orders), 1)
            self.assertEqual(fake.sent_orders[0]["side"], "BUY")
            self.assertEqual(fake.sent_orders[0]["price"], 97.50)
            self.assertIsNotNone(bot.pending_averaging_order)
            # Must NOT pretend unfilled order executed
            self.assertEqual(bot.current_step, 0)
            self.assertEqual(bot.current_quantity, 10)
            self.assertEqual(bot.current_invested, 1000.0)

            # Second tick still below drop_price: NO duplicate averaging buy!
            with patch.object(bot, "check_schedule", return_value=(True, "MAIN")):
                bot.run_tick()
            self.assertEqual(len(fake.sent_orders), 1)

            # Price rallies to TP (101.50 >= 101.00): if cancel fails, TP MUST NOT be sent
            fake.price = 101.50
            fake.cancel_succeeds = False
            with patch.object(bot, "check_schedule", return_value=(True, "MAIN")), \
                 patch("time.sleep", return_value=None):
                bot.run_tick()
            self.assertEqual(len(fake.sent_orders), 1)  # No SELL placed because cancel wasn't confirmed

            # Now cancel succeeds and next send fills TP immediately -> cancels buy first, then sells actual 10 shares
            fake.cancel_succeeds = True
            fake.next_send_behavior = (True, OrderStatus.FILLED, 10.0, None)
            with patch.object(bot, "check_schedule", return_value=(True, "MAIN")), \
                 patch("time.sleep", return_value=None):
                bot.run_tick()
            self.assertEqual(len(fake.sent_orders), 2)
            self.assertEqual(fake.sent_orders[1]["side"], "SELL")
            self.assertEqual(fake.sent_orders[1]["quantity"], 10)
            self.assertIsNone(bot.pending_averaging_order)
            self.assertFalse(bot.position_open)
            self.assertEqual(bot.cycles_completed, 1)

    def test_variant_b_partial_tp_preserves_grid_anchors_and_scales_next_buy(self):
        fake = FakeBrokerAdapter(price=100.0)
        fake.lot_size = 1
        fake.price_step = 0.01
        with self._isolated_dir() as tmpdir, patch("martingale_v3.datetime", self._fixed_daytime_datetime()):
            bot = self._create_bot(tmpdir, fake, order_type="limit")
            # Suppose Step 1 is already active: 10 shares @ avg 99.0, last buy was 5 shares @ 98.0
            bot.position_open = True
            bot.current_step = 1
            bot.current_quantity = 10
            bot.average_price = 99.0
            bot.current_invested = 990.0
            bot.last_trade_price = 98.0
            bot.last_trade_quantity = 5
            fake.pos_qty = 10.0
            fake.pos_avg = 99.0

            # Price hits TP (100.50 >= 99.99): places limit SELL 10 shares, partially filled 4 shares immediately
            fake.price = 100.50
            fake.next_send_behavior = (True, OrderStatus.PARTIALLY_FILLED, 4.0, None)
            with patch.object(bot, "check_schedule", return_value=(True, "MAIN")), \
                 patch("time.sleep", return_value=None):
                bot.run_tick()

            self.assertTrue(bot.position_open)
            self.assertIsNotNone(bot.pending_tp_order)
            self.assertEqual(bot.current_quantity, 6)
            self.assertAlmostEqual(bot.current_invested, 594.0, places=2)
            # Variant B invariants preserved:
            self.assertEqual(bot.average_price, 99.0)
            self.assertEqual(bot.current_step, 1)
            self.assertEqual(bot.last_trade_price, 98.0)
            self.assertEqual(bot.last_trade_quantity, 5)
            # Partial realized profit: 4 * (100.50 - 99.0) = 6.0
            self.assertAlmostEqual(bot.total_realized_profit, 6.0, places=2)

            # Price drops to 95.90 (<= last_trade_price * 0.98 = 96.04):
            # Must cancel pending_tp_order FIRST and place averaging buy sized proportionally
            # effective_ref_qty = min(last_trade_quantity=5, current_quantity=6) = 5 -> last_cost = 5 * 98 = 490 -> C*last_cost = 392 -> 4 shares @ 95.90
            fake.price = 95.90
            fake.next_send_behavior = (True, OrderStatus.NEW, 0.0, None)
            with patch.object(bot, "check_schedule", return_value=(True, "MAIN")), \
                 patch("time.sleep", return_value=None):
                bot.run_tick()

            self.assertIsNone(bot.pending_tp_order)
            self.assertEqual(len(fake.sent_orders), 2)
            self.assertEqual(fake.sent_orders[1]["side"], "BUY")
            self.assertEqual(fake.sent_orders[1]["quantity"], 4)
            self.assertIsNotNone(bot.pending_averaging_order)

    def test_step_0_chasing_and_no_phantom_profit_on_new_tp(self):
        fake = FakeBrokerAdapter(price=100.0)
        with self._isolated_dir() as tmpdir, patch("martingale_v3.datetime", self._fixed_daytime_datetime()):
            bot = self._create_bot(tmpdir, fake, order_type="limit")
            bot.position_open = True
            bot.current_step = 0
            bot.current_quantity = 5
            bot.average_price = 100.0
            bot.current_invested = 500.0
            bot.last_trade_price = 100.0
            bot.last_trade_quantity = 5
            fake.pos_qty = 5.0
            fake.pos_avg = 100.0

            # Limit TP stays NEW (status 0) -> must NOT close cycle or record profit
            fake.price = 101.20
            fake.next_send_behavior = (True, OrderStatus.NEW, 0.0, None)
            with patch.object(bot, "check_schedule", return_value=(True, "MAIN")), \
                 patch("time.sleep", return_value=None):
                bot.run_tick()

            self.assertTrue(bot.position_open)
            self.assertEqual(bot.cycles_completed, 0)
            self.assertEqual(bot.total_realized_profit, 0.0)
            self.assertIsNotNone(bot.pending_tp_order)

            # Verify Step 0 chasing invokes wait_for_limit_order_with_price_check and resets reject counter on fill
            fake2 = FakeBrokerAdapter(price=100.0)
            with self._isolated_dir() as tmpdir2:
                bot2 = self._create_bot(tmpdir2, fake2, order_type="limit")
                bot2._market_reject_count = 2
                fake2.pos_qty = 0.0
                fake2.price = 100.0
                fake2.next_send_behavior = (True, OrderStatus.NEW, 0.0, None)
                with patch.object(bot2, "wait_for_limit_order_with_price_check", return_value=(True, 25, 100.05, "FILLED")) as mock_wait, \
                     patch.object(bot2, "_broker_get_position", side_effect=[(0.0, 0.0), (25.0, 100.05)]), \
                     patch("time.sleep", return_value=None):
                    bot2.execute_start_trade(100.0)

                mock_wait.assert_called_once()
                self.assertTrue(bot2.position_open)
                self.assertEqual(bot2.current_step, 0)
                self.assertEqual(bot2.current_quantity, 25)
                self.assertEqual(bot2._market_reject_count, 0)

    def test_closed_cache_preserves_reason_dedup_and_fmt_price(self):
        fake = FakeBrokerAdapter()
        closed_dt = datetime(2026, 11, 16, 18, 0, 0, tzinfo=timezone.utc)
        fake.availability = TradingSessionAvailability(
            available=False,
            reason="БКС API: 'Не рабочее время/Выходной/Праздник' (CLOSE)",
            market_available=False,
            limit_available=False,
            session_key="2026-11-16:EVENING:CLOSED",
            sessions=[{
                "start": datetime(2026, 11, 16, 7, 0, tzinfo=timezone.utc),
                "end": datetime(2026, 11, 16, 15, 40, tzinfo=timezone.utc),
                "status": "OPEN",
            }],
        )
        with self._isolated_dir() as tmpdir:
            bot = self._create_bot(tmpdir, fake, order_type="market")
            self.assertEqual(bot._fmt_price(0.8277), "0.8277")
            bot.scale = 4
            self.assertEqual(bot._fmt_price(0.83), "0.8300")

            f = martingale_v3.DedupFilter(flush_interval=60)
            self.assertEqual(
                f._normalize_message("сейчас 06:04:12 цена 0.8277"),
                "сейчас XX:XX:XX цена X.XX",
            )

            class FixedDatetime(datetime):
                @classmethod
                def now(cls, tz=None):
                    return closed_dt.astimezone(tz) if tz is not None else closed_dt

            with patch("martingale_v3.datetime", FixedDatetime):
                ok1, reason1 = bot.check_schedule()
                self.assertFalse(ok1)
                self.assertIn("Не рабочее время", reason1)

                # Simulate 15s avail cache expiry within 180s schedule cache window
                bot._avail_cache = None
                ok2, reason2 = bot.check_schedule()
                self.assertFalse(ok2)
                self.assertEqual(reason2, reason1)

                # run_tick logs once on entry, then suppresses identical schedule logs for 30 min
                with patch.object(martingale_v3.logger, "info") as mock_info:
                    bot.run_tick()
                    bot.run_tick()
                    sched_logs = [c for c in mock_info.call_args_list if "Торги на MOEX TQBR" in str(c)]
                    self.assertEqual(len(sched_logs), 1)


class TestMultikBaseBotCore(unittest.TestCase):
    def test_multik_session_mode_3_rejects_and_night_rest_block(self):
        fake = FakeBrokerAdapter(price=100.0)
        with tempfile.TemporaryDirectory() as tmpdir:
            bot = BCSBaseBot(
                refresh_token="dummy_refresh_token_over_20_chars",
                order_type="market",
                clear_console=False,
                workdir=tmpdir,
                adapter=fake,
                broker="tinkoff",
            )
            bot.ticker = "SBER"
            self.assertEqual(bot.effective_order_type(), "market")

            # Evening session forces limit immediately without waiting for 3 rejects
            bot._sync_session_order_mode(TradingSessionAvailability(
                available=True,
                reason="Вечерняя сессия (19:05–23:50 МСК)",
                market_available=False,
                limit_available=True,
                session_key="2026-11-16:EVENING",
            ))
            self.assertEqual(bot.effective_order_type(), "limit")

            # Next day main session restores market
            bot._sync_session_order_mode(TradingSessionAvailability(
                available=True,
                reason="Основная сессия",
                market_available=True,
                limit_available=True,
                session_key="2026-11-17:MAIN",
            ))
            self.assertEqual(bot.effective_order_type(), "market")

            # Non-mode error ignored; 3 mode rejects switch to limit
            bot._handle_sync_order_reject("BUY", 1, None, False, False, "Недостаточно средств [12]", is_limit=False)
            self.assertEqual(bot._market_reject_count, 0)
            bot._handle_sync_order_reject("BUY", 1, None, False, False, "Рыночные заявки запрещены", is_limit=False)
            bot._handle_sync_order_reject("BUY", 1, None, False, False, "only limit orders", is_limit=False)
            self.assertEqual(bot.effective_order_type(), "market")
            bot._handle_sync_order_reject("BUY", 1, None, False, False, "OrdRejReason=11", is_limit=False)
            self.assertEqual(bot.effective_order_type(), "limit")

            # Night block 21:00-03:00 UTC (22:30 UTC == 01:30 MSK)
            self.assertTrue(bot._is_rest_night_blocked(datetime(2026, 11, 16, 22, 30, tzinfo=timezone.utc)))
            self.assertFalse(bot._is_rest_night_blocked(datetime(2026, 11, 16, 8, 30, tzinfo=timezone.utc)))


class TestFinamAndLoggingFixes(unittest.TestCase):
    def test_finam_broker_name_and_client_order_id_20char_resolution(self):
        from trading_bot.adapters.finam_adapter import FinamAdapter

        adapter = FinamAdapter(api_token="finam_secret_token_over_20_chars", client_id="2093429")
        # Before authentication, must not prematurely claim REST
        self.assertEqual(adapter.broker_name, "Финам (Trade API)")
        adapter._auth_verified = True
        self.assertEqual(adapter.broker_name, "Финам (Trade API REST)")
        adapter._use_grpc = True
        self.assertEqual(adapter.broker_name, "Финам (Trade API gRPC)")

        # 36-char UUID sent by martingale_v3 vs 20-char normalized cid stored on Finam
        full_uuid = "a1b2c3d4-e5f6-7890-abcd-ef1234567890"
        short_cid = FinamAdapter._normalize_client_order_id(full_uuid)
        self.assertEqual(short_cid, "a1b2c3d4e5f67890abcd")
        self.assertEqual(len(short_cid), 20)

        adapter.record_order_mapping("987654321", short_cid)
        self.assertEqual(adapter._resolve_exchange_order_id(full_uuid), "987654321")
        self.assertEqual(adapter._resolve_exchange_order_id(short_cid), "987654321")
        self.assertEqual(adapter._resolve_exchange_order_id("", client_order_id=full_uuid), "987654321")

        # REST fallback lookup by unmapped full 36-char UUID must match 20-char client_order_id returned by Finam
        adapter._use_grpc = False
        full_uuid_rest = "b2c3d4e5-f678-90ab-cdef-1234567890ab"

        class _FakeResp:
            status_code = 200
            text = '{"orders": [{"order_id": "555111", "client_order_id": "b2c3d4e5f67890abcdef", "status": "ORDER_STATUS_FILLED", "executed_quantity": "11", "average_price": "45.03"}]}'

            def json(self):
                import json as _json
                return _json.loads(self.text)

        with patch.object(adapter, "authenticate", return_value=True), \
             patch.object(adapter, "_request_api", side_effect=[None, _FakeResp()]):
            st = adapter.get_order_status(full_uuid_rest, client_order_id=full_uuid_rest)
            self.assertIsNotNone(st)
            self.assertEqual(st.order_id, "555111")
            self.assertEqual(st.status, OrderStatus.FILLED)
            self.assertEqual(st.executed_qty, 11.0)

    def test_finam_late_trading_evening_availability(self):
        from trading_bot.adapters.finam_adapter import FinamAdapter

        adapter = FinamAdapter(api_token="finam_secret_token_over_20_chars", client_id="2093429")
        # 16:46:22 UTC == 19:46:22 MSK (evening LATE_TRADING session)
        evening_utc = datetime(2026, 11, 16, 16, 46, 22, tzinfo=timezone.utc)
        sched = {
            "symbol": "DELI@MISX",
            "sessions": [{
                "type": "LATE_TRADING",
                "start": "2026-11-16T16:05:00Z",
                "end": "2026-11-16T20:50:00Z",
            }],
        }
        with patch("trading_bot.adapters.finam_adapter.datetime") as mock_dt, \
             patch.object(adapter, "get_trading_schedule", return_value=sched):
            mock_dt.now.return_value = evening_utc
            mock_dt.side_effect = lambda *a, **kw: datetime(*a, **kw)

            avail_mkt = get_market_availability(ticker="DELI", adapter=adapter, order_type="market")
            self.assertFalse(avail_mkt.available)
            self.assertFalse(avail_mkt.market_available)
            self.assertTrue(avail_mkt.limit_available)
            self.assertTrue(avail_mkt.limit_only)

            avail_lim = get_market_availability(ticker="DELI", adapter=adapter, order_type="limit")
            self.assertTrue(avail_lim.available)
            self.assertTrue(avail_lim.limit_available)

    def test_external_adapter_and_subscriber_info_logs_visible_and_masked(self):
        import io
        import logging

        martingale_v3.configure_external_loggers()
        buf = io.StringIO()
        prev_stream = martingale_v3.console_handler.stream
        martingale_v3.console_handler.setStream(buf)
        try:
            finam_log = logging.getLogger("FinamAdapter")
            tb_log = logging.getLogger("TradingBot")
            factory_log = logging.getLogger("AdapterFactory")

            # Must have exactly one StreamHandler (non-file) so WARNINGs are never duplicated
            for lg in (finam_log, tb_log, factory_log):
                stream_handlers = [
                    h for h in lg.handlers
                    if isinstance(h, logging.StreamHandler) and not isinstance(h, logging.FileHandler)
                ]
                self.assertEqual(len(stream_handlers), 1, f"Duplicate console handlers on {lg.name}")

            finam_log.info("🔑 [Финам gRPC] Авторизация успешна")
            tb_log.info("🔗 [Финам gRPC Stream] SubscribeQuote активен")
            factory_log.info("🔌 Инициализирован коннектор Финам (Trade API)")
            finam_log.warning("Bearer super_secret_token_value_12345")

            output = buf.getvalue()
            self.assertIn("Авторизация успешна", output)
            self.assertIn("SubscribeQuote активен", output)
            self.assertIn("Инициализирован коннектор Финам", output)
            self.assertNotIn("super_secret_token_value_12345", output)
            self.assertIn("Bearer ***MASKED***", output)
            self.assertEqual(output.count("Bearer ***MASKED***"), 1)
        finally:
            martingale_v3.console_handler.setStream(prev_stream)

    def test_stream_price_source_preserved_in_get_current_price(self):
        fake = FakeBrokerAdapter(broker_id_val="finam", price=45.05)
        fake._cached_stream_price = 45.05
        fake._cached_stream_price_time = 9e18
        with tempfile.TemporaryDirectory() as tmpdir:
            prev_cwd = os.getcwd()
            os.chdir(tmpdir)
            try:
                cfg = {
                    "id": "test_finam_bot",
                    "name": "TestFinamBot",
                    "ticker": "DELI",
                    "broker": "bcs",  # Avoid starting real FinamStreamSubscriber thread in __init__
                    "E": 1000.0,
                    "P": 1.5,
                    "Z": 0.5,
                    "C": 0.8,
                    "orderType": "limit",
                    "workdir": tmpdir,
                }
                with patch.object(martingale_v3.ExchangeAdapterFactory, "create", return_value=fake), \
                     patch.object(martingale_v3.LongBot, "start_bcs_websocket", return_value=None):
                    bot = martingale_v3.LongBot(config=cfg, token="dummy_refresh_token_over_20_chars", bot_id="test_finam_bot", workdir=tmpdir)

                class _FakeStream:
                    is_connected = True

                bot.finam_ws_client = _FakeStream()
                bot.cached_price = 45.05
                bot.price_source = "finam_ws"
                bot._stream_price_update_time = __import__("time").time()

                p = bot.get_current_price()
                self.assertEqual(p, 45.05)
                self.assertEqual(bot.price_source, "finam_ws")

                # Even with force_refresh=True, fresh stream cache on adapter preserves finam_ws
                p2 = bot.get_current_price(force_refresh=True)
                self.assertEqual(p2, 45.05)
                self.assertEqual(bot.price_source, "finam_ws")
            finally:
                os.chdir(prev_cwd)


class TestP0P1P2BotFixes(unittest.TestCase):
    def _create_base_bot(self, tmpdir: str, fake: FakeBrokerAdapter, broker: str = "bcs") -> BCSBaseBot:
        bot = BCSBaseBot(
            refresh_token="dummy_refresh_token_over_20_chars",
            order_type="limit",
            clear_console=False,
            workdir=tmpdir,
            adapter=fake,
            broker=broker,
        )
        bot.ticker = "SBER"
        bot.lot_size = 1
        bot.price_step = 0.01
        bot.price_scale = 2
        bot.cached_price = fake.price
        return bot

    def _create_ma_bot(self, tmpdir: str, fake: FakeBrokerAdapter, trade_mode: str = "both") -> Any:
        from trading_bot.ma_bot import MABot
        with patch.object(MABot, "_load_historical_candles", return_value=None), \
             patch.object(MABot, "start_candle_subscription", return_value=None):
            bot = MABot(
                refresh_token="dummy_refresh_token_over_20_chars",
                ticker="SBER",
                fast_period=9,
                slow_period=21,
                interval_minutes=15,
                max_position_percent=50.0,
                trade_mode=trade_mode,
                order_type="limit",
                clear_console=False,
                strategies=["ma_cross", "macd"],
                use_ma=True,
                use_macd=True,
                adverse_exit_percent=0.7,
                use_bias=True,
                use_candle_subscription=False,
                candle_timeframe="M15",
                bot_id="test_ma_p012",
                name="TestMABot",
                workdir=tmpdir,
                adapter=fake,
                broker="bcs",
            )
        bot.available_cash = 100000.0
        bot.free_cash = 100000.0
        bot.cached_price = fake.price
        return bot

    def test_p0_partial_fill_timeout_registers_remainder_and_keeps_unconfirmed_cancel(self):
        import time as _t
        fake = FakeBrokerAdapter(price=100.0)
        with tempfile.TemporaryDirectory() as tmpdir:
            bot = self._create_base_bot(tmpdir, fake)
            # 1) Opening BUY partially filled 4/10, 125s elapsed -> cancel & register PARTIAL_FILL_REMAINDER for 6 shares
            bot.position_open = True
            bot.current_quantity = 4.0
            bot.average_price = 100.0
            oid = "cid_partial_buy_1"
            bot._register_active_order(oid, order_id="exch_pb_1", meta={
                "side": "buy",
                "quantity": 10,
                "orig_quantity": 10,
                "price": 100.0,
                "is_short": False,
                "is_closing": False,
                "applied_qty": 4.0,
            })
            bot._active_order_meta[oid]["partial_fill_at"] = _t.time() - 125.0
            bot._order_creation_time[oid] = _t.time() - 130.0
            res_part = OrderResult(
                success=True,
                order_id="exch_pb_1",
                client_order_id=oid,
                status=OrderStatus.PARTIALLY_FILLED,
                executed_qty=4.0,
                avg_price=100.0,
                broker="bcs",
            )
            fake.order_statuses[oid] = res_part
            fake.order_statuses["exch_pb_1"] = res_part
            fake.active_orders = [res_part]
            fake.pos_qty = 4.0
            fake.pos_avg = 100.0

            bot.reconcile_active_orders(force=True)
            self.assertNotIn(oid, bot.active_orders)
            self.assertIsNotNone(bot.deferred_order)
            self.assertEqual(bot.deferred_order["reason"], "PARTIAL_FILL_REMAINDER")
            self.assertEqual(bot.deferred_order["side"], "buy")
            self.assertEqual(bot.deferred_order["quantity"], 6)
            self.assertFalse(bot.deferred_order["is_closing"])

            # 2) If cancel_order fails while order is still active on exchange, do NOT remove from active_orders
            oid2 = "cid_partial_close_2"
            bot.deferred_order = None
            bot.position_open = True
            bot.current_quantity = 6.0
            bot._register_active_order(oid2, order_id="exch_pc_2", meta={
                "side": "sell",
                "quantity": 6,
                "orig_quantity": 6,
                "price": 101.0,
                "is_short": False,
                "is_closing": True,
                "applied_qty": 2.0,
            })
            bot._active_order_meta[oid2]["partial_fill_at"] = _t.time() - 125.0
            bot._order_creation_time[oid2] = _t.time() - 130.0
            res_part2 = OrderResult(
                success=True,
                order_id="exch_pc_2",
                client_order_id=oid2,
                status=OrderStatus.PARTIALLY_FILLED,
                executed_qty=2.0,
                avg_price=101.0,
                broker="bcs",
            )
            fake.order_statuses[oid2] = res_part2
            fake.order_statuses["exch_pc_2"] = res_part2
            fake.active_orders = [res_part2]
            fake.cancel_succeeds = False

            bot.reconcile_active_orders(force=True)
            self.assertIn(oid2, bot.active_orders)
            self.assertIsNone(bot.deferred_order)
            self.assertFalse(bot._is_order_cancelled_by_bot(oid2, "exch_pc_2"))

    def test_p0_chasing_strict_5_of_5_and_bot_cancel_race_guard(self):
        import json as _json
        fake = FakeBrokerAdapter(price=100.0)
        with tempfile.TemporaryDirectory() as tmpdir:
            bot = self._create_base_bot(tmpdir, fake)
            for expected_attempt in range(1, 6):
                bot._register_deferred_order({"side": "buy", "price": 100.0, "quantity": 5}, reason="LIMIT_CHASE_TIMEOUT")
                self.assertIsNotNone(bot.deferred_order)
                self.assertEqual(bot.deferred_order["chases_count"], expected_attempt)
            # 6th attempt must stop cleanly at 5/5 (never 6/5)
            bot._register_deferred_order({"side": "buy", "price": 100.0, "quantity": 5}, reason="LIMIT_CHASE_TIMEOUT")
            self.assertIsNone(bot.deferred_order)
            self.assertEqual(bot._last_chase_count, 0)

            # Bot cancel race guard: WS status=4 arriving after bot cancel does NOT emit SESSION_END_CANCELLED
            cid_bot = "cid_bot_cancelled_1"
            bot._register_active_order(cid_bot, order_id="exch_bc_1", meta={"side": "buy", "quantity": 5, "price": 100.0})
            bot._mark_order_cancelled_by_bot(cid_bot, "exch_bc_1", meta=bot._active_order_meta[cid_bot])
            bot._on_orders_message(None, _json.dumps({
                "clientOrderId": cid_bot,
                "data": {"orderId": "exch_bc_1", "clientOrderId": cid_bot, "ticker": "SBER", "orderStatus": 4, "orderQuantity": 5, "executedQuantity": 0},
            }))
            self.assertIsNone(bot.deferred_order)

            # Exchange-initiated cancel (not cancelled by bot) DOES register SESSION_END_CANCELLED
            cid_exch = "cid_exch_cancelled_2"
            bot._register_active_order(cid_exch, order_id="exch_ec_2", meta={"side": "buy", "quantity": 5, "price": 100.0})
            bot._on_orders_message(None, _json.dumps({
                "clientOrderId": cid_exch,
                "data": {"orderId": "exch_ec_2", "clientOrderId": cid_exch, "ticker": "SBER", "orderStatus": "CANCELLED", "orderQuantity": 5, "executedQuantity": 0},
            }))
            self.assertIsNotNone(bot.deferred_order)
            self.assertEqual(bot.deferred_order["reason"], "SESSION_END_CANCELLED")

    def test_p1_tbank_orderbook_parsing_and_planka_freeze(self):
        import time as _t
        fake = FakeBrokerAdapter(price=10.50)
        with tempfile.TemporaryDirectory() as tmpdir:
            bot = self._create_base_bot(tmpdir, fake, broker="tinkoff")

            # 1) Upper Planka: only bids present, asks empty, T-Bank Quotation {units, nano} and 'time' field
            bot.cached_ask = 10.60
            bot.cached_spread = 0.20
            bot._process_orderbook_data({
                "ticker": "SBER",
                "time": "2026-11-16T10:00:00Z",
                "bids": [{"price": {"units": "10", "nano": 500000000}, "quantity": 1200}],
                "asks": [],
                "limitUp": {"units": "10", "nano": 500000000},
                "isConsistent": True,
            })
            self.assertEqual(bot.cached_bid, 10.5)
            self.assertIsNone(bot.cached_ask)
            self.assertIsNone(bot.cached_spread)
            self.assertEqual(bot.get_orderbook_planka_state("buy")["state"], "UPPER_PLANKA")
            self.assertTrue(bot.get_orderbook_planka_state("buy")["blocked"])
            self.assertFalse(bot.get_orderbook_planka_state("sell")["blocked"])

            # 2) Order Chasing paused on blocked BUY without cancelling or consuming chase attempts
            oid_buy = "cid_planka_buy"
            bot._register_active_order(oid_buy, order_id="exch_pb", meta={"side": "buy", "quantity": 5, "price": 10.5})
            bot._order_creation_time[oid_buy] = _t.time() - 100.0
            res_new_buy = OrderResult(success=True, order_id="exch_pb", client_order_id=oid_buy, status=OrderStatus.NEW, executed_qty=0.0, avg_price=10.5, broker="tinkoff")
            fake.order_statuses[oid_buy] = res_new_buy
            fake.order_statuses["exch_pb"] = res_new_buy
            bot.reconcile_active_orders(force=True)
            self.assertIn(oid_buy, bot.active_orders)
            self.assertEqual(len(fake.cancelled_ids), 0)
            self.assertIsNone(bot.deferred_order)

            # 3) Lower Planka: only asks present, bids empty -> clears cached_bid, blocks SELL, allows BUY
            bot._process_orderbook_data({
                "ticker": "SBER",
                "time": "2026-11-16T10:01:00Z",
                "bids": [],
                "asks": [{"price": {"units": "9", "nano": 800000000}, "quantity": 500}],
                "limitDown": {"units": "9", "nano": 800000000},
                "isConsistent": True,
            })
            self.assertIsNone(bot.cached_bid)
            self.assertEqual(bot.cached_ask, 9.8)
            self.assertIsNone(bot.cached_spread)
            self.assertEqual(bot.get_orderbook_planka_state("sell")["state"], "LOWER_PLANKA")
            self.assertTrue(bot.get_orderbook_planka_state("sell")["blocked"])
            self.assertFalse(bot.get_orderbook_planka_state("buy")["blocked"])

            # 4) Inconsistent / empty book blocks both
            bot._process_orderbook_data({
                "ticker": "SBER",
                "time": "2026-11-16T10:02:00Z",
                "bids": [{"price": 10.0, "quantity": 10}],
                "asks": [{"price": 10.1, "quantity": 10}],
                "isConsistent": False,
            })
            self.assertEqual(bot.get_orderbook_planka_state("buy")["state"], "EMPTY_BOOK")
            self.assertTrue(bot.get_orderbook_planka_state("buy")["blocked"])
            self.assertTrue(bot.get_orderbook_planka_state("sell")["blocked"])

    def test_p1_post_adverse_bias_evaluation_and_same_bar_state_persistence(self):
        fake = FakeBrokerAdapter(price=100.0)
        with tempfile.TemporaryDirectory() as tmpdir:
            bot = self._create_ma_bot(tmpdir, fake, trade_mode="both")
            bot.bias_entry_used = True  # Already traded earlier in day

            # 1) Divergent MA (bullish) vs MACD (bearish) -> post-ADVERSE Bias returns None
            bot.fast_ma, bot.slow_ma = 102.0, 100.0
            bot.macd_line, bot.signal_line = 0.1, 0.3
            self.assertIsNone(bot._evaluate_bias_trend_signal())

            # 2) Both align bearish (MA fast < slow and MACD < Signal) -> returns SELL
            bot.fast_ma, bot.slow_ma = 98.0, 100.0
            bot.macd_line, bot.signal_line = -0.3, 0.1
            self.assertEqual(bot._evaluate_bias_trend_signal(), "SELL")

            # 3) Both align bullish -> returns BUY
            bot.fast_ma, bot.slow_ma = 103.0, 100.0
            bot.macd_line, bot.signal_line = 0.5, 0.1
            self.assertEqual(bot._evaluate_bias_trend_signal(), "BUY")

            # 4) Adverse bar guard and hysteresis state fields persist and restore across save_state / _load_saved_deferred_order
            bot._adverse_exit_bar_key = "2026-11-16T10:00"
            bot._post_adverse_bias_pending = True
            bot._ma_confirmed_side = "BUY"
            bot._ma_hyst_active = True
            bot._ma_hyst_origin_side = "BUY"
            bot.save_state()

            bot2 = self._create_ma_bot(tmpdir, fake, trade_mode="both")
            self.assertEqual(bot2._adverse_exit_bar_key, "2026-11-16T10:00")
            self.assertTrue(bot2._post_adverse_bias_pending)
            self.assertEqual(bot2._ma_confirmed_side, "BUY")
            self.assertTrue(bot2._ma_hyst_active)
            self.assertEqual(bot2._ma_hyst_origin_side, "BUY")

    def test_p1_daily_loss_limit_logs_warning_and_p2_execution_ws_instant_fill(self):
        import json as _json
        from datetime import timedelta
        fake = FakeBrokerAdapter(price=100.0)
        with tempfile.TemporaryDirectory() as tmpdir:
            bot = self._create_base_bot(tmpdir, fake)
            bot.daily_loss_date = (datetime.now(timezone.utc) - timedelta(hours=3, minutes=45)).strftime("%Y-%m-%d")
            bot.daily_loss_limit = 50.0
            bot.daily_realized_pl = -60.0
            with self.assertLogs("TradingBot", level="WARNING") as cm:
                exceeded, msg = bot.check_daily_loss_limit()
            self.assertTrue(exceeded)
            self.assertTrue(bot.daily_loss_exceeded)
            self.assertTrue(any("лимит" in line.lower() for line in cm.output))

            # P2: BCS WS status parser handles both ints and string names
            self.assertEqual(bot._parse_bcs_ws_order_status(2), 2)
            self.assertEqual(bot._parse_bcs_ws_order_status("FILLED"), 2)
            self.assertEqual(bot._parse_bcs_ws_order_status("PARTIALLY_FILLED"), 1)
            self.assertEqual(bot._parse_bcs_ws_order_status("CANCELLED"), 4)

            # P2: Execution WS full fill immediately removes active order and preserves REVERSE_TO_SHORT deferred order
            bot.position_open = True
            bot.current_quantity = 10.0
            bot.average_price = 100.0
            cid_close = "cid_close_reverse"
            bot._register_active_order(cid_close, order_id="exch_cr_1", meta={
                "side": "sell",
                "quantity": 10,
                "price": 101.0,
                "is_short": False,
                "is_closing": True,
            })
            bot._register_deferred_order({"side": "sell", "price": 101.0, "is_short": True, "is_closing": False}, reason="REVERSE_TO_SHORT")

            with patch.object(bot, "update_balance", return_value=None), \
                 patch.object(bot, "sync_positions", return_value=True):
                bot._on_execution_message(None, _json.dumps({
                    "data": {
                        "ticker": "SBER",
                        "clientOrderId": cid_close,
                        "orderId": "exch_cr_1",
                        "executionId": "exec_1001",
                        "side": "2",
                        "lastQuantity": 10,
                        "orderQuantity": 10,
                        "price": 101.0,
                    }
                }))
            self.assertNotIn(cid_close, bot.active_orders)
            self.assertFalse(bot.position_open)
            self.assertIsNotNone(bot.deferred_order)
            self.assertEqual(bot.deferred_order["reason"], "REVERSE_TO_SHORT")

    def test_p1_run_loop_bar_guards_anti_drebezg_and_outside_session_loss_limit(self):
        from datetime import timedelta
        fake = FakeBrokerAdapter(price=100.0)
        fake.next_send_behavior = (True, OrderStatus.FILLED, 100.0, None)
        with tempfile.TemporaryDirectory() as tmpdir:
            bot = self._create_ma_bot(tmpdir, fake, trade_mode="both")
            bot.use_bias = False
            bot.daily_loss_date = (datetime.now(timezone.utc) - timedelta(hours=3, minutes=45)).strftime("%Y-%m-%d")

            state = {
                "bar": "2026-11-16T10:00",
                "sig": "BUY",
                "mkt": True,
                "step": 0,
            }
            clock = {"now": 1794823200.0}  # 2026-11-16T10:00:00Z
            in_tick = {"active": False}
            orig_run_tick = bot.run_tick

            def wrapped_run_tick():
                in_tick["active"] = True
                try:
                    return orig_run_tick()
                finally:
                    in_tick["active"] = False

            def fake_get_bar():
                return state["bar"]

            def fake_check_sig():
                return state["sig"]

            def fake_is_mkt():
                return state["mkt"]

            def fake_sleep(sec):
                # Внутренние короткие sleep внутри run_tick() не переключают шаг теста
                if in_tick["active"]:
                    return
                # Детерминированно продвигаем виртуальные часы между тиками цикла
                clock["now"] += max(1.0, float(sec or 1.0))
                # Emulate instant exchange WS removal of immediately FILLED orders
                for oid in list(bot.active_orders):
                    bot._remove_active_order(oid)
                state["step"] += 1
                s = state["step"]
                if s == 1:
                    # Still on bar T (10:00), position opened on T; return opposite SELL signal -> immediately closes LONG & stages REVERSE_TO_SHORT!
                    bot.position_open = True
                    bot.current_quantity = 500.0
                    bot.average_price = 100.0
                    fake.pos_qty = 500.0
                    fake.pos_avg = 100.0
                    state["sig"] = "SELL"
                    bot._last_signal_trade_ts = 0.0
                    bot._last_signals = {"ma_cross": "SELL"}
                    fake.next_send_behavior = (True, OrderStatus.FILLED, 500.0, None)
                elif s == 2:
                    # After close_long, position_open=False while deferred_order=REVERSE_TO_SHORT waits -> signal=None triggers deferred open_short
                    state["bar"] = "2026-11-16T10:15"
                    bot.position_open = False
                    bot.current_quantity = 0.0
                    fake.pos_qty = 0.0
                    state["sig"] = None
                elif s == 3:
                    # SHORT opened on 10:15 -> now simulate ADVERSE-EXIT against SHORT on 10:15 (+2.0% move against SHORT)
                    bot.short_position_open = True
                    bot.short_quantity = 500.0
                    bot.short_average_price = 100.0
                    fake.pos_qty = -500.0
                    fake.price = 102.0
                    bot.cached_price = 102.0
                    bot._last_adverse_exit_attempt_ts = 0.0
                    state["sig"] = None
                elif s == 4:
                    # Still on bar 10:15 after ADVERSE-EXIT: closing filled, new BUY crossover MUST BE BLOCKED by same_adverse_bar!
                    bot.short_position_open = False
                    bot.short_quantity = 0.0
                    fake.pos_qty = 0.0
                    state["sig"] = "BUY"
                elif s == 5:
                    # Next bar T+2 (10:30): check_signal() is None, post-adverse Bias evaluates aligned indicators -> opens SELL (SHORT)
                    state["bar"] = "2026-11-16T10:30"
                    state["sig"] = None
                    bot.fast_ma, bot.slow_ma = 99.0, 100.0
                    bot.macd_line, bot.signal_line = -0.5, 0.0
                    bot._last_signal_trade_ts = 0.0
                elif s == 6:
                    # Verify SIGNAL_OUTSIDE_SESSION is blocked when daily_loss_exceeded=True
                    bot.short_position_open = False
                    bot.short_quantity = 0.0
                    bot.position_open = False
                    bot.current_quantity = 0.0
                    bot.deferred_order = None
                    bot.daily_loss_date = (datetime.now(timezone.utc) - timedelta(hours=3, minutes=45)).strftime("%Y-%m-%d")
                    bot.daily_loss_limit = 50.0
                    bot.daily_realized_pl = -100.0
                    state["mkt"] = False
                    state["bar"] = "2026-11-16T21:00"
                    state["sig"] = "BUY"
                else:
                    bot.is_active = False

            bot._orderbook_wake_event = None
            bot.is_active = True
            with patch.object(bot, "ensure_valid_token", return_value=True), \
                 patch.object(bot, "run_tick", side_effect=wrapped_run_tick), \
                 patch.object(bot, "_get_current_bar_key", side_effect=fake_get_bar), \
                 patch.object(bot, "check_signal", side_effect=fake_check_sig), \
                 patch.object(bot, "is_market_open", side_effect=fake_is_mkt), \
                 patch.object(bot, "get_current_price", side_effect=lambda **kw: fake.price), \
                 patch.object(bot, "sync_positions", return_value=True), \
                 patch.object(bot, "update_balance", return_value=None), \
                 patch.object(bot, "_sync_bcs_historical_candles", return_value=None), \
                 patch("time.time", side_effect=lambda: clock["now"]), \
                 patch("time.sleep", side_effect=fake_sleep):
                bot.run()

            # Expect: BUY (open long), SELL (close long immediately), SELL (reverse open short), BUY (adverse exit close short), SELL (post-adverse bias short)
            sides_orders = [(o["side"], o["quantity"]) for o in fake.sent_orders]
            self.assertEqual([s for s, _ in sides_orders], ["BUY", "SELL", "SELL", "BUY", "SELL"])
            # Step 6 (outside session with daily_loss_exceeded) must NOT register deferred opening order
            self.assertIsNone(bot.deferred_order)


class TestMacdHistSignalCore(unittest.TestCase):
    def _create_hist_bot(
        self,
        tmpdir: str,
        fake: FakeBrokerAdapter,
        hist_bars_threshold: int = 1,
        candles: Optional[List[Dict[str, Any]]] = None,
        hist_series: Optional[List[float]] = None,
    ) -> Any:
        from trading_bot.ma_bot import MABot

        def _fake_load(bot_self):
            bot_self.candles = list(candles or [])

        with patch.object(MABot, "_load_historical_candles", _fake_load), \
             patch.object(MABot, "start_candle_subscription", return_value=None), \
             patch.object(MABot, "update_indicators", return_value=None):
            bot = MABot(
                refresh_token="dummy_refresh_token_over_20_chars",
                ticker="SELG",
                fast_period=9,
                slow_period=21,
                interval_minutes=1440,
                max_position_percent=50.0,
                trade_mode="long",
                order_type="limit",
                clear_console=False,
                strategies=["macd_hist"],
                use_ma=False,
                use_macd=False,
                use_macd_hist=True,
                hist_bars_threshold=hist_bars_threshold,
                use_bias=False,
                use_candle_subscription=False,
                candle_timeframe="D",
                bot_id="test_macd_hist",
                name="TestMacdHist",
                workdir=tmpdir,
                adapter=fake,
                broker="bcs",
            )
        if hist_series is not None:
            bot.hist_history = list(hist_series)
        return bot

    @staticmethod
    def _make_daily_candles(count: int) -> List[Dict[str, Any]]:
        # Dates well in the past so _get_closed_macd_hist_series treats all bars as closed
        return [
            {
                "time": f"2026-10-{1 + i:02d}T00:00:00Z",
                "open": 38.0,
                "high": 38.5,
                "low": 37.5,
                "close": 38.0,
                "volume": 1000,
            }
            for i in range(count)
        ]

    def test_single_bar_signal_below_and_above_zero_and_rearm(self):
        fake = FakeBrokerAdapter(price=38.0)
        fake.price_step = 0.01
        with tempfile.TemporaryDirectory() as tmpdir:
            bot = self._create_hist_bot(tmpdir, fake, hist_bars_threshold=1)

            # 1) Threshold=1 below zero (red -> pink): BUY strictly on 1st pink bar, None on bars 2..4
            seq_below = [-0.20, -0.50, -0.40, -0.30, -0.20, -0.10]
            results = []
            for idx in range(2, len(seq_below) + 1):
                bot.hist_history = seq_below[:idx]
                bot.candles = self._make_daily_candles(idx)
                results.append(bot.check_signal_macd_hist())
            # idx=2 (-0.50 red) -> None
            # idx=3 (-0.40 pink #1) -> BUY
            # idx=4 (-0.30 pink #2) -> None
            # idx=5 (-0.20 pink #3) -> None
            # idx=6 (-0.10 pink #4) -> None
            self.assertEqual(results, [None, "BUY", None, None, None])

            # 2) Returning to red and changing back to pink rearms BUY on 1st new pink bar
            seq_rearm = seq_below + [-0.25, -0.15, -0.05]
            rearm_results = []
            for idx in range(len(seq_below) + 1, len(seq_rearm) + 1):
                bot.hist_history = seq_rearm[:idx]
                bot.candles = self._make_daily_candles(idx)
                rearm_results.append(bot.check_signal_macd_hist())
            # -0.25 (red after pink) -> SELL (symmetric cancellation), -0.15 (pink #1) -> BUY, -0.05 (pink #2) -> None
            self.assertEqual(rearm_results, ["SELL", "BUY", None])

            # 2b) Symmetric above zero: dark_green after light_green emits BUY cancellation
            seq_above_cancel = [0.20, 0.50, 0.40, 0.48, 0.55]
            above_cancel_results = []
            for idx in range(2, len(seq_above_cancel) + 1):
                bot.hist_history = seq_above_cancel[:idx]
                bot.candles = self._make_daily_candles(idx)
                above_cancel_results.append(bot.check_signal_macd_hist())
            # 0.50 (dark_green)->None, 0.40 (light_green #1)->SELL, 0.48 (dark_green after light_green #1)->BUY, 0.55 (dark_green #2)->None
            self.assertEqual(above_cancel_results, [None, "SELL", "BUY", None])

            # 3) Threshold=3 below zero and above zero (dark_green -> light_green)
            bot3 = self._create_hist_bot(tmpdir, fake, hist_bars_threshold=3)
            # Below zero: red (-0.50), then 4 pink bars (-0.40, -0.30, -0.20, -0.10) -> BUY ONLY on 3rd pink bar
            seq3_buy = [-0.20, -0.50, -0.40, -0.30, -0.20, -0.10]
            res3_buy = []
            for idx in range(2, len(seq3_buy) + 1):
                bot3.hist_history = seq3_buy[:idx]
                bot3.candles = self._make_daily_candles(idx)
                res3_buy.append(bot3.check_signal_macd_hist())
            self.assertEqual(res3_buy, [None, None, None, "BUY", None])

            # Above zero: dark_green (+0.20 -> +0.50), then 4 light_green bars (+0.40, +0.30, +0.20, +0.10)
            seq3_sell = [0.20, 0.50, 0.40, 0.30, 0.20, 0.10]
            res3_sell = []
            for idx in range(2, len(seq3_sell) + 1):
                bot3.hist_history = seq3_sell[:idx]
                bot3.candles = self._make_daily_candles(idx)
                res3_sell.append(bot3.check_signal_macd_hist())
            self.assertEqual(res3_sell, [None, None, None, "SELL", None])

    def test_zero_crossing_and_flat_bars_do_not_trigger(self):
        fake = FakeBrokerAdapter(price=38.0)
        fake.price_step = 0.01
        with tempfile.TemporaryDirectory() as tmpdir:
            bot = self._create_hist_bot(tmpdir, fake, hist_bars_threshold=1)

            # Crossing zero upward (-0.10 -> +0.10) and downward (+0.10 -> -0.10) must NOT emit BUY/SELL
            seq_cross = [-0.30, -0.10, 0.10, 0.30, 0.10, -0.10]
            bot.hist_history = seq_cross[:3]  # ends at +0.10 (dark_green after negative)
            bot.candles = self._make_daily_candles(3)
            self.assertIsNone(bot.check_signal_macd_hist())

            bot.hist_history = seq_cross  # ends at -0.10 (red after positive)
            bot.candles = self._make_daily_candles(len(seq_cross))
            self.assertIsNone(bot.check_signal_macd_hist())

            # Flat bars inside deadband (|diff| <= hist_eps) must not trigger or double-increment
            bot2 = self._create_hist_bot(tmpdir, fake, hist_bars_threshold=2)
            seq_flat = [-0.20, -0.50, -0.40, -0.40, -0.40, -0.30, -0.20]
            flat_results = []
            for idx in range(2, len(seq_flat) + 1):
                bot2.hist_history = seq_flat[:idx]
                bot2.candles = self._make_daily_candles(idx)
                flat_results.append(bot2.check_signal_macd_hist())
            # -0.50 (red)->None, -0.40 (pink #1)->None, -0.40 (flat)->None, -0.40 (flat)->None,
            # -0.30 (pink #2 == threshold)->BUY, -0.20 (pink #3)->None
            self.assertEqual(flat_results, [None, None, None, None, "BUY", None])

    def test_startup_dedup_prevents_retroactive_entry_and_trend_state_matches_color(self):
        from trading_bot.ma_bot import MABot
        fake = FakeBrokerAdapter(price=38.0)
        fake.price_step = 0.01
        with tempfile.TemporaryDirectory() as tmpdir:
            candles = self._make_daily_candles(5)
            # Case A: Bot starts exactly on the 1st pink bar (-0.40 after -0.50)
            def _fake_load_a(bot_self):
                bot_self.candles = list(candles)

            def _fake_upd_a(bot_self):
                bot_self.hist_history = [-0.20, -0.50, -0.40, -0.35, -0.30][:len(candles)]
                # Make index 4 the 1st pink bar:
                bot_self.hist_history = [-0.10, -0.20, -0.35, -0.50, -0.30]

            with patch.object(MABot, "_load_historical_candles", _fake_load_a), \
                 patch.object(MABot, "start_candle_subscription", return_value=None), \
                 patch.object(MABot, "update_indicators", _fake_upd_a):
                bot_a = MABot(
                    refresh_token="dummy_refresh_token_over_20_chars",
                    ticker="SELG",
                    fast_period=9,
                    slow_period=21,
                    interval_minutes=1440,
                    max_position_percent=50.0,
                    trade_mode="long",
                    order_type="limit",
                    clear_console=False,
                    strategies=["macd_hist"],
                    use_ma=False,
                    use_macd=False,
                    use_macd_hist=True,
                    hist_bars_threshold=1,
                    use_bias=False,
                    use_candle_subscription=False,
                    candle_timeframe="D",
                    bot_id="test_hist_startup_a",
                    name="TestHistStartupA",
                    workdir=tmpdir,
                    adapter=fake,
                    broker="bcs",
                )
            # Startup guard consumed the initial closed bar signal so it does not enter retroactively
            self.assertIsNone(bot_a.check_signal_macd_hist())
            # Trend state still recognizes the closed bar is 'pink' -> 'BUY' (bullish impulse)
            self.assertEqual(bot_a.get_trend_state_signal(for_entry=True), "BUY")

            # Case B: Continuing pink streak (e.g. bar #7) -> check_signal_macd_hist() returns None,
            # and get_trend_state_signal() stays BUY (not falsely SELL)
            bot_a.candles = self._make_daily_candles(6)
            bot_a.hist_history = [-0.10, -0.50, -0.40, -0.30, -0.20, -0.10]
            self.assertIsNone(bot_a.check_signal_macd_hist())
            self.assertEqual(bot_a.last_color, "pink")
            self.assertEqual(bot_a.get_trend_state_signal(for_entry=True), "BUY")

            # Continuing light_green streak above zero -> check_signal_macd_hist() returns None, trend state is SELL
            bot_a.candles = self._make_daily_candles(6)
            bot_a.hist_history = [0.10, 0.50, 0.40, 0.30, 0.20, 0.10]
            self.assertIsNone(bot_a.check_signal_macd_hist())
            self.assertEqual(bot_a.last_color, "light_green")
            self.assertEqual(bot_a.get_trend_state_signal(), "SELL")


class TestProductionAuditFixes(unittest.TestCase):
    """Comprehensive tests for all production audit fixes across strategies, base_bot, and ma_bot."""

    def _make_candles(self, n, start_ts=1794823200, step_sec=3600, price=100.0):
        candles = []
        for i in range(n):
            ts = start_ts + i * step_sec
            candles.append({
                "timestamp": ts,
                "dateTime": datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "open": price,
                "high": price * 1.01,
                "low": price * 0.99,
                "close": price,
                "volume": 1000,
            })
        return candles

    def test_divergence_tracker_price_expansion_threshold_and_no_spam(self):
        from trading_bot.strategies import DivergenceTrackerPrice

        # HYDR-like low-priced asset (~0.54 RUB, price_step=0.0001), entry_distance=0.001, buffer=0.5%
        # expansion_threshold should be 0.001 + max(0.54*0.005=0.0027, 0.0003) = 0.0037
        tracker = DivergenceTrackerPrice(
            entry_distance=0.001,
            expansion_buffer_percent=0.5,
            price_step=0.0001,
        )

        # 1) Fast crosses below Slow (death cross), slight spread (0.0020 < 0.0037) then narrows to 0.0008:
        # Must NOT emit a false BUY signal because fan never truly expanded!
        self.assertIsNone(tracker.update(0.5450, 0.5440)["signal"])  # fast > slow
        self.assertIsNone(tracker.update(0.5420, 0.5440)["signal"])  # fast < slow, spread=0.0020 (< 0.0037)
        self.assertIsNone(tracker.update(0.5432, 0.5440)["signal"])  # narrows to 0.0008, still no expansion!

        # 2) Genuine expansion: spread reaches 0.0050 (>= 0.0037)
        res_exp = tracker.update(0.5390, 0.5440)
        self.assertIsNone(res_exp["signal"])
        self.assertTrue(res_exp["fan_expanded"])

        # 3) Convergence below entry_distance (0.0008 <= 0.001) -> emits BUY exactly once
        self.assertEqual(tracker.update(0.5432, 0.5440)["signal"], "BUY")

        # 4) Subsequent bar stays narrow or slightly widens to 0.0020 (< 0.0037) and narrows again:
        # Must NOT spam another BUY without a genuine re-expansion >= expansion_threshold!
        self.assertIsNone(tracker.update(0.5435, 0.5440)["signal"])
        self.assertIsNone(tracker.update(0.5420, 0.5440)["signal"])  # spread 0.0020 < 0.0037 -> no reset
        self.assertIsNone(tracker.update(0.5433, 0.5440)["signal"])  # still blocked!

        # 5) Genuine re-expansion >= 0.0037 rearms tracker; next convergence emits BUY again
        self.assertIsNone(tracker.update(0.5390, 0.5440)["signal"])  # spread 0.0050 >= 0.0037 -> rearmed
        self.assertEqual(tracker.update(0.5434, 0.5440)["signal"], "BUY")

    def test_adaptive_macd_deadband_for_subpenny_instrument_tgka(self):
        from trading_bot.ma_bot import MABot

        fake = FakeBrokerAdapter(price=0.0049)
        fake.price_step = 0.000002  # TGKA real price step
        with tempfile.TemporaryDirectory() as tmpdir:
            with patch.object(MABot, "_load_historical_candles", return_value=None), \
                 patch.object(MABot, "start_candle_subscription", return_value=None), \
                 patch.object(MABot, "update_indicators", return_value=None):
                bot = MABot(
                    refresh_token="dummy_refresh_token_over_20_chars",
                    ticker="TGKA",
                    fast_period=5,
                    slow_period=13,
                    interval_minutes=60,
                    max_position_percent=50.0,
                    trade_mode="both",
                    order_type="limit",
                    clear_console=False,
                    strategies=["macd_hist"],
                    use_ma=False,
                    use_macd=False,
                    use_macd_hist=True,
                    hist_bars_threshold=1,
                    use_candle_subscription=False,
                    candle_timeframe="H1",
                    bot_id="test_tgka_deadband",
                    name="TestTGKADeadband",
                    workdir=tmpdir,
                    adapter=fake,
                    broker="bcs",
                )
            # Previously hardcoded 1e-6 floor blinded TGKA; now deadband scales down proportionally
            step_db = bot._get_macd_step_deadband()
            hist_db = bot._get_macd_hist_deadband()
            self.assertLess(step_db, 1e-6)
            self.assertLess(hist_db, 5e-7)

            # Verify tiny sub-penny histogram step (-0.000009 -> -0.000008, delta=+1e-6) is detected as pink -> BUY
            bot.hist_history = [-0.000005, -0.000009, -0.000008]
            bot.candles = self._make_candles(3, step_sec=3600, price=0.0049)
            self.assertEqual(bot.check_signal_macd_hist(), "BUY")

    def test_state_json_ticker_and_config_signature_guard(self):
        from trading_bot.ma_bot import MABot

        fake = FakeBrokerAdapter(price=0.55)
        fake.price_step = 0.0001
        with tempfile.TemporaryDirectory() as tmpdir:
            # 1) Write stale state.json from VTBR with post_adverse_bias_pending=True and deferred_order
            state_path = os.path.join(tmpdir, "state.json")
            with open(state_path, "w", encoding="utf-8") as f:
                json.dump({
                    "bot_id": "test_sig_guard",
                    "ticker": "VTBR",
                    "post_adverse_bias_pending": True,
                    "adverse_exit_bar_key": "2026-11-24T00:00",
                    "last_adverse_exit_ts": time.time(),
                    "ma_confirmed_side": "BUY",
                    "ma_hyst_active": True,
                    "ma_hyst_origin_side": "BUY",
                    "deferred_order": {
                        "side": "BUY",
                        "reason": "SIGNAL_BUY",
                        "signal_price": 80.0,
                        "ticker": "VTBR",
                        "created_at": time.time(),
                    },
                }, f)

            with patch.object(MABot, "_load_historical_candles", return_value=None), \
                 patch.object(MABot, "start_candle_subscription", return_value=None), \
                 patch.object(MABot, "update_indicators", return_value=None):
                bot_hydr = MABot(
                    refresh_token="dummy_refresh_token_over_20_chars",
                    ticker="HYDR",
                    fast_period=5,
                    slow_period=13,
                    interval_minutes=1440,
                    max_position_percent=50.0,
                    trade_mode="long",
                    order_type="limit",
                    clear_console=False,
                    strategies=["ma_cross"],
                    use_ma=True,
                    use_candle_subscription=False,
                    candle_timeframe="D",
                    bot_id="test_sig_guard",
                    name="TestSigGuard",
                    workdir=tmpdir,
                    adapter=fake,
                    broker="bcs",
                )

            # None of VTBR's stale flags must leak into HYDR
            self.assertFalse(bot_hydr._post_adverse_bias_pending)
            self.assertIsNone(bot_hydr.deferred_order)
            self.assertIsNone(bot_hydr._adverse_exit_bar_key)
            self.assertEqual(bot_hydr._last_adverse_exit_ts, 0.0)
            self.assertIsNone(bot_hydr._ma_confirmed_side)
            self.assertFalse(bot_hydr._ma_hyst_active)
            self.assertIsNone(bot_hydr._ma_hyst_origin_side)

            # 2) Same ticker HYDR, save state with post_adverse_bias_pending=True, then restart with DIFFERENT strategy
            bot_hydr._post_adverse_bias_pending = True
            bot_hydr._last_adverse_exit_ts = time.time()
            bot_hydr.save_state()

            with patch.object(MABot, "_load_historical_candles", return_value=None), \
                 patch.object(MABot, "start_candle_subscription", return_value=None), \
                 patch.object(MABot, "update_indicators", return_value=None):
                bot_hydr_changed = MABot(
                    refresh_token="dummy_refresh_token_over_20_chars",
                    ticker="HYDR",
                    fast_period=9,  # changed setting!
                    slow_period=21,
                    interval_minutes=1440,
                    max_position_percent=50.0,
                    trade_mode="long",
                    order_type="limit",
                    clear_console=False,
                    strategies=["ma_cross"],
                    use_ma=True,
                    use_candle_subscription=False,
                    candle_timeframe="D",
                    bot_id="test_sig_guard",
                    name="TestSigGuard",
                    workdir=tmpdir,
                    adapter=fake,
                    broker="bcs",
                )
            self.assertFalse(bot_hydr_changed._post_adverse_bias_pending)
            self.assertEqual(bot_hydr_changed._last_adverse_exit_ts, 0.0)

    def test_large_position_over_100k_aggressive_then_passive_bid_and_ask(self):
        from trading_bot.ma_bot import MABot

        # Portfolio 500,000 RUB, max_position_percent=50% -> target 250,000 RUB (> 100,000 RUB threshold!)
        fake = FakeBrokerAdapter(price=100.0)
        fake.balance_available = 500000.0
        fake.price_step = 0.01
        fake.lot_size = 1
        fake.next_send_behavior = (True, OrderStatus.FILLED, 100.0, None)
        with tempfile.TemporaryDirectory() as tmpdir:
            with patch.object(MABot, "_load_historical_candles", return_value=None), \
                 patch.object(MABot, "start_candle_subscription", return_value=None), \
                 patch.object(MABot, "update_indicators", return_value=None):
                bot = MABot(
                    refresh_token="dummy_refresh_token_over_20_chars",
                    ticker="SBER",
                    fast_period=5,
                    slow_period=13,
                    interval_minutes=60,
                    max_position_percent=50.0,
                    trade_mode="both",
                    order_type="limit",
                    clear_console=False,
                    strategies=["ma_cross"],
                    use_ma=True,
                    use_candle_subscription=False,
                    candle_timeframe="H1",
                    bot_id="test_large_pos",
                    name="TestLargePos",
                    workdir=tmpdir,
                    adapter=fake,
                    broker="bcs",
                )

            # Set distinct bid/ask spread in cache: bid=99.90, ask=100.10
            bot.cached_bid = 99.90
            bot.cached_ask = 100.10
            bot.cached_price = 100.00
            bot.order_book_update_time = time.time()

            # 1) open_long(50.0) with target ~250,000 RUB (2500 shares @ 100 RUB):
            #    Tranche 1 must be aggressive <= 100,000 RUB (1000 shares @ ask=100.10)
            #    and queue PASSIVE_ACCUMULATION for remaining shares.
            with patch.object(bot, "get_current_price", return_value=100.00):
                ok_long = bot.open_long(50.0)
            self.assertTrue(ok_long)
            self.assertEqual(len(fake.sent_orders), 1)
            tranche1 = fake.sent_orders[0]
            self.assertEqual(tranche1["side"], "BUY")
            self.assertLessEqual(tranche1["quantity"], 1000)
            self.assertAlmostEqual(tranche1["price"], 100.10, places=2)  # aggressive at best ask
            # Deferred PASSIVE_ACCUMULATION must be preserved
            self.assertIsNotNone(bot.deferred_order)
            self.assertEqual(bot.deferred_order.get("reason"), "PASSIVE_ACCUMULATION")
            self.assertEqual(str(bot.deferred_order.get("side")).lower(), "buy")

            # Simulate Tranche 1 filled in broker portfolio (999 shares @ 100.10 = 100,000 RUB >= 100,000 RUB)
            fake.pos_qty = float(tranche1["quantity"])
            fake.pos_avg = 100.10
            bot.current_quantity = float(tranche1["quantity"])
            bot.average_price = 100.10
            bot.position_open = True
            bot._own_position_confirmed = True
            for oid in list(bot.active_orders):
                bot._remove_active_order(oid)

            # 2) Tranche 2: calling open_long(50.0, explicit_quantity=rem, passive_entry=True) when invested >= 100,000 RUB
            #    must place a PASSIVE limit BUY at best bid (99.90) for remaining ~1498 shares!
            rem_long = int(bot.deferred_order.get("quantity") or 0)
            self.assertGreater(rem_long, 1000)
            with patch.object(bot, "get_current_price", return_value=100.00):
                ok_long_2 = bot.open_long(50.0, explicit_quantity=rem_long, passive_entry=True)
            self.assertTrue(ok_long_2)
            self.assertEqual(len(fake.sent_orders), 2)
            tranche2 = fake.sent_orders[1]
            self.assertEqual(tranche2["side"], "BUY")
            self.assertEqual(tranche2["order_type"], "limit")
            self.assertAlmostEqual(tranche2["price"], 99.90, places=2)  # passive at best bid!
            self.assertEqual(tranche2["quantity"], rem_long)

            # 3) Symmetric check for SHORT (> 100,000 RUB):
            #    Tranche 1 sells aggressively at best bid (99.90), Tranche 2 sells passively at best ask (100.10).
            fake.pos_qty = 0.0
            bot.current_quantity = 0.0
            bot.position_open = False
            bot.short_position_open = False
            bot.short_quantity = 0.0
            bot.clear_deferred_order("test reset")
            for oid in list(bot.active_orders):
                bot._remove_active_order(oid)
            fake.sent_orders.clear()

            with patch.object(bot, "get_current_price", return_value=100.00):
                ok_short_1 = bot.open_short(50.0)
            self.assertTrue(ok_short_1)
            self.assertEqual(len(fake.sent_orders), 1)
            s_tranche1 = fake.sent_orders[0]
            self.assertEqual(s_tranche1["side"], "SELL")
            self.assertLessEqual(s_tranche1["quantity"], 1001)
            self.assertAlmostEqual(s_tranche1["price"], 99.90, places=2)  # aggressive SELL at best bid
            self.assertIsNotNone(bot.deferred_order)
            self.assertEqual(bot.deferred_order.get("reason"), "PASSIVE_ACCUMULATION")
            self.assertEqual(str(bot.deferred_order.get("side")).lower(), "sell")

            rem_short = int(bot.deferred_order.get("quantity") or 0)
            self.assertGreater(rem_short, 1000)
            fake.pos_qty = -float(s_tranche1["quantity"])
            bot.short_quantity = float(s_tranche1["quantity"])
            bot.short_average_price = 99.90
            bot.short_position_open = True
            for oid in list(bot.active_orders):
                bot._remove_active_order(oid)

            with patch.object(bot, "get_current_price", return_value=100.00):
                ok_short_2 = bot.open_short(50.0, explicit_quantity=rem_short, passive_entry=True)
            self.assertTrue(ok_short_2)
            self.assertEqual(len(fake.sent_orders), 2)
            s_tranche2 = fake.sent_orders[1]
            self.assertEqual(s_tranche2["side"], "SELL")
            self.assertEqual(s_tranche2["order_type"], "limit")
            self.assertAlmostEqual(s_tranche2["price"], 100.10, places=2)  # passive SELL at best ask!
            self.assertEqual(s_tranche2["quantity"], rem_short)

    def test_catchup_signal_requires_closing_indicator_reversal(self):
        from trading_bot.ma_bot import MABot

        fake = FakeBrokerAdapter(price=100.0)
        fake.balance_available = 100000.0
        fake.next_send_behavior = (True, OrderStatus.FILLED, 100.0, None)
        with tempfile.TemporaryDirectory() as tmpdir:
            with patch.object(MABot, "_load_historical_candles", return_value=None), \
                 patch.object(MABot, "start_candle_subscription", return_value=None), \
                 patch.object(MABot, "update_indicators", return_value=None):
                bot = MABot(
                    refresh_token="dummy_refresh_token_over_20_chars",
                    ticker="SBER",
                    fast_period=5,
                    slow_period=13,
                    interval_minutes=60,
                    max_position_percent=50.0,
                    trade_mode="long",
                    order_type="limit",
                    clear_console=False,
                    strategies=["ma_cross", "macd"],
                    signal_combine_mode="any",
                    use_ma=True,
                    use_macd=True,
                    use_bias=False,
                    use_candle_subscription=False,
                    candle_timeframe="H1",
                    bot_id="test_catchup_rule",
                    name="TestCatchupRule",
                    workdir=tmpdir,
                    adapter=fake,
                    broker="bcs",
                )

            # Setup: bot holds LONG opened on bar 1; on bar 2 MACD closes LONG while Fast MA is STILL > Slow MA.
            bot.position_open = True
            bot.current_quantity = 500.0
            bot.average_price = 100.0
            fake.pos_qty = 500.0
            bot._own_position_confirmed = True
            bot._last_signal_trade_ts = 0.0

            # Bar 2 state: Fast MA > Slow MA (MA is still BUY), MACD crosses bearish (SELL)
            bot.prev_fast_ma, bot.prev_slow_ma = 101.0, 100.0
            bot.fast_ma, bot.slow_ma = 102.0, 100.0
            bot.prev_macd_line, bot.prev_signal_line = 0.20, 0.0
            bot.macd_line, bot.signal_line = -0.50, 0.0

            state = {"step": 0, "bar": "2026-11-16T10:00"}
            clock = {"now": 1794823200.0}  # 2026-11-16T10:00:00Z
            in_tick = {"active": False}
            orig_run_tick = bot.run_tick

            def wrapped_run_tick():
                in_tick["active"] = True
                try:
                    return orig_run_tick()
                finally:
                    in_tick["active"] = False

            open_calls = []
            orig_open_long = bot.open_long

            def spy_open_long(*args, **kwargs):
                open_calls.append(state["step"])
                return orig_open_long(*args, **kwargs)

            def fake_sleep(sec):
                if in_tick["active"]:
                    return
                clock["now"] += max(1.0, float(sec or 1.0))
                for oid in list(bot.active_orders):
                    bot._remove_active_order(oid)
                state["step"] += 1
                s = state["step"]
                if s == 1:
                    # Step 0 closed LONG via macd on bar 10:00; now next bar 11:00 and flat!
                    # MA is STILL BUY (102 > 100), MACD is STILL SELL (-0.50 < 0.0) -> MUST NOT re-enter!
                    state["bar"] = "2026-11-16T11:00"
                    bot.position_open = False
                    bot.current_quantity = 0.0
                    fake.pos_qty = 0.0
                    bot._last_signal_trade_ts = 0.0
                    bot.prev_macd_line = bot.macd_line
                    bot.macd_line = -0.40
                elif s == 2:
                    # Step 2: MACD itself crosses back to BUY (+0.60 > 0.0) -> NOW check_signal() fires BUY!
                    bot.prev_macd_line = bot.macd_line
                    bot.macd_line = 0.60
                    bot.signal_line = 0.0
                    bot._last_signal_trade_ts = 0.0
                else:
                    bot.is_active = False

            bot._orderbook_wake_event = None
            bot.is_active = True
            with patch.object(bot, "ensure_valid_token", return_value=True), \
                 patch.object(bot, "run_tick", side_effect=wrapped_run_tick), \
                 patch.object(bot, "_get_current_bar_key", side_effect=lambda: state["bar"]), \
                 patch.object(bot, "is_market_open", return_value=True), \
                 patch.object(bot, "get_current_price", return_value=100.0), \
                 patch.object(bot, "sync_positions", return_value=True), \
                 patch.object(bot, "update_balance", return_value=None), \
                 patch.object(bot, "_sync_bcs_historical_candles", return_value=None), \
                 patch.object(bot, "open_long", side_effect=spy_open_long), \
                 patch("time.time", side_effect=lambda: clock["now"]), \
                 patch("time.sleep", side_effect=fake_sleep):
                bot.run()

            # Step 1 (flat, MA still BUY, MACD still SELL) MUST NOT re-enter; Step 2 (MACD reversed to BUY) MUST!
            self.assertEqual(open_calls, [2])

    def test_ma_cross_two_phase_hysteresis_behavior(self):
        """Verify two-phase symmetric hysteresis for MA Cross:
        1) Approach to 0 before crossing ignores threshold.
        2) Crossing 0 with |diff| < H enters Phase 2 corridor without signaling.
        3) Oscillating inside (-H, +H) produces None.
        4) Breaking out to opposite side signals reversal and immediately resets/forgets hysteresis.
        5) Breaking back out to origin side produces None (hold) and immediately resets/forgets hysteresis.
        """
        from trading_bot.ma_bot import MABot

        fake = FakeBrokerAdapter(price=100.0)
        with tempfile.TemporaryDirectory() as tmpdir:
            with patch.object(MABot, "_load_historical_candles", return_value=None), \
                 patch.object(MABot, "start_candle_subscription", return_value=None), \
                 patch.object(MABot, "update_indicators", return_value=None):
                bot = MABot(
                    refresh_token="dummy_refresh_token_over_20_chars",
                    ticker="SBER",
                    fast_period=5,
                    slow_period=13,
                    interval_minutes=5,
                    max_position_percent=50.0,
                    trade_mode="both",
                    order_type="market",
                    clear_console=False,
                    strategies=["ma_cross"],
                    use_ma=True,
                    ma_strategy="cross",
                    ma_hysteresis=0.5,
                    use_macd=False,
                    use_bias=False,
                    use_candle_subscription=False,
                    candle_timeframe="M5",
                    bot_id="test_ma_hyst",
                    name="TestMaHyst",
                    workdir=tmpdir,
                    adapter=fake,
                    broker="bcs",
                )

            def tick(fast: float, slow: float):
                bot.fast_ma = fast
                bot.slow_ma = slow
                return bot.check_signal_ma_cross()

            # Cold-start: fast > slow (+1.0) establishes BUY trend cleanly
            self.assertEqual(tick(101.0, 100.0), None)  # prev_fast_ma was None on first tick, seeds prev
            # Wait: check_signal_ma_cross initializes _ma_confirmed_side='BUY' via first call when prev=None
            self.assertEqual(bot._ma_confirmed_side, "BUY")
            self.assertFalse(bot._ma_hyst_active)

            # Approaching zero from + side (+0.2 < H=0.5) MUST ignore threshold and keep BUY, hyst_active=False
            bot.prev_fast_ma, bot.prev_slow_ma = 101.0, 100.0
            self.assertIsNone(tick(100.2, 100.0))
            self.assertFalse(bot._ma_hyst_active)
            self.assertEqual(bot._ma_confirmed_side, "BUY")

            # Crossing 0 into (-H, +H) corridor: +0.2 -> -0.2 arms hysteresis!
            bot.prev_fast_ma, bot.prev_slow_ma = 100.2, 100.0
            self.assertIsNone(tick(99.8, 100.0))
            self.assertTrue(bot._ma_hyst_active)
            self.assertEqual(bot._ma_hyst_origin_side, "BUY")
            self.assertEqual(bot._ma_confirmed_side, "BUY")

            # Bouncing inside (-0.5, +0.5): +0.3 -> -0.4 -> +0.1 produces None & keeps origin='BUY'
            bot.prev_fast_ma, bot.prev_slow_ma = 99.8, 100.0
            self.assertIsNone(tick(100.3, 100.0))
            self.assertTrue(bot._ma_hyst_active)
            bot.prev_fast_ma, bot.prev_slow_ma = 100.3, 100.0
            self.assertIsNone(tick(99.6, 100.0))
            self.assertTrue(bot._ma_hyst_active)
            self.assertEqual(bot._ma_confirmed_side, "BUY")

            # Scenario A: Exit opposite side (-0.6 <= -0.5) -> fires SELL and IMMEDIATELY FORGETS hysteresis
            bot.prev_fast_ma, bot.prev_slow_ma = 99.6, 100.0
            self.assertEqual(tick(99.4, 100.0), "SELL")
            self.assertEqual(bot._ma_confirmed_side, "SELL")
            self.assertFalse(bot._ma_hyst_active)
            self.assertIsNone(bot._ma_hyst_origin_side)

            # Approaching 0 again from - side (-0.1) does NOT trigger and does NOT arm hysteresis
            bot.prev_fast_ma, bot.prev_slow_ma = 99.4, 100.0
            self.assertIsNone(tick(99.9, 100.0))
            self.assertFalse(bot._ma_hyst_active)

            # Now cross 0 into (+0.2) from SELL -> arms new hysteresis (origin='SELL')
            bot.prev_fast_ma, bot.prev_slow_ma = 99.9, 100.0
            self.assertIsNone(tick(100.2, 100.0))
            self.assertTrue(bot._ma_hyst_active)
            self.assertEqual(bot._ma_hyst_origin_side, "SELL")
            self.assertEqual(bot._ma_confirmed_side, "SELL")

            # Scenario B: Exit back to SAME origin side (-0.6 <= -0.5) -> None (hold SELL!) & FORGETS hysteresis
            bot.prev_fast_ma, bot.prev_slow_ma = 100.2, 100.0
            self.assertIsNone(tick(99.4, 100.0))
            self.assertEqual(bot._ma_confirmed_side, "SELL")
            self.assertFalse(bot._ma_hyst_active)
            self.assertIsNone(bot._ma_hyst_origin_side)

            # Next zero cross (+0.1) forms a BRAND NEW hysteresis window (origin='SELL')
            bot.prev_fast_ma, bot.prev_slow_ma = 99.4, 100.0
            self.assertIsNone(tick(100.1, 100.0))
            self.assertTrue(bot._ma_hyst_active)
            self.assertEqual(bot._ma_hyst_origin_side, "SELL")

            # Strong single-tick cross jumping completely past +H (+0.8 >= 0.5) triggers BUY immediately with no hysteresis leftover
            bot.prev_fast_ma, bot.prev_slow_ma = 99.4, 100.0
            bot._ma_hyst_active = False
            bot._ma_hyst_origin_side = None
            bot._ma_confirmed_side = "SELL"
            self.assertEqual(tick(100.8, 100.0), "BUY")
            self.assertEqual(bot._ma_confirmed_side, "BUY")
            self.assertFalse(bot._ma_hyst_active)

            # Exact 0.0 touch from BUY when H > 0 immediately arms hysteresis corridor (origin='BUY')
            bot.prev_fast_ma, bot.prev_slow_ma = 100.8, 100.0
            self.assertIsNone(tick(100.0, 100.0))
            self.assertTrue(bot._ma_hyst_active)
            self.assertEqual(bot._ma_hyst_origin_side, "BUY")
            self.assertEqual(bot._ma_confirmed_side, "BUY")

            # Bouncing back out to +0.6 >= H=0.5 holds position (None) and forgets hysteresis
            bot.prev_fast_ma, bot.prev_slow_ma = 100.0, 100.0
            self.assertIsNone(tick(100.6, 100.0))
            self.assertFalse(bot._ma_hyst_active)
            self.assertIsNone(bot._ma_hyst_origin_side)
            self.assertEqual(bot._ma_confirmed_side, "BUY")

    def test_macd_hysteresis_futures_points_and_initial_bias_bypass(self):
        """Verify MACD symmetric hysteresis in points on FuturesBot and initial/Bias threshold bypass."""
        from trading_bot.futures_bot import FuturesBot
        from trading_bot.ma_bot import MABot

        fake = FakeBrokerAdapter(price=90000.0)
        with tempfile.TemporaryDirectory() as tmpdir:
            with patch.object(MABot, "_load_historical_candles", return_value=None), \
                 patch.object(MABot, "start_candle_subscription", return_value=None), \
                 patch.object(MABot, "update_indicators", return_value=None):
                bot = FuturesBot(
                    refresh_token="dummy_refresh_token_over_20_chars",
                    ticker="SiH6",
                    fast_period=5,
                    slow_period=13,
                    interval_minutes=5,
                    max_position_percent=50.0,
                    trade_mode="both",
                    order_type="market",
                    clear_console=False,
                    strategies=["macd"],
                    use_ma=False,
                    use_macd=True,
                    macd_hysteresis=15.0,
                    use_bias=True,
                    use_candle_subscription=False,
                    candle_timeframe="M5",
                    bot_id="test_fut_macd_hyst",
                    name="TestFutMacdHyst",
                    workdir=tmpdir,
                    adapter=fake,
                    broker="bcs",
                )

            # Bias ignores hysteresis completely: even +2.0 pt (> 1e-12) counts as BUY on Bias!
            bot.macd_line, bot.signal_line = 2.0, 0.0
            self.assertEqual(bot._evaluate_bias_trend_signal(), "BUY")

            # Seed initial confirmed BUY
            bot.prev_macd_line, bot.prev_signal_line = None, None
            self.assertIsNone(bot.check_signal_macd())
            self.assertEqual(bot._macd_confirmed_side, "BUY")

            # Crossing 0 to -5 pt (< 15 pt) -> arms hysteresis, returns None
            bot.prev_macd_line, bot.prev_signal_line = 2.0, 0.0
            bot.macd_line, bot.signal_line = -5.0, 0.0
            self.assertIsNone(bot.check_signal_macd())
            self.assertTrue(bot._macd_hyst_active)
            self.assertEqual(bot._macd_hyst_origin_side, "BUY")

            # Breakout at -15.0 pt -> triggers SELL and resets hysteresis
            bot.prev_macd_line, bot.prev_signal_line = -5.0, 0.0
            bot.macd_line, bot.signal_line = -15.0, 0.0
            self.assertEqual(bot.check_signal_macd(), "SELL")
            self.assertEqual(bot._macd_confirmed_side, "SELL")
            self.assertFalse(bot._macd_hyst_active)

    def test_majority_all_weighted_trend_voting_and_veto(self):
        """Verify MAJORITY, ALL, and WEIGHTED modes vote using confirmed trend states with veto protection."""
        from trading_bot.ma_bot import MABot

        fake = FakeBrokerAdapter(price=100.0)
        with tempfile.TemporaryDirectory() as tmpdir:
            def make_multi_bot(mode: str, weights=None):
                with patch.object(MABot, "_load_historical_candles", return_value=None), \
                     patch.object(MABot, "start_candle_subscription", return_value=None), \
                     patch.object(MABot, "update_indicators", return_value=None):
                    return MABot(
                        refresh_token="dummy_refresh_token_over_20_chars",
                        ticker="SBER",
                        fast_period=5,
                        slow_period=13,
                        interval_minutes=5,
                        max_position_percent=50.0,
                        trade_mode="both",
                        order_type="market",
                        clear_console=False,
                        strategies=["ma_cross", "macd", "rsi"],
                        signal_combine_mode=mode,
                        strategy_weights=weights,
                        use_ma=True,
                        ma_strategy="cross",
                        use_macd=True,
                        use_rsi=True,
                        use_bias=False,
                        use_candle_subscription=False,
                        candle_timeframe="M5",
                        bot_id=f"test_vote_{mode}",
                        name=f"TestVote_{mode}",
                        workdir=tmpdir,
                        adapter=fake,
                        broker="bcs",
                    )

            # 1) MAJORITY: MA crosses BUY (impulse='BUY'), MACD is already in bullish trend ('BUY'), RSI is 'NEUTRAL'
            bot_maj = make_multi_bot("majority")
            bot_maj.prev_fast_ma, bot_maj.prev_slow_ma = 99.0, 100.0
            bot_maj.fast_ma, bot_maj.slow_ma = 101.0, 100.0  # impulse BUY
            bot_maj.prev_macd_line, bot_maj.prev_signal_line = 0.4, 0.0
            bot_maj.macd_line, bot_maj.signal_line = 0.5, 0.0  # already BUY trend, no fresh cross!
            bot_maj.rsi_value = 50.0
            bot_maj.prev_rsi_value = 50.0  # neutral
            self.assertEqual(bot_maj.check_signal(), "BUY")  # 2 BUY > 1.5!

            # 2) MAJORITY VETO: MA crosses SELL (impulse='SELL'), while MACD is BUY trend and RSI is bullish trend (35 <= 42, no RSI impulse!)
            # Votes: 2 BUY (trend only) vs 1 SELL (impulse) -> MUST NOT enter BUY without impulse, and MUST NOT enter SELL (outvoted) -> None!
            bot_veto = make_multi_bot("majority")
            bot_veto.prev_fast_ma, bot_veto.prev_slow_ma = 101.0, 100.0
            bot_veto.fast_ma, bot_veto.slow_ma = 99.0, 100.0  # impulse SELL
            bot_veto.prev_macd_line, bot_veto.prev_signal_line = 0.4, 0.0
            bot_veto.macd_line, bot_veto.signal_line = 0.5, 0.0  # trend BUY
            bot_veto.rsi_value = 35.0
            bot_veto.prev_rsi_value = 36.0  # bullish trend (<= 42), > 30 oversold so NO RSI impulse
            self.assertIsNone(bot_veto.check_signal())

            # 3) MAJORITY respects MA confirmed hysteresis trend state (origin side held inside buffer)
            bot_hyst_maj = make_multi_bot("majority")
            bot_hyst_maj.ma_hysteresis = 0.5
            bot_hyst_maj.prev_fast_ma, bot_hyst_maj.prev_slow_ma = 100.2, 100.0
            bot_hyst_maj.fast_ma, bot_hyst_maj.slow_ma = 99.8, 100.0  # -0.2 inside hysteresis buffer; confirmed stays BUY
            bot_hyst_maj._ma_confirmed_side = "BUY"
            bot_hyst_maj._ma_hyst_active = True
            bot_hyst_maj._ma_hyst_origin_side = "BUY"
            bot_hyst_maj.prev_macd_line, bot_hyst_maj.prev_signal_line = -0.1, 0.0
            bot_hyst_maj.macd_line, bot_hyst_maj.signal_line = 0.2, 0.0  # MACD impulse BUY!
            bot_hyst_maj.rsi_value = 50.0
            bot_hyst_maj.prev_rsi_value = 50.0
            # Even though raw MA diff is -0.2, MA confirmed trend state is still BUY! So MA(BUY) + MACD(BUY) = 2/3 -> BUY!
            self.assertEqual(bot_hyst_maj.check_signal(), "BUY")

            # 4) ALL: requires impulse + ALL active strategies in that direction
            bot_all = make_multi_bot("all")
            bot_all.prev_fast_ma, bot_all.prev_slow_ma = 99.0, 100.0
            bot_all.fast_ma, bot_all.slow_ma = 101.0, 100.0  # impulse BUY
            bot_all.prev_macd_line, bot_all.prev_signal_line = 0.3, 0.0
            bot_all.macd_line, bot_all.signal_line = 0.4, 0.0  # BUY trend
            bot_all.rsi_value = 25.0
            bot_all.prev_rsi_value = 25.0  # BUY trend (oversold)
            self.assertEqual(bot_all.check_signal(), "BUY")

            bot_all.rsi_value = 50.0  # RSI neutral -> not ALL BUY
            bot_all.prev_fast_ma, bot_all.prev_slow_ma = 99.0, 100.0
            bot_all.fast_ma, bot_all.slow_ma = 101.0, 100.0
            self.assertIsNone(bot_all.check_signal())

            # 5) WEIGHTED: votes by weight + impulse check
            bot_w = make_multi_bot("weighted", weights={"ma_cross": 0.6, "macd": 0.3, "rsi": 0.1})
            bot_w.prev_fast_ma, bot_w.prev_slow_ma = 99.0, 100.0
            bot_w.fast_ma, bot_w.slow_ma = 101.0, 100.0  # impulse BUY (0.6 > 0.5 threshold)
            bot_w.prev_macd_line, bot_w.prev_signal_line = -0.3, 0.0
            bot_w.macd_line, bot_w.signal_line = -0.2, 0.0  # SELL (0.3)
            bot_w.rsi_value = 50.0
            self.assertEqual(bot_w.check_signal(), "BUY")

    def test_edge_cases_closed_candles_and_sync_latch_preservation(self):
        """Verify closed_candles_only skips intrabar price indicator updates and candle sync preserves pre-latched signals."""
        from trading_bot.ma_bot import MABot

        fake = FakeBrokerAdapter(price=100.0)
        with tempfile.TemporaryDirectory() as tmpdir:
            candles = [
                {"time": f"2026-01-01T10:{i:02d}:00Z", "open": 100.0, "high": 100.5, "low": 99.5, "close": 100.0 + i * 0.1, "volume": 10}
                for i in range(20)
            ]
            with patch.object(MABot, "_load_historical_candles", return_value=None), \
                 patch.object(MABot, "start_candle_subscription", return_value=None):
                bot = MABot(
                    refresh_token="dummy_refresh_token_over_20_chars",
                    ticker="SBER",
                    fast_period=5,
                    slow_period=13,
                    interval_minutes=5,
                    max_position_percent=50.0,
                    trade_mode="both",
                    order_type="market",
                    clear_console=False,
                    strategies=["ma_cross", "macd"],
                    use_ma=True,
                    ma_strategy="cross",
                    use_macd=True,
                    use_bias=False,
                    use_candle_subscription=False,
                    candle_timeframe="M5",
                    closed_candles_only=True,
                    bot_id="test_edge_closed_sync",
                    name="TestEdgeClosedSync",
                    workdir=tmpdir,
                    adapter=fake,
                    broker="alor",
                )

            # 1) closed_candles_only=True MUST NOT call _update_live_candle or update_indicators on _on_price_update
            with patch.object(bot, "_update_live_candle", return_value=True) as mock_live, \
                 patch.object(bot, "update_indicators") as mock_upd:
                bot._on_price_update(105.0)
                mock_live.assert_not_called()
                mock_upd.assert_not_called()

            # 2) _sync_bcs_historical_candles preserves pre-latched signals when confirmed side didn't change
            bot._ma_confirmed_side = "BUY"
            bot._macd_confirmed_side = "SELL"
            bot._latched_ma_signal = "BUY"
            bot._latched_macd_signal = "SELL"

            with patch.object(bot, "get_candles", return_value=candles), \
                 patch.object(bot, "update_indicators") as mock_sync_upd:
                ok = bot._sync_bcs_historical_candles(reason="test_sync")
                self.assertTrue(ok)
                mock_sync_upd.assert_called_once()

            self.assertEqual(bot._latched_ma_signal, "BUY")
            self.assertEqual(bot._latched_macd_signal, "SELL")


if __name__ == "__main__":
    unittest.main()
