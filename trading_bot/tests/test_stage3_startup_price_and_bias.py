# -*- coding: utf-8 -*-
"""
Unit tests for Stage 3: Anomalous startup price guard (e.g. 5722.00 vs 5409.00),
setting last_price_fetch after history load, Finam LastQuote/REST bid-ask cross-check,
and delaying Bias (1-я сделка) until first valid stream tick/orderbook (with bounded warmup timeout).
"""

import os
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from trading_bot.adapters.finam_adapter import FinamAdapter
from trading_bot.base_bot import BCSBaseBot
from trading_bot.candle_store import CandleStore
from trading_bot.ma_bot import MABot


class _FakeClock:
    def __init__(self, start: float = 1_700_000_000.0):
        self.now = start

    def time(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class TestStartupPriceGuard(unittest.TestCase):
    def _make_ma_bot_stub(self, broker_id: str = "finam"):
        bot = object.__new__(MABot)
        bot.broker_id = broker_id
        bot.broker_name = "Финам"
        bot.backtest_mode = False
        bot.closed_candles_only = False
        bot.use_candle_subscription = True
        bot.ticker = "VBH7"
        bot.class_code = "SPBFUT"
        bot.interval_minutes = 60
        bot.candle_timeframe = "H1"
        bot.candles = [{"time": "2026-12-27T10:00:00Z", "open": 5400.0, "high": 5415.0, "low": 5395.0, "close": 5409.0, "volume": 100}]
        bot.cached_price = 5409.0
        bot.last_price_fetch = 0.0
        bot._live_price_confirmed = False
        bot._pending_price_outlier = None
        bot._last_price_guard_log_ts = 0.0
        bot.order_book_update_time = 0.0
        bot.cached_bid = None
        bot.cached_ask = None
        bot.cached_spread = None
        bot.last_order_book = None
        bot.use_bias = True
        bot.bias_entry_used = False
        bot._bias_wait_started_ts = 0.0
        bot._bias_warmup_timeout_sec = 25.0
        bot._last_bias_warmup_log_ts = 0.0
        bot.adapter = MagicMock()
        bot.save_state = MagicMock()
        bot.update_indicators = MagicMock()
        bot._update_live_candle = MagicMock(return_value=True)
        bot._uses_native_stream_candles = MagicMock(return_value=False)
        bot._get_price_rest = MagicMock(return_value=None)
        bot._evaluate_bias_trend_signal = MagicMock(return_value="BUY")
        return bot

    def test_anomalous_startup_quote_5722_vs_5409_is_rejected_and_falls_back_to_candle_close(self):
        bot = self._make_ma_bot_stub("finam")
        # Adapter returns anomalous startup quote 5722.00 (+5.79% above last candle close 5409.0)
        bot.adapter.get_ticker_price.return_value = 5722.0

        price = bot.get_current_price(force_update=True)
        self.assertEqual(price, 5409.0)
        self.assertEqual(bot.cached_price, 5409.0)

    def test_single_stream_spike_rejected_but_two_consecutive_gap_ticks_accepted(self):
        clock = _FakeClock()
        bot = self._make_ma_bot_stub("finam")

        with patch("trading_bot.base_bot.time_module.time", side_effect=clock.time):
            # 1st stray spike 5722.0 (+5.79%) -> rejected, does NOT corrupt cached_price or live candle!
            bot._on_price_update(5722.0)
            self.assertEqual(bot.cached_price, 5409.0)
            self.assertFalse(bot._live_price_confirmed)
            bot._update_live_candle.assert_not_called()

            # 2nd consistent tick within 10s (real opening gap 5725.0, within 1% of 5722.0) -> accepted!
            clock.advance(2.0)
            bot._on_price_update(5725.0)
            self.assertEqual(bot.cached_price, 5725.0)
            self.assertTrue(bot._live_price_confirmed)
            bot._update_live_candle.assert_called_once_with(5725.0)

    def test_orderbook_corroboration_accepts_real_gap_and_rejects_contradicting_quote(self):
        clock = _FakeClock()
        bot = self._make_ma_bot_stub("finam")
        # Fresh two-sided orderbook at real gap level 5718..5722 (spread 0.07% <= 2%)
        bot.order_book_update_time = clock.time()
        bot.cached_bid = 5718.0
        bot.cached_ask = 5722.0

        with patch("trading_bot.base_bot.time_module.time", side_effect=clock.time):
            # Quote 5720 matches live orderbook -> accepted immediately even though +5.75% from old candle!
            ok, _ = bot._validate_market_price(5720.0, source="adapter", max_deviation_pct=4.0)
            self.assertTrue(ok)

            # Quote 5409 contradicts fresh live orderbook (5720) -> rejected!
            ok_bad, reason_bad = bot._validate_market_price(5409.0, source="adapter", max_deviation_pct=4.0)
            self.assertFalse(ok_bad)
            self.assertIn("orderbook", reason_bad)

    def test_load_historical_candles_sets_last_price_fetch(self):
        clock = _FakeClock()
        bot = self._make_ma_bot_stub("finam")
        bot.store = CandleStore()
        bot._get_required_history_candles = MagicMock(return_value=10)
        bot._is_weekly_timeframe = MagicMock(return_value=False)
        bot._is_bar_key_open = MagicMock(return_value=False)
        bot._uses_native_stream_candles = MagicMock(return_value=True)
        bot.get_candles = MagicMock(
            return_value=[
                {"time": "2026-12-27T09:00:00Z", "open": 5400.0, "high": 5412.0, "low": 5398.0, "close": 5405.0, "volume": 50},
                {"time": "2026-12-27T10:00:00Z", "open": 5405.0, "high": 5415.0, "low": 5401.0, "close": 5409.0, "volume": 80},
            ]
        )

        with patch("trading_bot.ma_bot.time_module.time", side_effect=clock.time):
            self.assertTrue(bot._load_historical_candles())
            self.assertEqual(bot.cached_price, 5409.0)
            self.assertEqual(bot.last_price_fetch, clock.time())

    def test_finam_adapter_prefers_sane_bid_ask_mid_when_last_close_is_anomalous(self):
        adapter = FinamAdapter(api_token="dummy", client_id="acc1")
        # Mock REST quotes/latest returning stale close=5722.0 alongside live bid=5408, ask=5410
        fake_resp = MagicMock()
        fake_resp.status_code = 200
        fake_resp.json.return_value = {
            "quote": {
                "last": "5722.0",
                "bid": "5408.0",
                "ask": "5410.0",
            }
        }
        adapter._use_grpc = False
        with patch.object(adapter, "authenticate", return_value=True), \
             patch.object(adapter, "_request_api", return_value=fake_resp):
            price = adapter.get_ticker_price("VBH7", class_code="SPBFUT")
            self.assertAlmostEqual(price, 5409.0)


class TestBiasWarmupGate(unittest.TestCase):
    def _make_bias_bot(self, broker_id: str = "finam", backtest_mode: bool = False):
        bot = object.__new__(MABot)
        bot.broker_id = broker_id
        bot.backtest_mode = backtest_mode
        bot.use_candle_subscription = True
        bot.ticker = "VBH7"
        bot.class_code = "SPBFUT"
        bot.candles = [{"time": "2026-12-27T10:00:00Z", "open": 5400.0, "high": 5415.0, "low": 5395.0, "close": 5409.0, "volume": 100}]
        bot.cached_price = 5409.0
        bot.last_price_fetch = 0.0
        bot._live_price_confirmed = False
        bot._pending_price_outlier = None
        bot._last_price_guard_log_ts = 0.0
        bot.order_book_update_time = 0.0
        bot.cached_bid = None
        bot.cached_ask = None
        bot.cached_spread = None
        bot.last_order_book = None
        bot.use_bias = True
        bot.bias_entry_used = False
        bot._bias_wait_started_ts = 0.0
        bot._bias_warmup_timeout_sec = 25.0
        bot._last_bias_warmup_log_ts = 0.0
        bot.adapter = MagicMock()
        bot.adapter.get_ticker_price.return_value = 5410.0
        bot._get_price_rest = MagicMock(return_value=None)
        bot._evaluate_bias_trend_signal = MagicMock(return_value="BUY")
        bot.save_state = MagicMock()
        bot.update_indicators = MagicMock()
        bot._update_live_candle = MagicMock(return_value=False)
        bot._uses_native_stream_candles = MagicMock(return_value=True)
        return bot

    def test_bias_waits_for_valid_stream_tick_or_orderbook_then_fires(self):
        clock = _FakeClock()
        bot = self._make_bias_bot("finam")

        with patch("trading_bot.ma_bot.time_module.time", side_effect=clock.time), \
             patch("trading_bot.base_bot.time_module.time", side_effect=clock.time):
            # At t=0, no live tick or orderbook yet -> Bias MUST wait!
            self.assertIsNone(bot.check_initial_bias_signal())
            bot._evaluate_bias_trend_signal.assert_not_called()

            # At t=5s, anomalous tick 5722.0 rejected -> Bias MUST still wait!
            clock.advance(5.0)
            bot._on_price_update(5722.0)
            self.assertIsNone(bot.check_initial_bias_signal())

            # At t=8s, valid stream tick 5411.0 arrives -> Bias fires immediately!
            clock.advance(3.0)
            bot._on_price_update(5411.0)
            self.assertEqual(bot.check_initial_bias_signal(), "BUY")
            bot._evaluate_bias_trend_signal.assert_called_once()

    def test_bias_fires_after_bounded_warmup_timeout_for_illiquid_contract(self):
        clock = _FakeClock()
        bot = self._make_bias_bot("finam")

        with patch("trading_bot.ma_bot.time_module.time", side_effect=clock.time), \
             patch("trading_bot.base_bot.time_module.time", side_effect=clock.time):
            self.assertIsNone(bot.check_initial_bias_signal())

            # Still waiting at 20s (< 25s timeout)
            clock.advance(20.0)
            self.assertIsNone(bot.check_initial_bias_signal())

            # At 26s (>= 25s timeout), validates price via Price Guard and proceeds
            clock.advance(6.0)
            self.assertEqual(bot.check_initial_bias_signal(), "BUY")

    def test_bias_immediate_in_paper_and_backtest_modes(self):
        for broker_id, bt in (("paper", False), ("finam", True)):
            with self.subTest(broker_id=broker_id, backtest_mode=bt):
                bot = self._make_bias_bot(broker_id=broker_id, backtest_mode=bt)
                self.assertEqual(bot.check_initial_bias_signal(), "BUY")


if __name__ == "__main__":
    unittest.main()
