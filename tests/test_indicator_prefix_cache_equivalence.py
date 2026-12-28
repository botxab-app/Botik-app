# -*- coding: utf-8 -*-
"""
Тесты побитовой эквивалентности, мультитикерного шард-кеширования,
LRU-вытеснения и потокобезопасности для кеша префикса MACD/RSI и SMA
в trading_bot/candle_store.py.

Запуск через unittest или pytest:
    python3 -m unittest tests.test_indicator_prefix_cache_equivalence -v
    pytest tests/test_indicator_prefix_cache_equivalence.py -v

Автономный запуск:
    python3 tests/test_indicator_prefix_cache_equivalence.py [path_to_repo]
"""

import math
import os
import random
import sys
import threading
import unittest

if __name__ == "__main__" and len(sys.argv) > 1:
    sys.path.insert(0, sys.argv[1])
else:
    _repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    if _repo_root not in sys.path:
        sys.path.insert(0, _repo_root)

import trading_bot.candle_store as cs


def _make_series(rng: random.Random, n: int, t0: int = 0):
    p = 100.0
    out = []
    for i in range(n):
        p = max(0.5, p + rng.gauss(0, 0.7))
        out.append({"time": f"T{t0 + i}", "close": round(p, 2)})
    return out


def _same(a, b) -> bool:
    if isinstance(a, dict):
        return isinstance(b, dict) and a.keys() == b.keys() and all(_same(a[k], b[k]) for k in a)
    if isinstance(a, list):
        return isinstance(b, list) and len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b))
    return a == b or (isinstance(a, float) and isinstance(b, float) and math.isnan(a) and math.isnan(b))


def _orig_sma(candles, period: int):
    if len(candles) < period:
        return None
    closes = [float(x["close"]) for x in candles]
    return sum(closes[-period:]) / period


def _run_random_equivalence() -> int:
    cs._PREFIX_CACHE.clear()
    rng = random.Random(7)
    checks = 0
    bad = 0

    for trial in range(300):
        params = rng.choice([(12, 26, 9), (5, 13, 4), (3, 7, 2), (24, 52, 18)])
        rp = rng.choice([14, 7, 2, 21])
        n = rng.randint(5, 700)
        c = _make_series(rng, n, trial * 10000)

        for step in range(60):
            r = rng.random()
            if r < 0.6:
                c[-1] = dict(c[-1], close=round((c[-1]["close"] or 100.0) + rng.gauss(0, 0.3), 2))
            elif r < 0.75:
                c.append({"time": f"N{trial}_{step}", "close": round((c[-1]["close"] or 100.0) + rng.gauss(0, 0.5), 2)})
            elif r < 0.85 and len(c) > 10:
                c.pop(0)
            elif r < 0.92 and len(c) > 3:
                idx = rng.randrange(len(c) - 1)
                c[idx] = dict(c[idx], close=round((c[idx]["close"] or 100.0) + 0.37, 2))
            elif r < 0.95:
                c[-1] = dict(c[-1], close=None)
            else:
                c[-1] = dict(c[-1], close=round(abs(rng.gauss(100, 5)), 2))

            for _ in range(2):  # повторный вызов на тех же данных (кеш-попадание)
                try:
                    a = cs.calculate_macd_indicator(c, *params)
                    ea = None
                except Exception as e:
                    a = None
                    ea = type(e)
                try:
                    b = cs._calculate_macd_indicator_full(c, *params)
                    eb = None
                except Exception as e:
                    b = None
                    eb = type(e)
                checks += 1
                if ea != eb or (a is not None and not _same(a, b)):
                    bad += 1

                try:
                    a = cs.calculate_rsi_indicator(c, rp)
                    ea = None
                except Exception as e:
                    a = None
                    ea = type(e)
                try:
                    b = cs._calculate_rsi_indicator_full(c, rp)
                    eb = None
                except Exception as e:
                    b = None
                    eb = type(e)
                checks += 1
                if ea != eb or a != b:
                    bad += 1

            try:
                ob = _orig_sma(c, 9)
            except Exception:
                ob = "ERR"
            if ob != "ERR":
                sma_ok = cs.calculate_sma(c, 9) == ob
            else:
                sma_ok = True
            checks += 1
            if not sma_ok:
                bad += 1

    assert checks > 0
    assert bad == 0, f"Обнаружено {bad} расхождений из {checks} проверок"
    return checks


def _run_multiticker_shard_hit_rate():
    cs._PREFIX_CACHE.clear()
    hits = {"n": 0}
    orig_get = cs._prefix_cache_get

    def counting_get(key, pc):
        res = orig_get(key, pc)
        if res is not None:
            hits["n"] += 1
        return res

    cs._prefix_cache_get = counting_get
    try:
        tick_series = []
        for k in range(50):
            rng_k = random.Random(1000 + k)
            tick_series.append(_make_series(rng_k, 601, 0))

        rng = random.Random(2026)
        calls = 0
        bad = 0
        for _ in range(20):
            for s in tick_series:
                s[-1] = dict(s[-1], close=round(s[-1]["close"] + rng.gauss(0, 0.2), 2))
                a = cs.calculate_macd_indicator(s)
                b = cs._calculate_macd_indicator_full(s)
                c1 = cs.calculate_rsi_indicator(s)
                d = cs._calculate_rsi_indicator_full(s)
                calls += 2
                if not _same(a, b) or c1 != d:
                    bad += 1
    finally:
        cs._prefix_cache_get = orig_get

    rate = hits["n"] / calls
    assert bad == 0, f"Мультитикер: расхождений {bad} из {calls} вызовов"
    assert rate > 0.9, f"Низкий cache hit rate в мультитикерном шарде: {rate:.2%}"
    return calls, rate


def _run_lru_eviction_limit() -> int:
    cs._PREFIX_CACHE.clear()
    hot_key = ("hot", 0)
    cs._prefix_cache_put(hot_key, (1.0,), "hot_state")

    for i in range(3000):
        cs._prefix_cache_put(("x", i), (float(i),), i)
        if i % 500 == 0:
            # Освежаем hot_key, чтобы он оставался в LRU
            assert cs._prefix_cache_get(hot_key, (1.0,)) == "hot_state"

    assert len(cs._PREFIX_CACHE) <= cs._PREFIX_CACHE_MAX
    assert cs._prefix_cache_get(hot_key, (1.0,)) == "hot_state"
    # Самый старый неиспользованный ключ должен быть вытеснен
    assert cs._prefix_cache_get(("x", 0), (0.0,)) is None
    return len(cs._PREFIX_CACHE)


def _run_thread_safety() -> None:
    cs._PREFIX_CACHE.clear()
    errors = []

    def worker(worker_id: int):
        try:
            rng = random.Random(5000 + worker_id)
            series = _make_series(rng, 200, worker_id * 1000)
            for _ in range(50):
                series[-1] = dict(series[-1], close=round(series[-1]["close"] + rng.gauss(0, 0.25), 2))
                m1 = cs.calculate_macd_indicator(series)
                m2 = cs._calculate_macd_indicator_full(series)
                r1 = cs.calculate_rsi_indicator(series)
                r2 = cs._calculate_rsi_indicator_full(series)
                if not _same(m1, m2) or r1 != r2:
                    errors.append(f"worker {worker_id}: mismatch")
                    return
        except Exception as exc:
            errors.append(f"worker {worker_id}: {exc!r}")

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert not errors, f"Ошибки многопоточного доступа: {errors}"


class TestIndicatorPrefixCacheEquivalence(unittest.TestCase):
    """Проверка эквивалентности, шард-кеширования, LRU-лимита и потокобезопасности."""

    def test_random_equivalence(self):
        checks = _run_random_equivalence()
        self.assertGreater(checks, 0)

    def test_multiticker_shard_hit_rate(self):
        calls, rate = _run_multiticker_shard_hit_rate()
        self.assertEqual(calls, 2000)
        self.assertGreater(rate, 0.9)

    def test_lru_eviction_limit(self):
        size = _run_lru_eviction_limit()
        self.assertLessEqual(size, cs._PREFIX_CACHE_MAX)

    def test_thread_safety(self):
        _run_thread_safety()


if __name__ == "__main__":
    checks = _run_random_equivalence()
    print(f"проверок {checks}, расхождений 0")
    calls, rate = _run_multiticker_shard_hit_rate()
    print(f"мультитикер: вызовов {calls}, расхождений 0, попаданий в кеш {rate:.0%}")
    cache_len = _run_lru_eviction_limit()
    print(f"размер кеша после 3000 вставок: {cache_len} (лимит {cs._PREFIX_CACHE_MAX})")
    _run_thread_safety()
    print("OK")
