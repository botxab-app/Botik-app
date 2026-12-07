# -*- coding: utf-8 -*-
import os
import sys
import unittest
from datetime import datetime, timezone
from unittest.mock import patch

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from trading_bot.adapters import (
    TickerInfo,
    classify_forts_msk_window,
    classify_market_msk_window,
    is_futures_class_code,
)
from trading_bot.utils import (
    check_ticker_exists,
    get_futures_spec_moex,
    get_market_availability,
    _MOEX_FUTURES_SPEC_CACHE,
    _MOEX_STATUS_CACHE,
)


class _FakeResp:
    def __init__(self, status_code: int, payload: dict):
        self.status_code = status_code
        self._payload = payload

    def json(self):
        return self._payload


class TestFuturesStage1(unittest.TestCase):
    def setUp(self):
        _MOEX_FUTURES_SPEC_CACHE.clear()
        _MOEX_STATUS_CACHE.clear()

    def test_ticker_info_futures_properties(self):
        stock = TickerInfo(ticker="SBER", lot_size=10, price_step=0.01, class_code="TQBR")
        self.assertFalse(stock.is_futures)
        self.assertIsNone(stock.effective_initial_margin("buy"))

        fut = TickerInfo(
            ticker="SiM6",
            lot_size=1,
            price_step=1.0,
            price_scale=0,
            class_code="SPBFUT",
            step_price=1.0,
            initial_margin_buy=12500.0,
            initial_margin_sell=13100.0,
            expiration_date="2026-06-18",
            basic_asset="Si",
        )
        self.assertTrue(fut.is_futures)
        self.assertEqual(fut.effective_initial_margin("buy"), 12500.0)
        self.assertEqual(fut.effective_initial_margin("sell"), 13100.0)
        self.assertEqual(fut.effective_initial_margin("short"), 13100.0)

        self.assertTrue(is_futures_class_code("SPBFUT"))
        self.assertTrue(is_futures_class_code("RFUD"))
        self.assertFalse(is_futures_class_code("TQBR"))

    def test_forts_msk_schedule_windows(self):
        # 05:30 UTC == 08:30 MSK -> FORTS Night (closed)
        k, mkt, lim, _ = classify_forts_msk_window(datetime(2026, 12, 7, 5, 30, tzinfo=timezone.utc))
        self.assertIn("FORTS_NIGHT", k)
        self.assertFalse(mkt)
        self.assertFalse(lim)

        # 05:55 UTC == 08:55 MSK -> FORTS Morning Auction (limit only)
        k, mkt, lim, _ = classify_forts_msk_window(datetime(2026, 12, 7, 5, 55, tzinfo=timezone.utc))
        self.assertIn("FORTS_MORNING_AUCTION", k)
        self.assertFalse(mkt)
        self.assertTrue(lim)

        # 06:15 UTC == 09:15 MSK -> FORTS Morning Session (market + limit)
        k, mkt, lim, _ = classify_forts_msk_window(datetime(2026, 12, 7, 6, 15, tzinfo=timezone.utc))
        self.assertIn("FORTS_MORNING", k)
        self.assertTrue(mkt)
        self.assertTrue(lim)

        # 11:02 UTC == 14:02 MSK -> FORTS Day Clearing (paused: market=False, limit=False)
        k, mkt, lim, _ = classify_forts_msk_window(datetime(2026, 12, 7, 11, 2, tzinfo=timezone.utc))
        self.assertIn("FORTS_DAY_CLEARING", k)
        self.assertFalse(mkt)
        self.assertFalse(lim)

        # 15:55 UTC == 18:55 MSK -> FORTS Evening Clearing (paused: market=False, limit=False)
        k, mkt, lim, _ = classify_forts_msk_window(datetime(2026, 12, 7, 15, 55, tzinfo=timezone.utc))
        self.assertIn("FORTS_EVENING_CLEARING", k)
        self.assertFalse(mkt)
        self.assertFalse(lim)

        # 17:30 UTC == 20:30 MSK -> FORTS Evening Session (market=True, limit=True)
        k, mkt, lim, _ = classify_market_msk_window(
            datetime(2026, 12, 7, 17, 30, tzinfo=timezone.utc),
            class_code="SPBFUT",
        )
        self.assertIn("FORTS_EVENING", k)
        self.assertTrue(mkt)
        self.assertTrue(lim)

        # Same time for TQBR -> market=False, limit=True
        k_eq, mkt_eq, lim_eq, _ = classify_market_msk_window(
            datetime(2026, 12, 7, 17, 30, tzinfo=timezone.utc),
            class_code="TQBR",
        )
        self.assertIn("EVENING", k_eq)
        self.assertFalse(mkt_eq)
        self.assertTrue(lim_eq)

    def test_moex_iss_forts_spec_and_availability(self):
        sample_payload = {
            "securities": {
                "columns": [
                    "SECID", "BOARDID", "SHORTNAME", "MINSTEP", "STEPPRICE",
                    "DECIMALS", "INITIALMARGIN", "LASTTRADEDATE", "ASSETCODE", "LOTVOLUME", "PREVSETTLEPRICE"
                ],
                "data": [[
                    "RIM6", "RFUD", "RTS-6.26", 10.0, 18.45,
                    0, 24500.5, "2026-06-18", "RTS", 1, 112500.0
                ]],
            },
            "marketdata": {
                "columns": ["LAST", "TRADINGSTATUS", "TRADINGSESSION"],
                "data": [[113200.0, "T", "1"]],
            },
        }

        with patch("trading_bot.utils.requests.get", return_value=_FakeResp(200, sample_payload)) as mock_get:
            spec = get_futures_spec_moex("rim6")
            self.assertIsNotNone(spec)
            self.assertEqual(spec["ticker"], "RIM6")
            self.assertEqual(spec["class_code"], "SPBFUT")
            self.assertEqual(spec["lot_size"], 1)
            self.assertEqual(spec["price_step"], 10.0)
            self.assertEqual(spec["step_price"], 18.45)
            self.assertEqual(spec["initial_margin_buy"], 24500.5)
            self.assertEqual(spec["expiration_date"], "2026-06-18")
            self.assertEqual(spec["basic_asset"], "RTS")
            self.assertIn("/engines/futures/markets/forts/boards/rfud/securities/RIM6.json", mock_get.call_args[0][0])

            exists, info = check_ticker_exists("RIM6", class_code="SPBFUT")
            self.assertTrue(exists)
            self.assertEqual(info["classCode"], "SPBFUT")
            self.assertEqual(info["stepPrice"], 18.45)
            self.assertEqual(info["initialMargin"], 24500.5)

        # During day clearing (14:02 MSK == 11:02 UTC), market availability for SPBFUT must be False
        avail_clearing = get_market_availability(
            target_dt=datetime(2026, 12, 7, 11, 2, tzinfo=timezone.utc),
            ticker="RIM6",
            class_code="SPBFUT",
            order_type="limit",
        )
        self.assertFalse(avail_clearing.available)
        self.assertFalse(avail_clearing.market_available)
        self.assertFalse(avail_clearing.limit_available)

        # During evening session (20:30 MSK == 17:30 UTC), market orders on SPBFUT are allowed
        avail_evening = get_market_availability(
            target_dt=datetime(2026, 12, 7, 17, 30, tzinfo=timezone.utc),
            ticker="RIM6",
            class_code="SPBFUT",
            order_type="market",
        )
        self.assertTrue(avail_evening.available)
        self.assertTrue(avail_evening.market_available)


if __name__ == "__main__":
    unittest.main()
