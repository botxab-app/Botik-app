import os
import sys
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from adapters.base import OrderResult, OrderSide, OrderStatus, OrderType
from adapters.bcs_adapter import BcsAdapter
from adapters.finam_adapter import FinamAdapter
from base_bot import BCSBaseBot
from futures_bot import FuturesBot
from ma_bot import MABot


class _FakeAdapter:
    """Минимальный адаптер-заглушка для проверки логики Variant 2 и Order Chasing."""

    def __init__(self, best_bid=5400.0, best_ask=5402.0):
        self.best_bid = best_bid
        self.best_ask = best_ask
        self.bid_ask_calls = 0
        self.limit_orders = []
        self.market_orders = []
        self.cancelled_orders = []
        self.order_statuses = {}
        self.active_orders_remote = []

    def get_best_bid_ask(self, ticker, class_code=None):
        self.bid_ask_calls += 1
        if self.best_bid and self.best_ask:
            return (self.best_bid, self.best_ask)
        return None

    def get_ticker_price(self, ticker, class_code=None):
        if self.best_bid and self.best_ask:
            return (self.best_bid + self.best_ask) / 2.0
        return None

    def place_limit_order(self, ticker, side, quantity, price, client_order_id=None):
        oid = f"ord_{len(self.limit_orders) + 1}"
        cid = client_order_id or f"cid_{len(self.limit_orders) + 1}"
        self.limit_orders.append({
            "ticker": ticker,
            "side": side,
            "quantity": quantity,
            "price": price,
            "order_id": oid,
            "client_order_id": cid,
        })
        return OrderResult(
            success=True,
            order_id=oid,
            client_order_id=cid,
            status=OrderStatus.NEW,
            avg_price=price,
        )

    def place_market_order(self, ticker, side, quantity, client_order_id=None):
        oid = f"mkt_{len(self.market_orders) + 1}"
        cid = client_order_id or f"mcid_{len(self.market_orders) + 1}"
        self.market_orders.append({
            "ticker": ticker,
            "side": side,
            "quantity": quantity,
            "order_id": oid,
            "client_order_id": cid,
        })
        return OrderResult(
            success=True,
            order_id=oid,
            client_order_id=cid,
            status=OrderStatus.NEW,
        )

    def get_order_status(self, order_id, client_order_id=None):
        return self.order_statuses.get(order_id) or self.order_statuses.get(client_order_id)

    def get_active_orders(self, ticker=None):
        return list(self.active_orders_remote)

    def cancel_order(self, order_id, client_order_id=None):
        self.cancelled_orders.append((order_id, client_order_id))
        return True

    def get_positions(self):
        return []

    def get_balance(self):
        return None


def _make_bot(cls, *, bot_type, class_code, order_type="limit", adapter=None, bid=5400.0, ask=5402.0, step=1.0):
    bot = cls.__new__(cls)
    bot.ticker = "VBH7" if bot_type == "futures" else "SBER"
    bot.name = bot.ticker
    bot.bot_id = f"test_{bot.ticker}"
    bot.user_id = "test_user"
    bot.bot_type = bot_type
    bot.class_code = class_code
    bot.broker_id = "finam"
    bot.broker_name = "Финам"
    bot.order_type = order_type
    bot._configured_order_type = order_type
    bot.backtest_mode = False
    bot.trade_mode = "both"
    bot.lot_size = 1
    bot.price_step = step
    bot.minimum_step = step
    bot.price_scale = 2
    bot.step_price = 1.0
    bot.initial_margin_buy = 2000.0
    bot.initial_margin_sell = 2000.0
    bot.fallback_initial_margin = None
    bot._broker_margin_stale = False
    bot.max_contracts = None
    bot.allow_min_one_contract = False
    bot.available_cash = 50000.0
    bot.free_cash = 50000.0
    bot.position_open = False
    bot.short_position_open = False
    bot.current_quantity = 0.0
    bot.short_quantity = 0.0
    bot.average_price = 0.0
    bot.short_average_price = 0.0
    bot.current_invested = 0.0
    bot.short_invested = 0.0
    bot.cached_bid = bid
    bot.cached_ask = ask
    bot.cached_spread = max(0.0, ask - bid) if (bid and ask) else 0.0
    bot.cached_price = (bid + ask) / 2.0 if (bid and ask) else 5401.0
    bot.order_book_update_time = time.time()
    bot.last_price_fetch = time.time()
    bot.last_order_book = None
    bot.candles = []
    bot.active_orders = []
    bot._active_order_meta = {}
    bot._order_creation_time = {}
    bot._order_meta_history = {}
    bot._placed_order_ids = set()
    bot._order_pos_applied_qty = {}
    bot._bot_cancelled_order_ids = set()
    bot._active_order_lock = threading.RLock()
    bot._position_lock = threading.RLock()
    bot._orders_in_flight = 0
    bot._last_chase_count = 0
    bot._short_disabled = False
    bot._short_reject_count = 0
    bot.deferred_order = None
    bot._next_order_context = None
    bot._last_close_reason = None
    bot._last_close_sources = []
    bot._last_entry_reason = None
    bot._last_entry_sources = []
    bot._last_planka_log = {}
    bot.PASSIVE_ACCUMULATION_THRESHOLD_RUB = 100000.0
    bot.adapter = adapter or _FakeAdapter(best_bid=bid, best_ask=ask)
    bot.save_state = MagicMock()
    bot.sync_positions = MagicMock()
    bot.update_balance = MagicMock()
    bot.get_available_cash = MagicMock(return_value=50000.0)
    bot.is_trading_available = MagicMock(return_value=(True, "OPEN"))
    bot.get_orderbook_planka_state = MagicMock(return_value={"blocked": False, "reason": ""})
    if bot_type == "futures":
        bot.ensure_futures_spec_loaded = MagicMock(return_value=True)
    return bot


class TestStage4FuturesVariant2Execution(unittest.TestCase):
    def test_futures_entries_strictly_passive_maker_even_if_order_type_market(self):
        for ot in ("market", "limit"):
            adapter = _FakeAdapter(best_bid=5400.0, best_ask=5403.0)
            bot = _make_bot(FuturesBot, bot_type="futures", class_code="SPBFUT", order_type=ot, adapter=adapter, bid=5400.0, ask=5403.0)

            ok_long = bot.open_long(50.0)
            self.assertTrue(ok_long)
            self.assertEqual(len(adapter.market_orders), 0, f"Futures LONG must not send market orders (order_type={ot})")
            self.assertEqual(len(adapter.limit_orders), 1)
            self.assertEqual(adapter.limit_orders[0]["side"], OrderSide.BUY)
            self.assertEqual(adapter.limit_orders[0]["price"], 5401.0)  # first-in-book Maker #1 (Bid+step < Ask)
            cid_long = adapter.limit_orders[0]["client_order_id"]
            self.assertTrue(bot._active_order_meta[cid_long]["passive_entry"])
            self.assertFalse(bot._active_order_meta[cid_long]["aggressive_exit"])

            # Clear active order and test open_short
            bot.active_orders.clear()
            bot._active_order_meta.clear()
            ok_short = bot.open_short(50.0)
            self.assertTrue(ok_short)
            self.assertEqual(len(adapter.market_orders), 0)
            self.assertEqual(len(adapter.limit_orders), 2)
            self.assertEqual(adapter.limit_orders[1]["side"], OrderSide.SELL)
            self.assertEqual(adapter.limit_orders[1]["price"], 5402.0)  # first-in-book Maker #1 (Ask-step > Bid)
            cid_short = adapter.limit_orders[1]["client_order_id"]
            self.assertTrue(bot._active_order_meta[cid_short]["passive_entry"])
            self.assertFalse(bot._active_order_meta[cid_short]["aggressive_exit"])

    def test_futures_normal_exits_strictly_passive_maker(self):
        for normal_reason in ("indicator", "breakeven", "tema_flat_exit"):
            adapter = _FakeAdapter(best_bid=5400.0, best_ask=5403.0)
            bot = _make_bot(FuturesBot, bot_type="futures", class_code="SPBFUT", order_type="limit", adapter=adapter, bid=5400.0, ask=5403.0)
            bot.position_open = True
            bot.current_quantity = 2.0
            bot._next_order_context = {"reason": normal_reason, "sources": ["tema"]}

            ok = bot.close_long()
            self.assertTrue(ok)
            self.assertEqual(adapter.limit_orders[-1]["side"], OrderSide.SELL)
            self.assertEqual(adapter.limit_orders[-1]["price"], 5402.0, f"{normal_reason} close_long must quote Maker #1 inside 3-tick spread")
            cid = adapter.limit_orders[-1]["client_order_id"]
            self.assertTrue(bot._active_order_meta[cid]["passive_entry"])
            self.assertFalse(bot._active_order_meta[cid]["aggressive_exit"])

            # Close SHORT passively at Maker #1 (Bid+step)
            bot.active_orders.clear()
            bot._active_order_meta.clear()
            bot.position_open = False
            bot.current_quantity = 0.0
            bot.short_position_open = True
            bot.short_quantity = 2.0
            bot._next_order_context = {"reason": normal_reason, "sources": ["tema"]}

            ok_s = bot.close_short()
            self.assertTrue(ok_s)
            self.assertEqual(adapter.limit_orders[-1]["side"], OrderSide.BUY)
            self.assertEqual(adapter.limit_orders[-1]["price"], 5401.0, f"{normal_reason} close_short must quote Maker #1 inside 3-tick spread")
            cid_s = adapter.limit_orders[-1]["client_order_id"]
            self.assertTrue(bot._active_order_meta[cid_s]["passive_entry"])
            self.assertFalse(bot._active_order_meta[cid_s]["aggressive_exit"])

    def test_futures_emergency_protective_exits_aggressive_and_chase_steps_1_to_2_ticks(self):
        for emerg_reason in ("adverse_exit", "trailing_stop", "breakdown_cross", "expiration"):
            adapter = _FakeAdapter(best_bid=5400.0, best_ask=5403.0)
            bot = _make_bot(FuturesBot, bot_type="futures", class_code="SPBFUT", order_type="limit", adapter=adapter, bid=5400.0, ask=5403.0, step=1.0)
            bot.position_open = True
            bot.current_quantity = 3.0
            bot._next_order_context = {"reason": emerg_reason, "sources": []}

            # Attempt 0: SELL strictly at Bid (5400.0)
            bot._last_chase_count = 0
            self.assertTrue(bot.close_long())
            self.assertEqual(adapter.limit_orders[-1]["price"], 5400.0)
            cid0 = adapter.limit_orders[-1]["client_order_id"]
            self.assertFalse(bot._active_order_meta[cid0]["passive_entry"])
            self.assertTrue(bot._active_order_meta[cid0]["aggressive_exit"])

            # Order Chasing retry 1: SELL at Bid - 1*step (5399.0)
            bot.active_orders.clear()
            bot._active_order_meta.clear()
            bot._last_chase_count = 1
            self.assertTrue(bot.close_long())
            self.assertEqual(adapter.limit_orders[-1]["price"], 5399.0)

            # Order Chasing retry 2: SELL at Bid - 2*step (5398.0)
            bot.active_orders.clear()
            bot._active_order_meta.clear()
            bot._last_chase_count = 2
            self.assertTrue(bot.close_long())
            self.assertEqual(adapter.limit_orders[-1]["price"], 5398.0)

            # Order Chasing retry 4: capped at 2*step (5398.0)
            bot.active_orders.clear()
            bot._active_order_meta.clear()
            bot._last_chase_count = 4
            self.assertTrue(bot.close_long())
            self.assertEqual(adapter.limit_orders[-1]["price"], 5398.0)

        # Symmetric test for closing SHORT on emergency exit (BUY at Ask, then Ask+1, Ask+2)
        adapter_s = _FakeAdapter(best_bid=5400.0, best_ask=5403.0)
        bot_s = _make_bot(FuturesBot, bot_type="futures", class_code="SPBFUT", order_type="limit", adapter=adapter_s, bid=5400.0, ask=5403.0, step=1.0)
        bot_s.short_position_open = True
        bot_s.short_quantity = 2.0
        bot_s._next_order_context = {"reason": "adverse_exit", "sources": []}

        bot_s._last_chase_count = 0
        self.assertTrue(bot_s.close_short())
        self.assertEqual(adapter_s.limit_orders[-1]["price"], 5403.0)

        bot_s.active_orders.clear()
        bot_s._active_order_meta.clear()
        bot_s._last_chase_count = 1
        self.assertTrue(bot_s.close_short())
        self.assertEqual(adapter_s.limit_orders[-1]["price"], 5404.0)

        bot_s.active_orders.clear()
        bot_s._active_order_meta.clear()
        bot_s._last_chase_count = 2
        self.assertTrue(bot_s.close_short())
        self.assertEqual(adapter_s.limit_orders[-1]["price"], 5405.0)

    def test_stale_orderbook_triggers_fresh_refresh_before_pricing(self):
        adapter = _FakeAdapter(best_bid=5410.0, best_ask=5412.0)
        bot = _make_bot(FuturesBot, bot_type="futures", class_code="SPBFUT", order_type="limit", adapter=adapter, bid=5400.0, ask=5402.0)
        # Make cached orderbook stale (> 30s)
        bot.order_book_update_time = time.time() - 45.0

        p_buy_maker = bot.get_execution_limit_price("buy", passive=True)
        self.assertEqual(adapter.bid_ask_calls, 1)
        self.assertEqual(p_buy_maker, 5411.0)
        self.assertEqual(bot.cached_bid, 5410.0)
        self.assertEqual(bot.cached_ask, 5412.0)

        # Fresh cache now — second call should NOT hit adapter again
        p_sell_maker = bot.get_execution_limit_price("sell", passive=True)
        self.assertEqual(adapter.bid_ask_calls, 1)
        self.assertEqual(p_sell_maker, 5411.0)

        # Passive mode must NEVER cross spread even if aggressive_ticks is passed
        p_buy_clamped = bot.get_execution_limit_price("buy", passive=True, aggressive_ticks=2)
        self.assertEqual(p_buy_clamped, 5411.0)

    def test_stale_orderbook_refresh_rejects_anomalous_quote(self):
        adapter = _FakeAdapter(best_bid=6200.0, best_ask=6205.0)  # >14% anomaly vs cached 5401
        bot = _make_bot(FuturesBot, bot_type="futures", class_code="SPBFUT", order_type="limit", adapter=adapter, bid=5400.0, ask=5402.0)
        bot.order_book_update_time = time.time() - 45.0

        refreshed = bot._refresh_orderbook_if_stale(max_age=30.0)
        self.assertFalse(refreshed)
        self.assertEqual(bot.cached_bid, 5400.0)
        self.assertEqual(bot.cached_ask, 5402.0)

    def test_order_chasing_timeout_preserves_maker_and_aggressive_modes(self):
        # 1. Passive Futures entry times out -> LIMIT_CHASE_TIMEOUT (NOT PASSIVE_ACCUMULATION) with passive_entry=True
        adapter = _FakeAdapter(best_bid=5400.0, best_ask=5402.0)
        bot = _make_bot(FuturesBot, bot_type="futures", class_code="SPBFUT", order_type="limit", adapter=adapter)
        self.assertTrue(bot.open_long(50.0))
        cid = bot.active_orders[0]
        oid = bot._active_order_meta[cid]["order_id"]
        bot._order_creation_time[cid] = time.time() - 95.0
        adapter.order_statuses[oid] = OrderResult(
            success=True, order_id=oid, client_order_id=cid, status=OrderStatus.NEW, avg_price=5400.0
        )

        bot.reconcile_active_orders(force=True)
        # Instant fast reprice keeps 1 active order in book while preserving passive_entry=True and chases_count=1
        self.assertEqual(len(bot.active_orders), 1)
        new_cid = bot.active_orders[0]
        self.assertNotEqual(new_cid, cid)
        self.assertTrue(bot._active_order_meta[new_cid]["passive_entry"])
        self.assertFalse(bot._active_order_meta[new_cid]["aggressive_exit"])
        self.assertEqual(bot._active_order_meta[new_cid]["chases_count"], 1)
        self.assertEqual(bot._last_chase_count, 1)

        # 2. Aggressive protective exit times out -> instant reprice preserving aggressive_exit=True, passive_entry=False
        adapter2 = _FakeAdapter(best_bid=5400.0, best_ask=5402.0)
        bot2 = _make_bot(FuturesBot, bot_type="futures", class_code="SPBFUT", order_type="market", adapter=adapter2)
        bot2.position_open = True
        bot2.current_quantity = 2.0
        bot2._next_order_context = {"reason": "adverse_exit", "sources": []}
        self.assertTrue(bot2.close_long())
        cid2 = bot2.active_orders[0]
        oid2 = bot2._active_order_meta[cid2]["order_id"]
        bot2._order_creation_time[cid2] = time.time() - 95.0
        adapter2.order_statuses[oid2] = OrderResult(
            success=True, order_id=oid2, client_order_id=cid2, status=OrderStatus.NEW, avg_price=5400.0
        )

        bot2.reconcile_active_orders(force=True)
        self.assertEqual(len(bot2.active_orders), 1)
        new_cid2 = bot2.active_orders[0]
        self.assertNotEqual(new_cid2, cid2)
        self.assertFalse(bot2._active_order_meta[new_cid2]["passive_entry"])
        self.assertTrue(bot2._active_order_meta[new_cid2]["aggressive_exit"])
        self.assertEqual(bot2._active_order_meta[new_cid2]["chases_count"], 1)
        self.assertEqual(bot2._last_chase_count, 1)

    def test_chase_counter_isolated_across_reversal_legs(self):
        adapter = _FakeAdapter(best_bid=5400.0, best_ask=5402.0)
        bot = _make_bot(FuturesBot, bot_type="futures", class_code="SPBFUT", order_type="limit", adapter=adapter)
        bot.position_open = True
        bot.current_quantity = 2.0
        bot.average_price = 5400.0

        # Simulate prior chases left over before registering REVERSE_TO_SHORT
        bot._last_chase_count = 4
        bot._register_deferred_order(
            {
                "side": "sell",
                "price": 5400.0,
                "signal_price": 5400.0,
                "is_short": True,
                "is_closing": False,
                "signal_reason": "reverse",
            },
            reason="REVERSE_TO_SHORT",
        )
        self.assertEqual(bot._last_chase_count, 0)
        self.assertEqual(bot.deferred_order["chases_count"], 0)
        self.assertTrue(bot.deferred_order["passive_entry"])

        # Now closing order chases 3 times immediately while keeping REVERSE_TO_SHORT isolated at chases_count=0
        bot._next_order_context = {"reason": "indicator", "sources": ["tema"]}
        self.assertTrue(bot.close_long())
        cid = bot.active_orders[0]
        oid = bot._active_order_meta[cid]["order_id"]

        for expected_chase in (1, 2, 3):
            bot._order_creation_time[cid] = time.time() - 95.0
            bot._active_order_meta[cid]["last_reprice_ts"] = time.time() - 10.0
            adapter.order_statuses[oid] = OrderResult(
                success=True, order_id=oid, client_order_id=cid, status=OrderStatus.NEW, avg_price=5401.0
            )
            bot.reconcile_active_orders(force=True)
            self.assertEqual(bot._last_chase_count, expected_chase)
            self.assertEqual(len(bot.active_orders), 1)
            cid = bot.active_orders[0]
            oid = bot._active_order_meta[cid]["order_id"]
            self.assertEqual(bot._active_order_meta[cid]["chases_count"], expected_chase)
            self.assertIsNotNone(bot.deferred_order)
            self.assertEqual(bot.deferred_order["reason"], "REVERSE_TO_SHORT")
            self.assertEqual(bot.deferred_order["chases_count"], 0)

        # Closing order finally fills!
        bot._order_creation_time[cid] = time.time() - 5.0
        adapter.order_statuses[oid] = OrderResult(
            success=True,
            order_id=oid,
            client_order_id=cid,
            status=OrderStatus.FILLED,
            executed_qty=2.0,
            avg_price=5401.0,
        )
        bot.reconcile_active_orders(force=True)

        # Position is flat, _last_chase_count is 0, and REVERSE_TO_SHORT is preserved cleanly with chases_count=0!
        self.assertFalse(bot.position_open)
        self.assertEqual(bot._last_chase_count, 0)
        self.assertIsNotNone(bot.deferred_order)
        self.assertEqual(bot.deferred_order["reason"], "REVERSE_TO_SHORT")
        self.assertEqual(bot.deferred_order["chases_count"], 0)

    def test_spot_stock_behavior_remains_unchanged(self):
        # 1. Spot limit order (<100k ₽): aggressive Marketable Limit (BUY at Ask, SELL at Bid)
        adapter_lim = _FakeAdapter(best_bid=300.0, best_ask=300.5)
        spot_lim = _make_bot(MABot, bot_type="stock", class_code="TQBR", order_type="limit", adapter=adapter_lim, bid=300.0, ask=300.5, step=0.01)
        spot_lim.lot_size = 10
        spot_lim.get_available_cash = MagicMock(return_value=10000.0)

        self.assertTrue(spot_lim.open_long(50.0))
        self.assertEqual(len(adapter_lim.limit_orders), 1)
        self.assertEqual(adapter_lim.limit_orders[0]["price"], 300.5)  # Ask (Marketable Limit)
        cid = adapter_lim.limit_orders[0]["client_order_id"]
        self.assertFalse(spot_lim._active_order_meta[cid]["passive_entry"])

        # 2. Spot market order: still places market order on entry and close
        adapter_mkt = _FakeAdapter(best_bid=300.0, best_ask=300.5)
        spot_mkt = _make_bot(MABot, bot_type="stock", class_code="TQBR", order_type="market", adapter=adapter_mkt, bid=300.0, ask=300.5, step=0.01)
        spot_mkt.lot_size = 10
        spot_mkt.get_available_cash = MagicMock(return_value=10000.0)

        self.assertTrue(spot_mkt.open_long(50.0))
        self.assertEqual(len(adapter_mkt.market_orders), 1)
        self.assertEqual(len(adapter_mkt.limit_orders), 0)

        spot_mkt.active_orders.clear()
        spot_mkt._active_order_meta.clear()
        spot_mkt.position_open = True
        spot_mkt.current_quantity = 10.0
        self.assertTrue(spot_mkt.close_long())
        self.assertEqual(len(adapter_mkt.market_orders), 2)
        self.assertEqual(len(adapter_mkt.limit_orders), 0)

    def test_adapters_get_best_bid_ask_finam_and_bcs(self):
        from unittest.mock import patch

        # 1. Finam gRPC LastQuote -> (bid, ask)
        finam = FinamAdapter.__new__(FinamAdapter)
        finam._use_grpc = True
        finam.resolve_symbol = MagicMock(return_value="VBH7@RTSX")
        finam.authenticate = MagicMock(return_value=False)
        quote_obj = SimpleNamespace(
            bid=SimpleNamespace(value="5400.0"),
            ask=SimpleNamespace(value="5402.0"),
        )
        finam._grpc_client = SimpleNamespace(
            market_data=SimpleNamespace(LastQuote=MagicMock(return_value=SimpleNamespace(quote=quote_obj)))
        )
        with patch("adapters.finam_adapter.QuoteRequest", side_effect=lambda symbol: SimpleNamespace(symbol=symbol)):
            self.assertEqual(finam.get_best_bid_ask("VBH7", class_code="SPBFUT"), (5400.0, 5402.0))

        # 2. Finam REST fallback -> (bid, ask)
        finam_rest = FinamAdapter.__new__(FinamAdapter)
        finam_rest._use_grpc = False
        finam_rest._grpc_client = None
        finam_rest.resolve_symbol = MagicMock(return_value="VBH7@RTSX")
        finam_rest.authenticate = MagicMock(return_value=True)
        rest_resp = MagicMock(status_code=200)
        rest_resp.json.return_value = {"quote": {"bid": {"value": "5405.0"}, "ask": {"value": "5407.0"}}}
        finam_rest._request_api = MagicMock(return_value=rest_resp)
        self.assertEqual(finam_rest.get_best_bid_ask("VBH7", class_code="SPBFUT"), (5405.0, 5407.0))

        # 3. BCS REST orderbook -> (bid, ask)
        bcs = BcsAdapter.__new__(BcsAdapter)
        bcs.ORDERBOOK_URL = "https://example.test/orderbook"
        bcs.access_token = "tok"
        bcs.authenticate = MagicMock(return_value=True)
        bcs._resolve_class_code = MagicMock(return_value="SPBFUT")
        resp = MagicMock(status_code=200)
        resp.json.return_value = {"bids": [{"price": 5401.0}], "asks": [{"price": 5404.0}]}
        bcs.session = SimpleNamespace(get=MagicMock(return_value=resp))
        self.assertEqual(bcs.get_best_bid_ask("VBH7", class_code="SPBFUT"), (5401.0, 5404.0))


if __name__ == "__main__":
    unittest.main()
