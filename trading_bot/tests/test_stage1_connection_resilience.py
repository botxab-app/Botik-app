# -*- coding: utf-8 -*-
"""
Unit tests for Stage 1: Connection resilience, auth backoff, log throttling,
hub/subscriber reconnect backoff, and unified recovery_mode across all real brokers.
"""

import logging
import os
import sys
import threading
import time
import unittest
from unittest.mock import MagicMock, patch

# Ensure project root is on sys.path so `trading_bot` imports cleanly
PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from trading_bot.adapters.finam_adapter import FinamAdapter
from trading_bot.adapters.tinkoff_adapter import TinkoffAdapter
from trading_bot.adapters.alor_adapter import AlorAdapter
from trading_bot.finam_hub import FinamAccountHub
from trading_bot.finam_subscriber import FinamStreamSubscriber
from trading_bot.tinkoff_subscriber import TinkoffStreamSubscriber
from trading_bot.alor_hub import AlorMarketDataHub
from trading_bot.alor_subscriber import AlorStreamSubscriber
from trading_bot.base_bot import BCSBaseBot
from trading_bot.ma_bot import MABot


class _FakeClock:
    def __init__(self, start: float = 1_700_000_000.0):
        self.now = start

    def time(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class _LogCaptureHandler(logging.Handler):
    def __init__(self):
        super().__init__()
        self.records = []

    def emit(self, record):
        self.records.append(record)


class TestAdapterAuthBackoffAndThrottling(unittest.TestCase):
    def test_finam_adapter_backoff_escalation_and_log_throttling(self):
        clock = _FakeClock()
        adapter = FinamAdapter(api_token="dummy_secret", client_id="123456")

        probe_calls = []

        def fake_probe(force: bool = False):
            probe_calls.append(force)
            return False

        resp_503 = MagicMock()
        resp_503.status_code = 503
        resp_503.text = "503 Service Temporarily Unavailable"

        log_capture = _LogCaptureHandler()
        finam_logger = logging.getLogger("trading_bot.adapters.finam_adapter")
        root_tb_logger = logging.getLogger("TradingBot")
        finam_logger.addHandler(log_capture)
        root_tb_logger.addHandler(log_capture)

        try:
            with patch("trading_bot.adapters.finam_adapter.time_module.time", side_effect=clock.time), \
                 patch("trading_bot.adapters.finam_adapter.GRPC_AVAILABLE", True), \
                 patch.object(adapter, "probe_or_restore_grpc", side_effect=fake_probe), \
                 patch.object(adapter.session, "post", return_value=resp_503) as mock_post:
                # 1st failure -> backoff 5s
                self.assertFalse(adapter.authenticate())
                self.assertEqual(adapter._auth_fail_count, 1)
                self.assertAlmostEqual(adapter.get_auth_backoff_remaining(), 5.0, places=2)
                self.assertEqual(mock_post.call_count, 1)
                self.assertEqual(probe_calls, [False])  # Must NOT force=True just because _auth_verified=False

                # Immediate retry during backoff -> blocked without network calls
                clock.advance(2.0)
                self.assertFalse(adapter.authenticate())
                self.assertEqual(mock_post.call_count, 1)
                self.assertEqual(len(probe_calls), 1)
                self.assertAlmostEqual(adapter.get_auth_backoff_remaining(), 3.0, places=2)

                # Advance past 5s -> 2nd failure -> backoff 15s
                clock.advance(3.5)
                self.assertFalse(adapter.authenticate())
                self.assertEqual(adapter._auth_fail_count, 2)
                self.assertAlmostEqual(adapter.get_auth_backoff_remaining(), 15.0, places=2)
                self.assertEqual(mock_post.call_count, 2)

                # Advance past 15s -> 3rd failure -> backoff 30s
                clock.advance(16.0)
                self.assertFalse(adapter.authenticate())
                self.assertEqual(adapter._auth_fail_count, 3)
                self.assertAlmostEqual(adapter.get_auth_backoff_remaining(), 30.0, places=2)

                # Advance past 30s -> 4th failure -> backoff 60s (cap)
                clock.advance(31.0)
                self.assertFalse(adapter.authenticate())
                self.assertEqual(adapter._auth_fail_count, 4)
                self.assertAlmostEqual(adapter.get_auth_backoff_remaining(), 60.0, places=2)

                # Repeated 503 error logs inside 300s must be throttled
                err_records = [r for r in log_capture.records if r.levelno >= logging.ERROR and "503" in r.getMessage()]
                self.assertLessEqual(len(err_records), 1)
                self.assertGreaterEqual(adapter._suppressed_auth_errors, 3)

                # Advance past 60s and simulate recovery
                clock.advance(61.0)
                resp_ok = MagicMock()
                resp_ok.status_code = 200
                resp_ok.json.return_value = {"token": "fresh_jwt_token"}
                mock_post.return_value = resp_ok

                self.assertTrue(adapter.authenticate())
                self.assertEqual(adapter._auth_fail_count, 0)
                self.assertEqual(adapter.get_auth_backoff_remaining(), 0.0)
                self.assertEqual(adapter._suppressed_auth_errors, 0)
        finally:
            finam_logger.removeHandler(log_capture)
            root_tb_logger.removeHandler(log_capture)

    def test_tinkoff_adapter_backoff_and_recovery(self):
        clock = _FakeClock()
        adapter = TinkoffAdapter(api_token="t.dummy_token", account_id="acc1")
        adapter._grpc_client = None  # force REST path

        resp_503 = MagicMock()
        resp_503.status_code = 503
        resp_503.text = "Service Unavailable"

        with patch("trading_bot.adapters.tinkoff_adapter.time_module.time", side_effect=clock.time), \
             patch("trading_bot.adapters.tinkoff_adapter.GRPC_AVAILABLE", False), \
             patch.object(adapter.session, "post", return_value=resp_503) as mock_post:
            # 1st failure -> 5s backoff (tries primary + fallback REST domains once)
            expected_first_calls = len(adapter._rest_urls)
            self.assertFalse(adapter.authenticate())
            self.assertEqual(adapter._auth_fail_count, 1)
            self.assertAlmostEqual(adapter.get_auth_backoff_remaining(), 5.0, places=2)
            self.assertEqual(mock_post.call_count, expected_first_calls)

            # Retry during backoff -> skipped completely (no new HTTP calls)
            clock.advance(1.0)
            self.assertFalse(adapter.authenticate())
            self.assertEqual(mock_post.call_count, expected_first_calls)

            # Advance past 5s -> 2nd failure -> 15s backoff
            clock.advance(5.0)
            self.assertFalse(adapter.authenticate())
            self.assertEqual(adapter._auth_fail_count, 2)
            self.assertAlmostEqual(adapter.get_auth_backoff_remaining(), 15.0, places=2)

            # Recover
            clock.advance(16.0)
            resp_ok = MagicMock()
            resp_ok.status_code = 200
            resp_ok.json.return_value = {"accounts": [{"id": "acc1", "status": "ACCOUNT_STATUS_OPEN"}]}
            mock_post.return_value = resp_ok
            self.assertTrue(adapter.authenticate())
            self.assertEqual(adapter._auth_fail_count, 0)
            self.assertEqual(adapter.get_auth_backoff_remaining(), 0.0)

    def test_alor_adapter_backoff_and_recovery(self):
        clock = _FakeClock()
        adapter = AlorAdapter(refresh_token="alor_refresh_dummy")

        resp_503 = MagicMock()
        resp_503.status_code = 503
        resp_503.text = "Service Unavailable"

        with patch("trading_bot.adapters.alor_adapter.time_module.time", side_effect=clock.time), \
             patch("trading_bot.adapters.alor_adapter.requests.post", return_value=resp_503) as mock_post:
            self.assertFalse(adapter.authenticate())
            self.assertEqual(adapter._auth_fail_count, 1)
            self.assertAlmostEqual(adapter.get_auth_backoff_remaining(), 5.0, places=2)
            self.assertEqual(mock_post.call_count, 1)

            # Backoff suppresses immediate retry
            clock.advance(2.0)
            self.assertFalse(adapter.authenticate())
            self.assertEqual(mock_post.call_count, 1)

            # Advance past backoff -> escalate to 15s
            clock.advance(4.0)
            self.assertFalse(adapter.authenticate())
            self.assertEqual(adapter._auth_fail_count, 2)
            self.assertAlmostEqual(adapter.get_auth_backoff_remaining(), 15.0, places=2)

            # Recovery
            clock.advance(16.0)
            resp_ok = MagicMock()
            resp_ok.status_code = 200
            resp_ok.json.return_value = {"AccessToken": "alor_jwt_ok"}
            mock_post.return_value = resp_ok
            self.assertTrue(adapter.authenticate())
            self.assertEqual(adapter._auth_fail_count, 0)
            self.assertEqual(adapter.get_auth_backoff_remaining(), 0.0)


class TestHubAndSubscriberBackoff(unittest.TestCase):
    def test_backoff_steps_and_interruptible_sleep(self):
        finam_hub = FinamAccountHub(
            client_id="c1",
            token_provider=lambda: None,
            account_id="a1",
            adapter=None,
            dispatcher=MagicMock(),
        )
        finam_hub._is_running = False
        self.assertEqual(finam_hub._next_reconnect_delay(), 5.0)
        self.assertEqual(finam_hub._next_reconnect_delay(), 15.0)
        self.assertEqual(finam_hub._next_reconnect_delay(), 30.0)
        self.assertEqual(finam_hub._next_reconnect_delay(), 60.0)
        self.assertEqual(finam_hub._next_reconnect_delay(), 60.0)

        t0 = time.time()
        finam_hub._sleep_interruptible(60.0)  # _is_running is False -> immediate return
        self.assertLess(time.time() - t0, 0.2)

        finam_sub = FinamStreamSubscriber(token_provider=lambda: None)
        finam_sub._is_running = False
        self.assertEqual(finam_sub._backoff_for_failures(1), 5.0)
        self.assertEqual(finam_sub._backoff_for_failures(2), 15.0)
        self.assertEqual(finam_sub._backoff_for_failures(3), 30.0)
        self.assertEqual(finam_sub._backoff_for_failures(10), 60.0)

        tbank_sub = TinkoffStreamSubscriber(token="dummy")
        tbank_sub._is_running = False
        self.assertEqual(tbank_sub._backoff_for_failures(1), 3.0)
        self.assertEqual(tbank_sub._backoff_for_failures(2), 10.0)
        self.assertEqual(tbank_sub._backoff_for_failures(5), 60.0)
        t0 = time.time()
        tbank_sub._sleep_interruptible(60.0)
        self.assertLess(time.time() - t0, 0.2)

        alor_hub = AlorMarketDataHub(
            client_id="c1",
            token_provider=lambda: None,
            adapter=None,
            dispatcher=MagicMock(),
        )
        alor_hub._is_running = False
        self.assertEqual(alor_hub._RECONNECT_BACKOFF_STEPS, (5.0, 15.0, 30.0, 60.0))
        t0 = time.time()
        alor_hub._sleep_interruptible(60.0)
        self.assertLess(time.time() - t0, 0.2)

        alor_sub = AlorStreamSubscriber(token_provider=lambda: None)
        alor_sub._is_running = False
        self.assertEqual(alor_sub._backoff_for_failures(1), 5.0)
        self.assertEqual(alor_sub._backoff_for_failures(4), 60.0)


class TestUnifiedConnectionReadyAndRecoveryMode(unittest.TestCase):
    def _make_stub_bot(self, broker_id: str, broker_name: str):
        bot = object.__new__(MABot)
        bot.broker_id = broker_id
        bot.broker_name = broker_name
        bot.backtest_mode = False
        bot.ticker = "VBH7"
        bot.bot_id = f"test_{broker_id}"
        bot.user_id = "u1"
        bot.name = f"Test {broker_id}"
        bot.ws_connected = False
        bot.orders_stream_connected = False
        bot.execution_stream_connected = False
        bot.candles = []
        bot._last_periodic_portfolio_sync = 999999.0
        bot._last_bcs_candles_sync_attempt_ts = 999999.0
        bot._recovery_cooldown_until = 0.0
        bot._recovery_config = {"recovery_success_cooldown": 60}
        bot._connection_state = {
            "status": "connected",
            "recovery_mode": False,
            "disconnect_start": None,
            "reconnect_attempts": 0,
            "consecutive_failures": 0,
            "last_success_time": 0.0,
            "position_frozen": False,
        }
        bot._save_recovery_snapshot = MagicMock()
        bot.check_daily_loss_limit = MagicMock()
        bot.save_state = MagicMock()
        bot.get_current_price = MagicMock(return_value=5400.0)
        bot.reconcile_active_orders = MagicMock()
        bot._pre_tick_guard = MagicMock(return_value=None)
        bot.candle_subscriber = MagicMock(
            is_connected=False,
            orders_stream_connected=False,
            trades_stream_connected=False,
        )
        bot.adapter = MagicMock()
        bot.adapter.authenticate.return_value = False
        bot.adapter.get_auth_backoff_remaining.return_value = 12.5
        bot.ensure_valid_token = MagicMock(return_value=False)
        return bot

    def test_finam_tbank_alor_bcs_enter_recovery_and_stop_zombie_polling(self):
        for broker_id, broker_name in (
            ("finam", "Финам"),
            ("tbank", "Т-Банк"),
            ("tinkoff", "Т-Банк"),
            ("alor", "Алор"),
            ("bcs", "БКС"),
        ):
            with self.subTest(broker=broker_id):
                bot = self._make_stub_bot(broker_id, broker_name)
                with patch("trading_bot.ma_bot.emit_trading_event") as mock_emit:
                    sleep_sec = bot.run_tick()
                    # Must enter recovery mode and emit alert once
                    self.assertTrue(bot._connection_state["recovery_mode"])
                    self.assertEqual(mock_emit.call_count, 1)
                    # Must NOT run zombie REST/order/guard polling
                    bot.get_current_price.assert_not_called()
                    bot.reconcile_active_orders.assert_not_called()
                    bot._pre_tick_guard.assert_not_called()
                    # Must still update daily loss limit and state
                    bot.check_daily_loss_limit.assert_called_once()
                    bot.save_state.assert_called_once()
                    # Calm sleep interval bounded to [5.0, 15.0]
                    self.assertGreaterEqual(sleep_sec, 5.0)
                    self.assertLessEqual(sleep_sec, 15.0)

                    # Second failing tick must NOT emit duplicate alert
                    bot.run_tick()
                    self.assertEqual(mock_emit.call_count, 1)

                    # Now simulate recovery + stream connected
                    bot.adapter.authenticate.return_value = True
                    bot.ensure_valid_token.return_value = True
                    bot.candle_subscriber.is_connected = True
                    bot.candle_subscriber.orders_stream_connected = True
                    bot.candle_subscriber.trades_stream_connected = True

                    self.assertTrue(bot._check_and_handle_connection())
                    self.assertFalse(bot._connection_state["recovery_mode"])
                    # Sync timers reset so immediate portfolio & candle sync happen on recovery
                    self.assertEqual(bot._last_periodic_portfolio_sync, 0.0)
                    self.assertEqual(bot._last_bcs_candles_sync_attempt_ts, 0.0)
                    if broker_id != "bcs":
                        self.assertTrue(bot.ws_connected)
                        self.assertTrue(bot.orders_stream_connected)
                        self.assertTrue(bot.execution_stream_connected)

    def test_paper_and_backtest_always_connection_ready(self):
        bot = self._make_stub_bot("paper", "Paper")
        self.assertTrue(bot._check_and_handle_connection())
        bot.adapter.authenticate.assert_not_called()

        bt_bot = self._make_stub_bot("finam", "Финам")
        bt_bot.backtest_mode = True
        self.assertTrue(bt_bot._check_and_handle_connection())
        bt_bot.adapter.authenticate.assert_not_called()


class TestBaseBotStartCandleSubscriptionFlags(unittest.TestCase):
    def _make_base_stub(self, broker_id: str):
        bot = object.__new__(BCSBaseBot)
        bot.broker_id = broker_id
        bot.refresh_token = "tok"
        bot.account_id = "acc1"
        bot.ws_connected = False
        bot.orders_stream_connected = False
        bot.execution_stream_connected = False
        bot.adapter = MagicMock(api_token="tok", account_id="acc1", client_id="acc1", jwt_token="jwt")
        bot._on_candle_update = MagicMock()
        bot._on_price_update = MagicMock()
        bot._on_orderbook_update = MagicMock()
        bot._on_tbank_order_state = MagicMock()
        bot._on_tbank_order_trades = MagicMock()
        bot._on_finam_order_state = MagicMock()
        bot._on_finam_order_trade = MagicMock()
        return bot

    def test_no_premature_ws_connected_true_on_start(self):
        for broker_id, sub_path in (
            ("tbank", "trading_bot.tinkoff_subscriber.TinkoffStreamSubscriber.start"),
            ("alor", "trading_bot.alor_subscriber.AlorStreamSubscriber.start"),
            ("finam", "trading_bot.finam_subscriber.FinamStreamSubscriber.start"),
        ):
            with self.subTest(broker=broker_id):
                bot = self._make_base_stub(broker_id)
                with patch(sub_path, return_value=None):
                    bot.start_candle_subscription([{"ticker": "VBH7", "classCode": "SPBFUT"}], "H1")
                self.assertFalse(bot.ws_connected)
                self.assertFalse(bot.orders_stream_connected)
                self.assertFalse(bot.execution_stream_connected)


if __name__ == "__main__":
    unittest.main()
