# -*- coding: utf-8 -*-
"""
Unit-тесты для Этапа 1: математическое ядро Волновой теории Эллиотта (trading_bot/elliott_wave.py)
по методичке Trader Evolution (guide-elliott-wave-theory и /elliott-tabs).
"""

import os
import sys
import unittest
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from trading_bot.candle_store import CandleStore
from trading_bot.elliott_wave import (
    ClusterConfirmationDetector,
    ElliottTabsValidator,
    ElliottWaveTracker,
    FibonacciClusterEngine,
    OrthodoxPivotDetector,
    WavePivot,
)
from trading_bot.strategies import StrategyType


def make_pivot(idx: int, kind: str, price: float, macd_val: float = 0.0, truncated: bool = False) -> WavePivot:
    return WavePivot(
        index=idx,
        bar_key=f"2026-01-01T00:{idx:02d}:00Z",
        kind=kind,
        extremum_price=price,
        orthodox_price=price,
        close_price=price,
        macd_val=macd_val,
        macd_hist=macd_val * 0.5,
        is_truncated=truncated,
    )


def build_synthetic_candles_from_waypoints(
    waypoints: List[float],
    steps_per_leg: int = 5,
    start_dt: Optional[datetime] = None,
    tf_minutes: int = 5,
) -> List[Dict[str, Any]]:
    """Генерирует серию OHLCV свечей, плавно проходящих через заданные ценовые экстремумы."""
    candles: List[Dict[str, Any]] = []
    base_dt = start_dt or datetime(2026, 6, 1, 7, 0, 0, tzinfo=timezone.utc)
    bar_idx = 0

    for leg_i in range(len(waypoints) - 1):
        p_start = waypoints[leg_i]
        p_end = waypoints[leg_i + 1]
        is_up = p_end >= p_start
        for s in range(1, steps_per_leg + 1):
            frac_prev = (s - 1) / float(steps_per_leg)
            frac_curr = s / float(steps_per_leg)
            o_p = p_start + (p_end - p_start) * frac_prev
            c_p = p_start + (p_end - p_start) * frac_curr
            if is_up:
                h_p = c_p if s == steps_per_leg else max(o_p, c_p) * 1.001
                l_p = min(o_p, c_p) * 0.999
            else:
                l_p = c_p if s == steps_per_leg else min(o_p, c_p) * 0.999
                h_p = max(o_p, c_p) * 1.001

            dt_str = (base_dt + timedelta(minutes=tf_minutes * bar_idx)).strftime("%Y-%m-%dT%H:%M:%SZ")
            candles.append(
                {
                    "time": dt_str,
                    "open": round(o_p, 4),
                    "high": round(h_p, 4),
                    "low": round(l_p, 4),
                    "close": round(c_p, 4),
                    "volume": 1000 + s * 50,
                }
            )
            bar_idx += 1

    return candles


class TestElliottWaveStage1(unittest.TestCase):
    def test_strategy_type_and_candle_store_capacity(self):
        self.assertEqual(StrategyType.ELLIOTT_WAVE, "elliott_wave")
        store = CandleStore()
        self.assertEqual(store._max, 600)

    def test_impulse_5wave_validation_and_rules(self):
        # Классический бычий импульс:
        # W1: 100 -> 110 (+10), W2: 110 -> 103.82 (-6.18, 61.8%), W3: 103.82 -> 120 (+16.18, 161.8%),
        # W4: 120 -> 113.82 (-6.18, 38.2% от W3, > 110 вершины W1), W5: 113.82 -> 123.82 (+10, 100% от W1)
        pivots = [
            make_pivot(0, "low", 100.0, macd_val=-0.5),
            make_pivot(1, "high", 110.0, macd_val=1.2),
            make_pivot(2, "low", 103.82, macd_val=0.3),
            make_pivot(3, "high", 120.0, macd_val=3.5),  # Пик MACD на 3-й волне
            make_pivot(4, "low", 113.82, macd_val=0.8),
            make_pivot(5, "high", 123.82, macd_val=1.9),  # Дивергенция на 5-й волне (1.9 < 3.5)
        ]
        res = ElliottTabsValidator.validate_impulse_5wave(pivots)
        self.assertIsNotNone(res)
        self.assertTrue(res.is_valid)
        self.assertEqual(res.direction, "up")
        self.assertEqual(res.extended_wave, "W3")
        self.assertEqual(res.alternation_expected, "deep_w2_flat_w4")

        # Проверка нарушения правила: Волна 4 заходит в зону Волны 1 (109.0 < 110.0)
        bad_pivots_overlap = list(pivots)
        bad_pivots_overlap[4] = make_pivot(4, "low", 109.0)
        res_bad = ElliottTabsValidator.validate_impulse_5wave(bad_pivots_overlap)
        self.assertFalse(res_bad.is_valid)
        self.assertFalse(res_bad.checklist["wave4_no_overlap_wave1"])

        # Проверка нарушения правила: Волна 3 самая короткая (W1=15, W3=8, W5=12)
        bad_pivots_w3_short = [
            make_pivot(0, "low", 100.0),
            make_pivot(1, "high", 115.0),
            make_pivot(2, "low", 110.0),
            make_pivot(3, "high", 118.0),
            make_pivot(4, "low", 116.0),
            make_pivot(5, "high", 128.0),
        ]
        res_short = ElliottTabsValidator.validate_impulse_5wave(bad_pivots_w3_short)
        self.assertFalse(res_short.is_valid)
        self.assertFalse(res_short.checklist["wave3_not_shortest"])

    def test_contracting_and_expanding_diagonals(self):
        # Сужающаяся диагональ вверх: 4 заходит в зону 1, и |W3| < |W1|, |W4| < |W2|, |W5| < |W3|
        # W1: 100 -> 120 (len=20)
        # W2: 120 -> 108 (len=12)
        # W3: 108 -> 123 (len=15 < 20, пробивает 120)
        # W4: 123 -> 115 (len=8 < 12, заходит ниже 120 в зону W1!)
        # W5: 115 -> 126 (len=11 < 15, пробивает 123)
        contracting_pivots = [
            make_pivot(0, "low", 100.0),
            make_pivot(1, "high", 120.0),
            make_pivot(2, "low", 108.0),
            make_pivot(3, "high", 123.0),
            make_pivot(4, "low", 115.0),
            make_pivot(5, "high", 126.0),
        ]
        diag_res = ElliottTabsValidator.validate_diagonal(contracting_pivots, diagonal_role="ending")
        self.assertIsNotNone(diag_res)
        self.assertTrue(diag_res.is_valid)
        self.assertEqual(diag_res.sub_type, "contracting")

        # Расширяющаяся диагональ: |W3| > |W1|, |W4| > |W2|, |W5| > |W3| и W4 перекрывает W1
        # W1: 100 -> 110 (len=10)
        # W2: 110 -> 104 (len=6)
        # W3: 104 -> 118 (len=14 > 10)
        # W4: 118 -> 108 (len=10 > 6, 108 <= 110 перекрывает W1, но > 104)
        # W5: 108 -> 126 (len=18 > 14)
        expanding_pivots = [
            make_pivot(0, "low", 100.0),
            make_pivot(1, "high", 110.0),
            make_pivot(2, "low", 104.0),
            make_pivot(3, "high", 118.0),
            make_pivot(4, "low", 108.0),
            make_pivot(5, "high", 126.0),
        ]
        exp_res = ElliottTabsValidator.validate_diagonal(expanding_pivots, diagonal_role="leading")
        self.assertIsNotNone(exp_res)
        self.assertTrue(exp_res.is_valid)
        self.assertEqual(exp_res.sub_type, "expanding")

    def test_zigzag_and_flats_expanded_vs_running(self):
        # 1. Нисходящий Зигзаг A-B-C:
        # 0: 120 (high) -> A: 110 (low, len=10) -> B: 116.18 (high, не бьёт 120) -> C: 106.18 (low, бьёт 110, C=A=10)
        zz_pivots = [
            make_pivot(0, "high", 120.0),
            make_pivot(1, "low", 110.0, macd_val=-2.5),
            make_pivot(2, "high", 116.18, macd_val=-0.4),
            make_pivot(3, "low", 106.18, macd_val=-1.4),
        ]
        zz = ElliottTabsValidator.validate_zigzag_or_double_zigzag(zz_pivots)
        self.assertIsNotNone(zz)
        self.assertTrue(zz.is_valid)
        self.assertEqual(zz.pattern_type, "zigzag")
        self.assertEqual(zz.direction, "down")

        # 2. Расширенный флет (Expanded Flat): B пробивает начало A (123 > 120), C пробивает конец A (106 < 110)
        exp_flat_pivots = [
            make_pivot(0, "high", 120.0),
            make_pivot(1, "low", 110.0),
            make_pivot(2, "high", 123.0),
            make_pivot(3, "low", 106.82),
        ]
        ef = ElliottTabsValidator.validate_flat(exp_flat_pivots)
        self.assertIsNotNone(ef)
        self.assertTrue(ef.is_valid)
        self.assertEqual(ef.sub_type, "expanded_flat")
        self.assertTrue(ef.pivots[2].is_b_overshoot)

        # 3. Бегущий флет (Running Flat): B пробивает начало A (124 > 120), C НЕ пробивает конец A (112 > 110, но < 120)
        run_flat_pivots = [
            make_pivot(0, "high", 120.0),
            make_pivot(1, "low", 110.0),
            make_pivot(2, "high", 124.0),
            make_pivot(3, "low", 112.5),
        ]
        rf = ElliottTabsValidator.validate_flat(run_flat_pivots)
        self.assertIsNotNone(rf)
        self.assertTrue(rf.is_valid)
        self.assertEqual(rf.sub_type, "running_flat")

    def test_triangle_symmetrical_and_expanding(self):
        # Симметричный треугольник после бычьего импульса (p0=high 130, A=118, B=127, C=120, D=125, E=121.5)
        tri_pivots = [
            make_pivot(0, "high", 130.0),
            make_pivot(1, "low", 118.0),
            make_pivot(2, "high", 127.0),
            make_pivot(3, "low", 120.5),
            make_pivot(4, "high", 125.0),
            make_pivot(5, "low", 122.0),
        ]
        tri = ElliottTabsValidator.validate_triangle(tri_pivots)
        self.assertIsNotNone(tri)
        self.assertTrue(tri.is_valid)
        self.assertEqual(tri.sub_type, "symmetrical_triangle")
        self.assertEqual(tri.direction, "up")

    def test_fibonacci_cluster_engine_and_macd_divergence(self):
        engine = FibonacciClusterEngine(cluster_tolerance_pct=0.6)
        # Для Волны 3: W1 от 100 до 110, W2 откатила ровно на 61.8% к 103.82.
        # 1) Расширение импульса 161.8% от W1 (len=10) от точки W2 (103.82) -> 103.82 + 16.18 = 120.00
        # 2) Сетка импульса по коррекции W2 (span = 110 - 103.82 = 6.18) на 261.8% -> 103.82 + 6.18 * 2.618 = 120.00!
        # Оба метода Фибоначчи идеально сходятся в кластере 120.00!
        ext_lvls = engine.calc_impulse_extension(100.0, 110.0, 103.82, target_wave="W3")
        grid_lvls = engine.calc_impulse_grid_across_correction(110.0, 103.82, target_wave="W3")
        clusters = engine.build_clusters(ext_lvls + grid_lvls, target_wave="W3", role="exit")

        self.assertTrue(len(clusters) > 0)
        primary = clusters[0]
        self.assertTrue(primary.is_primary)
        self.assertEqual(primary.distinct_sources_count, 2)
        self.assertAlmostEqual(primary.center_price, 120.0, delta=0.1)
        self.assertTrue(primary.contains_price(120.0))

        # Проверка дивергенции MACD между Волной 3 и Волной 5
        p3 = make_pivot(3, "high", 120.0, macd_val=3.8)
        p5 = make_pivot(5, "high", 125.0, macd_val=1.7)
        div_ok, div_msg = ClusterConfirmationDetector.check_wave_macd_divergence(p3, p5, direction="up")
        self.assertTrue(div_ok)
        self.assertIn("Медвежья дивергенция MACD", div_msg)

    def test_elliott_wave_tracker_end_to_end_on_candles(self):
        # Формируем свечную историю завершения Волны 2 в кластере 61.8% (100 -> 110 -> 103.82) и разворот вверх
        candles = build_synthetic_candles_from_waypoints([100.0, 110.0, 103.82], steps_per_leg=6)
        # Добавим разворотный бычий бар с поглощением на выходе из кластера 103.82
        last_dt = datetime(2026, 6, 1, 8, 30, 0, tzinfo=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        candles.append(
            {
                "time": last_dt,
                "open": 103.80,
                "high": 104.95,
                "low": 103.75,
                "close": 104.90,
                "volume": 2500,
            }
        )

        tracker = ElliottWaveTracker(zigzag_pct=1.5, pivot_bars=2, cluster_tolerance_pct=0.6)
        status = tracker.update(candles)

        self.assertIsNotNone(status["pattern_type"])
        self.assertEqual(status["trend_state"], "BUY")
        self.assertEqual(status["signal"], "BUY")
        self.assertTrue(len(status["pivots"]) >= 3)


class TestElliottWaveStage2BotIntegration(unittest.TestCase):
    def test_mabot_elliott_wave_signals_bias_and_state_json(self):
        import json
        import os
        import tempfile
        from tests.test_trading_core import FakeBrokerAdapter
        from trading_bot.ma_bot import MABot

        fake = FakeBrokerAdapter(price=104.90)
        candles = build_synthetic_candles_from_waypoints([100.0, 110.0, 103.82], steps_per_leg=6)
        last_dt = datetime(2026, 6, 1, 8, 30, 0, tzinfo=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        candles.append(
            {
                "time": last_dt,
                "open": 103.80,
                "high": 104.95,
                "low": 103.75,
                "close": 104.90,
                "volume": 2500,
            }
        )
        fake.get_candles = lambda ticker, interval_minutes=5, count=100: list(candles)

        with tempfile.TemporaryDirectory() as tmpdir:
            bot = MABot(
                refresh_token="test_tok",
                ticker="SBER",
                workdir=tmpdir,
                adapter=fake,
                broker="bcs",
                strategies=["elliott_wave"],
                use_ma=False,
                use_elliott=True,
                elliott_zigzag_pct=1.5,
                elliott_pivot_bars=2,
                elliott_cluster_tolerance_pct=0.6,
                use_bias=True,
                use_candle_subscription=False,
                closed_candles_only=True,
            )

            self.assertTrue(bot.use_elliott)
            self.assertEqual(bot.store._max, 600)
            # При старте защёлка сигнала должна быть сброшена, а фаза тренда для Bias должна быть BUY
            self.assertIsNone(bot.check_signal())
            self.assertEqual(bot.get_strategy_trend_states().get("elliott_wave"), "BUY")
            self.assertEqual(bot.check_initial_bias_signal(), "BUY")

            # Проверяем сохранение телеметрии Эллиотта в state.json
            state_path = os.path.join(tmpdir, "state.json")
            self.assertTrue(os.path.exists(state_path))
            with open(state_path, "r", encoding="utf-8") as f:
                saved = json.load(f)
            m_state = saved.get("multik_state") or {}
            self.assertTrue(m_state.get("use_elliott"))
            self.assertEqual(m_state.get("elliott_zigzag_pct"), 1.5)
            ew_snap = m_state.get("elliott")
            self.assertIsInstance(ew_snap, dict)
            self.assertEqual(ew_snap.get("trend_state"), "BUY")
            self.assertIsNotNone(ew_snap.get("pattern_type"))

            # Проверяем срабатывание нового сигнала при приходе закрытых свечей начала Волны 3 (учёт pivot_bars=2)
            bot.apply_closed_candle(
                {
                    "time": datetime(2026, 6, 1, 8, 35, 0, tzinfo=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "open": 104.90,
                    "high": 107.80,
                    "low": 104.85,
                    "close": 107.60,
                    "volume": 2800,
                }
            )
            bot.apply_closed_candle(
                {
                    "time": datetime(2026, 6, 1, 8, 40, 0, tzinfo=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "open": 107.60,
                    "high": 111.20,
                    "low": 107.50,
                    "close": 111.10,
                    "volume": 3200,
                }
            )
            self.assertEqual(bot.check_signal(), "BUY")

    def test_futures_bot_inherits_elliott_wave_and_combiner_modes(self):
        import json
        import os
        import tempfile
        from unittest.mock import patch
        from tests.test_trading_core import FakeBrokerAdapter
        from trading_bot.futures_bot import FuturesBot

        fake = FakeBrokerAdapter(price=104.90)
        candles = build_synthetic_candles_from_waypoints([100.0, 110.0, 103.82], steps_per_leg=6)
        last_dt = datetime(2026, 6, 1, 8, 30, 0, tzinfo=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        candles.append(
            {
                "time": last_dt,
                "open": 103.80,
                "high": 104.95,
                "low": 103.75,
                "close": 104.90,
                "volume": 2500,
            }
        )
        fake.get_candles = lambda ticker, interval_minutes=5, count=100: list(candles)

        with tempfile.TemporaryDirectory() as tmpdir, patch(
            "trading_bot.futures_bot.get_futures_spec_moex",
            return_value={
                "step_price": 1.0,
                "initial_margin_buy": 5000.0,
                "initial_margin_sell": 5000.0,
                "expiration_date": "2026-12-17",
                "price_step": 0.01,
                "price_scale": 2,
                "basic_asset": "USD",
            },
        ):
            fbot = FuturesBot(
                refresh_token="test_tok",
                ticker="SiZ6",
                workdir=tmpdir,
                adapter=fake,
                broker="bcs",
                strategies=["elliott_wave", "ma_cross"],
                signal_combine_mode="weighted",
                strategy_weights={"elliott_wave": 2.0, "ma_cross": 1.0},
                use_ma=True,
                fast_period=3,
                slow_period=7,
                use_elliott=True,
                elliott_zigzag_pct=1.5,
                elliott_pivot_bars=2,
                use_candle_subscription=False,
                closed_candles_only=True,
                fallback_step_price=1.0,
                fallback_initial_margin=5000.0,
            )

            self.assertTrue(fbot.use_elliott)
            self.assertEqual(fbot.bot_type, "futures")
            self.assertEqual(fbot.get_strategy_trend_states().get("elliott_wave"), "BUY")

            state_path = os.path.join(tmpdir, "state.json")
            with open(state_path, "r", encoding="utf-8") as f:
                saved = json.load(f)
            self.assertEqual(saved.get("bot_type"), "futures")
            self.assertTrue((saved.get("multik_state") or {}).get("use_elliott"))
            self.assertIsNotNone((saved.get("multik_state") or {}).get("elliott"))


class TestElliottWaveStage3Integration(unittest.TestCase):
    def test_multik_and_futures_runners_cli_elliott_params(self):
        import tempfile
        from unittest.mock import patch
        import multik_runner
        import futures_runner
        from tests.test_trading_core import FakeBrokerAdapter

        captured_bots = []

        def _capture_run(self):
            captured_bots.append(self)

        with tempfile.TemporaryDirectory() as tmpdir:
            fake_adapter = FakeBrokerAdapter(price=105.0)
            with patch("multik_runner.ExchangeAdapterFactory.create", return_value=fake_adapter), \
                 patch("trading_bot.ma_bot.MABot.run", _capture_run), \
                 patch.object(
                     sys,
                     "argv",
                     [
                         "multik_runner.py",
                         "--bot-id", "ew_cli_1",
                         "--ticker", "SBER",
                         "--workdir", tmpdir,
                         "--broker", "paper",
                         "--strategies", "elliott_wave",
                         "--use-elliott",
                         "--elliott-zigzag-pct", "1.25",
                         "--elliott-pivot-bars", "2",
                         "--elliott-cluster-tolerance-pct", "0.6",
                         "--no-elliott-require-confirmation",
                     ],
                 ):
                multik_runner.main()

            self.assertEqual(len(captured_bots), 1)
            mbot = captured_bots[0]
            self.assertTrue(mbot.use_elliott)
            self.assertFalse(mbot.use_ma)
            self.assertAlmostEqual(mbot.elliott_zigzag_pct, 1.25, places=4)
            self.assertEqual(mbot.elliott_pivot_bars, 2)
            self.assertAlmostEqual(mbot.elliott_cluster_tolerance_pct, 0.6, places=4)
            self.assertFalse(mbot.elliott_require_confirmation)

        captured_bots.clear()
        with tempfile.TemporaryDirectory() as tmpdir2:
            fake_adapter = FakeBrokerAdapter(price=105.0)
            with patch("multik_runner.ExchangeAdapterFactory.create", return_value=fake_adapter), \
                 patch("trading_bot.futures_bot.get_futures_spec_moex", return_value=None), \
                 patch("trading_bot.ma_bot.MABot.run", _capture_run), \
                 patch.object(
                     sys,
                     "argv",
                     [
                         "futures_runner.py",
                         "--bot-id", "ew_fut_cli_1",
                         "--ticker", "SiZ6",
                         "--workdir", tmpdir2,
                         "--broker", "paper",
                         "--strategies", "elliott_wave,macd",
                         "--elliott-zigzag-pct", "0.95",
                         "--elliott-pivot-bars", "4",
                         "--fallback-step-price", "1.0",
                         "--fallback-initial-margin", "5000.0",
                     ],
                 ):
                futures_runner.main()

            self.assertEqual(len(captured_bots), 1)
            fbot = captured_bots[0]
            self.assertEqual(fbot.bot_type, "futures")
            self.assertTrue(fbot.use_elliott)
            self.assertTrue(fbot.use_macd)
            self.assertAlmostEqual(fbot.elliott_zigzag_pct, 0.95, places=4)
            self.assertEqual(fbot.elliott_pivot_bars, 4)
            self.assertTrue(fbot.elliott_require_confirmation)

    def test_robot_host_api_config_to_spec_and_factory_signature(self):
        import tempfile
        import robot_host

        with tempfile.TemporaryDirectory() as tmpdir:
            mods = robot_host.RobotModules(ROOT_DIR, need_ma=True, need_mg=False, need_futures=True)
            gate = robot_host.StartGate()

            for bot_type, ticker in (("multik", "SBER"), ("futures", "RIM6")):
                cfg = {
                    "id": f"ew_host_{bot_type}",
                    "botType": bot_type,
                    "ticker": ticker,
                    "broker": "paper",
                    "timeframe": "M15",
                    "strategies": ["elliott_wave", "ma_cross"],
                    "signalCombineMode": "weighted",
                    "strategyWeights": {"elliott_wave": 2, "ma_cross": 1},
                    "useElliott": True,
                    "elliottZigzagPct": 1.1,
                    "elliottPivotBars": 2,
                    "elliottClusterTolerancePct": 0.55,
                    "elliottRequireConfirmation": False,
                }
                client_cfg, spec = robot_host.api_config_to_robot_spec(cfg, token="", base_dir=tmpdir)
                params = spec["params"]
                self.assertTrue(params["use_elliott"])
                self.assertAlmostEqual(params["elliott_zigzag_pct"], 1.1, places=4)
                self.assertEqual(params["elliott_pivot_bars"], 2)
                self.assertAlmostEqual(params["elliott_cluster_tolerance_pct"], 0.55, places=4)
                self.assertFalse(params["elliott_require_confirmation"])

                ctx = robot_host.ClientContext(client_cfg, token="", base_dir=tmpdir, share_adapter=False, mods=mods)
                # RobotRunner.__init__ validates all params via inspect.signature(orig_cls.__init__)
                runner = robot_host.RobotRunner(ctx, spec, mods, gate, tmpdir)
                self.assertEqual(runner.type, "futures" if bot_type == "futures" else "ma")

    def test_backtest_engine_elliott_multik_and_futures(self):
        import json
        from unittest.mock import patch
        from trading_bot.adapters.base import TickerInfo
        from trading_bot.backtest_data import HistoricalDataset
        from trading_bot.backtest_engine import run_backtest

        # 1. Прогрев (0->1->2) + тестовый период (продолжение 3->4->5 + откат), M1 свечи
        wu_candles = build_synthetic_candles_from_waypoints(
            [100.0, 110.0, 103.82],
            steps_per_leg=6,
            start_dt=datetime(2026, 11, 10, 4, 0, tzinfo=timezone.utc),
            tf_minutes=1,
        )
        test_start = datetime(2026, 11, 10, 4, 15, tzinfo=timezone.utc)
        test_candles = build_synthetic_candles_from_waypoints(
            [103.82, 112.0, 118.0, 113.0, 121.0, 114.0],
            steps_per_leg=6,
            start_dt=test_start,
            tf_minutes=1,
        )

        # Проверяем дефолтный warmup_bars=600 при автоматической загрузке датасета для Elliott
        captured_warmup = {}

        def _fake_load_dataset(*args, **kwargs):
            captured_warmup["warmup_bars"] = kwargs.get("warmup_bars")
            return HistoricalDataset(
                ticker="SBER",
                ticker_info=TickerInfo(ticker="SBER", lot_size=1, price_step=0.01, price_scale=2),
                timeframe="M1",
                interval_minutes=1,
                start_dt_utc=test_start,
                end_dt_utc=test_start + timedelta(minutes=len(test_candles)),
                warmup_m1_candles=wu_candles,
                m1_candles=test_candles,
                warmup_tf_candles=wu_candles,
                tf_candles=test_candles,
            )

        with patch("trading_bot.backtest_engine.BacktestDataProvider.load_dataset", side_effect=_fake_load_dataset):
            report_m = run_backtest(
                {
                    "strategy": "multik",
                    "ticker": "SBER",
                    "mode": "tf_closed",
                    "candleTimeframe": "M1",
                    "strategies": ["elliott_wave"],
                    "useElliott": True,
                    "elliottZigzagPct": 1.5,
                    "elliottPivotBars": 2,
                    "elliottClusterTolerancePct": 0.6,
                    "elliottRequireConfirmation": False,
                    "tradeMode": "both",
                    "orderType": "market",
                    "adverseExitPercent": 2.5,
                    "initial_cash": 100000.0,
                    "respect_moex_schedule": False,
                }
            )

        self.assertEqual(captured_warmup.get("warmup_bars"), 600)
        self.assertTrue(report_m["ok"])
        self.assertEqual(report_m["strategy"], "multik")
        self.assertTrue(report_m["summary"].get("use_elliott"))
        self.assertIsNotNone(report_m["summary"].get("elliott"))
        self.assertIn("elliott", report_m)
        self.assertTrue(len(report_m["elliott"].get("pivots", [])) >= 3)
        self.assertGreaterEqual(report_m["summary"]["total_fills"], 1)
        json.dumps(report_m, ensure_ascii=False)

        # 2. Futures (m1_fast режим) с Elliott Wave
        fut_ds = HistoricalDataset(
            ticker="RIM6",
            ticker_info=TickerInfo(
                ticker="RIM6",
                class_code="SPBFUT",
                lot_size=1,
                price_step=10.0,
                price_scale=0,
                can_short=True,
                step_price=18.45,
                initial_margin_buy=15000.0,
                initial_margin_sell=15000.0,
                expiration_date="2026-12-17",
            ),
            timeframe="M1",
            interval_minutes=1,
            start_dt_utc=test_start,
            end_dt_utc=test_start + timedelta(minutes=len(test_candles)),
            warmup_m1_candles=wu_candles,
            m1_candles=test_candles,
            warmup_tf_candles=wu_candles,
            tf_candles=test_candles,
        )
        report_f = run_backtest(
            {
                "strategy": "futures",
                "ticker": "RIM6",
                "classCode": "SPBFUT",
                "mode": "m1_fast",
                "candleTimeframe": "M1",
                "strategies": ["elliott_wave"],
                "useElliott": True,
                "elliottZigzagPct": 1.5,
                "elliottPivotBars": 2,
                "elliottRequireConfirmation": False,
                "tradeMode": "both",
                "orderType": "market",
                "adverseExitPercent": 5.0,
                "initial_cash": 100000.0,
                "respect_moex_schedule": False,
            },
            dataset=fut_ds,
        )
        self.assertTrue(report_f["ok"])
        self.assertEqual(report_f["strategy"], "futures")
        self.assertTrue(report_f["summary"].get("use_elliott"))
        self.assertIsNotNone(report_f["summary"].get("elliott"))
        self.assertGreaterEqual(report_f["summary"]["total_fills"], 1)
        json.dumps(report_f, ensure_ascii=False)


if __name__ == "__main__":
    unittest.main()
