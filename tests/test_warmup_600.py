# -*- coding: utf-8 -*-
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional
from unittest.mock import MagicMock, patch

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from trading_bot.adapters.alor_adapter import AlorAdapter
from trading_bot.adapters.base import AccountBalance, BaseExchangeAdapter, OrderResult, OrderSide, OrderStatus, Position, TickerInfo, TradingSessionAvailability
from trading_bot.adapters.bcs_adapter import BcsAdapter
from trading_bot.adapters.finam_adapter import FinamAdapter
from trading_bot.adapters.paper_adapter import PaperAdapter
from trading_bot.adapters.tinkoff_adapter import TinkoffAdapter
from trading_bot.backtest_data import BacktestDataProvider, HistoricalDataset
from trading_bot.backtest_engine import run_backtest
from trading_bot.candle_store import CandleStore
from trading_bot.futures_bot import FuturesBot
from trading_bot.ma_bot import MABot


class _Resp:
    def __init__(self, status_code: int, payload: Any):
        self.status_code = status_code
        self._payload = payload

    def json(self) -> Any:
        return self._payload


class _DummyAdapter(BaseExchangeAdapter):
    def __init__(self):
        self._broker_id = "bcs"

    @property
    def broker_id(self) -> str:
        return self._broker_id

    @property
    def broker_name(self) -> str:
        return "Dummy"

    def authenticate(self) -> bool:
        return True

    def get_balance(self, force_refresh: bool = False) -> Optional[AccountBalance]:
        return AccountBalance(available=100000.0, total=100000.0, broker="bcs")

    def get_position(self, ticker: str, force_refresh: bool = False):
        return 0.0, 0.0

    def get_positions(self, force_refresh: bool = False) -> List[Position]:
        return []

    def place_market_order(self, ticker: str, side: OrderSide, quantity: int, client_order_id=None) -> OrderResult:
        return OrderResult(success=True, order_id="1", status=OrderStatus.FILLED)

    def place_limit_order(self, ticker: str, side: OrderSide, quantity: int, price: float, client_order_id=None) -> OrderResult:
        return OrderResult(success=True, order_id="1", status=OrderStatus.NEW)

    def cancel_order(self, order_id: str, ticker=None) -> bool:
        return True

    def get_order_status(self, order_id: str, client_order_id=None, ticker=None) -> Optional[OrderResult]:
        return None

    def get_active_orders(self, ticker=None) -> List[OrderResult]:
        return []

    def get_ticker_price(self, ticker: str) -> Optional[float]:
        return 100.0

    def get_ticker_info(self, ticker: str) -> Optional[TickerInfo]:
        return TickerInfo(ticker=ticker, lot_size=1, price_step=0.01, price_scale=2)

    def get_candles(self, ticker: str, interval_minutes: int = 5, count: int = 100):
        return []

    def get_trading_availability(self, ticker=None, order_type: str = "market") -> TradingSessionAvailability:
        return TradingSessionAvailability(available=True, reason="OK", market_available=True, limit_available=True)


def _gen_bars(count: int, step_minutes: int = 5, start_dt: Optional[datetime] = None) -> List[Dict[str, Any]]:
    base = start_dt or datetime(2024, 1, 1, 7, 0, tzinfo=timezone.utc)
    out: List[Dict[str, Any]] = []
    for i in range(count):
        dt = base + timedelta(minutes=i * step_minutes)
        p = 100.0 + (i % 15) * 0.2
        out.append(
            {
                "time": dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "open": p,
                "high": p + 0.5,
                "low": p - 0.5,
                "close": p + 0.1,
                "volume": 1000 + i,
            }
        )
    return out


class TestWarmup600AndWeekly400(unittest.TestCase):
    def test_candle_store_preserves_older_bars_on_short_rest_sync(self):
        store = CandleStore(max_candles=600)
        initial_600 = _gen_bars(600, step_minutes=5)
        store.bulk_load(initial_600)
        self.assertEqual(len(store.valid_candles()), 600)

        # Broker REST temporarily returns only the latest 120 bars -> older 480 bars must stay!
        short_tail = initial_600[-120:]
        store.replace_with_history(short_tail)
        merged = store.valid_candles()
        self.assertEqual(len(merged), 600)
        self.assertEqual(merged[0]["time"], initial_600[0]["time"])
        self.assertEqual(merged[-1]["time"], initial_600[-1]["time"])

    def test_mabot_and_futuresbot_require_600_for_all_strategies_and_400_for_weekly(self):
        dummy = _DummyAdapter()
        with tempfile.TemporaryDirectory() as tmpdir:
            with patch.object(MABot, "_load_historical_candles", return_value=None), \
                 patch.object(MABot, "start_candle_subscription", return_value=None):
                ma_d = MABot(
                    refresh_token="dummy_refresh_token_over_20_chars",
                    ticker="SBER",
                    interval_minutes=1440,
                    candle_timeframe="D",
                    strategies=["ma_cross"],
                    use_ma=True,
                    use_elliott=False,
                    use_candle_subscription=False,
                    clear_console=False,
                    workdir=tmpdir,
                    adapter=dummy,
                    broker="bcs",
                )
                self.assertEqual(ma_d._get_required_history_candles(), 600)
                self.assertEqual(ma_d.store._max, 600)

                ma_w = MABot(
                    refresh_token="dummy_refresh_token_over_20_chars",
                    ticker="SBER",
                    interval_minutes=10080,
                    candle_timeframe="W",
                    strategies=["tema"],
                    use_tema=True,
                    use_elliott=False,
                    use_candle_subscription=False,
                    clear_console=False,
                    workdir=tmpdir,
                    adapter=dummy,
                    broker="bcs",
                )
                self.assertEqual(ma_w._get_required_history_candles(), 400)
                self.assertEqual(ma_w.store._max, 400)

                fut_h1 = FuturesBot(
                    refresh_token="dummy_refresh_token_over_20_chars",
                    ticker="SiM6",
                    class_code="SPBFUT",
                    interval_minutes=60,
                    candle_timeframe="H1",
                    strategies=["macd"],
                    use_macd=True,
                    use_elliott=False,
                    use_candle_subscription=False,
                    clear_console=False,
                    workdir=tmpdir,
                    adapter=dummy,
                    broker="bcs",
                )
                self.assertEqual(fut_h1._get_required_history_candles(), 600)
                self.assertEqual(fut_h1.store._max, 600)

    def test_bcs_adapter_paginates_600_and_caps_weekly_at_400(self):
        adapter = BcsAdapter(refresh_token="dummy_bcs_refresh_token")
        adapter.authenticate = MagicMock(return_value=True)
        adapter.access_token = "tok"

        bars_650 = _gen_bars(650, step_minutes=5)
        call_count = {"n": 0}

        def fake_get(url, headers=None, params=None, timeout=15):
            call_count["n"] += 1
            if call_count["n"] == 1:
                return _Resp(200, {"bars": bars_650[:500]})
            if call_count["n"] == 2:
                return _Resp(200, {"bars": bars_650[500:]})
            return _Resp(200, {"bars": []})

        adapter.session.get = fake_get
        got_600 = adapter.get_candles("SBER", interval_minutes=5, count=600)
        self.assertIsNotNone(got_600)
        self.assertEqual(len(got_600), 600)
        self.assertEqual(got_600[-1]["time"], bars_650[-1]["time"])

        # Weekly capped at 400 even when 450 bars exist
        bars_w_450 = _gen_bars(450, step_minutes=10080, start_dt=datetime(2016, 1, 4, 7, 0, tzinfo=timezone.utc))
        adapter.session.get = lambda url, headers=None, params=None, timeout=15: _Resp(200, {"bars": bars_w_450})
        got_w = adapter.get_candles("SBER", interval_minutes=10080, count=600)
        self.assertIsNotNone(got_w)
        self.assertEqual(len(got_w), 400)

    def test_finam_adapter_collects_600_in_reverse_chunks_and_caps_weekly_400(self):
        adapter = FinamAdapter(api_token="dummy_finam_secret")
        adapter._use_grpc = False
        adapter.authenticate = MagicMock(return_value=True)
        adapter._ticker_symbol_cache["SBER"] = "SBER@MISX"

        bars_620 = _gen_bars(620, step_minutes=60, start_dt=datetime(2025, 1, 1, 7, 0, tzinfo=timezone.utc))

        def fake_req(method, endpoint, params=None, **kwargs):
            s_iso = params["interval.start_time"]
            e_iso = params["interval.end_time"]
            chunk = [
                {
                    "timestamp": b["time"],
                    "open": {"value": str(b["open"])},
                    "high": {"value": str(b["high"])},
                    "low": {"value": str(b["low"])},
                    "close": {"value": str(b["close"])},
                    "volume": {"value": str(b["volume"])},
                }
                for b in bars_620
                if s_iso <= b["time"] <= e_iso
            ]
            return _Resp(200, {"bars": chunk})

        # Align mock bars close to now so windows cover them
        now_u = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
        bars_620 = _gen_bars(620, step_minutes=60, start_dt=now_u - timedelta(hours=700))
        adapter._request_api = fake_req

        got_600 = adapter.get_candles("SBER", interval_minutes=60, count=600)
        self.assertIsNotNone(got_600)
        self.assertEqual(len(got_600), 600)

        # Weekly young stock (e.g. 52 weeks < 400): returns all 52 without error
        bars_w_52 = _gen_bars(52, step_minutes=10080, start_dt=now_u - timedelta(weeks=53))
        bars_620[:] = bars_w_52
        got_young_w = adapter.get_candles("SBER", interval_minutes=10080, count=600)
        self.assertIsNotNone(got_young_w)
        self.assertEqual(len(got_young_w), 52)

    def test_tinkoff_adapter_collects_600_and_caps_weekly_400(self):
        adapter = TinkoffAdapter(api_token="dummy_tinkoff_token")
        adapter._use_grpc = False
        adapter.authenticate = MagicMock(return_value=True)
        adapter.resolve_instrument_id = MagicMock(return_value="uid-sber")
        adapter._figi_cache["SBER"] = "BBG004730N88"

        now_u = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
        bars_640 = _gen_bars(640, step_minutes=15, start_dt=now_u - timedelta(hours=165))

        def fake_rest_post(svc, method, payload, timeout=10.0):
            s_iso = payload["from"]
            e_iso = payload["to"]
            chunk = []
            for b in bars_640:
                if s_iso <= b["time"] <= e_iso:
                    chunk.append(
                        {
                            "time": b["time"],
                            "open": {"units": str(int(b["open"])), "nano": 0},
                            "high": {"units": str(int(b["high"])), "nano": 0},
                            "low": {"units": str(int(b["low"])), "nano": 0},
                            "close": {"units": str(int(b["close"])), "nano": 0},
                            "volume": str(b["volume"]),
                        }
                    )
            return 200, {"candles": chunk}, {}

        adapter._rest_post = fake_rest_post
        got_600 = adapter.get_candles("SBER", interval_minutes=15, count=600)
        self.assertIsNotNone(got_600)
        self.assertEqual(len(got_600), 600)

        # Weekly capped at 400
        bars_w_450 = _gen_bars(450, step_minutes=10080, start_dt=now_u - timedelta(weeks=455))
        bars_640[:] = bars_w_450
        got_w = adapter.get_candles("SBER", interval_minutes=10080, count=600)
        self.assertIsNotNone(got_w)
        self.assertEqual(len(got_w), 400)

    def test_alor_adapter_paginates_600_and_caps_weekly_400(self):
        adapter = AlorAdapter(refresh_token="dummy_alor_refresh")
        adapter.authenticate = MagicMock(return_value=True)
        adapter.jwt_token = "jwt"

        now_ts = int(datetime.now(timezone.utc).timestamp())
        all_items = [
            {
                "time": now_ts - (650 - i) * 300,
                "open": 100.0,
                "high": 101.0,
                "low": 99.0,
                "close": 100.5,
                "volume": 500 + i,
            }
            for i in range(650)
        ]

        def fake_get(url, params=None, headers=None, timeout=10):
            f_ts = int(params["from"])
            t_ts = int(params["to"])
            slice_items = [it for it in all_items if f_ts <= it["time"] <= t_ts]
            # Simulate API returning at most 350 items from tail per page with prev cursor
            if len(slice_items) > 350:
                page = slice_items[-350:]
                return _Resp(200, {"history": page, "prev": page[0]["time"] - 1})
            return _Resp(200, {"history": slice_items})

        adapter.session.get = fake_get
        got_600 = adapter.get_candles("SBER", interval_minutes=5, count=600)
        self.assertIsNotNone(got_600)
        self.assertEqual(len(got_600), 600)

        # Weekly capped at 400
        all_items[:] = [
            {
                "time": now_ts - (450 - i) * 7 * 86400,
                "open": 100.0,
                "high": 101.0,
                "low": 99.0,
                "close": 100.5,
                "volume": 500 + i,
            }
            for i in range(450)
        ]
        got_w = adapter.get_candles("SBER", interval_minutes=10080, count=600)
        self.assertIsNotNone(got_w)
        self.assertEqual(len(got_w), 400)

    def test_paper_adapter_paginates_600_and_caps_weekly_400(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            adapter = PaperAdapter(workdir=tmpdir)
            now_d = datetime.now(timezone.utc).date()
            # Generate 640 daily rows (MOEX ISS paginates 500 rows/page -> requires 2 pages)
            rows_640 = []
            for i in range(640):
                d = now_d - timedelta(days=645 - i)
                rows_640.append([f"{d.isoformat()} 00:00:00", 100.0, 101.0, 99.0, 100.5, 1000 + i])

            def fake_get(url, params=None, timeout=10):
                start = int(params.get("start", 0))
                page = rows_640[start : start + 500]
                return _Resp(
                    200,
                    {"candles": {"columns": ["begin", "open", "high", "low", "close", "volume"], "data": page}},
                )

            adapter.session.get = fake_get
            got_600 = adapter.get_candles("SBER", interval_minutes=1440, count=600)
            self.assertIsNotNone(got_600)
            self.assertEqual(len(got_600), 600)

            # Weekly capped at 400
            rows_w_450 = []
            for i in range(450):
                d = now_d - timedelta(weeks=452 - i)
                rows_w_450.append([f"{d.isoformat()} 00:00:00", 100.0, 101.0, 99.0, 100.5, 1000 + i])
            rows_640[:] = rows_w_450
            got_w = adapter.get_candles("SBER", interval_minutes=10080, count=600)
            self.assertIsNotNone(got_w)
            self.assertEqual(len(got_w), 400)

    def test_backtest_provider_600_daily_warmup_before_300_test_and_weekly_400_cap(self):
        end_d = datetime(2026, 4, 15, tzinfo=timezone.utc).date()
        start_d = end_d - timedelta(days=364)  # ~1 year test window (~300 trading days if all weekdays+some)

        # Build 1050 daily rows covering 600+ warmup days before start_d + ~300 test days
        daily_rows = []
        d_iter = start_d - timedelta(days=980)
        idx = 0
        while d_iter <= end_d:
            if d_iter.weekday() < 5:
                p = 250.0 + (idx % 12) * 0.5
                daily_rows.append([f"{d_iter.isoformat()} 00:00:00", p, p + 1.0, p - 1.0, p + 0.3, 5000 + idx])
                idx += 1
            d_iter += timedelta(days=1)

        class _MockIss:
            def get(self, url, params=None, headers=None, timeout=10):
                params = dict(params or {})
                if url.endswith("/securities/SBER.json"):
                    return _Resp(200, {"securities": {"columns": ["SECID", "SHORTNAME", "LOTSIZE", "MINSTEP", "DECIMALS"], "data": [["SBER", "Sber", 10, 0.01, 2]]}})
                if url.endswith("/candles.json"):
                    iv = int(params.get("interval", 24))
                    from_s = str(params.get("from", ""))
                    till_s = str(params.get("till", ""))
                    start = int(params.get("start", 0))
                    src = daily_rows if iv in (24, 7) else []
                    filtered = [r for r in src if (not from_s or r[0][:10] >= from_s) and (not till_s or r[0][:10] <= till_s)]
                    return _Resp(200, {"candles": {"columns": ["begin", "open", "high", "low", "close", "volume"], "data": filtered[start : start + 500]}})
                return _Resp(404, {})

        with tempfile.TemporaryDirectory() as tmpdir:
            provider = BacktestDataProvider(cache_dir=tmpdir, http_session=_MockIss())
            ds_d = provider.load_dataset(
                ticker="SBER",
                timeframe="D",
                start_dt=start_d.isoformat(),
                end_dt=end_d.isoformat(),
                mode="tf_closed",
                # default warmup_bars must be 600
            )
            self.assertEqual(len(ds_d.warmup_tf_candles), 600)
            self.assertGreater(len(ds_d.tf_candles), 200)
            self.assertLess(ds_d.warmup_tf_candles[-1]["time"], ds_d.tf_candles[0]["time"])

            # Weekly W caps both warmup and test dataset at 400
            weekly_rows = []
            w_d = datetime(2009, 1, 5, tzinfo=timezone.utc).date()
            for i in range(910):
                weekly_rows.append([f"{w_d.isoformat()} 00:00:00", 200.0, 205.0, 198.0, 202.0, 10000 + i])
                w_d += timedelta(days=7)
            daily_rows[:] = weekly_rows

            ds_w = provider.load_dataset(
                ticker="SBER",
                timeframe="W",
                start_dt="2017-06-01",
                end_dt="2026-04-15",
                mode="tf_closed",
                warmup_bars=600,
            )
            self.assertEqual(len(ds_w.warmup_tf_candles), 400)
            self.assertEqual(len(ds_w.tf_candles), 400)

    def test_run_backtest_defaults_warmup_600_for_non_elliott_strategies(self):
        captured: Dict[str, Any] = {}
        wu = _gen_bars(600, step_minutes=1440, start_dt=datetime(2023, 1, 2, 7, 0, tzinfo=timezone.utc))
        test_bars = _gen_bars(60, step_minutes=1440, start_dt=datetime(2025, 6, 2, 7, 0, tzinfo=timezone.utc))

        def _fake_load(self, **kwargs):
            captured["warmup_bars"] = kwargs.get("warmup_bars")
            return HistoricalDataset(
                ticker="SBER",
                ticker_info=TickerInfo(ticker="SBER", class_code="TQBR", lot_size=10, price_step=0.01, price_scale=2),
                timeframe="D",
                interval_minutes=1440,
                start_dt_utc=datetime(2025, 6, 2, 0, 0, tzinfo=timezone.utc),
                end_dt_utc=datetime(2025, 9, 1, 0, 0, tzinfo=timezone.utc),
                warmup_m1_candles=[],
                m1_candles=test_bars,
                warmup_tf_candles=wu,
                tf_candles=test_bars,
                sub_timeframe="H1",
                sub_interval_minutes=60,
                sub_tf_candles=test_bars,
                sub_candles_by_main_time={b["time"]: [b] for b in test_bars},
            )

        with patch("trading_bot.backtest_engine.BacktestDataProvider.load_dataset", side_effect=_fake_load, autospec=True):
            rep = run_backtest(
                {
                    "strategy": "multik",
                    "ticker": "SBER",
                    "mode": "tf_closed",
                    "candleTimeframe": "D",
                    "strategies": ["ma_cross"],
                    "useMa": True,
                    "useElliott": False,
                    "initial_cash": 100000.0,
                    "respect_moex_schedule": False,
                }
            )
        self.assertTrue(rep["ok"])
        self.assertEqual(captured.get("warmup_bars"), 600)
        self.assertEqual(rep["dataset"]["warmup_tf_count"], 600)


if __name__ == "__main__":
    unittest.main()
