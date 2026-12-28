import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from trading_bot.backtest_data import BacktestDataProvider


class TestBacktestDownloadLock(unittest.TestCase):
    def test_advisory_lock_key_int64_is_deterministic_and_signed(self):
        k1 = BacktestDataProvider._advisory_lock_key_int64("candles:TQBR:SBER:H1")
        k2 = BacktestDataProvider._advisory_lock_key_int64("candles:TQBR:SBER:H1")
        k3 = BacktestDataProvider._advisory_lock_key_int64("candles:TQBR:GAZP:H1")

        self.assertEqual(k1, k2)
        self.assertNotEqual(k1, k3)
        self.assertGreaterEqual(k1, -(1 << 63))
        self.assertLess(k1, (1 << 63))

    def test_cross_process_download_lock_prevents_duplicate_moex_fetches(self):
        """
        Launch two independent Python worker subprocesses requesting the exact same
        uncached ticker/date range simultaneously against a local mock MOEX ISS server.
        With fcntl.flock + double-checked SQLite coverage inside the lock, only ONE
        subprocess should perform HTTP fetches while the second reads directly from DB.
        """
        counter_lock = threading.Lock()
        http_hits = {"candles": 0, "meta": 0}

        class MockMoexHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def do_GET(self):
                if "/candles.json" in self.path:
                    # Simulate realistic network latency so both processes overlap
                    time.sleep(0.25)
                    with counter_lock:
                        http_hits["candles"] += 1
                    payload = {
                        "candles": {
                            "columns": ["open", "close", "high", "low", "value", "volume", "begin", "end"],
                            "data": [
                                [300.0, 301.0, 302.0, 299.5, 100000.0, 500, "2026-01-15 10:00:00", "2026-01-15 10:59:59"],
                                [301.0, 302.5, 303.0, 300.5, 120000.0, 600, "2026-01-15 11:00:00", "2026-01-15 11:59:59"],
                            ],
                        }
                    }
                    # MOEX pagination calls start=0 then stops when len(rows) < 500
                    body = json.dumps(payload).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                if self.path.endswith(".json") or ".json?" in self.path:
                    time.sleep(0.15)
                    with counter_lock:
                        http_hits["meta"] += 1
                    payload = {
                        "securities": {
                            "columns": ["SECID", "SHORTNAME", "LOTSIZE", "MINSTEP", "DECIMALS", "CURRENCYID"],
                            "data": [["SBER", "Сбербанк", 10, 0.01, 2, "SUR"]],
                        }
                    }
                    body = json.dumps(payload).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                self.send_response(404)
                self.end_headers()

        server = ThreadingHTTPServer(("127.0.0.1", 0), MockMoexHandler)
        port = server.server_address[1]
        server_thread = threading.Thread(target=server.serve_forever, daemon=True)
        server_thread.start()

        with tempfile.TemporaryDirectory(prefix="botik-dl-lock-") as tmp_dir:
            worker_code = f"""
import json
from datetime import datetime, timezone
from trading_bot.backtest_data import BacktestDataProvider

class LocalMoexProvider(BacktestDataProvider):
    MOEX_BASE = "http://127.0.0.1:{port}/iss/engines/stock/markets/shares/boards"

provider = LocalMoexProvider(cache_dir={json.dumps(tmp_dir)})
info = provider.get_ticker_info("SBER", class_code="TQBR")
candles, stats = provider.fetch_timeframe_candles(
    ticker="SBER",
    timeframe="H1",
    start_dt_utc=datetime(2026, 1, 15, 0, 0, tzinfo=timezone.utc),
    end_dt_utc=datetime(2026, 1, 15, 23, 59, tzinfo=timezone.utc),
    class_code="TQBR",
    use_cache=True,
)
print(json.dumps({{"lot_size": info.lot_size, "count": len(candles), "stats": stats}}))
"""
            env = dict(os.environ)
            # Ensure workers use local SQLite in tmp_dir (no PG env)
            env.pop("DATABASE_URL", None)
            env.pop("PGHOST", None)
            env["PYTHONPATH"] = os.getcwd()

            p1 = subprocess.Popen(
                [sys.executable, "-c", worker_code],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                env=env,
            )
            p2 = subprocess.Popen(
                [sys.executable, "-c", worker_code],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                env=env,
            )

            out1, err1 = p1.communicate(timeout=15)
            out2, err2 = p2.communicate(timeout=15)

            server.shutdown()
            server.server_close()

            self.assertEqual(p1.returncode, 0, f"Worker 1 failed: {err1}")
            self.assertEqual(p2.returncode, 0, f"Worker 2 failed: {err2}")

            res1 = json.loads(out1.strip().splitlines()[-1])
            res2 = json.loads(out2.strip().splitlines()[-1])

            self.assertEqual(res1["lot_size"], 10)
            self.assertEqual(res2["lot_size"], 10)
            self.assertEqual(res1["count"], 2)
            self.assertEqual(res2["count"], 2)

            # Strictly ONE HTTP request for meta and ONE HTTP request for candles across both OS processes!
            self.assertEqual(
                http_hits["meta"],
                1,
                f"Expected 1 cross-process MOEX metadata fetch, got {http_hits['meta']}",
            )
            self.assertEqual(
                http_hits["candles"],
                1,
                f"Expected 1 cross-process MOEX candles fetch, got {http_hits['candles']}",
            )


if __name__ == "__main__":
    unittest.main()
