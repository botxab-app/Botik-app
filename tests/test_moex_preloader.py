# -*- coding: utf-8 -*-
"""
Тесты Stage 6 для trading_bot/moex_preloader.py:
- валидация allowlist тикеров, class_code и таймфреймов;
- ограничение глубины предзагрузки для M1-источников (<= 14 дней);
- устойчивость к ошибке одного тикера без прерывания остальных и соблюдение пауз между запросами.
"""

from __future__ import annotations

from datetime import datetime, timezone
import unittest
from typing import Any, Dict, List, Tuple

from trading_bot.moex_preloader import (
    DEFAULT_PRELOAD_TICKERS,
    DEFAULT_PRELOAD_TIMEFRAMES,
    MAX_M1_SOURCE_PRELOAD_DAYS,
    parse_tickers,
    parse_timeframes,
    preload_moex_candles,
    resolve_effective_days,
    sanitize_class_code,
)


class _FakePreloadProvider:
    def __init__(self, fail_ticker: str = "") -> None:
        self.fail_ticker = fail_ticker
        self.meta_calls: List[Tuple[str, str]] = []
        self.candle_calls: List[Dict[str, Any]] = []

    def get_ticker_info(self, ticker: str, class_code: str = "TQBR") -> Dict[str, Any]:
        self.meta_calls.append((ticker, class_code))
        if ticker == self.fail_ticker:
            raise RuntimeError("MOEX metadata temporary error")
        return {"ticker": ticker, "class_code": class_code}

    def fetch_timeframe_candles(
        self,
        ticker: str,
        timeframe: str | int,
        start_dt_utc: datetime,
        end_dt_utc: datetime,
        class_code: str = "TQBR",
        use_cache: bool = True,
    ) -> Tuple[List[Dict[str, Any]], Dict[str, int]]:
        span_days = int(round((end_dt_utc - start_dt_utc).total_seconds() / 86400.0))
        self.candle_calls.append(
            {
                "ticker": ticker,
                "timeframe": timeframe,
                "span_days": span_days,
                "class_code": class_code,
                "use_cache": use_cache,
            }
        )
        if ticker == self.fail_ticker:
            raise RuntimeError("MOEX ISS timeout")
        candles = [
            {"time": "2026-01-10T07:00:00Z", "open": 100.0, "high": 101.0, "low": 99.0, "close": 100.5, "volume": 10}
        ] * 5
        return candles, {"from_db": 2, "downloaded": 3}


class MoexPreloaderTest(unittest.TestCase):
    def test_parse_tickers_and_timeframes_sanitization(self) -> None:
        self.assertIn("T", DEFAULT_PRELOAD_TICKERS)
        self.assertNotIn("TCSG", DEFAULT_PRELOAD_TICKERS)
        self.assertEqual(parse_tickers(""), list(DEFAULT_PRELOAD_TICKERS))
        self.assertEqual(parse_timeframes(""), list(DEFAULT_PRELOAD_TIMEFRAMES))

        cleaned_tickers = parse_tickers(
            "sber, GAZP; ../etc/passwd, sber, BAD$TICKER, OVERLONG_TICKER_NAME_12345, LKOH"
        )
        self.assertEqual(cleaned_tickers, ["SBER", "GAZP", "LKOH"])

        cleaned_tfs = parse_timeframes("h1, d, m10, INVALID_TF, 60, m1")
        self.assertEqual(cleaned_tfs, ["H1", "D", "M10", "M1"])

        self.assertEqual(sanitize_class_code("tqbr"), "TQBR")
        self.assertEqual(sanitize_class_code("bad;drop"), "TQBR")

    def test_resolve_effective_days_caps_m1_sources(self) -> None:
        self.assertEqual(resolve_effective_days("M1", 180), MAX_M1_SOURCE_PRELOAD_DAYS)
        self.assertEqual(resolve_effective_days("M5", 90), MAX_M1_SOURCE_PRELOAD_DAYS)
        self.assertEqual(resolve_effective_days("M15", 30), MAX_M1_SOURCE_PRELOAD_DAYS)
        self.assertEqual(resolve_effective_days("M1", 7), 7)
        self.assertEqual(resolve_effective_days("M10", 180), 180)
        self.assertEqual(resolve_effective_days("H1", 180), 180)
        self.assertEqual(resolve_effective_days("D", 365), 365)
        self.assertEqual(resolve_effective_days("D", 9999), 730)

    def test_preload_moex_candles_success_and_error_resilience(self) -> None:
        provider = _FakePreloadProvider(fail_ticker="GAZP")
        sleeps: List[float] = []
        now = datetime(2026, 4, 10, 3, 30, tzinfo=timezone.utc)

        summary = preload_moex_candles(
            tickers=["SBER", "GAZP", "LKOH"],
            timeframes=["H1", "M1"],
            days=90,
            pause_ms=200,
            class_code="TQBR",
            provider=provider,
            now_utc=now,
            sleep_fn=sleeps.append,
        )

        self.assertFalse(summary["ok"])  # GAZP failed
        self.assertEqual(summary["tickers_processed"], 3)
        self.assertEqual(summary["requests_total"], 6)
        self.assertEqual(summary["requests_succeeded"], 4)
        self.assertEqual(summary["requests_failed"], 2)
        self.assertEqual(summary["bars_total"], 20)
        self.assertEqual(summary["downloaded_days_total"], 12)

        # Все запросы идут с use_cache=True, а M1 ограничен 14 днями
        for call in provider.candle_calls:
            self.assertTrue(call["use_cache"])
            if call["timeframe"] == "M1":
                self.assertEqual(call["span_days"], MAX_M1_SOURCE_PRELOAD_DAYS)
            else:
                self.assertEqual(call["span_days"], 90)

        # Пауза вызывается N-1 раз (5 раз для 6 запросов)
        self.assertEqual(len(sleeps), 5)
        self.assertTrue(all(abs(s - 0.2) < 1e-9 for s in sleeps))

    def test_adapter_fallback_lot_tables_include_t_ticker(self) -> None:
        from trading_bot.base_bot import KNOWN_LOT_SIZES as BASE_LOTS
        from trading_bot.adapters.bcs_adapter import KNOWN_LOT_SIZES as BCS_LOTS
        from trading_bot.adapters.finam_adapter import KNOWN_LOT_SIZES as FINAM_LOTS
        from trading_bot.adapters.tinkoff_adapter import KNOWN_LOT_SIZES as TINKOFF_LOTS

        for name, table in (
            ("base_bot", BASE_LOTS),
            ("bcs_adapter", BCS_LOTS),
            ("finam_adapter", FINAM_LOTS),
            ("tinkoff_adapter", TINKOFF_LOTS),
        ):
            self.assertEqual(table.get("T"), 1, f"{name}.KNOWN_LOT_SIZES must map 'T' -> 1")


if __name__ == "__main__":
    unittest.main()
