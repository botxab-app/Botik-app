# -*- coding: utf-8 -*-
"""
Unit tests for Stage 2: Strictly broker-only Initial Margin (ГО) for real brokers
(КНУР/КСУР/КПУР/КВАЛ preservation), zero MOEX ISS INITIALMARGIN substitution for real brokers,
preservation of last valid broker ГО across overnight clearing/outages, and state.json recovery.
"""

import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from unittest.mock import MagicMock, patch

PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from trading_bot.adapters.base import TickerInfo
from trading_bot.adapters.finam_adapter import FinamAdapter
from trading_bot.adapters.tinkoff_adapter import TinkoffAdapter
from trading_bot.adapters.alor_adapter import AlorAdapter
from trading_bot.adapters.bcs_adapter import BcsAdapter
from trading_bot.futures_bot import FuturesBot


MOEX_SAMPLE_SPEC = {
    "ticker": "VBH7",
    "class_code": "SPBFUT",
    "lot_size": 1,
    "price_step": 1.0,
    "price_scale": 0,
    "step_price": 1.0,
    "initial_margin": 1154.0,
    "initial_margin_buy": 1154.0,
    "initial_margin_sell": 1154.0,
    "expiration_date": "2027-03-18",
    "basic_asset": "VTBR",
    "name": "VBH7",
    "shortname": "VTBR-3.27",
}


class TestAdaptersNeverSubstituteMoexMargin(unittest.TestCase):
    def test_finam_adapter_returns_only_broker_margin_never_moex(self):
        adapter = FinamAdapter(api_token="secret", client_id="acc1")
        with patch.object(adapter, "_load_moex_futures_spec", return_value=MOEX_SAMPLE_SPEC), \
             patch.object(adapter, "get_asset_params", return_value={"long_initial_margin": 0.0, "short_initial_margin": 0.0}):
            info = adapter.get_ticker_info("VBH7", class_code="SPBFUT", force_refresh=True)
            self.assertIsNotNone(info)
            self.assertEqual(info.price_step, 1.0)
            self.assertEqual(info.step_price, 1.0)
            self.assertEqual(info.expiration_date, "2027-03-18")
            # Must NEVER substitute MOEX 1154.0!
            self.assertIsNone(info.initial_margin_buy)
            self.assertIsNone(info.initial_margin_sell)

        # When Finam returns КСУР/КПУР broker margin (e.g. 2450 / 2600), adapter uses exact broker values
        with patch.object(adapter, "_load_moex_futures_spec", return_value=MOEX_SAMPLE_SPEC), \
             patch.object(adapter, "get_asset_params", return_value={"long_initial_margin": 2450.5, "short_initial_margin": 2600.0}):
            info2 = adapter.get_ticker_info("VBH7", class_code="SPBFUT", force_refresh=True)
            self.assertAlmostEqual(info2.initial_margin_buy, 2450.5)
            self.assertAlmostEqual(info2.initial_margin_sell, 2600.0)

    def test_tinkoff_adapter_returns_only_broker_margin_never_moex(self):
        adapter = TinkoffAdapter(api_token="tok", account_id="acc1")
        # 1) Cache record without initialMarginOnBuy/Sell
        inst_no_margin = {
            "ticker": "VBH7",
            "classCode": "SPBFUT",
            "uid": "uid-vbh7",
            "figi": "figi-vbh7",
            "lot": 1,
            "minPriceIncrement": {"units": "1", "nano": 0},
            "shortEnabledFlag": True,
        }
        with patch.object(adapter, "_load_moex_futures_spec", return_value=MOEX_SAMPLE_SPEC):
            adapter._cache_instrument_details("VBH7", inst_no_margin, force_refresh=True)
            cached = adapter._ticker_info_cache["VBH7"]
            self.assertEqual(cached.step_price, 1.0)
            self.assertEqual(cached.expiration_date, "2027-03-18")
            self.assertIsNone(cached.initial_margin_buy)
            self.assertIsNone(cached.initial_margin_sell)

        # 2) Fallback path when resolve_instrument_id fails
        adapter._ticker_info_cache.clear()
        with patch.object(adapter, "resolve_instrument_id", return_value=None), \
             patch.object(adapter, "_load_moex_futures_spec", return_value=MOEX_SAMPLE_SPEC):
            info = adapter.get_ticker_info("VBH7", class_code="SPBFUT", force_refresh=True)
            self.assertEqual(info.step_price, 1.0)
            self.assertIsNone(info.initial_margin_buy)
            self.assertIsNone(info.initial_margin_sell)

    def test_alor_adapter_returns_only_broker_margin_never_moex(self):
        adapter = AlorAdapter(refresh_token="ref")
        fake_resp = MagicMock()
        fake_resp.status_code = 200
        fake_resp.json.return_value = {
            "board": "RFUD",
            "lotsize": 1,
            "minstep": 1.0,
            "decimals": 0,
            "shortname": "VTBR-3.27",
            # Broker omits marginbuy/marginsell during clearing
        }
        with patch.object(adapter, "authenticate", return_value=True), \
             patch.object(adapter.session, "get", return_value=fake_resp), \
             patch.object(adapter, "_load_moex_futures_spec", return_value=MOEX_SAMPLE_SPEC):
            info = adapter.get_ticker_info("VBH7", class_code="SPBFUT", force_refresh=True)
            self.assertEqual(info.step_price, 1.0)
            self.assertEqual(info.expiration_date, "2027-03-18")
            self.assertIsNone(info.initial_margin_buy)
            self.assertIsNone(info.initial_margin_sell)

    def test_bcs_adapter_returns_only_broker_margin_never_moex(self):
        adapter = BcsAdapter(refresh_token="ref")
        fake_resp = MagicMock()
        fake_resp.status_code = 200
        fake_resp.json.return_value = [
            {
                "ticker": "VBH7",
                "boards": [{"classCode": "SPBFUT"}],
                "minimumStep": 1.0,
                "scale": 0,
                "lotSize": 1,
                "isCanShort": True,
                # No initialMarginOnBuy/Sell returned
            }
        ]
        with patch.object(adapter, "authenticate", return_value=True), \
             patch.object(adapter, "get_valid_token", return_value="tok"), \
             patch.object(adapter.session, "post", return_value=fake_resp), \
             patch.object(adapter, "_load_moex_futures_spec", return_value=MOEX_SAMPLE_SPEC):
            info = adapter.get_ticker_info("VBH7", class_code="SPBFUT", force_refresh=True)
            self.assertEqual(info.step_price, 1.0)
            self.assertIsNone(info.initial_margin_buy)
            self.assertIsNone(info.initial_margin_sell)


class TestFuturesBotStrictBrokerMargin(unittest.TestCase):
    def _make_futures_bot(self, broker_id: str = "finam", backtest_mode: bool = False):
        bot = object.__new__(FuturesBot)
        bot.broker_id = broker_id
        bot.broker_name = "Финам" if broker_id == "finam" else broker_id.upper()
        bot.backtest_mode = backtest_mode
        bot.ticker = "VBH7"
        bot.class_code = "SPBFUT"
        bot.lot_size = 1
        bot.price_step = None
        bot.minimum_step = None
        bot.price_scale = None
        bot.step_price = None
        bot.initial_margin_buy = None
        bot.initial_margin_sell = None
        bot.expiration_date = None
        bot.basic_asset = None
        bot.settle_code = "T0"
        bot.is_can_short = True
        bot.fallback_step_price = None
        bot.fallback_initial_margin = 9999.0  # Must be ignored for real brokers!
        bot._initial_margin_source = "unavailable"
        bot._broker_margin_stale = False
        bot._last_broker_margin_ts = 0.0
        bot._last_cached_margin_log_ts = 0.0
        bot._last_spec_refresh_slot = None
        bot._last_spec_refresh_ts = 0.0
        bot._last_spec_refresh_attempt_ts = 0.0
        bot._last_spec_retry_ts = 0.0
        bot._last_missing_spec_log_ts = 0.0
        bot.position_open = False
        bot.short_position_open = False
        bot.current_quantity = 0
        bot.short_quantity = 0
        bot.average_price = 0.0
        bot.short_average_price = 0.0
        bot.cached_price = 5400.0
        bot.save_state = MagicMock()
        bot.adapter = MagicMock()
        return bot

    def test_real_broker_never_overwrites_broker_margin_with_moex_on_force_refresh(self):
        bot = self._make_futures_bot(broker_id="finam")
        # 1) Broker initially returns КСУР margin: buy=2800, sell=3100
        bot.adapter.get_ticker_info.return_value = TickerInfo(
            ticker="VBH7",
            lot_size=1,
            price_step=1.0,
            price_scale=0,
            can_short=True,
            class_code="SPBFUT",
            step_price=1.0,
            initial_margin_buy=2800.0,
            initial_margin_sell=3100.0,
            expiration_date="2027-03-18",
        )
        with patch("trading_bot.futures_bot.get_futures_spec_moex", return_value=MOEX_SAMPLE_SPEC):
            bot.get_instrument_info("VBH7", class_code="SPBFUT", force_refresh=False)
            self.assertEqual(bot.initial_margin_buy, 2800.0)
            self.assertEqual(bot.initial_margin_sell, 3100.0)
            self.assertEqual(bot._initial_margin_source, "broker")
            self.assertFalse(bot._broker_margin_stale)

            # 2) Scheduled force_refresh where broker returns SAME margin:
            # Previously `force_refresh and not adapter_changed_im` overwrote 2800 with MOEX 1154!
            bot.get_instrument_info("VBH7", class_code="SPBFUT", force_refresh=True)
            self.assertEqual(bot.initial_margin_buy, 2800.0)
            self.assertEqual(bot.initial_margin_sell, 3100.0)
            self.assertEqual(bot._initial_margin_source, "broker")
            self.assertFalse(bot._broker_margin_stale)

            # 3) Night clearing / 503 outage: broker returns None/0 for margin!
            # Must preserve previous BROKER margin (2800/3100), mark stale, and NEVER substitute MOEX 1154!
            bot.adapter.get_ticker_info.return_value = TickerInfo(
                ticker="VBH7",
                lot_size=1,
                price_step=1.0,
                price_scale=0,
                can_short=True,
                class_code="SPBFUT",
                step_price=1.0,
                initial_margin_buy=None,
                initial_margin_sell=None,
                expiration_date="2027-03-18",
            )
            bot.get_instrument_info("VBH7", class_code="SPBFUT", force_refresh=True)
            self.assertEqual(bot.initial_margin_buy, 2800.0)
            self.assertEqual(bot.initial_margin_sell, 3100.0)
            self.assertEqual(bot._initial_margin_source, "broker_cached")
            self.assertTrue(bot._broker_margin_stale)

            # 4) After clearing ends, broker returns updated КСУР margin 2950 / 3200 -> updates immediately
            bot.adapter.get_ticker_info.return_value = TickerInfo(
                ticker="VBH7",
                lot_size=1,
                price_step=1.0,
                price_scale=0,
                can_short=True,
                class_code="SPBFUT",
                step_price=1.0,
                initial_margin_buy=2950.0,
                initial_margin_sell=3200.0,
                expiration_date="2027-03-18",
            )
            bot.get_instrument_info("VBH7", class_code="SPBFUT", force_refresh=True)
            self.assertEqual(bot.initial_margin_buy, 2950.0)
            self.assertEqual(bot.initial_margin_sell, 3200.0)
            self.assertEqual(bot._initial_margin_source, "broker")
            self.assertFalse(bot._broker_margin_stale)

    def test_real_broker_cold_start_without_margin_blocks_entries_instead_of_using_moex(self):
        bot = self._make_futures_bot(broker_id="finam")
        bot.adapter.get_ticker_info.return_value = TickerInfo(
            ticker="VBH7",
            lot_size=1,
            price_step=1.0,
            price_scale=0,
            can_short=True,
            class_code="SPBFUT",
            step_price=1.0,
            initial_margin_buy=None,
            initial_margin_sell=None,
            expiration_date="2027-03-18",
        )
        with patch("trading_bot.futures_bot.get_futures_spec_moex", return_value=MOEX_SAMPLE_SPEC):
            bot.get_instrument_info("VBH7", class_code="SPBFUT", force_refresh=False)
            self.assertIsNone(bot.initial_margin_buy)
            self.assertIsNone(bot.initial_margin_sell)
            self.assertEqual(bot._initial_margin_source, "unavailable")
            self.assertEqual(bot.get_effective_initial_margin("buy"), 0.0)
            self.assertFalse(bot.has_valid_futures_spec("buy"))
            self.assertFalse(bot.ensure_futures_spec_loaded("buy"))

    def test_paper_mode_still_uses_moex_margin(self):
        bot = self._make_futures_bot(broker_id="paper")
        bot.adapter.get_ticker_info.return_value = TickerInfo(
            ticker="VBH7",
            lot_size=1,
            price_step=1.0,
            price_scale=0,
            can_short=True,
            class_code="SPBFUT",
            step_price=1.0,
            initial_margin_buy=None,
            initial_margin_sell=None,
            expiration_date="2027-03-18",
        )
        with patch("trading_bot.futures_bot.get_futures_spec_moex", return_value=MOEX_SAMPLE_SPEC):
            bot.get_instrument_info("VBH7", class_code="SPBFUT", force_refresh=False)
            self.assertEqual(bot.initial_margin_buy, 1154.0)
            self.assertEqual(bot.initial_margin_sell, 1154.0)
            self.assertEqual(bot._initial_margin_source, "moex_paper")
            self.assertTrue(bot.has_valid_futures_spec("buy"))

    def test_state_restoration_accepts_only_broker_source_never_moex(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            state_path = os.path.join(tmpdir, "state.json")

            # Case 1: Saved MOEX/unknown source -> must NOT be restored as broker ГО
            with open(state_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "futures_state": {
                            "initial_margin_buy": 1154.0,
                            "initial_margin_sell": 1154.0,
                            "initial_margin_source": "moex_paper",
                        }
                    },
                    f,
                )
            bot = self._make_futures_bot(broker_id="finam")
            bot.state_file = state_path
            self.assertFalse(bot._restore_cached_broker_margin_from_state())
            self.assertIsNone(bot.initial_margin_buy)

            # Case 2: Saved genuine broker ГО -> restored as broker_cached & marked stale for refresh
            with open(state_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "futures_state": {
                            "initial_margin_buy": 2750.0,
                            "initial_margin_sell": 2900.0,
                            "initial_margin_source": "broker",
                        }
                    },
                    f,
                )
            self.assertTrue(bot._restore_cached_broker_margin_from_state())
            self.assertEqual(bot.initial_margin_buy, 2750.0)
            self.assertEqual(bot.initial_margin_sell, 2900.0)
            self.assertEqual(bot._initial_margin_source, "broker_cached")
            self.assertTrue(bot._broker_margin_stale)

    def test_refresh_futures_spec_does_not_lock_slot_while_margin_stale(self):
        bot = self._make_futures_bot(broker_id="finam")
        bot.price_step = 1.0
        bot.step_price = 1.0
        bot.initial_margin_buy = 2800.0
        bot.initial_margin_sell = 2800.0
        bot._initial_margin_source = "broker"
        bot._last_spec_refresh_slot = "2026-12-27:morning"
        bot._last_spec_refresh_ts = 1000.0
        bot._last_spec_refresh_attempt_ts = 0.0

        now_utc = datetime(2026, 12, 27, 16, 10, tzinfo=timezone.utc)  # 19:10 MSK (post_evening_clearing)
        # Broker returns None during clearing
        bot.adapter.get_ticker_info.return_value = TickerInfo(
            ticker="VBH7",
            lot_size=1,
            price_step=1.0,
            price_scale=0,
            can_short=True,
            class_code="SPBFUT",
            step_price=1.0,
            initial_margin_buy=None,
            initial_margin_sell=None,
            expiration_date="2027-03-18",
        )
        with patch("trading_bot.futures_bot.get_futures_spec_moex", return_value=MOEX_SAMPLE_SPEC), \
             patch("trading_bot.futures_bot.time_module.time", return_value=2000.0):
            bot.refresh_futures_spec(force=False, now_utc=now_utc)
            self.assertEqual(bot.initial_margin_buy, 2800.0)
            self.assertTrue(bot._broker_margin_stale)
            # Slot must NOT have locked to post_evening_clearing yet!
            self.assertEqual(bot._last_spec_refresh_slot, "2026-12-27:morning")

        # 30s later (< 60s stale cooldown) -> skipped calmly
        with patch("trading_bot.futures_bot.time_module.time", return_value=2030.0):
            self.assertFalse(bot.refresh_futures_spec(force=False, now_utc=now_utc))

        # 65s later -> broker is back with fresh ГО 3000.0 -> updates & locks slot!
        bot.adapter.get_ticker_info.return_value = TickerInfo(
            ticker="VBH7",
            lot_size=1,
            price_step=1.0,
            price_scale=0,
            can_short=True,
            class_code="SPBFUT",
            step_price=1.0,
            initial_margin_buy=3000.0,
            initial_margin_sell=3000.0,
            expiration_date="2027-03-18",
        )
        with patch("trading_bot.futures_bot.get_futures_spec_moex", return_value=MOEX_SAMPLE_SPEC), \
             patch("trading_bot.futures_bot.time_module.time", return_value=2065.0):
            self.assertTrue(bot.refresh_futures_spec(force=False, now_utc=now_utc))
            self.assertEqual(bot.initial_margin_buy, 3000.0)
            self.assertFalse(bot._broker_margin_stale)
            self.assertEqual(bot._last_spec_refresh_slot, "2026-12-27:post_evening_clearing")


if __name__ == "__main__":
    unittest.main()
