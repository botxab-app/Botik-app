import json
import os
import sys
import threading
import time
import unittest
from datetime import datetime, timezone
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from adapters.base import OrderResult, OrderSide, OrderStatus, OrderType
from adapters.bcs_adapter import BcsAdapter
from base_bot import OrderBook, OrderBookLevel, compute_orderbook_chase_plan
from bcs_hub import BcsMarketDataHub, BcsMdRegistration, BcsTradingStreamsHub
from futures_bot import FuturesBot


class _FakeBcsEditAdapter:
    """Мок адаптера БКС с поддержкой нативного update_order и отслеживанием отмен/лимиток."""

    def __init__(self, native_success: bool = True, native_fill_on_taker: bool = False):
        self.broker_id = "bcs"
        self.broker_name = "БКС"
        self.native_success = native_success
        self.native_fill_on_taker = native_fill_on_taker
        self.updates = []
        self.cancels = []
        self.limit_orders = []
        self.order_statuses = {}
        self.best_bid = 2780.0
        self.best_ask = 2782.0

    def get_best_bid_ask(self, ticker, class_code="SPBFUT"):
        return (self.best_bid, self.best_ask)

    def place_limit_order(self, ticker, side, quantity, price, client_order_id=None):
        idx = len(self.limit_orders) + 1
        oid = f"ex_{idx}"
        cid = client_order_id or f"cid_{idx}"
        self.limit_orders.append({
            "order_id": oid,
            "client_order_id": cid,
            "ticker": ticker,
            "side": side,
            "quantity": quantity,
            "price": price,
        })
        return OrderResult(
            success=True,
            order_id=oid,
            client_order_id=cid,
            status=OrderStatus.NEW,
            avg_price=price,
        )

    def update_order(self, order_id, quantity, price=None, order_type=OrderType.LIMIT, ticker=None, client_order_id=None):
        idx = len(self.updates) + 1
        new_cid = f"edit_cid_{idx}"
        new_oid = f"edit_ex_{idx}"
        self.updates.append({
            "order_id": order_id,
            "client_order_id": client_order_id,
            "new_client_order_id": new_cid,
            "quantity": quantity,
            "price": price,
            "ticker": ticker,
        })
        if not self.native_success:
            return OrderResult(
                success=False,
                order_id=order_id,
                client_order_id=new_cid,
                status=OrderStatus.REJECTED,
                error_message="edit not supported",
            )
        st = OrderStatus.NEW
        exec_qty = 0.0
        if self.native_fill_on_taker and price is not None and price <= self.best_bid:
            st = OrderStatus.FILLED
            exec_qty = float(quantity)
        return OrderResult(
            success=True,
            order_id=new_oid,
            client_order_id=new_cid,
            status=st,
            executed_qty=exec_qty,
            avg_price=float(price or 0.0),
        )

    def cancel_order(self, order_id, client_order_id=None):
        self.cancels.append(order_id)
        return True

    def get_order_status(self, order_id, client_order_id=None):
        return self.order_statuses.get(order_id) or self.order_statuses.get(client_order_id) or OrderResult(
            success=True,
            order_id=str(order_id),
            client_order_id=str(client_order_id or order_id),
            status=OrderStatus.NEW,
        )

    def get_active_orders(self, ticker=None):
        return []


def _make_live_futures_bot(adapter, bid=2780.0, ask=2782.0, step=0.5):
    bot = FuturesBot.__new__(FuturesBot)
    bot.bot_id = "test_imoexf"
    bot.user_id = "u_test"
    bot.name = "IMOEXF Test"
    bot.bot_type = "futures"
    bot.ticker = "IMOEXF"
    bot.class_code = "SPBFUT"
    bot.broker_id = getattr(adapter, "broker_id", "bcs")
    bot.broker_name = getattr(adapter, "broker_name", "БКС")
    bot.adapter = adapter
    bot.paper_trading = False
    bot.backtest_mode = False
    bot.order_type = "limit"
    bot.lot_size = 1
    bot.minimum_step = step
    bot.price_step = step
    bot.price_scale = 2
    bot.step_price = 5.0
    bot.initial_margin_buy = 4800.0
    bot.initial_margin_sell = 4800.0
    bot._initial_margin_source = "broker"
    bot._broker_margin_stale = False
    bot.cached_price = (bid + ask) / 2.0
    bot.cached_bid = bid
    bot.cached_ask = ask
    bot.cached_spread = ask - bid
    bot.last_order_book = None
    bot.order_book_update_time = time.time()
    bot._orderbook_wake_event = threading.Event()
    bot._active_order_lock = threading.RLock()
    bot._position_lock = threading.RLock()
    bot.active_orders = []
    bot._active_order_meta = {}
    bot._order_creation_time = {}
    bot._bot_cancelled_order_ids = set()
    bot._placed_order_ids = set()
    bot._order_pos_applied_qty = {}
    bot._last_planka_log = {}
    bot._last_chase_count = 0
    bot.deferred_order = None
    bot._next_order_context = None
    bot._last_close_reason = None
    bot.position_open = False
    bot.short_position_open = False
    bot.current_quantity = 0.0
    bot.short_quantity = 0.0
    bot.average_price = 0.0
    bot.short_average_price = 0.0
    bot.current_invested = 0.0
    bot.short_invested = 0.0
    bot.realized_pl = 0.0
    bot.daily_loss_exceeded = False
    bot.adverse_exit_percent = 3.0
    bot.max_contracts = None
    bot.save_state = MagicMock()
    bot.sync_positions = MagicMock()
    bot.update_balance = MagicMock()
    bot.get_available_cash = MagicMock(return_value=100000.0)
    bot.is_trading_available = MagicMock(return_value=(True, "OPEN"))
    bot.ensure_futures_spec_loaded = MagicMock(return_value=True)
    return bot


class TestStage7OrderbookChasingAndBcsMargin(unittest.TestCase):
    # ------------------------------------------------------------------
    # 1. Pure orderbook chase planner tests
    # ------------------------------------------------------------------
    def test_no_self_frontrunning_when_sole_first_in_book(self):
        # SELL: our order (qty=2) is the ONLY order at best_ask=2781.5 -> MUST HOLD
        plan_sell = compute_orderbook_chase_plan(
            side="sell",
            my_price=2781.5,
            my_rem_qty=2,
            best_bid=2780.0,
            best_bid_qty=10,
            best_ask=2781.5,
            best_ask_qty=2,
            step=0.5,
            order_age_sec=10.0,
        )
        self.assertEqual(plan_sell["action"], "hold")
        self.assertEqual(plan_sell["reason"], "sole_first_in_book")

        # BUY: our order (qty=3) is the ONLY order at best_bid=2780.5 -> MUST HOLD
        plan_buy = compute_orderbook_chase_plan(
            side="buy",
            my_price=2780.5,
            my_rem_qty=3,
            best_bid=2780.5,
            best_bid_qty=3,
            best_ask=2782.0,
            best_ask_qty=5,
            step=0.5,
            order_age_sec=10.0,
        )
        self.assertEqual(plan_buy["action"], "hold")
        self.assertEqual(plan_buy["reason"], "sole_first_in_book")

    def test_reprice_maker_first_when_outbid_or_shared_on_wide_spread(self):
        # SELL outbid: my_price=2782.0, someone posted 2781.5 while best_bid=2780.0 (spread=1.5 >= 2*0.5)
        # -> step ahead to 2781.0 (Maker #1)
        p1 = compute_orderbook_chase_plan(
            side="sell",
            my_price=2782.0,
            my_rem_qty=2,
            best_bid=2780.0,
            best_bid_qty=5,
            best_ask=2781.5,
            best_ask_qty=4,
            step=0.5,
        )
        self.assertEqual(p1["action"], "reprice")
        self.assertEqual(p1["target_price"], 2781.0)
        self.assertEqual(p1["mode"], "maker_first")

        # SELL shared top level: my_price=2781.5 (qty=2), total ask qty at 2781.5 is 7 (foreign volume!)
        # spread=1.5 >= 1.0 -> step ahead to 2781.0 (Maker #1)
        p2 = compute_orderbook_chase_plan(
            side="sell",
            my_price=2781.5,
            my_rem_qty=2,
            best_bid=2780.0,
            best_bid_qty=5,
            best_ask=2781.5,
            best_ask_qty=7,
            step=0.5,
        )
        self.assertEqual(p2["action"], "reprice")
        self.assertEqual(p2["target_price"], 2781.0)
        self.assertEqual(p2["mode"], "maker_first")

        # BUY symmetric: outbid on 2780.5 while best_ask=2782.0 -> 2781.0
        p3 = compute_orderbook_chase_plan(
            side="buy",
            my_price=2780.0,
            my_rem_qty=2,
            best_bid=2780.5,
            best_bid_qty=5,
            best_ask=2782.0,
            best_ask_qty=5,
            step=0.5,
        )
        self.assertEqual(p3["action"], "reprice")
        self.assertEqual(p3["target_price"], 2781.0)
        self.assertEqual(p3["mode"], "maker_first")

    def test_taker_strike_allowed_on_1_tick_spread(self):
        # SELL outbid on 1-tick spread (2780.0 / 2780.5, my_price=2781.0) -> Taker strike into best_bid 2780.0!
        p_outbid = compute_orderbook_chase_plan(
            side="sell",
            my_price=2781.0,
            my_rem_qty=2,
            best_bid=2780.0,
            best_bid_qty=10,
            best_ask=2780.5,
            best_ask_qty=4,
            step=0.5,
            order_age_sec=0.5,
            allow_taker_on_min_spread=True,
        )
        self.assertEqual(p_outbid["action"], "reprice")
        self.assertEqual(p_outbid["target_price"], 2780.0)
        self.assertEqual(p_outbid["mode"], "taker_strike")

        # SELL sharing top ask on 1-tick spread: waits briefly (< dwell 2s), then strikes best_bid (Taker)
        p_wait = compute_orderbook_chase_plan(
            side="sell",
            my_price=2780.5,
            my_rem_qty=2,
            best_bid=2780.0,
            best_bid_qty=10,
            best_ask=2780.5,
            best_ask_qty=12,
            step=0.5,
            order_age_sec=1.0,
            dwell_taker_sec=2.0,
        )
        self.assertEqual(p_wait["action"], "hold")

        p_strike = compute_orderbook_chase_plan(
            side="sell",
            my_price=2780.5,
            my_rem_qty=2,
            best_bid=2780.0,
            best_bid_qty=10,
            best_ask=2780.5,
            best_ask_qty=12,
            step=0.5,
            order_age_sec=2.5,
            dwell_taker_sec=2.0,
        )
        self.assertEqual(p_strike["action"], "reprice")
        self.assertEqual(p_strike["target_price"], 2780.0)
        self.assertEqual(p_strike["mode"], "taker_strike")

        # BUY symmetric outbid on 1-tick spread -> strikes best_ask 2780.5
        p_buy_taker = compute_orderbook_chase_plan(
            side="buy",
            my_price=2779.5,
            my_rem_qty=2,
            best_bid=2780.0,
            best_bid_qty=8,
            best_ask=2780.5,
            best_ask_qty=10,
            step=0.5,
            allow_taker_on_min_spread=True,
        )
        self.assertEqual(p_buy_taker["action"], "reprice")
        self.assertEqual(p_buy_taker["target_price"], 2780.5)
        self.assertEqual(p_buy_taker["mode"], "taker_strike")

    # ------------------------------------------------------------------
    # 2. Unlimited chasing & runaway trend persistence
    # ------------------------------------------------------------------
    def test_unlimited_chases_never_dropped_even_after_50_attempts(self):
        adapter = _FakeBcsEditAdapter(native_success=True)
        bot = _make_live_futures_bot(adapter, bid=2780.0, ask=2782.0, step=0.5)

        meta = {
            "side": "sell",
            "price": 2781.5,
            "signal_price": 2781.5,
            "is_short": True,
            "is_closing": False,
            "passive_entry": True,
            "quantity": 2,
        }
        for i in range(1, 55):
            bot._register_deferred_order(meta, reason="LIMIT_CHASE_TIMEOUT")
            self.assertIsNotNone(bot.deferred_order, f"deferred_order must never be cleared on chase #{i}")
            self.assertEqual(bot.deferred_order["chases_count"], i)

        # Even after 54 chases and a 6.5% strong trend drop (well above old 3.5% runaway cap),
        # deferred SHORT entry stays valid while indicators confirm SELL!
        bot.get_trend_state_signal = MagicMock(return_value="SELL")
        valid, reason = bot.is_deferred_signal_still_valid(bot.deferred_order, curr_p=2600.0)
        self.assertTrue(valid, f"Strong trend SHORT must remain valid without runaway/chase cap: {reason}")

        # Cancels cleanly ONLY if indicators actually reverse to BUY
        bot.get_trend_state_signal = MagicMock(return_value="BUY")
        valid_rev, reason_rev = bot.is_deferred_signal_still_valid(bot.deferred_order, curr_p=2600.0)
        self.assertFalse(valid_rev)
        self.assertIn("развернулись", reason_rev)

    # ------------------------------------------------------------------
    # 3. Native BCS update_order fast reprice + instant cancel+place fallback
    # ------------------------------------------------------------------
    def test_bcs_native_update_order_chases_immediately_and_fills_on_taker_strike(self):
        adapter = _FakeBcsEditAdapter(native_success=True, native_fill_on_taker=True)
        bot = _make_live_futures_bot(adapter, bid=2780.0, ask=2782.0, step=0.5)

        self.assertTrue(bot.open_short(50.0))
        self.assertEqual(len(adapter.limit_orders), 1)
        # Initial placement on 2780.0/2782.0 (spread=2.0 >= 1.0) -> 2781.5 (Maker #1)
        self.assertEqual(adapter.limit_orders[0]["price"], 2781.5)
        cid0 = bot.active_orders[0]

        # Step 1: Someone outbids us at 2781.0 while bid=2779.5 -> native update_order to 2780.5 (Maker #1)
        adapter.best_bid = 2779.5
        adapter.best_ask = 2781.0
        bot._process_orderbook_data({
            "ticker": "IMOEXF",
            "classCode": "SPBFUT",
            "bids": [{"price": 2779.5, "quantity": 10}],
            "asks": [{"price": 2781.0, "quantity": 5}, {"price": 2781.5, "quantity": 2}],
        })
        self.assertTrue(bot._orderbook_wake_event.is_set())
        bot._order_creation_time[cid0] = time.time() - 1.5
        bot.reconcile_active_orders(force=False)

        self.assertEqual(len(adapter.updates), 1)
        self.assertEqual(len(adapter.cancels), 0, "Native BCS update_order must avoid cancel+re-place")
        self.assertEqual(adapter.updates[0]["price"], 2780.5)
        self.assertEqual(len(bot.active_orders), 1)
        cid1 = bot.active_orders[0]
        self.assertEqual(bot._active_order_meta[cid1]["price"], 2780.5)
        self.assertEqual(bot._active_order_meta[cid1]["chases_count"], 1)

        # Anti-flood: immediate second call within <1s does NOT spam update_order
        adapter.best_bid = 2779.0
        adapter.best_ask = 2779.5
        bot._process_orderbook_data({
            "ticker": "IMOEXF",
            "classCode": "SPBFUT",
            "bids": [{"price": 2779.0, "quantity": 10}],
            "asks": [{"price": 2779.5, "quantity": 5}],
        })
        bot.reconcile_active_orders(force=False)
        self.assertEqual(len(adapter.updates), 1, "Throttle >=1.0s must block rapid duplicate edits")

        # Step 2: After 1.2s, spread is 1 tick (2779.0 / 2779.5) and we are outbid (at 2780.5) -> TAKER strike at 2779.0 -> FILLED!
        bot._active_order_meta[cid1]["last_reprice_ts"] = time.time() - 1.2
        bot.reconcile_active_orders(force=False)
        self.assertEqual(len(adapter.updates), 2)
        self.assertEqual(adapter.updates[1]["price"], 2779.0)
        self.assertEqual(len(bot.active_orders), 0, "Filled native Taker strike must clear active_orders")
        self.assertTrue(bot.short_position_open)
        self.assertGreater(bot.short_quantity, 0)

    def test_fallback_cancel_plus_immediate_place_when_native_edit_fails(self):
        adapter = _FakeBcsEditAdapter(native_success=False)
        bot = _make_live_futures_bot(adapter, bid=2780.0, ask=2782.0, step=0.5)

        self.assertTrue(bot.open_short(50.0))
        cid0 = bot.active_orders[0]

        # Outbid to 2781.0 (bid=2779.5) -> update_order returns failure -> instant cancel + place at 2780.5
        bot._process_orderbook_data({
            "ticker": "IMOEXF",
            "classCode": "SPBFUT",
            "bids": [{"price": 2779.5, "quantity": 10}],
            "asks": [{"price": 2781.0, "quantity": 5}],
        })
        bot._order_creation_time[cid0] = time.time() - 1.5
        bot.reconcile_active_orders(force=False)

        self.assertEqual(len(adapter.updates), 1)
        self.assertEqual(len(adapter.cancels), 1)
        self.assertEqual(len(adapter.limit_orders), 2)
        self.assertEqual(adapter.limit_orders[-1]["price"], 2780.5)
        self.assertEqual(len(bot.active_orders), 1)
        self.assertIsNone(bot.deferred_order, "Instant fallback must re-place immediately without waiting in deferred_order")

    def test_planka_blocks_orderbook_chasing(self):
        adapter = _FakeBcsEditAdapter(native_success=True)
        bot = _make_live_futures_bot(adapter, bid=2780.0, ask=2782.0, step=0.5)
        self.assertTrue(bot.open_short(50.0))
        cid0 = bot.active_orders[0]

        # Lower planka: bids empty, only asks present
        bot._process_orderbook_data({
            "ticker": "IMOEXF",
            "classCode": "SPBFUT",
            "bids": [],
            "asks": [{"price": 2775.0, "quantity": 100}],
        })
        bot._order_creation_time[cid0] = time.time() - 10.0
        bot.reconcile_active_orders(force=True)
        self.assertEqual(len(adapter.updates), 0)
        self.assertEqual(len(adapter.cancels), 0)

    # ------------------------------------------------------------------
    # 4. BCS Broker Initial Margin (ГО) sources
    # ------------------------------------------------------------------
    def test_bcs_quotes_ws_buyDepo_sellDepo_unblocks_futures_spec_guard(self):
        adapter = BcsAdapter(refresh_token="fake")
        adapter.access_token = "tok"
        adapter.token_expiry = time.time() + 3600

        bot = _make_live_futures_bot(adapter, bid=2780.0, ask=2781.0, step=0.5)
        bot.initial_margin_buy = None
        bot.initial_margin_sell = None
        bot._initial_margin_source = "unavailable"
        bot._broker_margin_stale = True
        bot.ensure_futures_spec_loaded = FuturesBot.ensure_futures_spec_loaded.__get__(bot, FuturesBot)

        self.assertFalse(bot.has_valid_futures_spec())

        # Simulate BcsMarketDataHub receiving a BCS Quotes (dataType=3) frame for IMOEXF
        dispatcher = MagicMock()
        dispatcher.submit = lambda key, label, client, fn, args, ticker, **kw: fn(*args)
        hub = BcsMarketDataHub(
            client_id="c1",
            token_provider=lambda: "tok",
            adapter=adapter,
            dispatcher=dispatcher,
        )
        proxy = MagicMock()
        proxy.key = "p1"
        proxy.label = "p1"
        proxy.client = "c1"
        proxy.bot_id = "b1"
        proxy.user_id = "u1"
        proxy.bot_log_path = None
        proxy.on_candle_update = None
        proxy.on_price_update = None
        proxy.on_orderbook_update = None
        proxy.on_quotes_update = bot._on_quotes_update

        # Prevent starting background WS thread during unit test
        hub._ensure_started = MagicMock()
        hub.register(BcsMdRegistration(
            proxy=proxy,
            ticker="IMOEXF",
            class_code="SPBFUT",
            timeframe="M5",
            candles=False,
            price=False,
            orderbook=True,
        ))

        quotes_frame = json.dumps({
            "responseType": "Quotes",
            "ticker": "IMOEXF",
            "classCode": "SPBFUT",
            "buyDepo": 4912.5,
            "sellDepo": 5025.0,
            "last": 2780.5,
        })
        hub._handle_frame(quotes_frame)

        # Both adapter cache and FuturesBot must immediately receive broker ГО!
        b_m, s_m, src = adapter.get_cached_broker_margin("IMOEXF")
        self.assertEqual(b_m, 4912.5)
        self.assertEqual(s_m, 5025.0)
        self.assertEqual(src, "bcs_quotes_ws")

        self.assertTrue(bot.has_valid_futures_spec())
        self.assertEqual(bot.initial_margin_buy, 4912.5)
        self.assertEqual(bot.initial_margin_sell, 5025.0)
        self.assertEqual(bot._initial_margin_source, "broker")
        self.assertFalse(bot._broker_margin_stale)

    def test_bcs_instruments_discounts_computes_broker_margin_cold_start(self):
        adapter = BcsAdapter(refresh_token="fake")
        adapter.authenticate = MagicMock(return_value=True)
        adapter.access_token = "tok"
        adapter.update_cached_stream_price(2780.0, ticker="IMOEXF")

        post_resp = MagicMock(status_code=200)
        post_resp.json.return_value = [{
            "ticker": "IMOEXF",
            "classCode": "SPBFUT",
            "minimumStep": 0.5,
            "scale": 1,
            "lotSize": 10,
            "displayName": "IMOEXF",
        }]

        discounts_resp = MagicMock(status_code=200)
        discounts_resp.json.return_value = [
            {"ticker": "IMOEXF", "discountLong": 0.18, "discountShort": 0.20},
        ]

        adapter.session = MagicMock()
        adapter.session.post.return_value = post_resp
        adapter.session.get.return_value = discounts_resp

        # MOEX ISS returns step_price=5.0 (contract constant) and fake INITIALMARGIN=99999.0 (must be ignored!)
        with patch.object(
            BcsAdapter,
            "_load_moex_futures_spec",
            return_value={
                "price_step": 0.5,
                "step_price": 5.0,
                "price_scale": 1,
                "initial_margin_buy": 99999.0,
                "initial_margin_sell": 99999.0,
            },
        ):
            info = adapter.get_ticker_info("IMOEXF", class_code="SPBFUT", force_refresh=True)

        self.assertIsNotNone(info)
        # notional = (2780.0 / 0.5) * 5.0 = 27800.0 RUB
        # broker ГО from BCS discounts: buy = 27800 * 0.18 = 5004.0, sell = 27800 * 0.20 = 5560.0
        self.assertAlmostEqual(info.initial_margin_buy, 5004.0, places=2)
        self.assertAlmostEqual(info.initial_margin_sell, 5560.0, places=2)
        self.assertNotEqual(info.initial_margin_buy, 99999.0)

    def test_bcs_marginal_indicators_ws_calibrates_open_position_margin_and_limits_balance(self):
        adapter = BcsAdapter(refresh_token="fake")
        adapter.authenticate = MagicMock(return_value=True)
        adapter.access_token = "tok"

        bot = _make_live_futures_bot(adapter)
        bot.position_open = True
        bot.current_quantity = 2.0

        dispatcher = MagicMock()
        dispatcher.submit = lambda key, label, client, fn, args, ticker, **kw: fn(*args)
        tr_hub = BcsTradingStreamsHub(
            client_id="c1",
            token_provider=lambda: "tok",
            adapter=adapter,
            dispatcher=dispatcher,
        )
        proxy = MagicMock()
        proxy.key = "p1"
        proxy.label = "p1"
        proxy.client = "c1"
        proxy.bot_id = "b1"
        proxy.user_id = "u1"
        proxy.bot_log_path = None
        proxy.ticker = "IMOEXF"
        proxy.bot = bot
        tr_hub._proxies.add(proxy)

        msg = json.dumps({
            "futuresParameters": {
                "futuresPortfolio": [
                    {"ticker": "IMOEXF", "futuresCollateral": 10200.0}
                ]
            }
        })
        tr_hub._handle_marginal_indicators_message(msg)

        # 10200 / 2 contracts = 5100 RUB per contract
        self.assertEqual(bot.initial_margin_buy, 5100.0)
        self.assertEqual(bot.initial_margin_sell, 5100.0)

        # Test futuresLimits parsing & fallback in get_balance() for FORTS-only account
        snap = adapter.update_futures_limits({
            "futuresLimits": [
                {"cbpLimit": 100000.0, "cbplPlanned": 74500.0, "cbplUsedForOrders": 5000.0, "cbplUsedForPositions": 20500.0}
            ]
        })
        self.assertIsNotNone(snap)
        self.assertEqual(snap["available"], 74500.0)

        adapter._fetch_portfolio_items = MagicMock(return_value=[])
        bal = adapter.get_balance()
        self.assertIsNotNone(bal)
        self.assertEqual(bal.available, 74500.0)
        self.assertEqual(bal.blocked, 25500.0)


if __name__ == "__main__":
    unittest.main()
