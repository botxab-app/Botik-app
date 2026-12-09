# -*- coding: utf-8 -*-
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List
from unittest.mock import patch

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from trading_bot.adapters.backtest_adapter import BacktestExchangeAdapter
from trading_bot.adapters.base import OrderSide, OrderStatus, TickerInfo
from trading_bot.backtest_data import (
    BacktestDataCache,
    BacktestDataProvider,
    HistoricalDataset,
    aggregate_candles,
)
from trading_bot.backtest_engine import SimulatedClockContext, run_backtest


def _make_m1_candles(
    start_dt_utc: datetime,
    closes: List[float],
    volume: int = 5000,
    wick: float = 0.05,
) -> List[Dict[str, Any]]:
    bars: List[Dict[str, Any]] = []
    prev_c = closes[0]
    for i, c in enumerate(closes):
        bar_dt = start_dt_utc + timedelta(minutes=i)
        o = prev_c if i > 0 else c
        h = round(max(o, c) + wick, 4)
        l = round(max(0.01, min(o, c) - wick), 4)
        bars.append({
            "time": bar_dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "open": round(o, 4),
            "high": h,
            "low": l,
            "close": round(c, 4),
            "volume": volume,
        })
        prev_c = c
    return bars


class TestFuturesStage6(unittest.TestCase):
    def setUp(self):
        # BR-like contract: price_step=0.01, step_price=7.8 -> point_multiplier=780 RUB per 1.00 price move
        self.br_info = TickerInfo(
            ticker="BRH7",
            lot_size=1,
            price_step=0.01,
            price_scale=2,
            can_short=True,
            class_code="SPBFUT",
            settle_code="T0",
            step_price=7.8,
            initial_margin_buy=15000.0,
            initial_margin_sell=15000.0,
            expiration_date="2027-03-01",
            basic_asset="BR",
        )

    def test_forts_url_routing_and_cache_isolation(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            provider = BacktestDataProvider(cache_dir=tmpdir)
            url_tqbr = provider._build_security_url("SBER", "TQBR", "/candles.json")
            url_forts = provider._build_security_url("SiH7", "SPBFUT", "/candles.json")
            self.assertIn("/engines/stock/markets/shares/boards/tqbr/securities/SBER/candles.json", url_tqbr)
            self.assertIn(f"{BacktestDataProvider.FORTS_BASE}/securities/SIH7/candles.json", url_forts)

            cache = BacktestDataCache(cache_dir=tmpdir)
            self.assertEqual(cache._ticker_cache_key("SBER", "TQBR"), "SBER")
            self.assertEqual(cache._ticker_cache_key("SBER", "SPBFUT"), "SBER__SPBFUT")

            cache.save_ticker_info(self.br_info)
            loaded = cache.load_ticker_info("BRH7", class_code="SPBFUT")
            self.assertIsNotNone(loaded)
            self.assertEqual(loaded.class_code, "SPBFUT")
            self.assertTrue(loaded.is_futures)
            self.assertEqual(loaded.lot_size, 1)
            self.assertAlmostEqual(float(loaded.step_price or 0), 7.8)
            self.assertAlmostEqual(float(loaded.initial_margin_buy or 0), 15000.0)
            self.assertAlmostEqual(float(loaded.initial_margin_sell or 0), 15000.0)
            self.assertEqual(loaded.expiration_date, "2027-03-01")
            self.assertEqual(loaded.basic_asset, "BR")

            fake_payload = {
                "securities": {
                    "columns": [
                        "SECID", "SHORTNAME", "LOTSIZE", "MINSTEP", "STEPPRICE",
                        "DECIMALS", "INITIALMARGIN", "LASTTRADEDATE", "ASSETCODE",
                    ],
                    "data": [
                        ["SRH7", "SBRF-3.27", 1, 1.0, 1.0, 0, 6250.0, "2027-03-19", "SBRF"],
                    ],
                }
            }

            class _FakeResp:
                status_code = 200

                @staticmethod
                def json():
                    return fake_payload

            with patch.object(provider.session, "get", return_value=_FakeResp()) as mock_get:
                parsed = provider.get_ticker_info("SRH7", class_code="SPBFUT")
                mock_get.assert_called_once()
                called_url = mock_get.call_args[0][0]
                self.assertIn(BacktestDataProvider.FORTS_BASE, called_url)
                self.assertEqual(parsed.class_code, "SPBFUT")
                self.assertTrue(parsed.is_futures)
                self.assertEqual(parsed.lot_size, 1)
                self.assertAlmostEqual(float(parsed.step_price or 0), 1.0)
                self.assertAlmostEqual(float(parsed.initial_margin_buy or 0), 6250.0)
                self.assertEqual(parsed.expiration_date, "2027-03-19")
                self.assertEqual(parsed.basic_asset, "SBRF")

    def test_adapter_futures_margin_vm_short_reversal_and_clearing_schedule(self):
        adapter = BacktestExchangeAdapter(
            ticker_info=self.br_info,
            initial_cash=100000.0,
            mode="m1_fast",
            commission_rate=0.0,
            spread_steps=0,
            respect_moex_schedule=True,
            allow_short=True,
        )
        self.assertAlmostEqual(adapter._point_multiplier(), 780.0, places=4)

        # 14:02 MSK (11:02 UTC) -> intraday FORTS clearing window (blocked)
        clearing_dt = datetime(2026, 11, 10, 11, 2, 0, tzinfo=timezone.utc)
        adapter.update_market_price(70.0, dt_utc=clearing_dt)
        avail_clr = adapter.get_trading_availability("BRH7", order_type="market")
        self.assertFalse(avail_clr.available)
        self.assertIn("FORTS", avail_clr.reason)

        # 20:00 MSK (17:00 UTC) -> FORTS evening session (available!)
        evening_dt = datetime(2026, 11, 10, 17, 0, 0, tzinfo=timezone.utc)
        adapter.update_market_price(70.0, dt_utc=evening_dt)
        avail_eve = adapter.get_trading_availability("BRH7", order_type="market")
        self.assertTrue(avail_eve.available)

        # Open LONG 2 contracts @ 70.0 -> blocks 30_000 RUB margin, leaves 70_000 free cash
        r1 = adapter.place_market_order("BRH7", OrderSide.BUY, 2)
        self.assertEqual(r1.status, OrderStatus.FILLED)
        self.assertAlmostEqual(adapter.blocked_margin, 30000.0, places=2)
        self.assertAlmostEqual(adapter.cash, 70000.0, places=2)

        # Price moves +1.00 to 71.00 -> unrealized VM = +1.00 * 2 * 780 = +1560 RUB
        adapter.update_market_price(71.0, dt_utc=evening_dt + timedelta(minutes=5))
        self.assertAlmostEqual(adapter.get_equity(), 101560.0, places=2)

        # Reversal SELL 5 @ 71.00 -> closes 2 LONG (+1560 RUB VM), opens 3 SHORT (blocks 45_000 RUB)
        r2 = adapter.place_market_order("BRH7", OrderSide.SELL, 5)
        self.assertEqual(r2.status, OrderStatus.FILLED)
        qty, avg_p = adapter.get_position("BRH7")
        self.assertEqual(qty, -3.0)
        self.assertAlmostEqual(avg_p, 71.0, places=2)
        self.assertAlmostEqual(adapter.blocked_margin, 45000.0, places=2)
        self.assertAlmostEqual(adapter.realized_pnl, 1560.0, places=2)

        # Price drops 1.00 to 70.00 -> 3 SHORT earn +1.00 * 3 * 780 = +2340 RUB -> equity = 103900
        adapter.update_market_price(70.0, dt_utc=evening_dt + timedelta(minutes=10))
        self.assertAlmostEqual(adapter.get_equity(), 103900.0, places=2)

        # Close all 3 SHORT @ 70.00 -> cash == equity == 103900, blocked_margin == 0
        r3 = adapter.place_market_order("BRH7", OrderSide.BUY, 3)
        self.assertEqual(r3.status, OrderStatus.FILLED)
        self.assertEqual(adapter.position_qty, 0.0)
        self.assertAlmostEqual(adapter.blocked_margin, 0.0, places=2)
        self.assertAlmostEqual(adapter.cash, 103900.0, places=2)
        self.assertAlmostEqual(adapter.get_equity(), 103900.0, places=2)

    def test_simulated_clock_patches_and_restores_futures_bot(self):
        import trading_bot.futures_bot as futures_bot_mod

        orig_dt = futures_bot_mod.datetime
        orig_emit = futures_bot_mod.emit_trading_event
        t0 = datetime(2026, 11, 10, 11, 0, 0, tzinfo=timezone.utc)
        with SimulatedClockContext(t0):
            self.assertEqual(futures_bot_mod.datetime.now(timezone.utc), t0)
            self.assertIsNot(futures_bot_mod.emit_trading_event, orig_emit)
        self.assertIs(futures_bot_mod.datetime, orig_dt)
        self.assertIs(futures_bot_mod.emit_trading_event, orig_emit)

    def test_run_backtest_futures_multiplier_roe_max_contracts_and_clearing_guard(self):
        # 10:00 MSK = 07:00 UTC -> warmup finishes right before 13:55 MSK, test covers clearing buffer + breakout
        warmup_start = datetime(2026, 11, 10, 7, 0, 0, tzinfo=timezone.utc)
        warmup_closes = [70.0] * 30
        warmup_m1 = _make_m1_candles(warmup_start, warmup_closes, volume=8000, wick=0.01)
        warmup_tf = aggregate_candles(warmup_m1, 5)

        # Test segment: 13:55 MSK (10:55 UTC) .. 14:35 MSK (11:35 UTC)
        # Sharp uptrend crossing MA during 13:55-14:05 should respect clearing guard and enter after 14:06,
        # then ride up +2.00 pts (+1560 RUB per contract) and pull back for exit.
        test_start = datetime(2026, 11, 10, 10, 55, 0, tzinfo=timezone.utc)
        test_closes = (
            [69.8, 69.9, 70.0, 70.4, 70.6]      # 13:55..13:59 MSK (13:58..13:59 in 2-min clearing buffer!)
            + [70.7, 70.7, 70.7, 70.7, 70.7, 70.7]  # 14:00..14:05 MSK (clearing window!)
            + [70.8, 71.1, 71.5, 71.9, 72.3, 72.6, 72.8, 73.0, 72.2, 71.2, 70.4, 69.8, 69.3, 69.0]
        )
        m1 = _make_m1_candles(test_start, test_closes, volume=9000, wick=0.01)
        tf = aggregate_candles(m1, 5)

        dataset = HistoricalDataset(
            ticker="BRH7",
            timeframe="M5",
            interval_minutes=5,
            start_dt_utc=test_start,
            end_dt_utc=test_start + timedelta(minutes=len(test_closes)),
            ticker_info=self.br_info,
            warmup_m1_candles=warmup_m1,
            m1_candles=m1,
            warmup_tf_candles=warmup_tf,
            tf_candles=tf,
        )

        report = run_backtest(
            {
                "strategy": "futures",
                "ticker": "BRH7",
                "classCode": "SPBFUT",
                "mode": "m1_fast",
                "timeframe": "M5",
                "initialCash": 150000,
                "commissionPercent": 0.0,
                "respectMoexSchedule": True,
                "tradeMode": "both",
                "maxPositionPercent": 80,
                "maxContracts": 2,
                "avoidClearingMinutes": 3,
                "strategies": ["ma_cross"],
                "fastPeriod": 3,
                "slowPeriod": 6,
                "adverseExitPercent": 0.8,
            },
            dataset=dataset,
        )

        self.assertTrue(report["ok"])
        self.assertEqual(report["strategy"], "futures")
        self.assertTrue(report["dataset"]["is_futures"])
        self.assertEqual(report["dataset"]["class_code"], "SPBFUT")
        self.assertEqual(report["summary"]["step_price"], 7.8)
        self.assertEqual(report["summary"]["initial_margin"], 15000.0)
        self.assertEqual(report["summary"]["max_contracts"], 2)

        # Verify fills respected max_contracts <= 2, no fills occurred during actual clearing 14:00..14:04 MSK,
        # and no new positions opened during clearing buffer 13:57..14:05 MSK (protective adverse_exit closes stay active in buffer)
        self.assertTrue(len(report["fills"]) >= 1)
        protective_exit_times = {
            tr["exit_time"]
            for tr in report["trades"]
            if tr.get("exit_reason") in ("adverse_exit", "trailing_stop", "breakeven")
        }
        for fl in report["fills"]:
            self.assertLessEqual(int(fl["quantity"]), 4)  # max reverse 2 -> 2 is 4, opening <= 2
            dt_utc = datetime.fromisoformat(fl["time"].replace("Z", "+00:00"))
            dt_msk = dt_utc + timedelta(hours=3)
            hm = (dt_msk.hour, dt_msk.minute)
            self.assertFalse((14, 0) <= hm <= (14, 4), f"Fill executed during clearing at {hm} MSK")
            if (13, 57) <= hm <= (13, 59):
                self.assertIn(fl["time"], protective_exit_times, f"Non-protective fill executed in clearing buffer at {hm} MSK")
        for tr in report["trades"]:
            dt_utc = datetime.fromisoformat(tr["entry_time"].replace("Z", "+00:00"))
            dt_msk = dt_utc + timedelta(hours=3)
            hm = (dt_msk.hour, dt_msk.minute)
            self.assertFalse((13, 57) <= hm <= (14, 4), f"Trade opened during clearing/buffer at {hm} MSK")

        # Verify trades occurred and PnL uses 780x point multiplier + ГО ROE%
        self.assertTrue(len(report["trades"]) >= 1)
        first_tr = report["trades"][0]
        self.assertLessEqual(first_tr["quantity"], 2)
        expected_rub = (
            (first_tr["exit_price"] - first_tr["entry_price"]) * first_tr["quantity"] * 780.0
            if first_tr["side"] == "LONG"
            else (first_tr["entry_price"] - first_tr["exit_price"]) * first_tr["quantity"] * 780.0
        )
        self.assertAlmostEqual(first_tr["pnl_rub"], round(expected_rub - first_tr["commission"], 2), places=1)
        # ROE % based on ГО (15000 * qty), NOT full notional (~70 * 780 = 54600 * qty)
        expected_roe_pct = first_tr["pnl_rub"] / (15000.0 * first_tr["quantity"]) * 100.0
        self.assertAlmostEqual(first_tr["pnl_pct"], round(expected_roe_pct, 3), places=2)

    def test_run_backtest_futures_tf_closed_and_auto_close_on_expiration(self):
        # Warmup and entry on Thursday 2027-02-25 (2 trading days before Monday 2027-03-01 expiration, outside closeBeforeExpirationDays=1),
        # then test spans into 2027-03-01 (expiration day -> triggers auto_close_on_expiration)
        warmup_start = datetime(2027, 2, 25, 8, 0, 0, tzinfo=timezone.utc)
        warmup_m1 = _make_m1_candles(warmup_start, [100.0] * 40, volume=5000, wick=0.05)
        warmup_tf = aggregate_candles(warmup_m1, 5)

        # Enter LONG on 2027-02-25 on breakout above flat 100.0 -> hold into 2027-03-01 expiration
        day1_start = datetime(2027, 2, 25, 12, 0, 0, tzinfo=timezone.utc)
        day1_closes = [100.0, 100.5, 101.0, 101.5, 102.0, 102.2, 102.5, 102.8, 103.0, 103.2]
        day1_m1 = _make_m1_candles(day1_start, day1_closes, volume=6000, wick=0.05)

        exp_day_start = datetime(2027, 3, 1, 7, 10, 0, tzinfo=timezone.utc)  # 10:10 MSK on expiration date!
        exp_day_closes = [103.3, 103.4, 103.5, 103.6, 103.7, 103.8, 103.9, 104.0, 104.1, 104.2]
        exp_m1 = _make_m1_candles(exp_day_start, exp_day_closes, volume=6000, wick=0.05)

        all_m1 = day1_m1 + exp_m1
        all_tf = aggregate_candles(all_m1, 5)

        # Map each M5 candle to its M1 sub-bars
        sub_map: Dict[str, List[Dict[str, Any]]] = {}
        for idx, mb in enumerate(all_tf):
            sub_map[mb["time"]] = all_m1[idx * 5 : (idx + 1) * 5]

        si_info = TickerInfo(
            ticker="SIH7",
            lot_size=1,
            price_step=1.0,
            price_scale=0,
            can_short=True,
            class_code="SPBFUT",
            settle_code="T0",
            step_price=1.0,
            initial_margin_buy=10000.0,
            initial_margin_sell=10000.0,
            expiration_date="2027-03-01",
            basic_asset="SI",
        )
        dataset = HistoricalDataset(
            ticker="SIH7",
            timeframe="M5",
            interval_minutes=5,
            start_dt_utc=day1_start,
            end_dt_utc=exp_day_start + timedelta(minutes=15),
            ticker_info=si_info,
            warmup_m1_candles=warmup_m1,
            m1_candles=all_m1,
            warmup_tf_candles=warmup_tf,
            tf_candles=all_tf,
            sub_timeframe="M1",
            sub_interval_minutes=1,
            sub_candles_by_main_time=sub_map,
        )

        report = run_backtest(
            {
                "strategy": "futures",
                "ticker": "SIH7",
                "classCode": "SPBFUT",
                "mode": "tf_closed",
                "timeframe": "M5",
                "initialCash": 50000,
                "commissionPercent": 0.0,
                "tradeMode": "long",
                "maxPositionPercent": 40,
                "strategies": ["ma_cross"],
                "fastPeriod": 2,
                "slowPeriod": 4,
                "adverseExitPercent": 5.0,
                "closeBeforeExpirationDays": 1,
                "autoCloseOnExpiration": True,
                "avoidClearingMinutes": 0,
            },
            dataset=dataset,
        )

        self.assertTrue(report["ok"])
        self.assertEqual(report["strategy"], "futures")
        self.assertEqual(report["mode"], "tf_closed")
        self.assertIsNone(report["summary"]["open_position_at_end"])
        exp_trades = [t for t in report["trades"] if t.get("exit_reason") == "expiration"]
        self.assertTrue(len(exp_trades) >= 1, f"Expected auto-close with exit_reason='expiration', got {report['trades']}")

    def test_forts_fallback_step_price_and_expired_contract_lookup(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            provider = BacktestDataProvider(cache_dir=tmpdir)

            class _Resp:
                def __init__(self, status_code: int, data: Any):
                    self.status_code = status_code
                    self._data = data

                def json(self):
                    return self._data

            # 1. Active board empty + description missing -> step_price must remain None (not 1.0),
            #    and precision inference extracts decimals from candle prices.
            with patch.object(provider.session, "get", return_value=_Resp(200, {"securities": {"columns": [], "data": []}})):
                missing_info = provider.get_ticker_info("XXF5", class_code="SPBFUT")
                self.assertTrue(missing_info.is_futures)
                self.assertIsNone(missing_info.step_price)
                self.assertFalse(missing_info.name)
                provider._infer_futures_precision_from_candles(
                    missing_info,
                    [{"open": 70.12, "high": 70.35, "low": 70.05, "close": 70.25}],
                )
                self.assertEqual(missing_info.price_scale, 2)
                self.assertAlmostEqual(missing_info.price_step, 0.01)

            # 2. Active board empty -> falls back to /iss/securities/{SECID}.json description block
            def _mock_get(url: str, *args, **kwargs):
                if "/boards/rfud/" in url:
                    return _Resp(200, {"securities": {"columns": ["SECID"], "data": []}})
                return _Resp(
                    200,
                    {
                        "description": {
                            "columns": ["name", "value"],
                            "data": [
                                ["GROUP", "futures_forts"],
                                ["SHORTNAME", "RTS-3.24"],
                                ["MINSTEP", "10"],
                                ["STEPPRICE", "18.25"],
                                ["DECIMALS", "0"],
                                ["INITIALMARGIN", "32000"],
                                ["LSTDELDATE", "2024-03-21"],
                                ["ASSETCODE", "RTS"],
                            ],
                        }
                    },
                )

            with patch.object(provider.session, "get", side_effect=_mock_get):
                expired_info = provider.get_ticker_info("RIH4", class_code="SPBFUT")
                self.assertEqual(expired_info.class_code, "SPBFUT")
                self.assertEqual(expired_info.name, "RTS-3.24")
                self.assertAlmostEqual(expired_info.price_step, 10.0)
                self.assertAlmostEqual(float(expired_info.step_price or 0.0), 18.25)
                self.assertAlmostEqual(float(expired_info.initial_margin_buy or 0.0), 32000.0)
                self.assertEqual(expired_info.expiration_date, "2024-03-21")
                self.assertEqual(expired_info.basic_asset, "RTS")

            # 3. step_price=None lets fallbackStepPrice drive point_multiplier in run_backtest
            no_spec_br = TickerInfo(
                ticker="BRX5",
                lot_size=1,
                price_step=0.01,
                price_scale=2,
                can_short=True,
                class_code="SPBFUT",
                settle_code="T0",
                step_price=None,
                initial_margin_buy=None,
                initial_margin_sell=None,
            )
            warmup_m1 = _make_m1_candles(datetime(2026, 11, 10, 7, 0, 0, tzinfo=timezone.utc), [70.0] * 30, wick=0.01)
            test_start = datetime(2026, 11, 10, 11, 30, 0, tzinfo=timezone.utc)
            m1 = _make_m1_candles(test_start, [70.0, 70.3, 70.8, 71.4, 71.9, 71.0, 70.2], wick=0.01)
            dataset = HistoricalDataset(
                ticker="BRX5",
                timeframe="M5",
                interval_minutes=5,
                start_dt_utc=test_start,
                end_dt_utc=test_start + timedelta(minutes=len(m1)),
                ticker_info=no_spec_br,
                warmup_m1_candles=warmup_m1,
                m1_candles=m1,
                warmup_tf_candles=aggregate_candles(warmup_m1, 5),
                tf_candles=aggregate_candles(m1, 5),
            )
            report = run_backtest(
                {
                    "strategy": "futures",
                    "ticker": "BRX5",
                    "classCode": "SPBFUT",
                    "mode": "m1_fast",
                    "timeframe": "M5",
                    "initialCash": 100000,
                    "fallbackStepPrice": 7.8,
                    "fallbackInitialMargin": 15000,
                    "strategies": ["ma_cross"],
                    "fastPeriod": 2,
                    "slowPeriod": 5,
                },
                dataset=dataset,
            )
            self.assertTrue(report["ok"])
            self.assertAlmostEqual(report["summary"]["step_price"], 7.8)
            self.assertAlmostEqual(report["summary"]["initial_margin"], 15000.0)
            self.assertAlmostEqual(report["commission_rate"], 0.00025, places=6)

    def test_adapter_futures_reversal_uses_released_margin_for_market_and_limit(self):
        from trading_bot.adapters.backtest_adapter import BROKER_DEFAULT_FUTURES_COMMISSION

        # Initial cash 35k, 15k ГО per contract: after buying 2 contracts (30k ГО), only ~5k cash remains.
        # Single-order reversal of SELL 4 contracts (closes 2 + opens 2 SHORT = 30k ГО) must succeed!
        adapter = BacktestExchangeAdapter(
            ticker_info=self.br_info,
            initial_cash=35000.0,
            mode="m1_fast",
            commission_rate=None,
            broker_profile="bcs",
            spread_steps=0,
            respect_moex_schedule=False,
            allow_short=True,
        )
        self.assertAlmostEqual(adapter.commission_rate, BROKER_DEFAULT_FUTURES_COMMISSION["bcs"], places=6)

        t0 = datetime(2026, 11, 10, 12, 0, 0, tzinfo=timezone.utc)
        adapter.update_market_price(70.0, dt_utc=t0)
        r_buy = adapter.place_market_order("BRH7", OrderSide.BUY, 2)
        self.assertEqual(r_buy.status, OrderStatus.FILLED)
        self.assertEqual(adapter.position_qty, 2.0)
        self.assertAlmostEqual(adapter.blocked_margin, 30000.0, places=2)
        self.assertLess(adapter.cash, 6000.0)

        # Market reversal SELL 4 @ 70.0 -> closes 2 LONG (releases 30k ГО) & opens 2 SHORT (blocks 30k ГО)
        r_rev = adapter.place_market_order("BRH7", OrderSide.SELL, 4)
        self.assertEqual(r_rev.status, OrderStatus.FILLED)
        self.assertEqual(r_rev.executed_qty, 4.0)
        self.assertEqual(adapter.position_qty, -2.0)
        self.assertAlmostEqual(adapter.blocked_margin, 30000.0, places=2)

        # Limit reversal BUY 4 @ 69.5 while free cash < 6k -> must be accepted & filled on match
        r_lim = adapter.place_limit_order("BRH7", OrderSide.BUY, 4, 69.5)
        self.assertEqual(r_lim.status, OrderStatus.NEW)
        lim_ord = adapter._orders_by_id[r_lim.order_id]
        self.assertLess(lim_ord.reserved_cash, 5000.0)

        matched = adapter.match_price_point(69.5, dt_utc=t0 + timedelta(minutes=2))
        self.assertEqual(len(matched), 1)
        self.assertEqual(adapter.position_qty, 2.0)
        self.assertAlmostEqual(adapter.blocked_margin, 30000.0, places=2)

    def test_tf_closed_h1_1400_msk_avoids_false_clearing_and_monotonic_clock(self):
        # H1 bars opening at 11:00, 12:00, 13:00, 14:00, 15:00 MSK (08:00..12:00 UTC)
        # Bar opening at 14:00 MSK (11:00Z) closes at 15:00 MSK (12:00Z) — must NOT hit 14:00-14:05 MSK clearing!
        si_info = TickerInfo(
            ticker="SIH7",
            lot_size=1,
            price_step=1.0,
            price_scale=0,
            can_short=True,
            class_code="SPBFUT",
            settle_code="T0",
            step_price=1.0,
            initial_margin_buy=10000.0,
            initial_margin_sell=10000.0,
            expiration_date="2027-03-18",
            basic_asset="SI",
        )
        warmup_start = datetime(2026, 11, 9, 7, 0, 0, tzinfo=timezone.utc)
        warmup_h1 = [
            {
                "time": (warmup_start + timedelta(hours=i)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "open": 100.0,
                "high": 100.5,
                "low": 99.5,
                "close": 100.0,
                "volume": 5000,
            }
            for i in range(15)
        ]
        # 14:00 MSK = 11:00 UTC bar jumps up to cross MA!
        test_h1 = [
            {"time": "2026-11-10T09:00:00Z", "open": 100.0, "high": 100.5, "low": 99.5, "close": 100.0, "volume": 5000},
            {"time": "2026-11-10T10:00:00Z", "open": 100.0, "high": 100.5, "low": 99.5, "close": 100.0, "volume": 5000},
            {"time": "2026-11-10T11:00:00Z", "open": 100.0, "high": 103.5, "low": 100.0, "close": 103.0, "volume": 8000},
            {"time": "2026-11-10T12:00:00Z", "open": 103.0, "high": 104.0, "low": 102.5, "close": 103.5, "volume": 7000},
        ]
        sub_map = {
            "2026-11-10T11:00:00Z": [
                {"time": "2026-11-10T11:10:00Z", "open": 100.5, "high": 101.0, "low": 100.4, "close": 100.8, "volume": 1000},
                {"time": "2026-11-10T11:50:00Z", "open": 102.5, "high": 103.5, "low": 102.4, "close": 103.0, "volume": 2000},
            ],
        }
        dataset = HistoricalDataset(
            ticker="SIH7",
            timeframe="H1",
            interval_minutes=60,
            start_dt_utc=datetime(2026, 11, 10, 9, 0, 0, tzinfo=timezone.utc),
            end_dt_utc=datetime(2026, 11, 10, 13, 0, 0, tzinfo=timezone.utc),
            ticker_info=si_info,
            warmup_m1_candles=[],
            m1_candles=[],
            warmup_tf_candles=warmup_h1,
            tf_candles=test_h1,
            sub_timeframe="M10",
            sub_interval_minutes=10,
            sub_candles_by_main_time=sub_map,
        )
        report = run_backtest(
            {
                "strategy": "futures",
                "ticker": "SIH7",
                "classCode": "SPBFUT",
                "mode": "tf_closed",
                "timeframe": "H1",
                "initialCash": 50000,
                "tradeMode": "long",
                "respectMoexSchedule": True,
                "avoidClearingMinutes": 2,
                "strategies": ["ma_cross"],
                "fastPeriod": 2,
                "slowPeriod": 4,
            },
            dataset=dataset,
        )
        self.assertTrue(report["ok"])
        self.assertAlmostEqual(report["commission_rate"], 0.00025, places=6)
        self.assertTrue(len(report["fills"]) >= 1, "Expected fill at 15:00 MSK close of 14:00 MSK H1 bar")
        self.assertEqual(report["fills"][0]["time"], "2026-11-10T12:00:00Z")
        ts_list = [pt["ts_ms"] for pt in report["equity_curve"]]
        self.assertEqual(ts_list, sorted(ts_list), "Simulated clock in tf_closed must be monotonic")

    def test_futures_order_avg_price_and_tf_closed_adverse_exit_long_short(self):
        # Contract with point_multiplier = 10 (price_step=0.5, step_price=5.0), like IMOEXF
        imoexf_info = TickerInfo(
            ticker="IMOEXF",
            lot_size=1,
            price_step=0.5,
            price_scale=1,
            can_short=True,
            class_code="SPBFUT",
            settle_code="T0",
            step_price=5.0,
            initial_margin_buy=6000.0,
            initial_margin_sell=6000.0,
        )
        adapter = BacktestExchangeAdapter(
            ticker_info=imoexf_info,
            initial_cash=100000.0,
            mode="tf_closed",
            commission_rate=0.0,
            spread_steps=0,
            respect_moex_schedule=False,
            allow_short=True,
        )
        adapter.update_market_price(2772.0, dt_utc=datetime(2026, 11, 10, 10, 0, 0, tzinfo=timezone.utc))
        ord_res = adapter.place_market_order("IMOEXF", OrderSide.BUY, 2)
        self.assertEqual(ord_res.status, OrderStatus.FILLED)
        # avg_price must be in quote points (2772.0), NOT RUB notional (27720.0)
        self.assertAlmostEqual(ord_res.avg_price, 2772.0, places=4)
        st_res = adapter.get_order_status(ord_res.order_id)
        self.assertAlmostEqual(st_res.avg_price, 2772.0, places=4)

        # Warmup: flat around 2770 -> cross up on day 1 -> drop -1.5% in sub_bars on day 2
        warmup_d = [
            {
                "time": f"2026-10-{10 + i:02d}T05:00:00Z",
                "open": 2770.0,
                "high": 2775.0,
                "low": 2765.0,
                "close": 2770.0 - i * 0.5,
                "volume": 10000,
            }
            for i in range(10)
        ]
        day1_time = "2026-11-02T05:00:00Z"
        day2_time = "2026-11-03T05:00:00Z"
        test_d = [
            {"time": day1_time, "open": 2765.0, "high": 2785.0, "low": 2764.0, "close": 2780.0, "volume": 12000},
            {"time": day2_time, "open": 2780.0, "high": 2815.0, "low": 2730.0, "close": 2735.0, "volume": 15000},
        ]
        sub_map = {
            day1_time: [
                {"time": "2026-11-02T07:00:00Z", "open": 2768.0, "high": 2772.0, "low": 2767.0, "close": 2770.0, "volume": 2000},
                {"time": "2026-11-02T19:00:00Z", "open": 2775.0, "high": 2782.0, "low": 2774.0, "close": 2780.0, "volume": 2000},
            ],
            day2_time: [
                {"time": "2026-11-03T07:00:00Z", "open": 2780.0, "high": 2815.0, "low": 2760.0, "close": 2765.0, "volume": 2000},
                {"time": "2026-11-03T10:00:00Z", "open": 2765.0, "high": 2766.0, "low": 2735.0, "close": 2740.0, "volume": 2000},
                {"time": "2026-11-03T19:00:00Z", "open": 2740.0, "high": 2742.0, "low": 2730.0, "close": 2735.0, "volume": 2000},
            ],
        }
        dataset = HistoricalDataset(
            ticker="IMOEXF",
            timeframe="D",
            interval_minutes=1440,
            start_dt_utc=datetime(2026, 11, 2, 0, 0, 0, tzinfo=timezone.utc),
            end_dt_utc=datetime(2026, 11, 3, 23, 59, 0, tzinfo=timezone.utc),
            ticker_info=imoexf_info,
            warmup_m1_candles=[],
            m1_candles=[],
            warmup_tf_candles=warmup_d,
            tf_candles=test_d,
            sub_timeframe="H1",
            sub_interval_minutes=60,
            sub_candles_by_main_time=sub_map,
        )

        for use_tr, expected_reason in [(False, "adverse_exit"), (True, "trailing_stop")]:
            rep = run_backtest(
                {
                    "strategy": "futures",
                    "ticker": "IMOEXF",
                    "classCode": "SPBFUT",
                    "mode": "tf_closed",
                    "timeframe": "D",
                    "initialCash": 100000,
                    "tradeMode": "long",
                    "strategies": ["ma_cross"],
                    "fastPeriod": 2,
                    "slowPeriod": 5,
                    "adverseExitPercent": 5.0,
                    "useTrailingStop": use_tr,
                },
                dataset=dataset,
            )
            self.assertTrue(rep["ok"])
            self.assertTrue(len(rep["trades"]) >= 1, f"Expected closed LONG trade for useTrailingStop={use_tr}")
            self.assertEqual(rep["trades"][0]["side"], "LONG")
            self.assertEqual(rep["trades"][0]["exit_reason"], expected_reason)
            self.assertAlmostEqual(rep["trades"][0]["entry_price"], 2780.0, places=2)
            self.assertAlmostEqual(rep["trades"][0]["exit_price"], 2740.0, places=2)

        # Symmetric SHORT case: cross down on day 1 -> bounce +40 pt (+400 RUB = 6.67% GO) in sub_bars on day 2
        # Include an intrabar lower wick (2725.0) on day 2 to ensure tf_closed does not update trailing peak from wicks.
        warmup_short_d = [
            {
                "time": f"2026-10-{10 + i:02d}T05:00:00Z",
                "open": 2770.0,
                "high": 2775.0,
                "low": 2765.0,
                "close": 2770.0 + i * 0.5,
                "volume": 10000,
            }
            for i in range(10)
        ]
        test_short_d = [
            {"time": day1_time, "open": 2775.0, "high": 2776.0, "low": 2755.0, "close": 2760.0, "volume": 12000},
            {"time": day2_time, "open": 2760.0, "high": 2810.0, "low": 2725.0, "close": 2805.0, "volume": 15000},
        ]
        sub_short_map = {
            day1_time: [
                {"time": "2026-11-02T07:00:00Z", "open": 2772.0, "high": 2773.0, "low": 2768.0, "close": 2770.0, "volume": 2000},
                {"time": "2026-11-02T19:00:00Z", "open": 2765.0, "high": 2766.0, "low": 2758.0, "close": 2760.0, "volume": 2000},
            ],
            day2_time: [
                {"time": "2026-11-03T07:00:00Z", "open": 2760.0, "high": 2780.0, "low": 2725.0, "close": 2775.0, "volume": 2000},
                {"time": "2026-11-03T10:00:00Z", "open": 2775.0, "high": 2805.0, "low": 2774.0, "close": 2800.0, "volume": 2000},
                {"time": "2026-11-03T19:00:00Z", "open": 2800.0, "high": 2810.0, "low": 2798.0, "close": 2805.0, "volume": 2000},
            ],
        }
        dataset_short = HistoricalDataset(
            ticker="IMOEXF",
            timeframe="D",
            interval_minutes=1440,
            start_dt_utc=datetime(2026, 11, 2, 0, 0, 0, tzinfo=timezone.utc),
            end_dt_utc=datetime(2026, 11, 3, 23, 59, 0, tzinfo=timezone.utc),
            ticker_info=imoexf_info,
            warmup_m1_candles=[],
            m1_candles=[],
            warmup_tf_candles=warmup_short_d,
            tf_candles=test_short_d,
            sub_timeframe="H1",
            sub_interval_minutes=60,
            sub_candles_by_main_time=sub_short_map,
        )

        for use_tr, expected_reason in [(False, "adverse_exit"), (True, "trailing_stop")]:
            rep = run_backtest(
                {
                    "strategy": "futures",
                    "ticker": "IMOEXF",
                    "classCode": "SPBFUT",
                    "mode": "tf_closed",
                    "timeframe": "D",
                    "initialCash": 100000,
                    "tradeMode": "short",
                    "strategies": ["ma_cross"],
                    "fastPeriod": 2,
                    "slowPeriod": 5,
                    "adverseExitPercent": 5.0,
                    "useTrailingStop": use_tr,
                },
                dataset=dataset_short,
            )
            self.assertTrue(rep["ok"])
            self.assertTrue(len(rep["trades"]) >= 1, f"Expected closed SHORT trade for useTrailingStop={use_tr}")
            self.assertEqual(rep["trades"][0]["side"], "SHORT")
            self.assertEqual(rep["trades"][0]["exit_reason"], expected_reason)
            self.assertAlmostEqual(rep["trades"][0]["entry_price"], 2760.0, places=2)
            self.assertAlmostEqual(rep["trades"][0]["exit_price"], 2800.0, places=2)

    def test_futures_roe_adverse_exit_trailing_breakeven_m1_fast_and_tf_closed(self):
        from trading_bot.futures_bot import FuturesBot
        from trading_bot.ma_bot import MABot

        imoexf_info = TickerInfo(
            ticker="IMOEXF",
            lot_size=1,
            price_step=0.5,
            price_scale=1,
            can_short=True,
            class_code="SPBFUT",
            settle_code="T0",
            step_price=5.0,
            initial_margin_buy=6000.0,
            initial_margin_sell=6000.0,
        )

        with tempfile.TemporaryDirectory() as tmpdir:
            adapter_fut = BacktestExchangeAdapter(
                ticker_info=imoexf_info,
                initial_cash=100000.0,
                mode="m1_fast",
                commission_rate=0.0,
                spread_steps=0,
                respect_moex_schedule=False,
                allow_short=True,
            )
            bot_fut = FuturesBot(
                refresh_token="dummy",
                ticker="IMOEXF",
                class_code="SPBFUT",
                adapter=adapter_fut,
                workdir=tmpdir,
                backtest_mode=True,
                adverse_exit_percent=5.0,
                use_breakeven=True,
                breakeven_percent=150.0,
                fallback_step_price=5.0,
                fallback_initial_margin=6000.0,
            )
            bot_fut.position_open = True
            bot_fut.current_quantity = 2
            bot_fut.average_price = 2800.0
            bot_fut.current_invested = 12000.0

            # +30 pt on IMOEXF = +300 RUB per contract = +5.0% of 6000 IM (NOT 30/2800 = 1.07% price)
            self.assertAlmostEqual(bot_fut._compute_protection_gain_pct("long", 2830.0, 2800.0), 5.0, places=4)
            self.assertAlmostEqual(bot_fut._compute_protection_loss_pct("long", 2770.0, 2800.0), 5.0, places=4)
            self.assertAlmostEqual(bot_fut._roe_pct_to_price_delta(5.0, side="buy", ref_price=2800.0), 30.0, places=4)
            self.assertEqual(bot_fut._get_max_breakeven_percent(), 1000.0)
            self.assertEqual(bot_fut.breakeven_percent, 150.0)

            spot_info = TickerInfo(ticker="SBER", lot_size=10, price_step=0.01, price_scale=2, can_short=True, class_code="TQBR")
            adapter_spot = BacktestExchangeAdapter(
                ticker_info=spot_info,
                initial_cash=100000.0,
                mode="m1_fast",
                commission_rate=0.0,
                spread_steps=0,
                respect_moex_schedule=False,
                allow_short=True,
            )
            bot_spot = MABot(
                refresh_token="dummy",
                ticker="SBER",
                class_code="TQBR",
                adapter=adapter_spot,
                workdir=tmpdir,
                backtest_mode=True,
                use_breakeven=True,
                breakeven_percent=150.0,
            )
            self.assertEqual(bot_spot._get_max_breakeven_percent(), 100.0)
            self.assertEqual(bot_spot.breakeven_percent, 100.0)
            self.assertAlmostEqual(bot_spot._compute_protection_gain_pct("long", 115.0, 100.0), 15.0, places=4)

        # End-to-end m1_fast Breakeven at +15% GO (+90 pt = +900 RUB/contract = ~3.2% price move)
        # Price move is +3.2%, which would NOT trigger a 15% price-based breakeven, proving ГО% math.
        start_dt = datetime(2026, 11, 10, 7, 0, 0, tzinfo=timezone.utc)
        warmup_closes = [2770.0] * 25
        # Cross up around minute 26 at 2780.0 -> rally +60 pt (+10% GO) -> +95 pt (+15.83% GO >= 15% GO)
        m1_closes = (
            [2769.0] * 10
            + [2772.0, 2775.0, 2778.0, 2780.0, 2780.0]
            + [2810.0, 2840.0, 2860.0, 2875.0, 2875.0]
        )
        warmup_m1 = _make_m1_candles(start_dt - timedelta(minutes=len(warmup_closes)), warmup_closes, wick=0.0)
        m1_bars = _make_m1_candles(start_dt, m1_closes, wick=0.0)
        tf_bars = aggregate_candles(m1_bars, 5)
        warmup_tf = aggregate_candles(warmup_m1, 5)

        dataset_be = HistoricalDataset(
            ticker="IMOEXF",
            timeframe="M5",
            interval_minutes=5,
            start_dt_utc=start_dt,
            end_dt_utc=start_dt + timedelta(minutes=len(m1_bars)),
            ticker_info=imoexf_info,
            warmup_m1_candles=warmup_m1,
            m1_candles=m1_bars,
            warmup_tf_candles=warmup_tf,
            tf_candles=tf_bars,
        )
        rep_be = run_backtest(
            {
                "strategy": "futures",
                "ticker": "IMOEXF",
                "classCode": "SPBFUT",
                "mode": "m1_fast",
                "timeframe": "M5",
                "initialCash": 100000,
                "tradeMode": "long",
                "respectMoexSchedule": False,
                "strategies": ["ma_cross"],
                "fastPeriod": 2,
                "slowPeriod": 4,
                "adverseExitPercent": 8.0,
                "useBreakeven": True,
                "breakevenPercent": 15.0,
            },
            dataset=dataset_be,
        )
        self.assertTrue(rep_be["ok"])
        be_trades = [t for t in rep_be["trades"] if t.get("exit_reason") == "breakeven"]
        self.assertTrue(len(be_trades) >= 1, f"Expected breakeven exit at +15% GO, got trades={rep_be['trades']}")
        self.assertGreater(be_trades[0]["pnl_rub"], 0.0)

        # End-to-end m1_fast Trailing Stop in % GO:
        # Rise +10% GO (+60 pt from ~2780 to 2840), then pull back -6% GO (-36 pt from 2840 to 2804) -> triggers trailing_stop (5% GO)
        m1_trail_closes = (
            [2769.0] * 10
            + [2772.0, 2775.0, 2778.0, 2780.0, 2780.0]
            + [2810.0, 2840.0, 2830.0, 2804.0, 2800.0]
        )
        m1_trail_bars = _make_m1_candles(start_dt, m1_trail_closes, wick=0.0)
        dataset_tr = HistoricalDataset(
            ticker="IMOEXF",
            timeframe="M5",
            interval_minutes=5,
            start_dt_utc=start_dt,
            end_dt_utc=start_dt + timedelta(minutes=len(m1_trail_bars)),
            ticker_info=imoexf_info,
            warmup_m1_candles=warmup_m1,
            m1_candles=m1_trail_bars,
            warmup_tf_candles=warmup_tf,
            tf_candles=aggregate_candles(m1_trail_bars, 5),
        )
        rep_tr = run_backtest(
            {
                "strategy": "futures",
                "ticker": "IMOEXF",
                "classCode": "SPBFUT",
                "mode": "m1_fast",
                "timeframe": "M5",
                "initialCash": 100000,
                "tradeMode": "long",
                "respectMoexSchedule": False,
                "strategies": ["ma_cross"],
                "fastPeriod": 2,
                "slowPeriod": 4,
                "adverseExitPercent": 5.0,
                "useTrailingStop": True,
            },
            dataset=dataset_tr,
        )
        self.assertTrue(rep_tr["ok"])
        tr_trades = [t for t in rep_tr["trades"] if t.get("exit_reason") == "trailing_stop"]
        self.assertTrue(len(tr_trades) >= 1, f"Expected trailing_stop exit in % GO, got trades={rep_tr['trades']}")
        self.assertGreater(tr_trades[0]["pnl_rub"], 0.0)

    def test_futures_unbounded_emergency_stop_on_large_gap_and_spike(self):
        from trading_bot.futures_bot import FuturesBot

        imoexf_info = TickerInfo(
            ticker="IMOEXF",
            lot_size=1,
            price_step=0.5,
            price_scale=1,
            can_short=True,
            class_code="SPBFUT",
            settle_code="T0",
            step_price=5.0,
            initial_margin_buy=6000.0,
            initial_margin_sell=6000.0,
        )

        with tempfile.TemporaryDirectory() as tmpdir:
            # 1) evaluate_closed_sub_bar_protection must still fire when loss_pct > 50% ГО (no upper cap)
            adapter_sub = BacktestExchangeAdapter(
                ticker_info=imoexf_info,
                initial_cash=100000.0,
                mode="tf_closed",
                commission_rate=0.0,
                spread_steps=0,
                respect_moex_schedule=False,
                allow_short=True,
            )
            adapter_sub.update_market_price(2780.0, dt_utc=datetime(2026, 11, 10, 10, 0, 0, tzinfo=timezone.utc))
            adapter_sub.place_market_order("IMOEXF", OrderSide.BUY, 1)

            bot_sub = FuturesBot(
                refresh_token="dummy",
                ticker="IMOEXF",
                class_code="SPBFUT",
                adapter=adapter_sub,
                workdir=tmpdir,
                backtest_mode=True,
                closed_candles_only=True,
                adverse_exit_percent=10.0,
                fallback_step_price=5.0,
                fallback_initial_margin=6000.0,
            )
            bot_sub.position_open = True
            bot_sub.current_quantity = 1
            bot_sub.average_price = 2780.0
            bot_sub.current_invested = 6000.0
            bot_sub._own_position_confirmed = True

            # Drop -480 pt = -4800 RUB = -80% ГО (> 50% ГО and > 17% price move)
            adapter_sub.update_market_price(2300.0, dt_utc=datetime(2026, 11, 10, 10, 5, 0, tzinfo=timezone.utc))
            closed_sub = bot_sub.evaluate_closed_sub_bar_protection(2300.0, main_bar_key="2026-11-10T10:05:00Z")
            self.assertTrue(closed_sub, "Emergency stop in evaluate_closed_sub_bar_protection must NOT be capped at 50%")
            self.assertFalse(bot_sub.position_open)

            # 2) run_tick must still fire when loss_pct > 25% ГО AND gap > 15% of price (no upper cap / gap block)
            adapter_tick = BacktestExchangeAdapter(
                ticker_info=imoexf_info,
                initial_cash=100000.0,
                mode="m1_fast",
                commission_rate=0.0,
                spread_steps=0,
                respect_moex_schedule=False,
                allow_short=True,
            )
            adapter_tick.update_market_price(2780.0, dt_utc=datetime(2026, 11, 10, 10, 0, 0, tzinfo=timezone.utc))
            adapter_tick.place_market_order("IMOEXF", OrderSide.BUY, 1)

            bot_tick = FuturesBot(
                refresh_token="dummy",
                ticker="IMOEXF",
                class_code="SPBFUT",
                adapter=adapter_tick,
                workdir=tmpdir,
                backtest_mode=True,
                closed_candles_only=False,
                adverse_exit_percent=10.0,
                fallback_step_price=5.0,
                fallback_initial_margin=6000.0,
            )
            bot_tick.position_open = True
            bot_tick.current_quantity = 1
            bot_tick.average_price = 2780.0
            bot_tick.current_invested = 6000.0
            bot_tick._own_position_confirmed = True
            bot_tick.candles = [
                {"time": f"2026-11-10T09:{40 + i:02d}:00Z", "open": 2780.0, "high": 2781.0, "low": 2779.0, "close": 2780.0, "volume": 100}
                for i in range(20)
            ]

            # Gap down -20.8% in price (2780 -> 2200) = -5800 RUB = -96.67% ГО (> 25% cap & > 15% price gap)
            adapter_tick.update_market_price(2200.0, dt_utc=datetime(2026, 11, 10, 10, 1, 0, tzinfo=timezone.utc))
            bot_tick.run_tick()
            self.assertFalse(bot_tick.position_open, "Emergency stop in run_tick must NOT be skipped on >25% loss or >15% price gap")

    def test_futures_tf_closed_sub_bar_descent_triggers_on_small_price_move_within_roe(self):
        imoexf_info = TickerInfo(
            ticker="IMOEXF",
            lot_size=1,
            price_step=0.5,
            price_scale=1,
            can_short=True,
            class_code="SPBFUT",
            settle_code="T0",
            step_price=5.0,
            initial_margin_buy=6000.0,
            initial_margin_sell=6000.0,
        )
        warmup_d = [
            {
                "time": f"2026-10-{10 + i:02d}T05:00:00Z",
                "open": 2770.0,
                "high": 2775.0,
                "low": 2765.0,
                "close": 2770.0 - i * 0.5,
                "volume": 10000,
            }
            for i in range(10)
        ]
        day1_time = "2026-11-02T05:00:00Z"
        day2_time = "2026-11-03T05:00:00Z"

        # Case 1: adverseExitPercent = 2.0% ГО (= 120 RUB = 12 pt on IMOEXF).
        # Day 2 main candle low=2762.0 (-18 pt = -0.65% of price, < 2.0% price!) and close=2780.0 (unchanged).
        # Spot price% logic would skip sub-bars; ГО% logic MUST descend and exit on sub-bar close=2765.0 (-2.5% ГО).
        dataset_adv = HistoricalDataset(
            ticker="IMOEXF",
            timeframe="D",
            interval_minutes=1440,
            start_dt_utc=datetime(2026, 11, 2, 0, 0, 0, tzinfo=timezone.utc),
            end_dt_utc=datetime(2026, 11, 3, 23, 59, 0, tzinfo=timezone.utc),
            ticker_info=imoexf_info,
            warmup_m1_candles=[],
            m1_candles=[],
            warmup_tf_candles=warmup_d,
            tf_candles=[
                {"time": day1_time, "open": 2765.0, "high": 2785.0, "low": 2764.0, "close": 2780.0, "volume": 12000},
                {"time": day2_time, "open": 2780.0, "high": 2782.0, "low": 2762.0, "close": 2780.0, "volume": 15000},
            ],
            sub_timeframe="H1",
            sub_interval_minutes=60,
            sub_candles_by_main_time={
                day1_time: [
                    {"time": "2026-11-02T07:00:00Z", "open": 2768.0, "high": 2772.0, "low": 2767.0, "close": 2770.0, "volume": 2000},
                    {"time": "2026-11-02T19:00:00Z", "open": 2775.0, "high": 2782.0, "low": 2774.0, "close": 2780.0, "volume": 2000},
                ],
                day2_time: [
                    {"time": "2026-11-03T07:00:00Z", "open": 2780.0, "high": 2781.0, "low": 2762.0, "close": 2765.0, "volume": 2000},
                    {"time": "2026-11-03T19:00:00Z", "open": 2765.0, "high": 2782.0, "low": 2765.0, "close": 2780.0, "volume": 2000},
                ],
            },
        )
        rep_adv = run_backtest(
            {
                "strategy": "futures",
                "ticker": "IMOEXF",
                "classCode": "SPBFUT",
                "mode": "tf_closed",
                "timeframe": "D",
                "initialCash": 100000,
                "tradeMode": "long",
                "strategies": ["ma_cross"],
                "fastPeriod": 2,
                "slowPeriod": 5,
                "adverseExitPercent": 2.0,
            },
            dataset=dataset_adv,
        )
        self.assertTrue(rep_adv["ok"])
        self.assertEqual(len(rep_adv["trades"]), 1)
        self.assertEqual(rep_adv["trades"][0]["exit_reason"], "adverse_exit")
        self.assertAlmostEqual(rep_adv["trades"][0]["exit_price"], 2765.0, places=2)

        # Case 2: breakevenPercent = 2.0% ГО (= +12 pt). Day 2 main candle high=2798.0 (+0.65% price < 2.0% price).
        # ГО% logic MUST descend into sub-bars and exit on sub-bar close=2795.0 (+2.5% ГО).
        dataset_be = HistoricalDataset(
            ticker="IMOEXF",
            timeframe="D",
            interval_minutes=1440,
            start_dt_utc=datetime(2026, 11, 2, 0, 0, 0, tzinfo=timezone.utc),
            end_dt_utc=datetime(2026, 11, 3, 23, 59, 0, tzinfo=timezone.utc),
            ticker_info=imoexf_info,
            warmup_m1_candles=[],
            m1_candles=[],
            warmup_tf_candles=warmup_d,
            tf_candles=[
                {"time": day1_time, "open": 2765.0, "high": 2785.0, "low": 2764.0, "close": 2780.0, "volume": 12000},
                {"time": day2_time, "open": 2780.0, "high": 2798.0, "low": 2779.0, "close": 2780.0, "volume": 15000},
            ],
            sub_timeframe="H1",
            sub_interval_minutes=60,
            sub_candles_by_main_time={
                day1_time: [
                    {"time": "2026-11-02T07:00:00Z", "open": 2768.0, "high": 2772.0, "low": 2767.0, "close": 2770.0, "volume": 2000},
                    {"time": "2026-11-02T19:00:00Z", "open": 2775.0, "high": 2782.0, "low": 2774.0, "close": 2780.0, "volume": 2000},
                ],
                day2_time: [
                    {"time": "2026-11-03T07:00:00Z", "open": 2780.0, "high": 2798.0, "low": 2779.0, "close": 2795.0, "volume": 2000},
                    {"time": "2026-11-03T19:00:00Z", "open": 2795.0, "high": 2796.0, "low": 2779.0, "close": 2780.0, "volume": 2000},
                ],
            },
        )
        rep_be = run_backtest(
            {
                "strategy": "futures",
                "ticker": "IMOEXF",
                "classCode": "SPBFUT",
                "mode": "tf_closed",
                "timeframe": "D",
                "initialCash": 100000,
                "tradeMode": "long",
                "strategies": ["ma_cross"],
                "fastPeriod": 2,
                "slowPeriod": 5,
                "adverseExitPercent": 5.0,
                "useBreakeven": True,
                "breakevenPercent": 2.0,
            },
            dataset=dataset_be,
        )
        self.assertTrue(rep_be["ok"])
        self.assertEqual(len(rep_be["trades"]), 1)
        self.assertEqual(rep_be["trades"][0]["exit_reason"], "breakeven")
        self.assertAlmostEqual(rep_be["trades"][0]["exit_price"], 2795.0, places=2)

    def test_futures_per_contract_commission_exchange_fee_and_report_warnings(self):
        # 1. Фиксированная комиссия ₽/контракт + биржевой сбор в BacktestExchangeAdapter
        si_info = TickerInfo(
            ticker="SIM7",
            lot_size=1,
            price_step=1.0,
            price_scale=0,
            can_short=True,
            class_code="SPBFUT",
            settle_code="T0",
            step_price=1.0,
            initial_margin_buy=15000.0,
            initial_margin_sell=15000.0,
            expiration_date="2027-06-17",
            basic_asset="SI",
        )
        adapter = BacktestExchangeAdapter(
            ticker_info=si_info,
            initial_cash=100000.0,
            mode="m1_fast",
            commission_mode="per_contract",
            commission_per_contract=3.0,
            exchange_fee_per_contract=1.5,
            broker_profile="bcs",
            spread_steps=0,
            respect_moex_schedule=False,
        )
        t0 = datetime(2026, 11, 10, 12, 0, 0, tzinfo=timezone.utc)
        adapter.update_market_price(90000.0, dt_utc=t0)
        res = adapter.place_market_order("SIM7", OrderSide.BUY, 2)
        self.assertEqual(res.status, OrderStatus.FILLED)
        # 2 контракта * (3.0 + 1.5) = 9.0 ₽
        self.assertAlmostEqual(res.commission, 9.0, places=4)
        self.assertAlmostEqual(adapter.total_commission_paid, 9.0, places=4)
        self.assertAlmostEqual(adapter.blocked_margin, 30000.0, places=2)
        self.assertAlmostEqual(adapter.cash, 100000.0 - 30000.0 - 9.0, places=2)

        # 2. Предупреждения бэктеста: пп. 4.2 (постоянные ГО/STEPPRICE), 4.3 (>90 дн., выход за экспирацию, 1 контракт), 4.4 (M1)
        m1_bars = [
            {"time": "2026-11-10T07:00:00Z", "open": 90000.0, "high": 90100.0, "low": 89950.0, "close": 90050.0, "volume": 1000},
            {"time": "2026-11-10T07:01:00Z", "open": 90050.0, "high": 90200.0, "low": 90000.0, "close": 90150.0, "volume": 1200},
        ]
        # Контракт экспирировался 2026-11-05 (< end_dt 2026-11-10 -> outside_expiration_range),
        # а для early_low_liquidity протестируем отдельным кейсом.
        info_expired = TickerInfo(
            ticker="SIZ6",
            lot_size=1,
            price_step=1.0,
            price_scale=0,
            can_short=True,
            class_code="SPBFUT",
            settle_code="T0",
            step_price=1.0,
            initial_margin_buy=15000.0,
            initial_margin_sell=15000.0,
            expiration_date="2026-11-05",
            basic_asset="SI",
        )
        ds_exp = HistoricalDataset(
            ticker="SIZ6",
            timeframe="M5",
            interval_minutes=5,
            start_dt_utc=datetime(2026, 11, 10, 7, 0, 0, tzinfo=timezone.utc),
            end_dt_utc=datetime(2026, 11, 10, 8, 0, 0, tzinfo=timezone.utc),
            ticker_info=info_expired,
            warmup_m1_candles=[],
            m1_candles=m1_bars,
            warmup_tf_candles=[{"time": "2026-11-09T10:00:00Z", "open": 90000.0, "high": 90050.0, "low": 89950.0, "close": 90000.0, "volume": 500}] * 10,
            tf_candles=[],
        )
        rep = run_backtest(
            {
                "strategy": "futures",
                "ticker": "SIZ6",
                "mode": "m1_fast",
                "timeframe": "M5",
                "broker": "tbank",
                "commissionMode": "per_contract",
                "commissionPerContract": 2.5,
                "exchangeFeePerContract": 1.5,
                "commissionTariff": "custom_test",
                "strategies": ["ma_cross"],
                "fastPeriod": 2,
                "slowPeriod": 5,
            },
            dataset=ds_exp,
        )
        self.assertTrue(rep["ok"])
        self.assertEqual(rep["commission_info"]["mode"], "per_contract")
        self.assertAlmostEqual(rep["commission_info"]["per_contract_rub"], 2.5, places=4)
        self.assertAlmostEqual(rep["commission_info"]["exchange_fee_rub"], 1.5, places=4)
        codes = {w["code"] for w in rep.get("warnings", [])}
        self.assertIn("constant_futures_spec", codes)
        self.assertIn("single_contract_no_roll", codes)
        self.assertIn("outside_expiration_range", codes)
        self.assertIn("intrabar_m1_assumptions", codes)

        # Проверка раннего периода (>90 дней до экспирации)
        ds_early = HistoricalDataset(
            ticker="SIM7",
            timeframe="M5",
            interval_minutes=5,
            start_dt_utc=datetime(2026, 11, 10, 7, 0, 0, tzinfo=timezone.utc),
            end_dt_utc=datetime(2026, 11, 10, 8, 0, 0, tzinfo=timezone.utc),
            ticker_info=si_info,
            warmup_m1_candles=[],
            m1_candles=m1_bars,
            warmup_tf_candles=[{"time": "2026-11-09T10:00:00Z", "open": 90000.0, "high": 90050.0, "low": 89950.0, "close": 90000.0, "volume": 500}] * 10,
            tf_candles=[],
        )
        rep_early = run_backtest(
            {
                "strategy": "futures",
                "ticker": "SIM7",
                "mode": "m1_fast",
                "timeframe": "M5",
                "broker": "tbank",
                "strategies": ["ma_cross"],
                "fastPeriod": 2,
                "slowPeriod": 5,
            },
            dataset=ds_early,
        )
        self.assertAlmostEqual(rep_early["commission_rate"], 0.0004, places=6)
        early_codes = {w["code"] for w in rep_early.get("warnings", [])}
        self.assertIn("early_low_liquidity", early_codes)

    def test_run_backtest_stage1_allow_min_one_contract_and_threshold_auto_close(self):
        # Сквозная проверка пп. 3.1 и 3.2 внутри run_backtest:
        # Депозит 100k, ГО 30k, maxPositionPercent=15% (15k < 30k):
        # 1) Без allowMinOneContract входы пропускаются (0 исполнений)
        # 2) С allowMinOneContract=True позиция открывается 1 контрактом и автоматически закрывается
        #    за 2 дня до экспирации (2027-03-03 -> закрытие на баре 2027-03-01 при closeBeforeExpirationDays=2)
        si_info = TickerInfo(
            ticker="SIH7",
            lot_size=1,
            price_step=1.0,
            price_scale=0,
            can_short=True,
            class_code="SPBFUT",
            settle_code="T0",
            step_price=1.0,
            initial_margin_buy=30000.0,
            initial_margin_sell=30000.0,
            expiration_date="2027-03-03",
            basic_asset="SI",
        )
        warmup_start = datetime(2027, 2, 25, 7, 0, 0, tzinfo=timezone.utc)
        warmup_tf = [
            {
                "time": (warmup_start + timedelta(minutes=15 * i)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "open": 90000.0,
                "high": 90020.0,
                "low": 89980.0,
                "close": 90000.0,
                "volume": 2000,
            }
            for i in range(12)
        ]
        # На 2027-02-26 (5 дней до экспирации > 2) происходит бычий кросс MA -> вход в LONG.
        # На 2027-03-01 остаётся ровно 2 дня до экспирации (days == 2 <= close_before_expiration_days=2) -> автозакрытие по умолчанию!
        test_tf = [
            {"time": "2027-02-26T08:00:00Z", "open": 90000.0, "high": 90020.0, "low": 89980.0, "close": 90000.0, "volume": 2000},
            {"time": "2027-02-26T08:15:00Z", "open": 90000.0, "high": 90600.0, "low": 90000.0, "close": 90500.0, "volume": 4000},
            {"time": "2027-02-26T08:30:00Z", "open": 90500.0, "high": 90700.0, "low": 90450.0, "close": 90600.0, "volume": 3500},
            {"time": "2027-03-01T07:15:00Z", "open": 90600.0, "high": 90800.0, "low": 90550.0, "close": 90700.0, "volume": 3000},
        ]
        dataset = HistoricalDataset(
            ticker="SIH7",
            timeframe="M15",
            interval_minutes=15,
            start_dt_utc=datetime(2027, 2, 26, 8, 0, 0, tzinfo=timezone.utc),
            end_dt_utc=datetime(2027, 3, 1, 8, 0, 0, tzinfo=timezone.utc),
            ticker_info=si_info,
            warmup_m1_candles=[],
            m1_candles=[],
            warmup_tf_candles=warmup_tf,
            tf_candles=test_tf,
            sub_timeframe="M5",
            sub_interval_minutes=5,
            sub_candles_by_main_time={},
        )

        # 1) allowMinOneContract не включен (default False) -> 15% от 100k = 15k < 30k ГО -> 0 сделок
        rep_skipped = run_backtest(
            {
                "strategy": "futures",
                "ticker": "SIH7",
                "mode": "tf_closed",
                "timeframe": "M15",
                "initialCash": 100000,
                "maxPositionPercent": 15,
                "closeBeforeExpirationDays": 2,
                "strategies": ["ma_cross"],
                "fastPeriod": 2,
                "slowPeriod": 4,
            },
            dataset=dataset,
        )
        self.assertTrue(rep_skipped["ok"])
        self.assertEqual(len(rep_skipped["fills"]), 0)
        self.assertEqual(rep_skipped["summary"]["total_trades"], 0)

        # 2) allowMinOneContract=True и autoCloseOnExpiration по умолчанию (не передан явно -> True)
        rep_allowed = run_backtest(
            {
                "strategy": "futures",
                "ticker": "SIH7",
                "mode": "tf_closed",
                "timeframe": "M15",
                "initialCash": 100000,
                "maxPositionPercent": 15,
                "allowMinOneContract": True,
                "closeBeforeExpirationDays": 2,
                "commissionMode": "per_contract",
                "commissionPerContract": 3.0,
                "exchangeFeePerContract": 1.5,
                "strategies": ["ma_cross"],
                "fastPeriod": 2,
                "slowPeriod": 4,
            },
            dataset=dataset,
        )
        self.assertTrue(rep_allowed["ok"])
        self.assertEqual(len(rep_allowed["trades"]), 1)
        trade = rep_allowed["trades"][0]
        self.assertEqual(trade["quantity"], 1)
        self.assertEqual(trade["exit_reason"], "expiration")
        # Вход (1 контр. * 4.5 ₽) + выход (1 контр. * 4.5 ₽) = 9.0 ₽ комиссии
        self.assertAlmostEqual(rep_allowed["summary"]["total_commission_rub"], 9.0, places=2)

    def test_adapter_forts_clearing_vm_settlement_across_1400_and_1850_msk(self):
        # Этап 4: точное начисление вариационной маржи в клиринги 14:00 и 18:50 МСК
        # BRH7: point_multiplier = 780 RUB/pt, IM = 15000 RUB, initial_cash = 100000 RUB, zero comm
        adapter = BacktestExchangeAdapter(
            ticker_info=self.br_info,
            initial_cash=100000.0,
            mode="m1_fast",
            commission_rate=0.0,
            spread_steps=0,
            respect_moex_schedule=True,
            allow_short=True,
        )
        # 12:00 MSK (09:00 UTC): открываем LONG 2 @ 70.00 -> blocked_margin = 30000, cash = 70000
        t_open = datetime(2026, 11, 10, 9, 0, 0, tzinfo=timezone.utc)
        adapter.update_market_price(70.0, dt_utc=t_open)
        r_buy = adapter.place_market_order("BRH7", OrderSide.BUY, 2)
        self.assertEqual(r_buy.status, OrderStatus.FILLED)
        self.assertAlmostEqual(adapter.cash, 70000.0, places=2)
        self.assertAlmostEqual(adapter.blocked_margin, 30000.0, places=2)

        # 14:00 MSK (11:00 UTC) дневной клиринг по 71.00 -> ВМ = +1.00 * 2 * 780 = +1560 ₽
        t_day_clr = datetime(2026, 11, 10, 11, 0, 0, tzinfo=timezone.utc)
        adapter.update_market_price(71.0, dt_utc=t_day_clr)
        self.assertEqual(adapter.clearing_settlements_count, 1)
        self.assertAlmostEqual(adapter.clearing_settled_vm_rub, 1560.0, places=2)
        self.assertAlmostEqual(adapter.cash, 71560.0, places=2)
        self.assertAlmostEqual(adapter.realized_pnl, 1560.0, places=2)
        self.assertAlmostEqual(adapter.position_avg_price, 70.0, places=2)
        self.assertAlmostEqual(adapter.position_settlement_price, 71.0, places=2)
        self.assertAlmostEqual(adapter.get_equity(71.0), 101560.0, places=2)

        # Повторный тик внутри того же клиринга (14:03 MSK) не должен повторно начислять ВМ
        adapter.update_market_price(71.0, dt_utc=datetime(2026, 11, 10, 11, 3, 0, tzinfo=timezone.utc))
        self.assertEqual(adapter.clearing_settlements_count, 1)

        # 18:50 MSK (15:50 UTC) вечерний клиринг по 69.50 -> ВМ = (69.50 - 71.00) * 2 * 780 = -2340 ₽
        t_evn_clr = datetime(2026, 11, 10, 15, 50, 0, tzinfo=timezone.utc)
        adapter.update_market_price(69.5, dt_utc=t_evn_clr)
        self.assertEqual(adapter.clearing_settlements_count, 2)
        self.assertAlmostEqual(adapter.clearing_settled_vm_rub, -780.0, places=2)
        self.assertAlmostEqual(adapter.cash, 69220.0, places=2)
        self.assertAlmostEqual(adapter.realized_pnl, -780.0, places=2)
        self.assertAlmostEqual(adapter.position_settlement_price, 69.5, places=2)
        self.assertAlmostEqual(adapter.get_equity(69.5), 99220.0, places=2)

        # 19:10 MSK (16:10 UTC): закрываем LONG 2 @ 70.50 -> ВМ с вечернего клиринга = (70.50 - 69.50) * 2 * 780 = +1560 ₽
        # Итоговый баланс = 69220 + 30000 + 1560 = 100780 ₽ == 100000 + (70.50 - 70.00) * 2 * 780
        adapter.update_market_price(70.5, dt_utc=datetime(2026, 11, 10, 16, 10, 0, tzinfo=timezone.utc))
        r_sell = adapter.place_market_order("BRH7", OrderSide.SELL, 2)
        self.assertEqual(r_sell.status, OrderStatus.FILLED)
        self.assertEqual(adapter.position_qty, 0.0)
        self.assertAlmostEqual(adapter.blocked_margin, 0.0, places=2)
        self.assertAlmostEqual(adapter.cash, 100780.0, places=2)
        self.assertAlmostEqual(adapter.realized_pnl, 780.0, places=2)

    def test_run_backtest_clearing_vm_and_forced_expiration_settlement_all_modes(self):
        # Этап 4: клиринговая ВМ (14:00 и 18:50 МСК) + принудительная экспирация на последнем баре
        # при autoCloseOnExpiration=False на примерах m1_fast и tf_closed.
        si_info = TickerInfo(
            ticker="SIM7",
            lot_size=1,
            price_step=1.0,
            price_scale=0,
            can_short=True,
            class_code="SPBFUT",
            settle_code="T0",
            step_price=1.0,
            initial_margin_buy=15000.0,
            initial_margin_sell=15000.0,
            expiration_date="2027-06-15",
            basic_asset="SI",
        )
        # Прогрев до 13:50 МСК (10:50 UTC) 2027-06-15 (день экспирации) -> flat around 90000
        warmup_start = datetime(2027, 6, 15, 7, 0, 0, tzinfo=timezone.utc)
        warmup_m1 = _make_m1_candles(warmup_start, [90000.0] * 30, volume=5000, wick=1.0)
        warmup_tf = aggregate_candles(warmup_m1, 5)

        # При closeBeforeExpirationDays=0? No, autoCloseOnExpiration=False! Но can_open_new_position блокирует вход при days <= closeBeforeExpirationDays,
        # поэтому для проверки входа до экспирации используем 2027-06-11 (за 4 дня до 2027-06-15) и держим через клиринг в 2027-06-15!
        warmup_early = _make_m1_candles(datetime(2027, 6, 11, 7, 0, 0, tzinfo=timezone.utc), [90000.0] * 30, volume=5000, wick=1.0)
        warmup_early_tf = aggregate_candles(warmup_early, 5)

        # 2027-06-11 13:50..14:15 MSK (10:50..11:15 UTC): кросс MA вверх при 13:52 MSK -> проходит дневной клиринг 14:00 MSK @ 90400
        # Далее в 2027-06-15 18:45 MSK (15:45 UTC) позиция всё ещё открыта (autoCloseOnExpiration=False) и экспирируется принудительно @ 91000!
        m1_day1 = _make_m1_candles(
            datetime(2027, 6, 11, 10, 50, 0, tzinfo=timezone.utc),
            [90000.0, 90100.0, 90200.0, 90250.0, 90300.0, 90350.0, 90350.0, 90350.0, 90350.0, 90350.0,
             90400.0, 90400.0, 90400.0, 90400.0, 90400.0, 90400.0, 90500.0, 90600.0, 90700.0, 90800.0],
            volume=5000,
            wick=0.0,
        )
        m1_exp_day = _make_m1_candles(
            datetime(2027, 6, 15, 15, 40, 0, tzinfo=timezone.utc),  # 18:40..18:49 MSK (до вечернего клиринга)
            [90850.0, 90900.0, 90950.0, 91000.0, 91000.0],
            volume=5000,
            wick=0.0,
        )
        all_m1 = m1_day1 + m1_exp_day
        all_tf = aggregate_candles(all_m1, 5)

        dataset_m1 = HistoricalDataset(
            ticker="SIM7",
            timeframe="M5",
            interval_minutes=5,
            start_dt_utc=datetime(2027, 6, 11, 10, 50, 0, tzinfo=timezone.utc),
            end_dt_utc=datetime(2027, 6, 15, 15, 45, 0, tzinfo=timezone.utc),
            ticker_info=si_info,
            warmup_m1_candles=warmup_early,
            m1_candles=all_m1,
            warmup_tf_candles=warmup_early_tf,
            tf_candles=all_tf,
        )

        rep_m1 = run_backtest(
            {
                "strategy": "futures",
                "ticker": "SIM7",
                "classCode": "SPBFUT",
                "mode": "m1_fast",
                "timeframe": "M5",
                "initialCash": 50000,
                "commissionPercent": 0.0,
                "tradeMode": "long",
                "maxPositionPercent": 40,  # 20k -> 1 контракт (IM=15k)
                "closeBeforeExpirationDays": 1,
                "autoCloseOnExpiration": False,
                "avoidClearingMinutes": 1,
                "strategies": ["ma_cross"],
                "fastPeriod": 2,
                "slowPeriod": 4,
                "adverseExitPercent": 50.0,
            },
            dataset=dataset_m1,
        )
        self.assertTrue(rep_m1["ok"])
        self.assertIsNone(rep_m1["summary"]["open_position_at_end"])
        self.assertTrue(rep_m1["summary"]["expiration_settled"])
        self.assertAlmostEqual(rep_m1["summary"]["expiration_settlement_price"], 91000.0, places=2)
        self.assertGreaterEqual(rep_m1["summary"]["clearing_settlements_count"], 2)  # min 14:00 (2027-06-11) + 18:50 + 14:00 (2027-06-15)
        self.assertTrue(len(rep_m1["clearing_events"]) >= 2)
        exp_settled_trades = [t for t in rep_m1["trades"] if t.get("exit_reason") == "expiration_settlement"]
        self.assertEqual(len(exp_settled_trades), 1)
        self.assertAlmostEqual(exp_settled_trades[0]["exit_price"], 91000.0, places=2)
        # Эквити на конец совпадает с итоговым realized_pnl_rub + initial_cash (не осталось незафиксированной ВМ)
        self.assertAlmostEqual(
            rep_m1["summary"]["final_equity"] - rep_m1["summary"]["initial_cash"],
            rep_m1["summary"]["realized_pnl_rub"],
            places=2,
        )
        self.assertAlmostEqual(rep_m1["summary"]["unrealized_pnl_rub"], 0.0, places=2)
        w_codes = {w["code"] for w in rep_m1.get("warnings", [])}
        self.assertIn("forced_expiration_settlement", w_codes)

        # Проверяем также режим tf_closed на том же сценарии с явной ценой экспирации (expirationSettlementPrice=91250)
        dataset_tf = HistoricalDataset(
            ticker="SIM7",
            timeframe="M5",
            interval_minutes=5,
            start_dt_utc=datetime(2027, 6, 11, 10, 50, 0, tzinfo=timezone.utc),
            end_dt_utc=datetime(2027, 6, 15, 15, 45, 0, tzinfo=timezone.utc),
            ticker_info=si_info,
            warmup_m1_candles=[],
            m1_candles=[],
            warmup_tf_candles=warmup_early_tf,
            tf_candles=all_tf,
            sub_timeframe="M1",
            sub_interval_minutes=1,
            sub_candles_by_main_time={},
        )
        rep_tf = run_backtest(
            {
                "strategy": "futures",
                "ticker": "SIM7",
                "classCode": "SPBFUT",
                "mode": "tf_closed",
                "timeframe": "M5",
                "initialCash": 50000,
                "commissionPercent": 0.0,
                "tradeMode": "long",
                "maxPositionPercent": 40,
                "closeBeforeExpirationDays": 1,
                "autoCloseOnExpiration": False,
                "expirationSettlementPrice": 91250.0,
                "avoidClearingMinutes": 0,
                "strategies": ["ma_cross"],
                "fastPeriod": 2,
                "slowPeriod": 4,
                "adverseExitPercent": 50.0,
            },
            dataset=dataset_tf,
        )
        self.assertTrue(rep_tf["ok"])
        self.assertIsNone(rep_tf["summary"]["open_position_at_end"])
        self.assertTrue(rep_tf["summary"]["expiration_settled"])
        self.assertAlmostEqual(rep_tf["summary"]["expiration_settlement_price"], 91250.0, places=2)
        self.assertEqual(rep_tf["trades"][-1]["exit_reason"], "expiration_settlement")
        self.assertAlmostEqual(rep_tf["trades"][-1]["exit_price"], 91250.0, places=2)


if __name__ == "__main__":
    unittest.main()


