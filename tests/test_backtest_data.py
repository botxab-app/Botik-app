# -*- coding: utf-8 -*-
import os
import sys
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from trading_bot.adapters.base import MSK_TZ, TickerInfo
from trading_bot.backtest_data import (
    BacktestDataCache,
    BacktestDataProvider,
    BacktestTick,
    aggregate_candles,
    bucket_dt_utc,
    resolve_timeframe_minutes,
    synthesize_ticks_from_m1,
)


class MockHttpResp:
    def __init__(self, status_code: int, payload: Any):
        self.status_code = status_code
        self._payload = payload

    def json(self) -> Any:
        return self._payload


class MockHttpSession:
    def __init__(self):
        self.calls: List[Dict[str, Any]] = []
        self.m1_rows: List[List[Any]] = []
        self.h1_rows: List[List[Any]] = []
        self.trades_rows: List[List[Any]] = []
        self.alor_items: List[Dict[str, Any]] = []

    def get(self, url: str, params: Optional[Dict[str, Any]] = None, headers: Optional[Dict[str, str]] = None, timeout: float = 10):
        params = dict(params or {})
        self.calls.append({"url": url, "params": params})

        if url.endswith("/securities/SBER.json"):
            return MockHttpResp(
                200,
                {
                    "securities": {
                        "columns": ["SECID", "SHORTNAME", "LOTSIZE", "MINSTEP", "DECIMALS"],
                        "data": [["SBER", "Сбербанк", 10, 0.01, 2]],
                    }
                },
            )

        if url.endswith("/candles.json"):
            iv = int(params.get("interval", 1))
            start = int(params.get("start", 0))
            from_str = str(params.get("from", ""))
            till_str = str(params.get("till", ""))
            src = self.h1_rows if iv >= 60 else self.m1_rows
            filtered = [r for r in src if (not from_str or r[0][:10] >= from_str) and (not till_str or r[0][:10] <= till_str)]
            page = filtered[start : start + 500]
            return MockHttpResp(
                200,
                {
                    "candles": {
                        "columns": ["begin", "open", "high", "low", "close", "volume"],
                        "data": page,
                    }
                },
            )

        if url.endswith("/trades.json"):
            start = int(params.get("start", 0))
            limit = int(params.get("limit", 5000))
            page = self.trades_rows[start : start + limit]
            return MockHttpResp(
                200,
                {
                    "trades": {
                        "columns": ["TRADENO", "TRADEDATE", "TRADETIME", "SYSTIME", "PRICE", "QUANTITY", "BUYSELL"],
                        "data": page,
                    }
                },
            )

        if "alltrades/history" in url:
            return MockHttpResp(200, {"list": self.alor_items})

        return MockHttpResp(404, {})


class TestBacktestData(unittest.TestCase):
    def test_timeframe_resolution_and_aggregation(self):
        self.assertEqual(resolve_timeframe_minutes("M5"), ("M5", 5))
        self.assertEqual(resolve_timeframe_minutes("h1"), ("H1", 60))
        self.assertEqual(resolve_timeframe_minutes(15), ("M15", 15))
        self.assertEqual(resolve_timeframe_minutes("D"), ("D", 1440))

        m1 = [
            {"time": "2026-11-10T07:00:00Z", "open": 100.0, "high": 101.0, "low": 99.5, "close": 100.5, "volume": 100},
            {"time": "2026-11-10T07:01:00Z", "open": 100.5, "high": 102.0, "low": 100.0, "close": 101.5, "volume": 200},
            {"time": "2026-11-10T07:04:00Z", "open": 101.5, "high": 101.8, "low": 98.0, "close": 99.0, "volume": 150},
            {"time": "2026-11-10T07:05:00Z", "open": 99.0, "high": 99.5, "low": 98.5, "close": 99.2, "volume": 50},
        ]
        m5 = aggregate_candles(m1, 5)
        self.assertEqual(len(m5), 2)
        self.assertEqual(m5[0]["time"], "2026-11-10T07:00:00Z")
        self.assertEqual(m5[0]["open"], 100.0)
        self.assertEqual(m5[0]["high"], 102.0)
        self.assertEqual(m5[0]["low"], 98.0)
        self.assertEqual(m5[0]["close"], 99.0)
        self.assertEqual(m5[0]["volume"], 450)
        self.assertEqual(m5[1]["time"], "2026-11-10T07:05:00Z")

        # Проверка дневного бакета по MSK (00:00 MSK = 21:00 UTC предыдущего дня)
        dt_msk_morning = datetime(2026, 11, 10, 7, 0, tzinfo=timezone.utc)  # 10:00 MSK 10 ноября
        self.assertEqual(bucket_dt_utc(dt_msk_morning, 1440), datetime(2026, 11, 9, 21, 0, tzinfo=timezone.utc))

    def test_synthesize_ticks_from_m1_paths_and_volume(self):
        candles = [
            # Бычья: O -> L -> H -> C
            {"time": "2026-11-10T07:00:00Z", "open": 250.0, "high": 252.0, "low": 249.0, "close": 251.5, "volume": 100},
            # Медвежья: O -> H -> L -> C
            {"time": "2026-11-10T07:01:00Z", "open": 251.5, "high": 253.0, "low": 248.0, "close": 248.5, "volume": 120},
        ]
        ticks_4 = synthesize_ticks_from_m1(candles, lot_size=10, price_step=0.01, price_scale=2, points_per_candle=4)
        self.assertEqual(len(ticks_4), 8)
        self.assertEqual([t.price for t in ticks_4[:4]], [250.0, 249.0, 252.0, 251.5])
        self.assertEqual([t.price for t in ticks_4[4:]], [251.5, 253.0, 248.0, 248.5])
        self.assertTrue(all(t.is_synthetic for t in ticks_4))
        self.assertEqual(sum(t.quantity for t in ticks_4[:4]), 100)
        self.assertEqual(sum(t.quantity for t in ticks_4[4:]), 120)

        ticks_8 = synthesize_ticks_from_m1(candles[:1], lot_size=10, price_step=0.01, price_scale=2, points_per_candle=8)
        self.assertGreater(len(ticks_8), 4)
        self.assertEqual(ticks_8[0].price, 250.0)
        self.assertEqual(ticks_8[-1].price, 251.5)

    def test_disk_cache_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            cache = BacktestDataCache(cache_dir=tmpdir)
            info = TickerInfo(ticker="SBER", lot_size=10, price_step=0.01, price_scale=2, name="Сбербанк")
            cache.save_ticker_info(info)
            loaded_info = cache.load_ticker_info("SBER")
            self.assertIsNotNone(loaded_info)
            self.assertEqual(loaded_info.lot_size, 10)

            past_day = "2026-11-05"
            bars = [{"time": "2026-11-05T07:00:00Z", "open": 250.0, "high": 251.0, "low": 249.5, "close": 250.5, "volume": 300}]
            cache.save_m1_day("SBER", past_day, bars)
            self.assertEqual(cache.load_m1_day("SBER", past_day), bars)

            ticks = [
                BacktestTick(ts_ms=1762326000000, time="2026-11-05T07:00:00Z", price=250.0, quantity=20, side="BUY", trade_id="101"),
                BacktestTick(ts_ms=1762326005000, time="2026-11-05T07:00:05Z", price=250.1, quantity=10, side="SELL", trade_id="102"),
            ]
            cache.save_ticks_day("SBER", past_day, ticks)
            loaded_ticks = cache.load_ticks_day("SBER", past_day)
            self.assertEqual(len(loaded_ticks), 2)
            self.assertEqual(loaded_ticks[1].trade_id, "102")
            self.assertEqual(loaded_ticks[1].side, "SELL")

    def test_provider_load_dataset_three_modes_and_caching(self):
        session = MockHttpSession()
        # Генерируем 300+ минутных свечей на прошлые дни и на "сегодня"
        today_msk = datetime.now(MSK_TZ).date()
        d_prev1 = (today_msk - timedelta(days=3)).isoformat()
        d_prev2 = (today_msk - timedelta(days=2)).isoformat()
        d_yest = (today_msk - timedelta(days=1)).isoformat()

        # 200 M1 баров на d_prev1, 200 на d_prev2, 60 на d_yest
        for day_str, count, base_p in [(d_prev1, 200, 260.0), (d_prev2, 200, 262.0), (d_yest, 60, 265.0)]:
            for i in range(count):
                hh = 10 + (i // 60)
                mm = i % 60
                p = round(base_p + (i % 7) * 0.05, 2)
                session.m1_rows.append([f"{day_str} {hh:02d}:{mm:02d}:00", p, round(p + 0.1, 2), round(p - 0.1, 2), round(p + 0.02, 2), 100 + i])

        # Реальные сделки MOEX ISS за d_yest
        session.trades_rows = [
            ["9001", d_yest, "10:00:01", f"{d_yest} 10:00:01", 265.05, 3, "B"],
            ["9002", d_yest, "10:00:05", f"{d_yest} 10:00:05", 265.10, 5, "S"],
            ["9003", d_yest, "10:01:10", f"{d_yest} 10:01:10", 265.20, 2, "B"],
        ]

        with tempfile.TemporaryDirectory() as tmpdir:
            provider = BacktestDataProvider(cache_dir=tmpdir, http_session=session)

            # 1. Режим m1_fast за d_yest с прогревом
            ds_fast = provider.load_dataset(
                ticker="SBER",
                timeframe="M5",
                start_dt=d_yest,
                end_dt=d_yest,
                mode="m1_fast",
                warmup_bars=50,
            )
            self.assertEqual(ds_fast.ticker_info.lot_size, 10)
            self.assertEqual(len(ds_fast.m1_candles), 60)
            self.assertEqual(len(ds_fast.tf_candles), 12)  # 60 M1 / 5 = 12 M5
            self.assertGreater(len(ds_fast.warmup_tf_candles), 0)
            self.assertEqual(len(ds_fast.ticks), 0)

            # Повторный запрос должен полностью попасть в дисковый кэш
            calls_before = len(session.calls)
            ds_fast_cached = provider.load_dataset(
                ticker="SBER",
                timeframe="M5",
                start_dt=d_yest,
                end_dt=d_yest,
                mode="m1_fast",
                warmup_bars=50,
            )
            self.assertEqual(len(session.calls), calls_before)
            self.assertGreater(ds_fast_cached.cache_hits["m1_days_hit"], 0)
            self.assertEqual(ds_fast_cached.cache_hits["m1_days_miss"], 0)

            # 2. Режим m1_liquidity — синтетические микро-тики
            ds_liq = provider.load_dataset(
                ticker="SBER",
                timeframe="M5",
                start_dt=d_yest,
                end_dt=d_yest,
                mode="m1_liquidity",
                warmup_bars=50,
            )
            self.assertEqual(ds_liq.ticks_source, "synthetic_from_m1")
            self.assertGreater(len(ds_liq.ticks), len(ds_liq.m1_candles))

            # 3. Режим ticks_real за диапазон [d_prev2, d_yest]:
            #    на d_yest есть реальные сделки MOEX ISS (lot_size=10 -> shares = qty*10),
            #    а на d_prev2 (если реальных нет) включается fallback на синтетические микро-тики (mixed).
            ds_ticks = provider.load_dataset(
                ticker="SBER",
                timeframe="M5",
                start_dt=d_prev2,
                end_dt=d_yest,
                mode="ticks_real",
                warmup_bars=30,
            )
            self.assertEqual(ds_ticks.ticks_source, "mixed")
            real_ticks = [t for t in ds_ticks.ticks if not t.is_synthetic]
            self.assertEqual(len(real_ticks), 3)
            self.assertEqual(real_ticks[0].quantity, 30)  # 3 лота * 10 акций
            self.assertEqual(real_ticks[1].side, "SELL")

    def test_fetch_alor_ticks(self):
        session = MockHttpSession()
        base_ts = int(datetime(2026, 11, 10, 7, 0, tzinfo=timezone.utc).timestamp())
        session.alor_items = [
            {"id": "a1", "timestamp": base_ts * 1000, "price": 255.1, "qty": 4, "side": "buy"},
            {"id": "a2", "timestamp": (base_ts + 5) * 1000, "price": 255.0, "qty": 2, "side": "sell"},
        ]
        with tempfile.TemporaryDirectory() as tmpdir:
            provider = BacktestDataProvider(cache_dir=tmpdir, http_session=session, alor_jwt_token="test-jwt")
            ticks = provider.fetch_alor_ticks(
                "SBER",
                start_dt_utc=datetime(2026, 11, 10, 6, 59, tzinfo=timezone.utc),
                end_dt_utc=datetime(2026, 11, 10, 7, 10, tzinfo=timezone.utc),
                lot_size=10,
            )
            self.assertEqual(len(ticks), 2)
            self.assertEqual(ticks[0].quantity, 40)
            self.assertEqual(ticks[0].side, "BUY")
            self.assertEqual(ticks[1].side, "SELL")


if __name__ == "__main__":
    unittest.main()
