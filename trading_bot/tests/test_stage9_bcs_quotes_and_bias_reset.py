# -*- coding: utf-8 -*-
"""
Unit tests for Stage 9:
1. BcsTradingBotProxy.attach_orderbook() and standalone _start_orderbook_websocket() when ticker is initially None.
2. BcsMarketDataHub._handle_frame() Quotes (dataType=3) error logging, flexible margin extraction, and diagnostics.
3. MABot Bias reset semantics:
   - Manual trading settings change on FLAT resets Bias even with prior closed trades (survives save_state).
   - Server restart / network glitch (same config_signature) does NOT reset Bias.
   - Manual settings change while position is OPEN keeps Bias disabled (bias_entry_used=True).
   - BCS API key label (account_id) change does NOT alter config_signature or reset Bias,
     while non-BCS (tinkoff) account_id change DOES alter config_signature.
"""

import json
import os
import sys
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from trading_bot.adapters.bcs_adapter import BcsAdapter
from trading_bot.base_bot import BCSBaseBot
from trading_bot.bcs_hub import BcsMarketDataHub, BcsTradingBotProxy
from trading_bot.ma_bot import MABot


class _DummyDispatcher:
    def __init__(self):
        self.calls = []

    def submit(self, *args, **kwargs):
        self.calls.append((args, kwargs))


class TestBcsAttachOrderbookAndQuotes(unittest.TestCase):
    def test_attach_orderbook_does_not_lock_when_ticker_is_none_then_attaches_once_ticker_set(self):
        md_hub = MagicMock()
        md_hub.is_connected = True
        md_hub.adapter = SimpleNamespace(_ticker_class_cache={})
        registry = MagicMock()
        registry.get_or_create_md_hub.return_value = md_hub

        bot = SimpleNamespace(
            bot_id="bcs_fut_1",
            user_id="u1",
            ticker=None,
            class_code="SPBFUT",
            order_book_depth=20,
            adapter=md_hub.adapter,
            orderbook_ws_connected=False,
            order_book_subscribed=False,
        )
        client = SimpleNamespace(id="bcs_client_1")
        proxy = BcsTradingBotProxy(registry, client, bot)

        # 1) Early call from BCSBaseBot.__init__ when ticker is still None: must NOT set _ob_attached=True
        proxy.attach_orderbook()
        self.assertFalse(proxy._ob_attached)
        registry.get_or_create_md_hub.assert_not_called()
        md_hub.register.assert_not_called()

        # 2) Later call from MABot.__init__ after self.ticker = "IMOEXF": must attach with quotes=True
        bot.ticker = "IMOEXF"
        proxy.attach_orderbook()
        self.assertTrue(proxy._ob_attached)
        self.assertEqual(proxy.ticker, "IMOEXF")
        md_hub.register.assert_called_once()
        reg = md_hub.register.call_args[0][0]
        self.assertEqual(reg.ticker, "IMOEXF")
        self.assertEqual(reg.class_code, "SPBFUT")
        self.assertTrue(reg.orderbook)
        self.assertTrue(reg.quotes)
        self.assertTrue(bot.order_book_subscribed)

    def test_standalone_start_orderbook_websocket_skips_when_ticker_none(self):
        bot = object.__new__(BCSBaseBot)
        bot.ticker = None
        bot.orderbook_ws_thread = None
        bot._start_orderbook_websocket()
        self.assertIsNone(bot.orderbook_ws_thread)

    def test_quotes_frame_logs_errors_and_parses_nested_margin_and_missing_margin_diag(self):
        adapter = BcsAdapter(refresh_token="dummy")
        dispatcher = _DummyDispatcher()
        hub = BcsMarketDataHub("c1", lambda: "tok", adapter, dispatcher)

        # 1) Quotes frame with errors MUST log warning (previously silently skipped!)
        with self.assertLogs("BcsHub", level="WARNING") as cm:
            hub._handle_frame(json.dumps({
                "responseType": "Quotes",
                "ticker": "IMOEXF",
                "classCode": "SPBFUT",
                "errors": ["subscription denied"],
            }))
        joined = "\n".join(cm.output)
        self.assertIn("subscription denied", joined)
        self.assertIn("без buyDepo/sellDepo", joined)

        # 2) Quotes frame with nested data.buyDepo / sellDepo updates broker margin cache
        hub._handle_frame(json.dumps({
            "responseType": "Quotes",
            "ticker": "IMOEXF",
            "classCode": "SPBFUT",
            "data": {"initialMarginOnBuy": 2142.5, "initialMarginOnSell": 2200.0},
        }))
        b, s, src = adapter.get_cached_broker_margin("IMOEXF")
        self.assertAlmostEqual(b, 2142.5)
        self.assertAlmostEqual(s, 2200.0)
        self.assertEqual(src, "bcs_quotes_ws")

    def test_base_bot_on_quotes_update_parses_nested_fields(self):
        bot = object.__new__(BCSBaseBot)
        bot.ticker = "IMOEXF"
        bot.adapter = BcsAdapter(refresh_token="dummy")
        received = []
        bot._on_quotes_margin_update = lambda buy_depo=None, sell_depo=None, source="": received.append((buy_depo, sell_depo, source))

        bot._on_quotes_update({
            "responseType": "Quotes",
            "ticker": "IMOEXF",
            "data": {"buy_depo": "2310.5", "sell_depo": "2350.0"},
        })
        self.assertEqual(len(received), 1)
        self.assertAlmostEqual(received[0][0], 2310.5)
        self.assertAlmostEqual(received[0][1], 2350.0)
        self.assertEqual(received[0][2], "bcs_quotes_ws")


class TestBiasResetAndApiKeySignature(unittest.TestCase):
    def _make_stub(self, workdir: str, **overrides) -> MABot:
        bot = object.__new__(MABot)
        bot.workdir = workdir
        bot.bot_id = overrides.get("bot_id", "fut_imoexf")
        bot.bot_type = overrides.get("bot_type", "futures")
        bot.class_code = overrides.get("class_code", "SPBFUT")
        bot.ticker = overrides.get("ticker", "IMOEXF")
        bot.name = "Робот IMOEXF"
        bot.broker_id = overrides.get("broker_id", "bcs")
        bot.broker_name = "БКС Мир Инвестиций"
        bot.account_id = overrides.get("account_id", "")
        bot.trade_mode = overrides.get("trade_mode", "both")
        bot.order_type = "market"
        bot._configured_order_type = "market"
        bot.candle_timeframe = overrides.get("candle_timeframe", "H1")
        bot.strategies = overrides.get("strategies", ["tema"])
        bot.signal_combine_mode = "any"
        bot.strategy_weights = {}
        bot.fast_period = 5
        bot.slow_period = 13
        bot.ma_strategy = "cross"
        bot.divergence_percent = 2.0
        bot.divergence_entry_distance = 0.5
        bot.ma_hysteresis = 0.0
        bot.macd_hysteresis = 0.0
        bot.use_ma = False
        bot.use_macd = False
        bot.macd_fast = 8
        bot.macd_slow = 18
        bot.macd_signal = 5
        bot.use_macd_hist = False
        bot.hist_bars_threshold = 1
        bot.use_rsi = False
        bot.rsi_period = 14
        bot.rsi_overbought = 70.0
        bot.rsi_oversold = 30.0
        bot.use_elliott = False
        bot.elliott_zigzag_pct = 0.8
        bot.elliott_pivot_bars = 3
        bot.elliott_cluster_tolerance_pct = 0.45
        bot.elliott_require_confirmation = True
        bot.use_tema = True
        bot.tema_period = overrides.get("tema_period", 30)
        bot.tema_long_bars = 1
        bot.tema_short_bars = 1
        bot.tema_flat_exit_bars = 0
        bot.max_position_percent = overrides.get("max_position_percent", 50.0)
        bot.adverse_exit_percent = 1.0
        bot.use_trailing_stop = True
        bot.use_breakeven = False
        bot.breakeven_percent = 1.5
        bot.use_bias = overrides.get("use_bias", True)
        bot.bias_entry_used = False
        bot._bias_baseline_trades_count = 0
        bot.position_open = overrides.get("position_open", False)
        bot.short_position_open = overrides.get("short_position_open", False)
        bot.current_quantity = 1.0 if bot.position_open else 0.0
        bot.short_quantity = 1.0 if bot.short_position_open else 0.0
        bot.average_price = 2165.0 if bot.position_open else 0.0
        bot.short_average_price = 2165.0 if bot.short_position_open else 0.0
        bot.current_invested = 2142.0 if bot.position_open else 0.0
        bot.short_invested = 2142.0 if bot.short_position_open else 0.0
        bot.trades_count = overrides.get("trades_count", 0)
        bot.execution_history = []
        bot.realized_pl = 542.86
        bot.daily_realized_pl = 0.0
        bot.daily_loss_limit = 5.0
        bot.daily_loss_exceeded = False
        bot.price_scale = 2
        bot.cached_price = 2165.0
        bot.candles = []
        bot.active_orders = []
        bot.ws_connected = True
        bot.orderbook_ws_connected = True
        bot.backtest_mode = False
        bot.deferred_order = None
        bot.fast_ma = None
        bot.slow_ma = None
        bot.macd_line = None
        bot.signal_line = None
        bot.histogram = None
        bot.rsi_value = None
        bot.last_signal = None
        bot._state_lock = threading.Lock()
        bot.has_pending_orders = MagicMock(return_value=False)
        bot.get_realized_pnl_pct = MagicMock(return_value=0.0)
        bot.get_effective_capital = MagicMock(return_value=10000.0)
        bot.get_ma_spread = MagicMock(return_value=None)
        bot._build_elliott_state_snapshot = MagicMock(return_value={})
        return bot

    def test_manual_settings_change_on_flat_resets_bias_despite_18_prior_trades_and_survives_save_state(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            # Initial bot with tema_period=30, 18 completed trades, bias already used
            bot_old = self._make_stub(tmpdir, tema_period=30, trades_count=18)
            bot_old.bias_entry_used = True
            bot_old.save_state()

            # User manually changes tema_period 30 -> 25 while FLAT
            bot_new = self._make_stub(tmpdir, tema_period=25, trades_count=18)
            bot_new._load_saved_deferred_order()
            self.assertFalse(bot_new.bias_entry_used)
            self.assertEqual(bot_new._bias_baseline_trades_count, 18)

            # save_state() at end of __init__ MUST NOT overwrite bias_entry_used back to True!
            bot_new.save_state()
            self.assertFalse(bot_new.bias_entry_used)

            # Server restart BEFORE trade #19 opens (same config_signature) keeps bias armed
            bot_restart_before_trade = self._make_stub(tmpdir, tema_period=25, trades_count=18)
            bot_restart_before_trade._load_saved_deferred_order()
            self.assertFalse(bot_restart_before_trade.bias_entry_used)
            self.assertEqual(bot_restart_before_trade._bias_baseline_trades_count, 18)

            # Once trade #19 happens, bias_entry_used flips True and persists across restarts
            bot_restart_before_trade.trades_count = 19
            bot_restart_before_trade.save_state()
            self.assertTrue(bot_restart_before_trade.bias_entry_used)

            bot_after_trade_restart = self._make_stub(tmpdir, tema_period=25, trades_count=19)
            bot_after_trade_restart._load_saved_deferred_order()
            self.assertTrue(bot_after_trade_restart.bias_entry_used)

    def test_server_restart_without_settings_change_does_not_reset_bias(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            bot1 = self._make_stub(tmpdir, tema_period=30, trades_count=18)
            bot1.bias_entry_used = True
            bot1.save_state()

            # Server crash / shard restart / network drop with identical settings
            bot2 = self._make_stub(tmpdir, tema_period=30, trades_count=18)
            bot2._load_saved_deferred_order()
            bot2.save_state()
            self.assertTrue(bot2.bias_entry_used)

    def test_manual_settings_change_while_position_open_keeps_bias_disabled(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            bot1 = self._make_stub(tmpdir, tema_period=30, trades_count=18, position_open=True)
            bot1.bias_entry_used = True
            bot1.save_state()

            bot2 = self._make_stub(tmpdir, tema_period=25, trades_count=18, position_open=True)
            bot2._load_saved_deferred_order()
            bot2.save_state()
            self.assertTrue(bot2.bias_entry_used)

    def test_bcs_account_label_change_preserves_signature_and_bias_while_tinkoff_account_changes_signature(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            # BCS: rotating API key changes user label account_id "" -> "фьюч", signature MUST stay identical
            bcs1 = self._make_stub(tmpdir, broker_id="bcs", account_id="", tema_period=30, trades_count=18)
            bcs1.bias_entry_used = True
            bcs1.save_state()

            bcs2 = self._make_stub(tmpdir, broker_id="bcs", account_id="фьюч", tema_period=30, trades_count=18)
            self.assertEqual(bcs1._compute_config_signature(), bcs2._compute_config_signature())
            bcs2._load_saved_deferred_order()
            bcs2.save_state()
            self.assertTrue(bcs2.bias_entry_used)

            # Tinkoff: real broker account change MUST produce a different signature
            t1 = self._make_stub(tmpdir, broker_id="tinkoff", account_id="2000111", tema_period=30)
            t2 = self._make_stub(tmpdir, broker_id="tinkoff", account_id="2000222", tema_period=30)
            self.assertNotEqual(t1._compute_config_signature(), t2._compute_config_signature())


if __name__ == "__main__":
    unittest.main()
