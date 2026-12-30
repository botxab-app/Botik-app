# -*- coding: utf-8 -*-
import json
import os
import sys
import time as time_module
import unittest
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from trading_bot.adapters.base import TickerInfo
from trading_bot.backtest_data import (
    BacktestTick,
    HistoricalDataset,
    aggregate_candles,
    synthesize_ticks_from_m1,
)
from trading_bot.backtest_engine import SimulatedClockContext, run_backtest


def _make_m1_candles_from_closes(
    start_dt_utc: datetime,
    closes: List[float],
    volume: int = 5000,
    wick: float = 0.25,
) -> List[Dict[str, Any]]:
    bars: List[Dict[str, Any]] = []
    prev_c = closes[0]
    for i, c in enumerate(closes):
        bar_dt = start_dt_utc + timedelta(minutes=i)
        o = prev_c if i > 0 else c
        h = round(max(o, c) + wick, 2)
        l = round(max(0.01, min(o, c) - wick), 2)
        bars.append({
            "time": bar_dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "open": round(o, 2),
            "high": h,
            "low": l,
            "close": round(c, 2),
            "volume": volume,
        })
        prev_c = c
    return bars


class TestBacktestEngine(unittest.TestCase):
    def setUp(self):
        self.info = TickerInfo(ticker="SBER", lot_size=1, price_step=0.01, price_scale=2)

    def test_simulated_clock_context_and_restore(self):
        import trading_bot.ma_bot as ma_bot_mod
        import martingale_v3

        orig_time_fn = time_module.time
        orig_sleep_fn = time_module.sleep
        orig_ma_dt = ma_bot_mod.datetime
        orig_lg_dt = martingale_v3.datetime

        t0 = datetime(2026, 11, 10, 8, 0, 0, tzinfo=timezone.utc)
        with SimulatedClockContext(t0) as clk:
            self.assertAlmostEqual(time_module.time(), t0.timestamp(), places=3)
            self.assertEqual(ma_bot_mod.datetime.now(timezone.utc), t0)
            self.assertTrue(isinstance(orig_ma_dt(2026, 11, 10, 8, 0), ma_bot_mod.datetime))
            self.assertTrue(isinstance(ma_bot_mod.datetime.now(timezone.utc), datetime))

            t1 = t0 + timedelta(minutes=15)
            clk.set_dt(t1)
            self.assertEqual(martingale_v3.datetime.now(timezone.utc), t1)
            # time.sleep должен быть мгновенным (no-op)
            time_module.sleep(9999.0)

        self.assertIs(time_module.time, orig_time_fn)
        self.assertIs(time_module.sleep, orig_sleep_fn)
        self.assertIs(ma_bot_mod.datetime, orig_ma_dt)
        self.assertIs(martingale_v3.datetime, orig_lg_dt)

    def test_longbot_antigeil_m1_fast_cycle_and_no_disk_side_effects(self):
        # 10:10 MSK = 07:10 UTC (торговая сессия открыта)
        start_dt = datetime(2026, 11, 10, 7, 10, 0, tzinfo=timezone.utc)
        # Цена стартует около 100.0 -> падает на 3% до 97.0 (срабатывает усреднение) -> отрастает до 102.0 (тейк-профит)
        closes = [
            100.0, 99.6, 99.1, 98.5, 97.9, 97.2, 97.0,
            97.5, 98.2, 99.0, 99.8, 100.6, 101.5, 102.2,
        ]
        m1 = _make_m1_candles_from_closes(start_dt, closes, volume=10000, wick=0.1)
        dataset = HistoricalDataset(
            ticker="SBER",
            ticker_info=self.info,
            timeframe="M5",
            interval_minutes=5,
            start_dt_utc=start_dt,
            end_dt_utc=start_dt + timedelta(minutes=len(m1)),
            m1_candles=m1,
            tf_candles=aggregate_candles(m1, 5),
        )

        bot_id = "test_bt_isolation_long_001"
        bot_dir = os.path.join(ROOT_DIR, "bot_data", bot_id)
        if os.path.exists(bot_dir):
            self.fail(f"Тестовая директория {bot_dir} уже существует до теста")

        report = run_backtest(
            {
                "id": bot_id,
                "strategy": "antigeil",
                "ticker": "SBER",
                "mode": "m1_fast",
                "E": 50000.0,
                "P": 1.2,
                "Z": 1.0,
                "C": 0.8,
                "orderType": "market",
                "startAmountM": 10000.0,
                "commission_rate": 0.0003,
            },
            dataset=dataset,
        )

        self.assertTrue(report["ok"])
        self.assertEqual(report["strategy"], "antigeil")
        self.assertEqual(report["mode"], "m1_fast")
        s = report["summary"]
        self.assertGreaterEqual(s["cycles_completed"], 1)
        self.assertGreaterEqual(s["max_step_reached"], 1)
        self.assertGreater(s["net_profit_rub"], 0.0)
        self.assertGreater(s["total_commission_rub"], 0.0)
        self.assertGreaterEqual(len(report["trades"]), 1)
        self.assertEqual(report["trades"][0]["exit_reason"], "take_profit")
        self.assertFalse(os.path.exists(bot_dir), "Бэктест не должен создавать файлы состояния на диске")
        # JSON сериализация без ошибок
        json.dumps(report, ensure_ascii=False)

    def test_longbot_m1_liquidity_and_ticks_real_limit_orders(self):
        start_dt = datetime(2026, 11, 10, 7, 20, 0, tzinfo=timezone.utc)
        closes = [
            100.0, 99.3, 98.4, 97.6, 98.5, 99.7, 100.8, 101.6,
        ]
        m1 = _make_m1_candles_from_closes(start_dt, closes, volume=8000, wick=0.15)
        ticks = synthesize_ticks_from_m1(m1, lot_size=1, price_step=0.01, price_scale=2, points_per_candle=8)

        for mode_name in ("m1_liquidity", "ticks_real"):
            dataset = HistoricalDataset(
                ticker="SBER",
                ticker_info=self.info,
                timeframe="M1",
                interval_minutes=1,
                start_dt_utc=start_dt,
                end_dt_utc=start_dt + timedelta(minutes=len(m1)),
                m1_candles=m1,
                tf_candles=m1,
                ticks=ticks,
                ticks_source="synthetic_from_m1" if mode_name == "m1_liquidity" else "moex_iss_trades",
            )
            report = run_backtest(
                {
                    "strategy": "antigeil",
                    "ticker": "SBER",
                    "mode": mode_name,
                    "E": 40000.0,
                    "P": 1.0,
                    "Z": 0.9,
                    "C": 0.8,
                    "orderType": "limit",
                    "startAmountM": 10000.0,
                },
                dataset=dataset,
            )
            self.assertTrue(report["ok"])
            self.assertEqual(report["mode"], mode_name)
            self.assertGreaterEqual(report["summary"]["cycles_completed"], 1)
            self.assertGreater(report["summary"]["total_fills"], 1)
            self.assertGreater(len(report["equity_curve"]), 2)

    def test_multik_m1_fast_ma_cross_and_indicators_overlay(self):
        # 10:00..13:00 MSK (внутри основной сессии вторника 2026-11-10)
        wu_start = datetime(2026, 11, 10, 4, 0, 0, tzinfo=timezone.utc)
        # Прогрев: стабильный нисходящий тренд (fast MA < slow MA)
        wu_closes = [110.0 - i * 0.25 for i in range(40)]  # 110 -> 100.25
        warmup_m1 = _make_m1_candles_from_closes(wu_start, wu_closes, volume=3000, wick=0.05)

        test_start = wu_start + timedelta(minutes=40)
        # Тест: разворот вверх (пересечение вверх -> BUY) -> сильный рост -> разворот вниз (пересечение вниз -> SELL)
        test_closes = (
            [100.5, 101.2, 102.0, 103.0, 104.2, 105.5, 106.8, 108.0, 109.2, 110.4, 111.5, 112.0]
            + [111.2, 110.0, 108.5, 107.0, 105.2, 103.5, 101.8, 100.0, 98.5, 97.0]
        )
        test_m1 = _make_m1_candles_from_closes(test_start, test_closes, volume=4000, wick=0.05)

        dataset = HistoricalDataset(
            ticker="SBER",
            ticker_info=self.info,
            timeframe="M1",
            interval_minutes=1,
            start_dt_utc=test_start,
            end_dt_utc=test_start + timedelta(minutes=len(test_m1)),
            warmup_m1_candles=warmup_m1,
            m1_candles=test_m1,
            warmup_tf_candles=warmup_m1,
            tf_candles=test_m1,
        )

        report = run_backtest(
            {
                "strategy": "multik",
                "ticker": "SBER",
                "mode": "m1_fast",
                "candleTimeframe": "M1",
                "strategies": ["ma_cross"],
                "useMa": True,
                "fastPeriod": 3,
                "slowPeriod": 7,
                "tradeMode": "long",
                "orderType": "market",
                "maxPositionPercent": 100,  # Проверяем корректный расчёт 100% с комиссией!
                "adverseExitPercent": 20.0,  # Не срабатывает до кросса
                "initial_cash": 100000.0,
                "respect_moex_schedule": False,
            },
            dataset=dataset,
        )

        self.assertTrue(report["ok"])
        self.assertEqual(report["strategy"], "multik")
        s = report["summary"]
        self.assertGreaterEqual(s["total_trades"], 1)
        self.assertGreater(s["net_profit_rub"], 0.0)
        self.assertEqual(report["trades"][0]["side"], "LONG")
        self.assertEqual(report["trades"][0]["exit_reason"], "indicator")
        # Проверяем, что свечи содержат линии индикатора для графика
        self.assertIn("fast_ma", report["candles"][0])
        self.assertIn("slow_ma", report["candles"][0])

    def test_multik_m1_liquidity_breakeven_trailing_and_short(self):
        wu_start = datetime(2026, 11, 10, 7, 0, 0, tzinfo=timezone.utc)
        # Прогрев нисходящий -> fast < slow
        wu_closes = [110.0 - i * 0.2 for i in range(30)]  # 110 -> 104.2
        warmup_m1 = _make_m1_candles_from_closes(wu_start, wu_closes, volume=3000, wick=0.05)

        test_start = wu_start + timedelta(minutes=30)
        # Рост на +3.5% -> должен сработать BREAKEVEN (цель +2.0%), а при резком откате -> трейлинг
        test_closes = [
            104.5, 105.2, 106.0, 107.0, 108.2, 109.5, 110.8, 112.0, 113.5, 114.2,
            113.0, 111.5, 110.0, 108.5, 107.0, 105.5,
        ]
        test_m1 = _make_m1_candles_from_closes(test_start, test_closes, volume=6000, wick=0.1)
        ticks = synthesize_ticks_from_m1(test_m1, lot_size=1, price_step=0.01, price_scale=2, points_per_candle=8)

        dataset = HistoricalDataset(
            ticker="SBER",
            ticker_info=self.info,
            timeframe="M1",
            interval_minutes=1,
            start_dt_utc=test_start,
            end_dt_utc=test_start + timedelta(minutes=len(test_m1)),
            warmup_m1_candles=warmup_m1,
            m1_candles=test_m1,
            warmup_tf_candles=warmup_m1,
            tf_candles=test_m1,
            ticks=ticks,
            ticks_source="synthetic_from_m1",
        )

        report = run_backtest(
            {
                "strategy": "multik",
                "ticker": "SBER",
                "mode": "m1_liquidity",
                "candleTimeframe": "M1",
                "strategies": ["ma_cross"],
                "useMa": True,
                "fastPeriod": 3,
                "slowPeriod": 7,
                "tradeMode": "both",
                "orderType": "market",
                "maxPositionPercent": 50,
                "adverseExitPercent": 0.8,
                "useTrailingStop": True,
                "useBreakeven": True,
                "breakevenPercent": 2.0,
                "initial_cash": 100000.0,
                "respect_moex_schedule": True,
            },
            dataset=dataset,
        )

        self.assertTrue(report["ok"])
        s = report["summary"]
        self.assertGreaterEqual(s["total_trades"], 1)
        reasons = s.get("exit_reasons", {})
        self.assertTrue(
            any(k in reasons for k in ("breakeven", "trailing_stop", "indicator")),
            f"Ожидалась причина закрытия, получено: {reasons}",
        )

    def test_multik_ticks_real_limit_partial_fill(self):
        wu_start = datetime(2026, 11, 10, 8, 0, 0, tzinfo=timezone.utc)
        wu_closes = [105.0 - i * 0.2 for i in range(25)]  # 105 -> 100.2
        warmup_m1 = _make_m1_candles_from_closes(wu_start, wu_closes, volume=3000, wick=0.05)

        test_start = wu_start + timedelta(minutes=25)
        test_closes = [100.5, 101.3, 102.2, 103.5, 104.8, 106.0, 105.0, 103.5, 101.8, 100.2]
        test_m1 = _make_m1_candles_from_closes(test_start, test_closes, volume=500, wick=0.1)

        # Мелкообъёмные реальные тики (~50..120 акций) с шагом 15 сек для проверки реального тикового прогона
        ticks: List[BacktestTick] = []
        base_ms = int(test_start.timestamp() * 1000)
        for i, c in enumerate(test_closes):
            for sub in range(4):
                ts_ms = base_ms + i * 60_000 + sub * 15_000
                p = round(c + (0.04 if sub in (1, 2) else 0.0), 2)
                dt_t = datetime.fromtimestamp(ts_ms / 1000.0, tz=timezone.utc)
                ticks.append(
                    BacktestTick(
                        ts_ms=ts_ms,
                        time=dt_t.strftime("%Y-%m-%dT%H:%M:%SZ"),
                        price=p,
                        quantity=80,
                        side="BUY" if i < 6 else "SELL",
                        trade_id=f"rt_{i}_{sub}",
                        is_synthetic=False,
                    )
                )

        dataset = HistoricalDataset(
            ticker="SBER",
            ticker_info=self.info,
            timeframe="M1",
            interval_minutes=1,
            start_dt_utc=test_start,
            end_dt_utc=test_start + timedelta(minutes=len(test_m1)),
            warmup_m1_candles=warmup_m1,
            m1_candles=test_m1,
            warmup_tf_candles=warmup_m1,
            tf_candles=test_m1,
            ticks=ticks,
            ticks_source="moex_iss_trades",
        )

        report = run_backtest(
            {
                "strategy": "multik",
                "ticker": "SBER",
                "mode": "ticks_real",
                "candleTimeframe": "M1",
                "strategies": ["ma_cross"],
                "useMa": True,
                "fastPeriod": 3,
                "slowPeriod": 6,
                "tradeMode": "long",
                "orderType": "limit",
                "maxPositionPercent": 50,
                "adverseExitPercent": 5.0,
                "initial_cash": 50000.0,
                "respect_moex_schedule": True,
            },
            dataset=dataset,
        )
        self.assertTrue(report["ok"])
        self.assertEqual(report["dataset"]["ticks_source"], "moex_iss_trades")
        self.assertGreaterEqual(report["summary"]["total_fills"], 1)

    def test_multik_candles_macd_and_rsi_enrichment(self):
        from trading_bot.candle_store import (
            calculate_macd_indicator,
            calculate_macd_series,
            calculate_rsi_indicator,
            calculate_rsi_series,
        )

        wu_start = datetime(2026, 11, 10, 4, 0, 0, tzinfo=timezone.utc)
        wu_closes = [100.0 + (i % 7) * 0.4 - i * 0.05 for i in range(45)]
        warmup_m1 = _make_m1_candles_from_closes(wu_start, wu_closes, volume=3000, wick=0.05)

        test_start = wu_start + timedelta(minutes=45)
        test_closes = [99.0, 99.6, 100.4, 101.2, 102.0, 101.5, 100.7, 99.9, 99.2, 100.1, 101.0]
        test_m1 = _make_m1_candles_from_closes(test_start, test_closes, volume=4000, wick=0.05)
        all_candles = warmup_m1 + test_m1

        macd_ser = calculate_macd_series(all_candles, fast=12, slow=26, signal=9)
        macd_last = calculate_macd_indicator(all_candles, fast=12, slow=26, signal=9)
        self.assertAlmostEqual(macd_ser["macd"][-1], macd_last["macd_line"], places=9)
        self.assertAlmostEqual(macd_ser["macd_signal"][-1], macd_last["signal_line"], places=9)
        self.assertAlmostEqual(macd_ser["macd_hist"][-1], macd_last["histogram"], places=9)

        rsi_ser = calculate_rsi_series(all_candles, period=14)
        rsi_last = calculate_rsi_indicator(all_candles, period=14)
        self.assertAlmostEqual(rsi_ser[-1], rsi_last, places=9)

        dataset = HistoricalDataset(
            ticker="SBER",
            ticker_info=self.info,
            timeframe="M1",
            interval_minutes=1,
            start_dt_utc=test_start,
            end_dt_utc=test_start + timedelta(minutes=len(test_m1)),
            warmup_m1_candles=warmup_m1,
            m1_candles=test_m1,
            warmup_tf_candles=warmup_m1,
            tf_candles=test_m1,
        )

        report = run_backtest(
            {
                "strategy": "multik",
                "ticker": "SBER",
                "mode": "m1_fast",
                "candleTimeframe": "M1",
                "strategies": ["macd", "rsi"],
                "useMa": False,
                "useMacd": True,
                "macdFast": 12,
                "macdSlow": 26,
                "macdSignal": 9,
                "useRsi": True,
                "rsiPeriod": 14,
                "rsiOverbought": 72,
                "rsiOversold": 28,
                "tradeMode": "both",
                "orderType": "market",
                "initial_cash": 100000.0,
                "respect_moex_schedule": False,
            },
            dataset=dataset,
        )

        self.assertTrue(report["ok"])
        self.assertEqual(report["summary"].get("rsi_overbought"), 72.0)
        self.assertEqual(report["summary"].get("rsi_oversold"), 28.0)
        last_candle = report["candles"][-1]
        self.assertNotIn("fast_ma", last_candle)
        self.assertNotIn("slow_ma", last_candle)
        self.assertAlmostEqual(last_candle["macd"], round(macd_last["macd_line"], 6), places=6)
        self.assertAlmostEqual(last_candle["macd_signal"], round(macd_last["signal_line"], 6), places=6)
        self.assertAlmostEqual(last_candle["macd_hist"], round(macd_last["histogram"], 6), places=6)
        self.assertAlmostEqual(last_candle["rsi"], round(rsi_last, 4), places=4)

    def test_antigeil_h1_ohlc_single_tf_cascade_and_no_freeze(self):
        """
        Вариант А: Antigeil в режиме tf_closed на чистых H1-свечах (без младшего ТФ и прогрева)
        должен проходить каскад усреднений -P% внутри бара, фиксировать TP без «заморозки»
        до конца свечи и учитывать длительность открытой позиции в max_hold_duration_hours.
        """
        start_dt = datetime(2026, 11, 10, 7, 0, 0, tzinfo=timezone.utc)  # 10:00 MSK
        h1_bars = [
            # Бар 0 (зелёный O->L->H->C): старт 100 -> пролив до 95.5 (каскад >= 2 шагов при P=1.5%) -> отскок до 101.5 (TP!) -> close 101.0 (новый цикл)
            {
                "time": (start_dt + timedelta(hours=0)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "open": 100.0,
                "high": 101.5,
                "low": 95.5,
                "close": 101.0,
                "volume": 50000,
            },
            # Бары 1..8: плавное снижение без отскока до TP, позиция остаётся открытой на конец теста
            *[
                {
                    "time": (start_dt + timedelta(hours=i)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "open": round(101.0 - (i - 1) * 0.6, 2),
                    "high": round(101.1 - (i - 1) * 0.6, 2),
                    "low": round(100.2 - i * 0.6, 2),
                    "close": round(100.4 - i * 0.6, 2),
                    "volume": 30000,
                }
                for i in range(1, 9)
            ],
        ]

        dataset = HistoricalDataset(
            ticker="SBER",
            ticker_info=self.info,
            timeframe="H1",
            interval_minutes=60,
            start_dt_utc=start_dt,
            end_dt_utc=start_dt + timedelta(hours=len(h1_bars)),
            warmup_m1_candles=[],
            m1_candles=h1_bars,
            warmup_tf_candles=[],
            tf_candles=h1_bars,
            sub_timeframe="H1",
            sub_interval_minutes=60,
            sub_tf_candles=[],
            sub_candles_by_main_time={},
            ticks=[],
            ticks_source="h1_ohlc",
        )

        report = run_backtest(
            {
                "strategy": "antigeil",
                "ticker": "SBER",
                "mode": "tf_closed",
                "timeframe": "H1",
                "warmup_bars": 0,
                "E": 50000.0,
                "P": 1.5,
                "Z": 0.8,
                "C": 0.8,
                "orderType": "market",
                "commission_rate": 0.0003,
            },
            dataset=dataset,
        )

        self.assertTrue(report["ok"])
        self.assertEqual(report["dataset"]["ticks_source"], "h1_ohlc")
        self.assertEqual(report["dataset"]["warmup_tf_count"], 0)
        s = report["summary"]
        # Внутри бара 0 прошёл каскад усреднений (минимум 2 шага на падении -4.5%) и закрылся цикл по TP
        self.assertGreaterEqual(s["cycles_completed"], 1)
        self.assertGreaterEqual(s["max_step_reached"], 2)
        # На конец теста осталась открытая позиция, и max_hold_duration_hours учитывает её длительность (~7-8 ч)
        self.assertIsNotNone(s["open_position_at_end"])
        self.assertGreaterEqual(s["max_hold_duration_hours"], 6.0)
        self.assertGreater(s["cycles_per_month"], 0.0)
        warn_codes = [w["code"] for w in report.get("warnings", [])]
        self.assertIn("antigeil_h1_stress_test", warn_codes)

    def test_enrich_longbot_trades_partial_tp_and_commission_dedup(self):
        """
        Проверяет, что _enrich_longbot_trades:
          1) не умножает комиссию при нескольких частичных исполнениях одного orderId;
          2) корректно сохраняет остаток позиции при частичном TP (Вариант Б).
        """
        from trading_bot.backtest_engine import _enrich_longbot_trades

        t0 = 1_700_000_000_000
        fills_log = [
            {"order_id": "ord_b1", "client_order_id": "cid_b1", "quantity": 5, "commission": 1.5, "ts_ms": t0},
            {"order_id": "ord_b1", "client_order_id": "cid_b1", "quantity": 5, "commission": 1.5, "ts_ms": t0 + 1000},
            {"order_id": "ord_tp1", "client_order_id": "cid_tp1", "quantity": 4, "commission": 1.2, "ts_ms": t0 + 3_600_000},
            {"order_id": "ord_tp2", "client_order_id": "cid_tp2", "quantity": 6, "commission": 1.8, "ts_ms": t0 + 7_200_000},
        ]
        raw_trades = [
            {"orderId": "ord_b1", "side": "BUY", "tradeType": "start", "quantity": 5, "price": 100.0, "step": 0, "createdAt": "2026-11-10T07:00:00Z"},
            {"orderId": "ord_b1", "side": "BUY", "tradeType": "start", "quantity": 5, "price": 100.0, "step": 0, "createdAt": "2026-11-10T07:00:01Z"},
            {"orderId": "ord_tp1", "side": "SELL", "tradeType": "take_profit_partial", "quantity": 4, "price": 102.0, "step": 0, "createdAt": "2026-11-10T08:00:00Z"},
            {"orderId": "ord_tp2", "side": "SELL", "tradeType": "take_profit", "quantity": 6, "price": 103.0, "step": 0, "createdAt": "2026-11-10T09:00:00Z"},
        ]

        enriched, closed, open_ts = _enrich_longbot_trades(raw_trades, fills_log)

        # Комиссия по двум частям ord_b1 должна быть 1.5 + 1.5 = 3.0 (а не 3.0 + 3.0 = 6.0)
        self.assertAlmostEqual(enriched[0]["commission"], 1.5, places=4)
        self.assertAlmostEqual(enriched[1]["commission"], 1.5, places=4)
        self.assertEqual(len(closed), 2)
        self.assertIsNone(open_ts)

        # Первый выход — частичный TP (4 из 10 шт.)
        self.assertTrue(closed[0]["is_partial"])
        self.assertEqual(closed[0]["exit_reason"], "take_profit_partial")
        self.assertAlmostEqual(closed[0]["entry_price"], 100.0, places=4)
        # Пропорциональная комиссия входа: 3.0 * (4/10) = 1.2 + выход 1.2 = 2.4
        self.assertAlmostEqual(closed[0]["commission"], 2.4, places=4)
        self.assertAlmostEqual(closed[0]["pnl_rub"], (102.0 - 100.0) * 4 - 2.4, places=2)

        # Второй выход — финальное закрытие остатка (6 шт.) с сохранением себестоимости 100.0
        self.assertFalse(closed[1]["is_partial"])
        self.assertEqual(closed[1]["exit_reason"], "take_profit")
        self.assertAlmostEqual(closed[1]["entry_price"], 100.0, places=4)
        # Пропорциональная комиссия входа: 3.0 * (6/10) = 1.8 + выход 1.8 = 3.6
        self.assertAlmostEqual(closed[1]["commission"], 3.6, places=4)
        self.assertAlmostEqual(closed[1]["pnl_rub"], (103.0 - 100.0) * 6 - 3.6, places=2)
        # Суммарная комиссия по закрытым частям == суммарной комиссии всех fills (3.0 + 1.2 + 1.8 = 6.0)
        self.assertAlmostEqual(closed[0]["commission"] + closed[1]["commission"], 6.0, places=4)


if __name__ == "__main__":
    unittest.main()


