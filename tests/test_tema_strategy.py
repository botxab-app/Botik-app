# -*- coding: utf-8 -*-
"""
Unit & integration tests for the TEMA (Triple Exponential Moving Average) strategy
across CandleStore, MABot (Multik), FuturesBot, robot_host, and backtest_engine.
"""

import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from trading_bot.candle_store import calculate_tema_series, calculate_tema_indicator
from trading_bot.ma_bot import MABot
from trading_bot.futures_bot import FuturesBot
from trading_bot.strategies import StrategyType
from trading_bot.adapters.backtest_adapter import BacktestExchangeAdapter
from trading_bot.adapters.base import TickerInfo
from trading_bot.backtest_data import HistoricalDataset
from trading_bot.backtest_engine import run_backtest
from robot_host import api_config_to_robot_spec


def _make_candles(closes, start_dt=None, step_minutes=5, volume=1000):
    dt = start_dt or datetime(2026, 3, 2, 7, 0, 0, tzinfo=timezone.utc)
    out = []
    for i, c in enumerate(closes):
        t = dt + timedelta(minutes=step_minutes * i)
        p = float(c)
        out.append({
            "time": t.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "open": p,
            "high": p + 0.1,
            "low": max(0.01, p - 0.1),
            "close": p,
            "volume": volume,
        })
    return out


class _StubAdapter:
    """Minimal deterministic adapter for MABot unit tests without network or disk side effects."""

    broker_id = "paper"
    broker_name = "Paper"

    def __init__(self, price=100.0, candles=None, price_step=0.01):
        self.price = float(price)
        self.candles = list(candles or [])
        self.price_step = float(price_step)
        self.position_qty = 0
        self.avg_price = 0.0
        self.cash = 100000.0
        self.orders = []

    def authenticate(self):
        return True

    def get_current_price(self, ticker, class_code="TQBR"):
        return self.price

    def get_ticker_info(self, ticker, class_code="TQBR"):
        return TickerInfo(
            ticker=ticker,
            class_code=class_code,
            lot_size=1,
            price_step=self.price_step,
            price_scale=2,
        )

    def get_candles(self, ticker, interval_minutes=5, count=300, class_code="TQBR", **_kw):
        return list(self.candles[-count:])

    def get_portfolio_balance(self):
        return self.cash

    def get_total_equity(self):
        return self.cash + abs(self.position_qty) * self.price

    def get_position(self, ticker, class_code="TQBR"):
        return {"quantity": self.position_qty, "average_price": self.avg_price}

    def get_positions(self):
        if self.position_qty == 0:
            return []
        return [{"ticker": "SBER", "quantity": self.position_qty, "average_price": self.avg_price}]

    def place_order(self, ticker, side, quantity, order_type="market", price=None, class_code="TQBR", **_kw):
        qty = int(quantity)
        exec_price = float(price if price is not None else self.price)
        side_up = str(side).upper()
        self.orders.append({"side": side_up, "quantity": qty, "price": exec_price})
        if side_up == "BUY":
            self.position_qty += qty
            self.avg_price = exec_price if self.position_qty != 0 else 0.0
        else:
            self.position_qty -= qty
            self.avg_price = exec_price if self.position_qty != 0 else 0.0
        return {
            "order_id": f"ord_{len(self.orders)}",
            "status": "FILLED",
            "filled_quantity": qty,
            "average_price": exec_price,
        }


class TestTemaStrategy(unittest.TestCase):
    def test_tema_formula_and_period_bounds(self):
        closes = [100.0 + i * 0.5 for i in range(160)]
        candles = _make_candles(closes)

        # period == 1 -> exact closes, no warmup Nones
        s1 = calculate_tema_series(candles, period=1)
        self.assertEqual(len(s1), len(closes))
        for a, b in zip(s1, closes):
            self.assertAlmostEqual(a, b, places=8)

        # period == 9 -> first valid index is 3*9 - 3 = 24
        s9 = calculate_tema_series(candles, period=9)
        self.assertTrue(all(v is None for v in s9[:24]))
        self.assertIsNotNone(s9[24])
        # For a strictly linear series, TEMA reproduces the line with near-zero lag
        self.assertAlmostEqual(s9[-1], closes[-1], places=6)

        # period == 50 -> first valid index is 3*50 - 3 = 147
        s50 = calculate_tema_series(candles, period=50)
        self.assertTrue(all(v is None for v in s50[:147]))
        self.assertIsNotNone(s50[147])
        self.assertAlmostEqual(s50[-1], closes[-1], places=5)

        ind = calculate_tema_indicator(candles, period=9)
        self.assertAlmostEqual(ind["tema"], s9[-1], places=8)
        self.assertAlmostEqual(ind["prev_tema"], s9[-2], places=8)

    def test_signal_on_nth_bar_persistence_and_asymmetry(self):
        # Use period=1 so TEMA == close for exact streak construction
        # Start with 10 falling bars, then 3 rising bars, then 1 rising bar, then 1 falling bar
        base_closes = [110.0, 109.0, 108.0, 107.0, 106.0, 105.0]
        candles = _make_candles(base_closes)
        adapter = _StubAdapter(price=105.0, candles=candles)

        with tempfile.TemporaryDirectory() as tmp:
            bot = MABot(
                refresh_token="",
                ticker="SBER",
                interval_minutes=5,
                trade_mode="both",
                strategies=[StrategyType.TEMA],
                use_ma=False,
                use_tema=True,
                tema_period=1,
                tema_long_bars=3,
                tema_short_bars=1,
                tema_flat_exit_bars=0,
                use_candle_subscription=False,
                workdir=tmp,
                adapter=adapter,
                backtest_mode=True,
                closed_candles_only=True,
            )

            # Startup bar is latched -> should NOT fire stale SELL immediately
            bot.update_indicators()
            self.assertIsNone(bot.check_signal_tema())

            def _set_bot_candles(cs):
                bot.store.bulk_load(cs)
                bot.candles = bot.store.valid_candles()

            # Append rising bar #1 -> up_streak=1 < 3 -> None
            c1 = _make_candles(base_closes + [106.0])
            _set_bot_candles(c1)
            bot.update_indicators()
            self.assertEqual(bot._tema_up_bars, 1)
            self.assertIsNone(bot.check_signal_tema())

            # Append rising bar #2 -> up_streak=2 < 3 -> None
            c2 = _make_candles(base_closes + [106.0, 107.0])
            _set_bot_candles(c2)
            bot.update_indicators()
            self.assertEqual(bot._tema_up_bars, 2)
            self.assertIsNone(bot.check_signal_tema())

            # Append rising bar #3 -> up_streak=3 == tema_long_bars -> BUY signal!
            c3 = _make_candles(base_closes + [106.0, 107.0, 108.0])
            _set_bot_candles(c3)
            bot.update_indicators()
            self.assertEqual(bot._tema_up_bars, 3)
            self.assertEqual(bot.check_signal_tema(), "BUY")
            # Persists across multiple ticks on the same bar
            self.assertEqual(bot.check_signal_tema(), "BUY")
            self.assertEqual(bot._tema_confirmed_trend, "BUY")

            # Append rising bar #4 -> up_streak=4 > 3 -> reversal signal clears, trend stays BUY
            c4 = _make_candles(base_closes + [106.0, 107.0, 108.0, 109.0])
            _set_bot_candles(c4)
            bot.update_indicators()
            self.assertEqual(bot._tema_up_bars, 4)
            self.assertIsNone(bot.check_signal_tema())
            self.assertEqual(bot._tema_confirmed_trend, "BUY")

            # Append 1 falling bar -> down_streak=1 == tema_short_bars -> SELL signal!
            c5 = _make_candles(base_closes + [106.0, 107.0, 108.0, 109.0, 108.0])
            _set_bot_candles(c5)
            bot.update_indicators()
            self.assertEqual(bot._tema_down_bars, 1)
            self.assertEqual(bot.check_signal_tema(), "SELL")
            self.assertEqual(bot._tema_confirmed_trend, "SELL")

            # Next falling bar -> down_streak=2 > 1 -> signal clears, confirmed trend remains SELL
            c6 = _make_candles(base_closes + [106.0, 107.0, 108.0, 109.0, 108.0, 107.0])
            _set_bot_candles(c6)
            bot.update_indicators()
            self.assertEqual(bot._tema_down_bars, 2)
            self.assertIsNone(bot.check_signal_tema())
            self.assertEqual(bot._tema_confirmed_trend, "SELL")

    def test_forming_candle_ignored_in_live_mode(self):
        # When closed_candles_only=False and last candle timestamp is in current 5m bucket,
        # TEMA must evaluate only closed candles and ignore the forming bar.
        now_utc = datetime.now(timezone.utc)
        minute_bucket = (now_utc.minute // 5) * 5
        cur_bucket_dt = now_utc.replace(minute=minute_bucket, second=0, microsecond=0)

        closes_closed = [100.0, 99.0, 98.0, 97.0, 96.0]
        start_dt = cur_bucket_dt - timedelta(minutes=5 * len(closes_closed))
        candles = _make_candles(closes_closed, start_dt=start_dt, step_minutes=5)
        # Add forming live candle with huge spike up inside current bucket
        candles.append({
            "time": cur_bucket_dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "open": 96.0,
            "high": 150.0,
            "low": 96.0,
            "close": 140.0,
            "volume": 500,
        })

        adapter = _StubAdapter(price=140.0, candles=candles)
        with tempfile.TemporaryDirectory() as tmp:
            bot = MABot(
                refresh_token="",
                ticker="SBER",
                interval_minutes=5,
                trade_mode="both",
                strategies=["tema"],
                use_ma=False,
                use_tema=True,
                tema_period=1,
                tema_long_bars=1,
                tema_short_bars=1,
                use_candle_subscription=False,
                workdir=tmp,
                adapter=adapter,
                backtest_mode=True,
                closed_candles_only=False,
            )
            bot.update_indicators()
            # Must reflect last CLOSED candle (96.0), not forming candle (140.0)
            self.assertAlmostEqual(bot.tema_value, 96.0, places=4)
            self.assertEqual(bot._tema_direction, "down")

    def test_bias_requires_strict_n_bars(self):
        # tema_long_bars=3, tema_short_bars=2
        # Case 1: only 2 rising bars -> Bias must NOT approve LONG
        candles_2_up = _make_candles([105.0, 104.0, 103.0, 104.0, 105.0])
        adapter = _StubAdapter(price=105.0, candles=candles_2_up)
        with tempfile.TemporaryDirectory() as tmp:
            bot = MABot(
                refresh_token="",
                ticker="SBER",
                interval_minutes=5,
                trade_mode="both",
                strategies=["tema"],
                use_ma=False,
                use_tema=True,
                use_bias=True,
                tema_period=1,
                tema_long_bars=3,
                tema_short_bars=2,
                use_candle_subscription=False,
                workdir=tmp,
                adapter=adapter,
                backtest_mode=True,
                closed_candles_only=True,
            )
            bot.update_indicators()
            self.assertEqual(bot._tema_up_bars, 2)
            self.assertIsNone(bot._evaluate_bias_trend_signal())

            def _set_bot_candles(cs):
                bot.store.bulk_load(cs)
                bot.candles = bot.store.valid_candles()

            # Case 2: 3 rising bars -> Bias approves BUY
            _set_bot_candles(_make_candles([105.0, 104.0, 103.0, 104.0, 105.0, 106.0]))
            bot.update_indicators()
            self.assertEqual(bot._tema_up_bars, 3)
            self.assertEqual(bot._evaluate_bias_trend_signal(), "BUY")

            # Case 3: 1 falling bar -> Bias rejects SELL (needs 2)
            _set_bot_candles(_make_candles([105.0, 104.0, 103.0, 104.0, 105.0, 106.0, 105.0]))
            bot.update_indicators()
            self.assertEqual(bot._tema_down_bars, 1)
            self.assertIsNone(bot._evaluate_bias_trend_signal())

            # Case 4: 2 falling bars -> Bias approves SELL
            _set_bot_candles(_make_candles([105.0, 104.0, 103.0, 104.0, 105.0, 106.0, 105.0, 104.0]))
            bot.update_indicators()
            self.assertEqual(bot._tema_down_bars, 2)
            self.assertEqual(bot._evaluate_bias_trend_signal(), "SELL")

    def test_flat_exit_closes_without_reversal_in_both_mode(self):
        # Build dataset: 50 warmup bars + trend up (opens LONG) + 2 flat bars (closes to FLAT, no SHORT reversal)
        # + drop down (opens SHORT) + 2 flat bars (closes to FLAT, no LONG reversal)
        start_dt = datetime(2026, 3, 2, 7, 0, 0, tzinfo=timezone.utc)
        warmup_closes = [100.0 - i * 0.2 for i in range(40)]
        test_closes = [
            # 3 rising bars -> LONG entry at bar 2 (index 2)
            92.5, 93.0, 93.5, 94.0,
            # 2 flat bars -> flat_streak reaches 2 -> flat exit to FLAT (no SHORT!)
            94.0, 94.0,
            # stay flat 1 more bar -> must stay FLAT
            94.0,
            # 1 falling bar -> SHORT entry
            93.0, 92.0,
            # 2 flat bars -> flat exit to FLAT (no LONG!)
            92.0, 92.0,
            92.0,
        ]
        all_candles = _make_candles(warmup_closes + test_closes, start_dt=start_dt, step_minutes=5)
        warmup_tf = all_candles[:len(warmup_closes)]
        tf_candles = all_candles[len(warmup_closes):]

        dataset = HistoricalDataset(
            ticker="SBER",
            ticker_info=TickerInfo(ticker="SBER", class_code="TQBR", lot_size=1, price_step=0.01, price_scale=2),
            timeframe="M5",
            interval_minutes=5,
            start_dt_utc=datetime.strptime(tf_candles[0]["time"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc),
            end_dt_utc=datetime.strptime(tf_candles[-1]["time"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc) + timedelta(minutes=5),
            warmup_m1_candles=[],
            m1_candles=[],
            warmup_tf_candles=warmup_tf,
            tf_candles=tf_candles,
            ticks=[],
            ticks_source="tf_closed",
        )

        report = run_backtest(
            config={
                "strategy": "multik",
                "mode": "tf_closed",
                "ticker": "SBER",
                "timeframe": "M5",
                "trade_mode": "both",
                "strategies": ["tema"],
                "use_ma": False,
                "use_tema": True,
                "tema_period": 1,
                "tema_long_bars": 3,
                "tema_short_bars": 1,
                "tema_flat_exit_bars": 2,
                "adverse_exit_percent": 50.0,
                "respect_moex_schedule": False,
                "initial_cash": 100000.0,
            },
            dataset=dataset,
        )

        self.assertTrue(report["ok"])
        trades = report["trades"]
        self.assertEqual(len(trades), 2, f"Expected exactly 2 trades (LONG->flat, SHORT->flat), got: {trades}")
        self.assertEqual(trades[0]["side"], "LONG")
        self.assertEqual(trades[0]["exit_reason"], "tema_flat_exit")
        self.assertEqual(trades[1]["side"], "SHORT")
        self.assertEqual(trades[1]["exit_reason"], "tema_flat_exit")
        self.assertIsNone(report["summary"]["open_position_at_end"])
        self.assertTrue(report["summary"].get("use_tema"))
        # Verify TEMA values are present on chart candles
        self.assertTrue(any("tema" in c and c["tema"] is not None for c in report["candles"]))

    def test_both_mode_reversals_and_futures_backtest(self):
        # Verify direct LONG -> SHORT -> LONG reversals in FuturesBot backtest
        start_dt = datetime(2026, 3, 2, 7, 0, 0, tzinfo=timezone.utc)
        warmup_closes = [1000.0 - i * 1.0 for i in range(50)]
        test_closes = [
            952.0, 954.0, 956.0, 958.0,  # rising -> LONG
            955.0, 952.0, 949.0,          # falling -> REVERSE to SHORT
            951.0, 954.0, 957.0, 960.0,  # rising 3 bars -> REVERSE to LONG
        ]
        all_candles = _make_candles(warmup_closes + test_closes, start_dt=start_dt, step_minutes=5)
        warmup_tf = all_candles[:len(warmup_closes)]
        tf_candles = all_candles[len(warmup_closes):]

        dataset = HistoricalDataset(
            ticker="SiH6",
            ticker_info=TickerInfo(
                ticker="SiH6",
                class_code="SPBFUT",
                lot_size=1,
                price_step=1.0,
                price_scale=0,
                step_price=1.0,
                initial_margin_buy=10000.0,
                initial_margin_sell=10000.0,
                expiration_date="2026-06-18",
                basic_asset="Si",
            ),
            timeframe="M5",
            interval_minutes=5,
            start_dt_utc=datetime.strptime(tf_candles[0]["time"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc),
            end_dt_utc=datetime.strptime(tf_candles[-1]["time"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc) + timedelta(minutes=5),
            warmup_m1_candles=[],
            m1_candles=[],
            warmup_tf_candles=warmup_tf,
            tf_candles=tf_candles,
            ticks=[],
            ticks_source="tf_closed",
        )

        report = run_backtest(
            config={
                "strategy": "futures",
                "class_code": "SPBFUT",
                "mode": "tf_closed",
                "ticker": "SiH6",
                "timeframe": "M5",
                "trade_mode": "both",
                "strategies": ["tema"],
                "use_ma": False,
                "use_tema": True,
                "tema_period": 1,
                "tema_long_bars": 3,
                "tema_short_bars": 1,
                "tema_flat_exit_bars": 0,
                "adverse_exit_percent": 500.0,
                "respect_moex_schedule": False,
                "initial_cash": 100000.0,
            },
            dataset=dataset,
        )

        self.assertTrue(report["ok"])
        trades = report["trades"]
        self.assertGreaterEqual(len(trades), 2, f"Expected reversals in Futures both mode, got: {trades}")
        self.assertEqual(trades[0]["side"], "LONG")
        self.assertEqual(trades[1]["side"], "SHORT")
        self.assertIsNotNone(report["summary"]["open_position_at_end"])
        self.assertEqual(report["summary"]["open_position_at_end"]["side"], "long")
        self.assertTrue(all("tema" in c for c in report["candles"]))

    def test_combiner_modes_with_tema_and_ma(self):
        # Verify TEMA works with 'all' and 'weighted' combiner modes alongside MA
        closes = [100.0 - i * 0.5 for i in range(30)] + [85.0 + i * 2.0 for i in range(15)]
        candles = _make_candles(closes)
        adapter = _StubAdapter(price=closes[-1], candles=candles)

        with tempfile.TemporaryDirectory() as tmp:
            bot = MABot(
                refresh_token="",
                ticker="SBER",
                interval_minutes=5,
                trade_mode="both",
                strategies=["ma_cross", "tema"],
                signal_combine_mode="all",
                use_ma=True,
                fast_period=3,
                slow_period=7,
                use_tema=True,
                tema_period=1,
                tema_long_bars=3,
                tema_short_bars=1,
                use_candle_subscription=False,
                workdir=tmp,
                adapter=adapter,
                backtest_mode=True,
                closed_candles_only=True,
            )
            bot.update_indicators()
            trend_states = bot.get_strategy_trend_states()
            self.assertEqual(trend_states.get("tema"), "BUY")
            self.assertEqual(trend_states.get("ma_cross"), "BUY")

    def test_robot_host_spec_parsing_and_clamping(self):
        _account_spec, robot_spec = api_config_to_robot_spec(
            {
                "botId": "bot-tema-1",
                "botType": "futures",
                "ticker": "SiH6",
                "classCode": "SPBFUT",
                "timeframe": "M5",
                "strategies": ["tema"],
                "useTema": True,
                "temaPeriod": 999,
                "temaLongBars": 0,
                "temaShortBars": 25,
                "temaFlatExitBars": 12,
            },
            token="",
            base_dir="/tmp",
            workdir="/tmp",
        )
        params = robot_spec["params"]
        self.assertTrue(params["use_tema"])
        self.assertEqual(params["tema_period"], 50)
        self.assertEqual(params["tema_long_bars"], 1)
        self.assertEqual(params["tema_short_bars"], 10)
        self.assertEqual(params["tema_flat_exit_bars"], 10)

    def test_tema_restart_preserves_new_bar_signal_and_active_live_signal(self):
        # With tema_period=1, TEMA(close) == close.
        # Bar B1 (idx 19) is the 3rd rising bar -> active_bar_signal = 'BUY'.
        # Bar B2 (idx 20) drops -> 1st falling bar -> active_bar_signal = 'SELL' (tema_short_bars=1).
        closes_b1 = [100.0 - i * 0.5 for i in range(17)] + [93.0, 95.0, 97.0]
        closes_b2 = closes_b1 + [94.0]
        candles_b1 = _make_candles(closes_b1)
        candles_b2 = _make_candles(closes_b2)
        b1_key = candles_b1[-1]["time"]
        b2_key = candles_b2[-1]["time"]

        def _spawn(tmpdir, candles, tema_period=1):
            adapter = _StubAdapter(price=candles[-1]["close"], candles=candles)
            return MABot(
                refresh_token="",
                ticker="SBER",
                interval_minutes=5,
                trade_mode="both",
                strategies=["tema"],
                use_ma=False,
                use_tema=True,
                tema_period=tema_period,
                tema_long_bars=3,
                tema_short_bars=1,
                tema_flat_exit_bars=0,
                use_candle_subscription=False,
                clear_console=False,
                workdir=tmpdir,
                adapter=adapter,
                broker="paper",
                backtest_mode=False,
                closed_candles_only=True,
            )

        with tempfile.TemporaryDirectory() as tmp:
            # 1) Brand-new start on B1: BUY on startup bar must be suppressed.
            bot1 = _spawn(tmp, candles_b1)
            self.assertEqual(bot1._tema_last_eval_bar_key, b1_key)
            self.assertEqual(bot1._tema_startup_bar_key, b1_key)
            self.assertIsNone(bot1.check_signal_tema())

            # 2) Restart on the SAME startup bar B1: must stay suppressed.
            bot2 = _spawn(tmp, candles_b1)
            self.assertEqual(bot2._tema_startup_bar_key, b1_key)
            self.assertIsNone(bot2.check_signal_tema())

            # 3) Restart AFTER new bar B2 closed while offline: SELL signal MUST fire!
            bot3 = _spawn(tmp, candles_b2)
            self.assertEqual(bot3._tema_last_eval_bar_key, b2_key)
            self.assertEqual(bot3._tema_startup_bar_key, b1_key)
            self.assertEqual(bot3.check_signal_tema(), "SELL")

            # 4) Restart AGAIN while still on live signal bar B2: SELL signal MUST still be active!
            bot4 = _spawn(tmp, candles_b2)
            self.assertEqual(bot4._tema_startup_bar_key, b1_key)
            self.assertEqual(bot4.check_signal_tema(), "SELL")

            # 5) Restart after config change (tema_period 1 -> 2): resets saved state and latches B2.
            bot5 = _spawn(tmp, candles_b2, tema_period=2)
            self.assertEqual(bot5._tema_startup_bar_key, b2_key)
            self.assertIsNone(bot5.check_signal_tema())

    def test_tema_restart_preserves_new_bar_flat_exit(self):
        # Bar B1: 1 flat bar (not triggered for flat_exit_bars=2).
        # Bar B2: 2nd flat bar -> flat_exit triggered!
        closes_b1 = [100.0 + i * 1.0 for i in range(15)] + [114.0]
        closes_b2 = closes_b1 + [114.0]
        candles_b1 = _make_candles(closes_b1)
        candles_b2 = _make_candles(closes_b2)

        def _spawn(tmpdir, candles):
            adapter = _StubAdapter(price=candles[-1]["close"], candles=candles)
            return MABot(
                refresh_token="",
                ticker="SBER",
                interval_minutes=5,
                trade_mode="both",
                strategies=["tema"],
                use_ma=False,
                use_tema=True,
                tema_period=1,
                tema_long_bars=3,
                tema_short_bars=1,
                tema_flat_exit_bars=2,
                use_candle_subscription=False,
                clear_console=False,
                workdir=tmpdir,
                adapter=adapter,
                broker="paper",
                backtest_mode=False,
                closed_candles_only=True,
            )

        with tempfile.TemporaryDirectory() as tmp:
            bot1 = _spawn(tmp, candles_b1)
            self.assertFalse(bot1._tema_flat_exit_triggered)

            # Restart after B2 closed with 2nd flat bar -> flat_exit must NOT be auto-consumed!
            bot2 = _spawn(tmp, candles_b2)
            self.assertTrue(bot2._tema_flat_exit_triggered)
            self.assertNotEqual(bot2._tema_flat_exit_consumed_bar_key, candles_b2[-1]["time"])

            # Fresh bot started directly on already-flat B2 must auto-consume startup flat bar.
            with tempfile.TemporaryDirectory() as tmp_fresh:
                bot_fresh = _spawn(tmp_fresh, candles_b2)
                self.assertTrue(bot_fresh._tema_flat_exit_triggered)
                self.assertEqual(bot_fresh._tema_flat_exit_consumed_bar_key, candles_b2[-1]["time"])


if __name__ == "__main__":
    unittest.main()

