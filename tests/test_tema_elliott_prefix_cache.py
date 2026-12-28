# -*- coding: utf-8 -*-
"""
Тесты Stage 6:
1. Bit-for-bit эквивалентность кэшированных calculate_tema_series и calculate_macd_series
   относительно полных эталонных расчётов (_calculate_tema_series_full, _calculate_macd_series_full)
   на растущих префиксах, обновлении последнего бара, сдвигах окна и в многопоточном режиме.
2. Корректность мемоизации ElliottWaveTracker.update() и сохранение дедупликации сигналов.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json
import math
import random
import subprocess
import sys
import unittest
from typing import Any, Dict, List

from trading_bot.candle_store import (
    _SERIES_CACHE,
    _SERIES_LOCK,
    _calculate_macd_series_full,
    _calculate_tema_series_full,
    calculate_macd_series,
    calculate_tema_series,
)
from trading_bot.elliott_wave import ElliottWaveTracker


def _make_random_candles(count: int, seed: int = 42, start_price: float = 280.0) -> List[Dict[str, Any]]:
    rng = random.Random(seed)
    base_dt = datetime(2025, 1, 10, 7, 0, tzinfo=timezone.utc)
    price = start_price
    out: List[Dict[str, Any]] = []
    for i in range(count):
        delta = rng.uniform(-3.2, 3.3)
        o = max(10.0, price)
        c = max(10.0, o + delta)
        h = max(o, c) + rng.uniform(0.0, 1.8)
        l = max(1.0, min(o, c) - rng.uniform(0.0, 1.8))
        vol = rng.randint(500, 25000)
        out.append(
            {
                "time": (base_dt + timedelta(minutes=10 * i)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "open": round(o, 4),
                "high": round(h, 4),
                "low": round(l, 4),
                "close": round(c, 4),
                "volume": vol,
            }
        )
        price = c
    return out


def _make_wave_candles(count: int = 180) -> List[Dict[str, Any]]:
    """Генерирует серию с отчётливыми волнами/разворотами для ElliottWaveTracker."""
    base_dt = datetime(2025, 3, 1, 7, 0, tzinfo=timezone.utc)
    out: List[Dict[str, Any]] = []
    for i in range(count):
        # Комбинация тренда и гармонических волн с достаточно крупной амплитудой (> 2%)
        base = 200.0 + 0.25 * i + 14.0 * math.sin(i / 6.5) + 5.0 * math.sin(i / 2.4)
        o = base - 0.4
        c = base + 0.4 * math.cos(i / 3.0)
        h = max(o, c) + 1.2
        l = min(o, c) - 1.2
        out.append(
            {
                "time": (base_dt + timedelta(hours=i)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "open": round(o, 4),
                "high": round(h, 4),
                "low": round(l, 4),
                "close": round(c, 4),
                "volume": 1000 + (i % 7) * 250,
            }
        )
    return out


class TemaAndMacdSeriesCacheTest(unittest.TestCase):
    def setUp(self) -> None:
        with _SERIES_LOCK:
            _SERIES_CACHE.clear()

    def test_tema_series_growing_prefix_bit_exact(self) -> None:
        candles = _make_random_candles(220, seed=101)
        for period in (1, 5, 9, 21):
            for n in range(1, len(candles) + 1):
                prefix = candles[:n]
                cached = calculate_tema_series(prefix, period=period)
                ref = _calculate_tema_series_full(prefix, period=period)
                self.assertEqual(
                    cached,
                    ref,
                    f"TEMA mismatch at period={period}, n={n}",
                )

    def test_tema_series_last_bar_update_and_exact_repeat(self) -> None:
        candles = _make_random_candles(120, seed=202)
        prefix = [dict(c) for c in candles[:90]]
        first = calculate_tema_series(prefix, period=9)
        exact_repeat = calculate_tema_series(prefix, period=9)
        self.assertEqual(first, exact_repeat)
        self.assertEqual(first, _calculate_tema_series_full(prefix, period=9))

        # Мутация цены закрытия последнего бара при неизменной длине
        for new_close in (prefix[-1]["close"] + 4.5, prefix[-1]["close"] - 7.25):
            mutated = [dict(c) for c in prefix]
            mutated[-1]["close"] = new_close
            cached = calculate_tema_series(mutated, period=9)
            ref = _calculate_tema_series_full(mutated, period=9)
            self.assertEqual(cached, ref)

    def test_tema_series_sliding_window_shift(self) -> None:
        candles = _make_random_candles(160, seed=303)
        win = 70
        for start in range(0, len(candles) - win + 1, 3):
            window = candles[start : start + win]
            self.assertEqual(
                calculate_tema_series(window, period=9),
                _calculate_tema_series_full(window, period=9),
            )

    def test_macd_series_growing_prefix_and_last_bar_update_bit_exact(self) -> None:
        candles = _make_random_candles(180, seed=404)
        for n in range(1, len(candles) + 1):
            prefix = candles[:n]
            cached = calculate_macd_series(prefix, fast=12, slow=26, signal=9)
            ref = _calculate_macd_series_full(prefix, fast=12, slow=26, signal=9)
            self.assertEqual(cached, ref, f"MACD series mismatch at n={n}")

        # Проверка exact repeat + same-length last-bar mutation
        mut = [dict(c) for c in candles[:100]]
        self.assertEqual(
            calculate_macd_series(mut, 12, 26, 9),
            _calculate_macd_series_full(mut, 12, 26, 9),
        )
        mut[-1]["close"] = mut[-1]["close"] + 9.75
        self.assertEqual(
            calculate_macd_series(mut, 12, 26, 9),
            _calculate_macd_series_full(mut, 12, 26, 9),
        )

    def test_series_cache_thread_safety(self) -> None:
        datasets = [_make_random_candles(140, seed=500 + i) for i in range(4)]

        def worker(idx: int) -> None:
            ds = datasets[idx]
            for n in range(10, len(ds) + 1, 2):
                sl = ds[:n]
                t_got = calculate_tema_series(sl, period=9)
                t_ref = _calculate_tema_series_full(sl, period=9)
                if t_got != t_ref:
                    raise AssertionError(f"TEMA thread mismatch worker={idx} n={n}")
                m_got = calculate_macd_series(sl, 12, 26, 9)
                m_ref = _calculate_macd_series_full(sl, 12, 26, 9)
                if m_got != m_ref:
                    raise AssertionError(f"MACD thread mismatch worker={idx} n={n}")

        with ThreadPoolExecutor(max_workers=4) as pool:
            futures = [pool.submit(worker, i) for i in range(4)]
            for fut in futures:
                fut.result()


class ElliottWaveMemoizationTest(unittest.TestCase):
    def test_elliott_memoization_equivalence_and_signal_dedup(self) -> None:
        candles = _make_wave_candles(180)
        cached_tracker = ElliottWaveTracker(zigzag_pct=0.8, pivot_bars=2, require_cluster_confirmation=False)
        uncached_tracker = ElliottWaveTracker(zigzag_pct=0.8, pivot_bars=2, require_cluster_confirmation=False)

        signals_seen = 0
        for n in range(12, len(candles) + 1):
            sl = candles[:n]
            # В эталонном трекере сбрасываем мемоизацию перед каждым шагом (сохраняя _last_signal_bar_key)
            uncached_tracker._last_eval_fingerprint = None

            res_cached = cached_tracker.update(sl, closed_only=True)
            res_ref = uncached_tracker.update(sl, closed_only=True)

            self.assertEqual(res_cached.get("signal"), res_ref.get("signal"), f"Signal mismatch at n={n}")
            self.assertEqual(res_cached.get("trend"), res_ref.get("trend"), f"Trend mismatch at n={n}")
            self.assertEqual(
                res_cached.get("active_pattern"),
                res_ref.get("active_pattern"),
                f"Active pattern mismatch at n={n}",
            )

            # Повторный вызов на той же неизменившейся серии обязан попасть в memo-кэш
            # и НЕ выдавать дубликат сигнала на тот же бар.
            repeat_res = cached_tracker.update(sl, closed_only=True)
            self.assertIsNone(repeat_res.get("signal"), f"Duplicate signal emitted on repeat at n={n}")
            self.assertEqual(repeat_res.get("active_pattern"), res_cached.get("active_pattern"))
            self.assertEqual(repeat_res.get("trend"), res_cached.get("trend"))

            if res_cached.get("signal") is not None:
                signals_seen += 1

        self.assertGreaterEqual(signals_seen, 1, "Expected at least one Elliott signal on synthetic wave data")

        # reset() должен очищать мемоизацию
        cached_tracker.reset()
        self.assertIsNone(cached_tracker._last_eval_fingerprint)
        self.assertIsNone(cached_tracker.get_status().get("signal"))


class BacktestWorkerProtocolSmokeTest(unittest.TestCase):
    def test_real_backtest_worker_ready_and_graceful_shutdown(self) -> None:
        with subprocess.Popen(
            [sys.executable, "-m", "trading_bot.backtest_worker"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        ) as proc:
            try:
                assert proc.stdout is not None and proc.stdin is not None
                ready_line = proc.stdout.readline().strip()
                ready_msg = json.loads(ready_line)
                self.assertEqual(ready_msg.get("type"), "ready")
                self.assertEqual(ready_msg.get("pid"), proc.pid)

                # Defense-in-depth: shared warm worker must reject payloads carrying personal broker JWTs
                proc.stdin.write(
                    json.dumps(
                        {
                            "type": "run",
                            "jobId": "jwt_guard_1",
                            "config": {"ticker": "SBER", "alor_jwt_token": "secret-jwt"},
                        }
                    )
                    + "\n"
                )
                proc.stdin.flush()
                err_line = proc.stdout.readline().strip()
                err_msg = json.loads(err_line)
                self.assertEqual(err_msg.get("type"), "error")
                self.assertEqual(err_msg.get("jobId"), "jwt_guard_1")

                proc.stdin.write(json.dumps({"type": "shutdown"}) + "\n")
                proc.stdin.flush()
                proc.stdin.close()
                rc = proc.wait(timeout=10)
                self.assertEqual(rc, 0)
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
