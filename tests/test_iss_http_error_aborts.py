# -*- coding: utf-8 -*-
"""
Тесты обработки HTTP-ошибок и сетевых сбоев MOEX ISS в BacktestDataProvider:
  1. HTTP 429/5xx на первой странице после исчерпания ретраев бросает RuntimeError
     и НЕ помечает дни в market_candle_coverage.
  2. Сбой посередине пагинации (страница 1 = 200 с 500 свечами, страница 2 = 503)
     прерывает загрузку с RuntimeError без записи coverage; при восстановлении ISS
     повторный запрос загружает полный набор свечей и помечает coverage.
  3. Кратковременный HTTP 429 восстанавливается через встроенный retry и
     успешно сохраняет свечи и coverage.
  4. Корректный HTTP 200 с пустыми candles.data (выходной/праздничный день)
     завершается без ошибки и фиксирует coverage.
"""

from __future__ import annotations

import os
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from unittest.mock import patch

from trading_bot.backtest_data import BacktestDataProvider
from trading_bot.candle_db import MarketCandleDatabase


class _FakeResponse:
    def __init__(self, status_code: int, payload=None):
        self.status_code = status_code
        self._payload = payload if payload is not None else {}

    def json(self):
        return self._payload


def _make_candles_payload(day_str: str, count: int, start_minute_offset: int = 0):
    """Генерирует валидный JSON-ответ MOEX ISS candles с count минутными свечами."""
    base_dt = datetime.fromisoformat(f"{day_str}T10:00:00") + timedelta(minutes=start_minute_offset)
    rows = []
    for idx in range(count):
        dt = base_dt + timedelta(minutes=idx)
        begin_str = dt.strftime("%Y-%m-%d %H:%M:%S")
        price = 300.0 + idx * 0.01
        rows.append([price, price + 0.5, price - 0.5, price + 0.1, 1000, begin_str])
    return {
        "candles": {
            "columns": ["open", "high", "low", "close", "volume", "begin"],
            "data": rows,
        }
    }


class _ScriptedHttpSession:
    """Детерминированный мок requests.Session для проверки пагинации и ретраев."""

    def __init__(self, handler):
        self._handler = handler
        self.calls = []

    def get(self, url, params=None, timeout=None):
        params_copy = dict(params or {})
        self.calls.append((url, params_copy))
        return self._handler(url, params_copy, len(self.calls))

    def close(self):
        pass


class TestIssHttpErrorAborts(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="botik-iss-err-")
        sqlite_path = os.path.join(self.tmp_dir.name, "candles.sqlite")
        self.db = MarketCandleDatabase(sqlite_path=sqlite_path)
        # Изолируем тест от внешнего DATABASE_URL окружения
        self.db.database_url = None
        self.db._pg_available = False

    def tearDown(self):
        self.tmp_dir.cleanup()

    def _make_provider(self, session):
        return BacktestDataProvider(
            cache_dir=os.path.join(self.tmp_dir.name, "cache"),
            http_session=session,
            db=self.db,
        )

    def _is_day_covered(self, ticker: str, tf: str, target_day: date) -> bool:
        missing, hit, _miss = self.db.compute_missing_date_spans(
            ticker=ticker,
            timeframe=tf,
            start_msk_date=target_day,
            end_msk_date=target_day,
            class_code="TQBR",
        )
        return len(missing) == 0 and hit == 1

    @patch("trading_bot.backtest_data.time_module.sleep", return_value=None)
    def test_non_200_page1_raises_runtime_error_and_does_not_mark_coverage(self, _mock_sleep):
        session = _ScriptedHttpSession(lambda _u, _p, _n: _FakeResponse(429))
        provider = self._make_provider(session)

        day = date(2026, 2, 10)
        start_utc = datetime(2026, 2, 10, 0, 0, tzinfo=timezone.utc)
        end_utc = datetime(2026, 2, 10, 20, 59, tzinfo=timezone.utc)

        with self.assertRaises(RuntimeError) as ctx:
            provider.fetch_timeframe_candles("SBER", "M1", start_utc, end_utc)

        self.assertIn("429", str(ctx.exception))
        # 1 первичная попытка + 2 ретрая = 3 запроса
        self.assertEqual(len(session.calls), 3)
        self.assertFalse(
            self._is_day_covered("SBER", "M1", day),
            "День с HTTP 429 не должен попадать в market_candle_coverage",
        )

    @patch("trading_bot.backtest_data.time_module.sleep", return_value=None)
    def test_non_200_page2_mid_pagination_aborts_and_next_run_succeeds(self, _mock_sleep):
        state = {"fail_page2": True}
        day_str = "2026-02-11"
        day = date(2026, 2, 11)

        def handler(_url, params, _call_no):
            start = int(params.get("start", 0))
            if start == 0:
                # Ровно 500 строк -> MOEX ISS пагинатор запросит следующую страницу start=500
                return _FakeResponse(200, _make_candles_payload(day_str, 500, start_minute_offset=0))
            if start == 500:
                if state["fail_page2"]:
                    return _FakeResponse(503)
                return _FakeResponse(200, _make_candles_payload(day_str, 120, start_minute_offset=500))
            return _FakeResponse(200, {"candles": {"columns": ["open", "high", "low", "close", "volume", "begin"], "data": []}})

        session = _ScriptedHttpSession(handler)
        provider = self._make_provider(session)

        start_utc = datetime(2026, 2, 11, 0, 0, tzinfo=timezone.utc)
        end_utc = datetime(2026, 2, 11, 20, 59, tzinfo=timezone.utc)

        # 1. Первый прогон падает на второй странице (start=500 -> HTTP 503 после ретраев)
        with self.assertRaises(RuntimeError) as ctx:
            provider.fetch_timeframe_candles("GAZP", "M1", start_utc, end_utc)
        self.assertIn("503", str(ctx.exception))
        self.assertFalse(
            self._is_day_covered("GAZP", "M1", day),
            "Неполный день при обрыве пагинации не должен помечаться покрытым",
        )

        # 2. ISS восстановился -> повторный запрос догружает все 620 свечей и помечает день покрытым
        state["fail_page2"] = False
        bars, stats = provider.fetch_timeframe_candles("GAZP", "M1", start_utc, end_utc)
        self.assertEqual(len(bars), 620)
        self.assertEqual(stats["db_days_miss"], 1)
        self.assertTrue(self._is_day_covered("GAZP", "M1", day))

    @patch("trading_bot.backtest_data.time_module.sleep", return_value=None)
    def test_transient_429_recovers_via_retry(self, _mock_sleep):
        day_str = "2026-02-12"
        day = date(2026, 2, 12)

        def handler(_url, _params, call_no):
            if call_no == 1:
                return _FakeResponse(429)
            return _FakeResponse(200, _make_candles_payload(day_str, 15, start_minute_offset=0))

        session = _ScriptedHttpSession(handler)
        provider = self._make_provider(session)

        start_utc = datetime(2026, 2, 12, 0, 0, tzinfo=timezone.utc)
        end_utc = datetime(2026, 2, 12, 20, 59, tzinfo=timezone.utc)

        bars, _stats = provider.fetch_timeframe_candles("LKOH", "M1", start_utc, end_utc)
        self.assertEqual(len(bars), 15)
        self.assertEqual(len(session.calls), 2)
        self.assertTrue(self._is_day_covered("LKOH", "M1", day))

    @patch("trading_bot.backtest_data.time_module.sleep", return_value=None)
    def test_http_200_empty_holiday_day_succeeds_without_error(self, _mock_sleep):
        day = date(2026, 2, 14)  # Суббота / выходной
        empty_payload = {
            "candles": {
                "columns": ["open", "high", "low", "close", "volume", "begin"],
                "data": [],
            }
        }
        session = _ScriptedHttpSession(lambda _u, _p, _n: _FakeResponse(200, empty_payload))
        provider = self._make_provider(session)

        start_utc = datetime(2026, 2, 14, 0, 0, tzinfo=timezone.utc)
        end_utc = datetime(2026, 2, 14, 20, 59, tzinfo=timezone.utc)

        bars, _stats = provider.fetch_timeframe_candles("SBER", "M1", start_utc, end_utc)
        self.assertEqual(bars, [])
        self.assertEqual(len(session.calls), 1)
        self.assertTrue(
            self._is_day_covered("SBER", "M1", day),
            "Валидный HTTP 200 с пустыми свечами в выходной должен помечаться покрытым",
        )


if __name__ == "__main__":
    unittest.main()
