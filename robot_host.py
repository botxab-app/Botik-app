# -*- coding: utf-8 -*-
"""
robot_host — управляемый мульти-раннер (шард) торговых роботов.

Поддерживает два режима работы:
  1. Динамический режим управления из веб-бэкенда (--control-port <PORT>):
     * поднимает локальный HTTP API на 127.0.0.1:<PORT> (защищён X-Internal-Secret);
     * принимает команды /bot/start, /bot/stop, /bot/stop-all, /status, /health, /shutdown;
     * хранит файлы каждого робота в родной папке bot_data/<botId>/ (state.json, bot.log);
     * маршрутизирует логи каждого потока робота в его персональный bot_data/<botId>/bot.log
       для мгновенного отображения в LogsDrawer веб-интерфейса;
     * объединяет потоки всех брокеров через хабы (tbank_hub, alor_hub, finam_hub, bcs_hub)
       с ленивым стартом, единым Dispatcher и чистой отпиской при остановке роботов.
  2. Статический режим (--config clients.json [--shard i --shards N]):
     * полностью совместим с PM2 ecosystem.config.js, --check и --plan.

Торговая логика MABot (Multik) и LongBot (Antigeil) не изменяется.
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import hmac
import importlib
import inspect
import json
import logging
import os
import signal
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from logging.handlers import RotatingFileHandler
from typing import Any, Callable, Dict, List, Optional, Tuple

try:
    import fcntl  # Linux/macOS: межпроцессные блокировки
except ImportError:  # Windows
    fcntl = None  # type: ignore

ROOT_DIR = os.path.dirname(os.path.abspath(__file__))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)
TRADING_BOT_DIR = os.path.join(ROOT_DIR, "trading_bot")
if TRADING_BOT_DIR not in sys.path:
    sys.path.insert(0, TRADING_BOT_DIR)

from trading_bot import alor_hub, bcs_hub, finam_hub, tbank_hub  # noqa: E402
from trading_bot.common import BOT_EVENT_CTX  # noqa: E402

log = logging.getLogger("RobotHost")
TBANK_BROKERS = {"tbank", "tinkoff"}
TIMEFRAME_MINUTES = {"M1": 1, "M5": 5, "M15": 15, "M30": 30, "H1": 60, "H4": 240, "D": 1440, "W": 10080}

MA_RESERVED = {
    "refresh_token",
    "ticker",
    "bot_id",
    "name",
    "workdir",
    "adapter",
    "broker",
    "account_id",
    "clear_console",
    "user_id",
}
MG_RESERVED = {"id", "ticker", "name", "workdir", "broker", "accountId", "brokerAccountId", "token"}


def try_flock(path: str) -> Optional[int]:
    """Неблокирующая эксклюзивная блокировка файла. Возвращает fd или None, если файл занят другим процессом/потоком."""
    if fcntl is None:
        return -1  # на Windows блокировок нет — поведение как раньше
    fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        os.close(fd)
        return None
    try:
        os.ftruncate(fd, 0)
        os.write(fd, f"{os.getpid()}\n".encode())
    except OSError:
        pass
    return fd


def release_flock(fd: Optional[int]) -> None:
    if fd is None or fd < 0:
        return
    try:
        fcntl.flock(fd, fcntl.LOCK_UN)  # type: ignore[union-attr]
    except Exception:
        pass
    try:
        os.close(fd)
    except OSError:
        pass


def enabled_hubs() -> set:
    """BOT_HUBS=tinkoff,alor,finam,bcs — какие брокеры работают через общие стримы. По умолчанию все."""
    raw = os.environ.get("BOT_HUBS")
    if raw is None:
        return {"tinkoff", "alor", "finam", "bcs"}
    out = {x.strip().lower() for x in raw.split(",") if x.strip()}
    return {"tinkoff" if x == "tbank" else x for x in out}


class ConfigError(Exception):
    pass


# ============================================================================
# Логирование: префикс [клиент/робот] + маршрутизация в bot_data/<botId>/bot.log
# ============================================================================
class BotPrefixFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        if getattr(record, "_host_prefixed", False):
            return True
        label = getattr(tbank_hub.CTX, "label", None)
        if not label:
            tname = threading.current_thread().name
            label = tname[4:] if tname.startswith("bot:") else None
        if label:
            try:
                record.msg = f"[{label}] {record.msg}"
            except Exception:
                pass
        record._host_prefixed = True
        return True


class PerBotFileLogHandler(logging.Handler):
    """
    Маршрутизирует логи из потоков роботов и колбэков хаба напрямую в персональный файл
    bot_data/<botId>/bot.log (в формате UTC), чтобы LogsDrawer в UI читал историю без задержек.
    """

    def __init__(self, max_bytes: int = 5 * 1024 * 1024, backup_count: int = 2):
        super().__init__(logging.INFO)
        self._lock = threading.Lock()
        self._handlers: Dict[str, RotatingFileHandler] = {}
        self._max_bytes = max_bytes
        self._backup_count = backup_count
        fmt = logging.Formatter("%(asctime)s UTC | %(levelname)-8s | %(name)s | %(message)s", "%Y-%m-%d %H:%M:%S")
        fmt.converter = time.gmtime
        self.setFormatter(fmt)

    def _get_handler(self, path: str) -> Optional[RotatingFileHandler]:
        with self._lock:
            h = self._handlers.get(path)
            if h is not None:
                return h
            try:
                os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
                h = RotatingFileHandler(
                    path,
                    maxBytes=self._max_bytes,
                    backupCount=self._backup_count,
                    encoding="utf-8",
                )
                try:
                    os.chmod(path, 0o600)
                except Exception:
                    pass
                h.setFormatter(self.formatter)
                self._handlers[path] = h
                return h
            except Exception:
                return None

    def emit(self, record: logging.LogRecord) -> None:
        if getattr(record, "_per_bot_written", False):
            return
        paths: List[str] = []
        ctx_path = getattr(tbank_hub.CTX, "bot_log_path", None)
        if ctx_path:
            paths.append(str(ctx_path))
        extra_paths = getattr(record, "bot_log_paths", None)
        if extra_paths:
            for p in extra_paths:
                if p and str(p) not in paths:
                    paths.append(str(p))
        if not paths:
            return
        record._per_bot_written = True
        for log_path in paths:
            h = self._get_handler(log_path)
            if h is None:
                continue
            try:
                h.emit(record)
            except Exception:
                pass

    def close_path(self, path: str) -> None:
        with self._lock:
            h = self._handlers.pop(path, None)
        if h is not None:
            try:
                h.flush()
                h.close()
            except Exception:
                pass

    def close(self) -> None:
        with self._lock:
            hs = list(self._handlers.values())
            self._handlers.clear()
        for h in hs:
            try:
                h.flush()
                h.close()
            except Exception:
                pass
        super().close()


_PREFIX_FILTER = BotPrefixFilter()
_PER_BOT_HANDLER = PerBotFileLogHandler()


def setup_logging(log_dir: str, shard_name: str) -> None:
    os.makedirs(log_dir, mode=0o700, exist_ok=True)
    fmt = logging.Formatter("%(asctime)s UTC [%(levelname)s] %(name)s: %(message)s", "%Y-%m-%d %H:%M:%S")
    fmt.converter = time.gmtime
    root = logging.getLogger()
    root.setLevel(logging.INFO)

    console = logging.StreamHandler(sys.stdout)
    console.setFormatter(fmt)
    fileh = RotatingFileHandler(
        os.path.join(log_dir, f"host-{shard_name}.log"),
        maxBytes=20 * 1024 * 1024,
        backupCount=5,
        encoding="utf-8",
    )
    fileh.setFormatter(fmt)

    for h in (console, fileh, _PER_BOT_HANDLER):
        if _PREFIX_FILTER not in h.filters:
            h.addFilter(_PREFIX_FILTER)
        if h not in root.handlers:
            root.addHandler(h)


def attach_prefix_to_loggers(loggers: List[logging.Logger]) -> None:
    """Подключает префикс и персональный файловый роутер к логгерам роботов и адаптеров."""
    for lg in loggers:
        if lg is None:
            continue
        for h in lg.handlers:
            if _PREFIX_FILTER not in h.filters:
                h.filters.insert(0, _PREFIX_FILTER)
        if _PER_BOT_HANDLER not in lg.handlers:
            lg.addHandler(_PER_BOT_HANDLER)


# ============================================================================
# Конфигурация и утилиты
# ============================================================================
def resolve_token(client: Dict[str, Any], base_dir: str) -> str:
    if client.get("token_env"):
        tok = os.environ.get(str(client["token_env"]), "").strip()
        if not tok:
            raise ConfigError(f"переменная окружения {client['token_env']} не задана или пуста")
        return tok
    if client.get("token_file"):
        path = client["token_file"]
        if not os.path.isabs(path):
            path = os.path.join(base_dir, path)
        try:
            with open(path, "r", encoding="utf-8") as f:
                tok = f.read().strip()
        except OSError as e:
            raise ConfigError(f"не удалось прочитать token_file {path}: {e}")
        if not tok:
            raise ConfigError(f"token_file {path} пустой")
        return tok
    if client.get("token") is not None:
        return str(client["token"]).strip()
    if str(client.get("broker") or "").strip().lower() in ("paper", "simulation", "demo"):
        return ""
    raise ConfigError("не задан token_env / token_file / token")


def stable_shard(client_id: str, shards: int) -> int:
    return int(hashlib.sha1(client_id.encode("utf-8")).hexdigest(), 16) % max(1, int(shards))


def normalize_ma_params(params: Dict[str, Any]) -> Dict[str, Any]:
    p = dict(params)
    tf = p.get("candle_timeframe")
    if tf is not None:
        tf = str(tf).strip().upper()
        if tf not in TIMEFRAME_MINUTES:
            raise ConfigError(f"candle_timeframe={tf} не поддерживается (допустимо: {', '.join(TIMEFRAME_MINUTES)})")
        p["candle_timeframe"] = tf
    im = p.get("interval_minutes")
    if tf and im is None:
        p["interval_minutes"] = TIMEFRAME_MINUTES[tf]
    elif im is not None and tf is None:
        inv = {v: k for k, v in TIMEFRAME_MINUTES.items()}
        if int(im) not in inv:
            raise ConfigError(f"interval_minutes={im} не соответствует ни одному таймфрейму")
        p["candle_timeframe"] = inv[int(im)]
    elif tf and im is not None and TIMEFRAME_MINUTES[tf] != int(im):
        raise ConfigError(f"candle_timeframe={tf} и interval_minutes={im} не совпадают")
    return p


def load_config(path: str) -> Dict[str, Any]:
    with open(path, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    if not isinstance(cfg.get("clients"), list):
        raise ConfigError("в конфиге нет списка clients")
    return cfg


def select_clients(
    cfg: Dict[str, Any],
    shard: Optional[int],
    shards: Optional[int],
    only_ids: Optional[List[str]],
) -> List[Dict[str, Any]]:
    out = []
    for c in cfg["clients"]:
        cid = str(c.get("id") or "").strip()
        if not cid:
            raise ConfigError("у клиента нет id")
        if only_ids is not None:
            if cid in only_ids:
                out.append(c)
        elif shards:
            if stable_shard(cid, shards) == shard:
                out.append(c)
        else:
            out.append(c)
    return out


def api_config_to_robot_spec(
    cfg: Dict[str, Any],
    token: str,
    base_dir: str,
    workdir: Optional[str] = None,
) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """
    Конвертирует JSON-конфиг робота из веб-интерфейса (BotProcessManager.ts)
    в внутренний формат (client_cfg, robot_spec), полностью совместимый с multik_runner.py и martingale_v3.py.
    """
    bot_id = str(cfg.get("id") or cfg.get("botId") or "").strip()
    if not bot_id:
        raise ConfigError("отсутствует config.id")

    ticker = str(cfg.get("ticker") or "SBER").strip().upper()
    broker = str(cfg.get("broker") or "bcs").strip().lower()
    if broker == "tbank":
        broker = "tinkoff"
    account_id = str(cfg.get("brokerAccountId") or cfg.get("accountId") or cfg.get("account_id") or "").strip()
    user_id = str(cfg.get("userId") or cfg.get("user_id") or "").strip()
    key_id = str(cfg.get("keyId") or cfg.get("key_id") or "").strip()
    bot_type_raw = str(cfg.get("botType") or cfg.get("type") or "antigeil").strip().lower()

    # Группируем клиентов по (user_id, broker, account_id/key_id/hash токена) — все роботы одного счета делят адаптер и OrdersHub
    tok_hash = hashlib.sha1((token or "").encode("utf-8")).hexdigest()[:10] if token else "notok"
    acct_part = account_id or key_id or tok_hash
    client_id = str(cfg.get("clientKey") or f"{user_id or 'user'}:{broker}:{acct_part}")

    resolved_workdir = workdir or cfg.get("workdir") or os.path.join(base_dir, "bot_data", bot_id)
    if not os.path.isabs(resolved_workdir):
        resolved_workdir = os.path.join(base_dir, resolved_workdir)

    client_cfg = {
        "id": client_id,
        "user_id": user_id or None,
        "broker": broker,
        "account_id": account_id or None,
        "token": token,
    }

    is_futures = bot_type_raw in ("futures", "forts", "fut")
    if bot_type_raw in ("multik", "ma") or is_futures:
        tf = str(cfg.get("timeframe") or cfg.get("candle_timeframe") or "M5").strip().upper()
        if tf not in TIMEFRAME_MINUTES:
            tf = "M5"
        raw_strats = cfg.get("strategies")
        if isinstance(raw_strats, str):
            strat_list = [s.strip() for s in raw_strats.split(",") if s.strip()]
        elif isinstance(raw_strats, list):
            strat_list = [str(s).strip() for s in raw_strats if str(s).strip()]
        else:
            strat_list = ["ma_cross"]
        strategy_list = [("ma_divergence_v2_price" if s == "ma_divergence" else s) for s in strat_list] or ["ma_cross"]

        raw_weights = cfg.get("strategyWeights") or cfg.get("strategy_weights") or {}
        strategy_weights: Dict[str, float] = {}
        if isinstance(raw_weights, dict):
            for k, v in raw_weights.items():
                try:
                    strategy_weights[str(k)] = float(v)
                except (TypeError, ValueError):
                    pass

        ma_strat = str(cfg.get("maStrategy") or cfg.get("ma_strategy") or "cross").strip().lower()
        if ma_strat == "divergence":
            ma_strat = "divergence_v2_price"

        use_ma_raw = cfg.get("useMa") if "useMa" in cfg else cfg.get("use_ma")
        if use_ma_raw is False or (raw_strats is not None and not any(s.startswith("ma_") for s in strategy_list)):
            use_ma = False
        elif use_ma_raw is True:
            use_ma = True
        else:
            use_ma = any(s.startswith("ma_") for s in strategy_list)

        use_macd = bool(cfg.get("useMacd") or cfg.get("use_macd") or any("macd" in s for s in strategy_list))
        use_macd_hist = bool(cfg.get("useMacdHist") or cfg.get("use_macd_hist") or any("macd_hist" in s for s in strategy_list))
        use_rsi = bool(cfg.get("useRsi") or cfg.get("use_rsi") or any("rsi" in s for s in strategy_list))
        use_elliott = bool(cfg.get("useElliott") or cfg.get("use_elliott") or any("elliott" in s.lower() for s in strategy_list))
        use_tema = bool(cfg.get("useTema") or cfg.get("use_tema") or any(s.lower() == "tema" for s in strategy_list))

        elliott_zigzag_raw = cfg.get("elliottZigzagPct") if cfg.get("elliottZigzagPct") is not None else cfg.get("elliott_zigzag_pct", 0.8)
        elliott_pivot_raw = cfg.get("elliottPivotBars") if cfg.get("elliottPivotBars") is not None else cfg.get("elliott_pivot_bars", 3)
        elliott_tol_raw = (
            cfg.get("elliottClusterTolerancePct")
            if cfg.get("elliottClusterTolerancePct") is not None
            else cfg.get("elliott_cluster_tolerance_pct", 0.45)
        )
        elliott_conf_raw = (
            cfg.get("elliottRequireConfirmation")
            if cfg.get("elliottRequireConfirmation") is not None
            else cfg.get("elliott_require_confirmation", True)
        )
        if isinstance(elliott_conf_raw, str):
            elliott_require_confirmation = elliott_conf_raw.strip().lower() in ("1", "true", "yes", "on", "да")
        else:
            elliott_require_confirmation = bool(True if elliott_conf_raw is None else elliott_conf_raw)

        tema_period_raw = cfg.get("temaPeriod") if cfg.get("temaPeriod") is not None else cfg.get("tema_period", 9)
        tema_long_raw = cfg.get("temaLongBars") if cfg.get("temaLongBars") is not None else cfg.get("tema_long_bars", 3)
        tema_short_raw = cfg.get("temaShortBars") if cfg.get("temaShortBars") is not None else cfg.get("tema_short_bars", 1)
        tema_flat_raw = cfg.get("temaFlatExitBars") if cfg.get("temaFlatExitBars") is not None else cfg.get("tema_flat_exit_bars", 0)

        params: Dict[str, Any] = {
            "fast_period": int(cfg.get("fastPeriod") if cfg.get("fastPeriod") is not None else cfg.get("fast_period", 9)),
            "slow_period": int(cfg.get("slowPeriod") if cfg.get("slowPeriod") is not None else cfg.get("slow_period", 21)),
            "interval_minutes": TIMEFRAME_MINUTES[tf],
            "candle_timeframe": tf,
            "max_position_percent": float(cfg.get("maxPositionPercent") if cfg.get("maxPositionPercent") is not None else cfg.get("max_position_percent", 50.0)),
            "trade_mode": str(cfg.get("tradeMode") or cfg.get("trade_mode") or "both").strip().lower(),
            "order_type": str(cfg.get("orderType") or cfg.get("order_type") or "market").strip().lower(),
            "strategies": strategy_list,
            "signal_combine_mode": str(cfg.get("signalCombineMode") or cfg.get("signal_combine_mode") or "any").strip().lower(),
            "strategy_weights": strategy_weights,
            "ma_strategy": ma_strat,
            "divergence_percent": float(cfg.get("divergencePercent") if cfg.get("divergencePercent") is not None else cfg.get("divergence_percent", 0.5)),
            "divergence_entry_distance": float(cfg.get("divergenceEntryDistance") if cfg.get("divergenceEntryDistance") is not None else cfg.get("divergence_entry_distance", 0.01)),
            "ma_hysteresis": max(0.0, float((cfg.get("maHysteresis") if cfg.get("maHysteresis") is not None else cfg.get("ma_hysteresis", 0.0)) or 0.0)),
            "macd_hysteresis": max(0.0, float((cfg.get("macdHysteresis") if cfg.get("macdHysteresis") is not None else cfg.get("macd_hysteresis", 0.0)) or 0.0)),
            "use_ma": use_ma,
            "use_macd": use_macd,
            "use_macd_hist": use_macd_hist,
            "macd_fast": int(cfg.get("macdFast") if cfg.get("macdFast") is not None else cfg.get("macd_fast", 12)),
            "macd_slow": int(cfg.get("macdSlow") if cfg.get("macdSlow") is not None else cfg.get("macd_slow", 26)),
            "macd_signal": int(cfg.get("macdSignal") if cfg.get("macdSignal") is not None else cfg.get("macd_signal", 9)),
            "hist_bars_threshold": int(cfg.get("histBarsThreshold") if cfg.get("histBarsThreshold") is not None else cfg.get("hist_bars_threshold", 3)),
            "adverse_exit_percent": float(cfg.get("adverseExitPercent") if cfg.get("adverseExitPercent") is not None else cfg.get("adverse_exit_percent", 0.7)),
            "use_trailing_stop": bool(cfg.get("useTrailingStop") or cfg.get("use_trailing_stop", False)),
            "use_breakeven": bool(cfg.get("useBreakeven") or cfg.get("use_breakeven", False)),
            "breakeven_percent": float(cfg.get("breakevenPercent") if cfg.get("breakevenPercent") is not None else cfg.get("breakeven_percent", 1.5)),
            "use_bias": bool(cfg.get("useBias") or cfg.get("use_bias", False)),
            "use_rsi": use_rsi,
            "rsi_period": int(cfg.get("rsiPeriod") if cfg.get("rsiPeriod") is not None else cfg.get("rsi_period", 14)),
            "rsi_overbought": int(cfg.get("rsiOverbought") if cfg.get("rsiOverbought") is not None else cfg.get("rsi_overbought", 70)),
            "rsi_oversold": int(cfg.get("rsiOversold") if cfg.get("rsiOversold") is not None else cfg.get("rsi_oversold", 30)),
            "use_elliott": use_elliott,
            "elliott_zigzag_pct": max(0.05, float(elliott_zigzag_raw if elliott_zigzag_raw is not None else 0.8)),
            "elliott_pivot_bars": max(1, int(elliott_pivot_raw if elliott_pivot_raw is not None else 3)),
            "elliott_cluster_tolerance_pct": max(0.05, float(elliott_tol_raw if elliott_tol_raw is not None else 0.45)),
            "elliott_require_confirmation": elliott_require_confirmation,
            "use_tema": use_tema,
            "tema_period": max(1, min(50, int(tema_period_raw if tema_period_raw is not None else 9))),
            "tema_long_bars": max(1, min(10, int(tema_long_raw if tema_long_raw is not None else 3))),
            "tema_short_bars": max(1, min(10, int(tema_short_raw if tema_short_raw is not None else 1))),
            "tema_flat_exit_bars": max(0, min(10, int(tema_flat_raw if tema_flat_raw is not None else 0))),
            "use_candle_subscription": bool(token and len(token) > 20),
        }
        daily_loss = float(cfg.get("dailyLossLimit") if cfg.get("dailyLossLimit") is not None else cfg.get("daily_loss_limit_rub", 0.0) or 0.0)
        if daily_loss > 0:
            params["daily_loss_limit_rub"] = daily_loss

        if is_futures:
            raw_cc = str(cfg.get("classCode") or cfg.get("class_code") or "SPBFUT").strip().upper() or "SPBFUT"
            raw_max_contracts = cfg.get("maxContracts") if cfg.get("maxContracts") is not None else cfg.get("max_contracts")
            max_contracts_val = None
            if raw_max_contracts is not None:
                try:
                    if int(raw_max_contracts) > 0:
                        max_contracts_val = int(raw_max_contracts)
                except (TypeError, ValueError):
                    pass

            raw_fsp = cfg.get("fallbackStepPrice") if cfg.get("fallbackStepPrice") is not None else cfg.get("fallback_step_price")
            fallback_sp = None
            if raw_fsp is not None:
                try:
                    if float(raw_fsp) > 0:
                        fallback_sp = float(raw_fsp)
                except (TypeError, ValueError):
                    pass

            raw_fim = cfg.get("fallbackInitialMargin") if cfg.get("fallbackInitialMargin") is not None else cfg.get("fallback_initial_margin")
            fallback_im = None
            if raw_fim is not None:
                try:
                    if float(raw_fim) > 0:
                        fallback_im = float(raw_fim)
                except (TypeError, ValueError):
                    pass

            params.update({
                "class_code": raw_cc,
                "max_contracts": max_contracts_val,
                "close_before_expiration_days": int(
                    cfg.get("closeBeforeExpirationDays")
                    if cfg.get("closeBeforeExpirationDays") is not None
                    else cfg.get("close_before_expiration_days", 1)
                ),
                "auto_close_on_expiration": bool(
                    cfg.get("autoCloseOnExpiration")
                    if cfg.get("autoCloseOnExpiration") is not None
                    else cfg.get("auto_close_on_expiration", True)
                ),
                "avoid_clearing_minutes": int(
                    cfg.get("avoidClearingMinutes")
                    if cfg.get("avoidClearingMinutes") is not None
                    else cfg.get("avoid_clearing_minutes", 2)
                ),
                "allow_min_one_contract": bool(
                    cfg.get("allowMinOneContract")
                    if cfg.get("allowMinOneContract") is not None
                    else cfg.get("allow_min_one_contract", False)
                ),
                "fallback_step_price": fallback_sp,
                "fallback_initial_margin": fallback_im,
            })

            robot_spec = {
                "id": bot_id,
                "type": "futures",
                "ticker": ticker,
                "name": cfg.get("name") or f"Робот {ticker} (Futures)",
                "workdir": resolved_workdir,
                "user_id": user_id or None,
                "params": params,
            }
        else:
            robot_spec = {
                "id": bot_id,
                "type": "ma",
                "ticker": ticker,
                "name": cfg.get("name") or f"Робот {ticker} (Multik)",
                "workdir": resolved_workdir,
                "user_id": user_id or None,
                "params": params,
            }
    else:
        raw_risk_mode = str(cfg.get("riskMode") or cfg.get("risk_mode") or "low").strip().lower()
        mg_params: Dict[str, Any] = {
            "E": float(cfg.get("E") if cfg.get("E") is not None else 50000),
            "P": float(cfg.get("P") if cfg.get("P") is not None else 1.5),
            "Z": float(cfg.get("Z") if cfg.get("Z") is not None else 0.8),
            "C": float(cfg.get("C") if cfg.get("C") is not None else 0.8),
            "riskMode": "high" if raw_risk_mode == "high" else "low",
            "orderType": str(cfg.get("orderType") or cfg.get("order_type") or "market").strip().lower(),
        }
        start_amt = cfg.get("startAmountM") if cfg.get("startAmountM") is not None else cfg.get("startAmount")
        if start_amt is not None and float(start_amt) > 0:
            mg_params["startAmountM"] = float(start_amt)
        start_lots = cfg.get("startLots") if cfg.get("startLots") is not None else cfg.get("start_lots")
        if start_lots is not None and int(start_lots) > 0:
            mg_params["startLots"] = int(start_lots)
        if cfg.get("maxStartPriceDeviation") is not None:
            mg_params["maxStartPriceDeviation"] = float(cfg["maxStartPriceDeviation"])
        if cfg.get("startOrderTimeout") is not None:
            mg_params["startOrderTimeout"] = float(cfg["startOrderTimeout"])

        robot_spec = {
            "id": bot_id,
            "type": "martingale",
            "ticker": ticker,
            "name": cfg.get("name") or f"Робот {ticker}",
            "workdir": resolved_workdir,
            "user_id": user_id or None,
            "params": mg_params,
        }

    return client_cfg, robot_spec


# ============================================================================
# Импорт роботов и «хостовые» подклассы
# ============================================================================
class RobotModules:
    def __init__(self, robots_path: str, need_ma: bool = True, need_mg: bool = True, need_futures: bool = True):
        if robots_path and robots_path not in sys.path:
            sys.path.insert(0, robots_path)
        self.ma_mod = self._import(["trading_bot.ma_bot", "ma_bot"]) if need_ma else None
        self.fut_mod = self._import(["trading_bot.futures_bot", "futures_bot"], required=False) if (need_ma or need_futures) else None
        self.mg_mod = self._import(["martingale_v3", "trading_bot.martingale_v3"]) if need_mg else None
        self.adapters_mod = self._import(["trading_bot.adapters", "adapters"], required=False)
        self._tls = threading.local()
        self.bcs_hub_reg: Optional[bcs_hub.BcsHubRegistry] = None
        self.HostedMABot = self._make_hosted_ma_class(self.ma_mod.MABot, "HostedMABot") if self.ma_mod else None
        self.HostedFuturesBot = (
            self._make_hosted_ma_class(self.fut_mod.FuturesBot, "HostedFuturesBot")
            if self.fut_mod and hasattr(self.fut_mod, "FuturesBot")
            else None
        )
        self.HostedLongBot = self._make_hosted_longbot() if self.mg_mod else None
        if self.mg_mod is not None:
            self._install_mg_adapter_injection()

    @staticmethod
    def _import(names: List[str], required: bool = True):
        errors = []
        for n in names:
            try:
                return importlib.import_module(n)
            except ImportError as e:
                errors.append(f"{n}: {e}")
        if required:
            raise ConfigError("не удалось импортировать робота: " + " | ".join(errors))
        return None

    def _make_hosted_ma_class(self, BaseCls: Any, cls_name: str):
        mods_ref = self

        class _HostedBot(BaseCls):
            def __init__(self, *args, host_recovery_lock: threading.Lock, **kwargs):
                self._host_recovery_lock = host_recovery_lock
                self._host_client = getattr(tbank_hub.CTX, "client", None)
                self._bcs_trading_proxy: Optional[bcs_hub.BcsTradingBotProxy] = None
                super().__init__(*args, **kwargs)

            def _setup_signal_handlers(self):
                # Сигналы ОС обрабатывает шард-хост
                pass

            @property
            def _GLOBAL_RECOVERY_LOCK(self):
                return self._host_recovery_lock

            def _ensure_bcs_trading_proxy(self) -> Optional[bcs_hub.BcsTradingBotProxy]:
                if str(getattr(self, "broker_id", "bcs") or "bcs").lower() != "bcs":
                    return None
                reg = mods_ref.bcs_hub_reg
                client = getattr(tbank_hub.CTX, "client", None) or getattr(self, "_host_client", None)
                if reg is None or not reg.enabled or client is None:
                    return None
                if self._bcs_trading_proxy is None:
                    self._bcs_trading_proxy = bcs_hub.BcsTradingBotProxy(reg, client, self)
                return self._bcs_trading_proxy

            def _start_websocket(self):
                proxy = self._ensure_bcs_trading_proxy()
                if proxy is not None:
                    proxy.attach_trading()
                    return
                super()._start_websocket()

            def _start_orders_websocket(self):
                proxy = self._ensure_bcs_trading_proxy()
                if proxy is not None:
                    proxy.attach_trading()
                    return
                super()._start_orders_websocket()

            def _start_execution_websocket(self):
                proxy = self._ensure_bcs_trading_proxy()
                if proxy is not None:
                    proxy.attach_trading()
                    return
                super()._start_execution_websocket()

            def _start_orderbook_websocket(self):
                proxy = self._ensure_bcs_trading_proxy()
                if proxy is not None:
                    proxy.attach_orderbook()
                    return
                super()._start_orderbook_websocket()

        _HostedBot.__name__ = cls_name
        return _HostedBot

    def _make_hosted_longbot(self):
        LongBot = self.mg_mod.LongBot

        class HostedLongBot(LongBot):
            def _acquire_pid_lock(self):
                # Уникальность робота гарантирует хост; отключаем sys.exit(1)
                pass

            def _release_pid_lock(self):
                pass

        HostedLongBot.__name__ = "HostedLongBot"
        return HostedLongBot

    def _install_mg_adapter_injection(self):
        orig = getattr(self.mg_mod, "ExchangeAdapterFactory", None)
        if orig is None:
            return
        tls = self._tls

        class _InjectingFactory:
            @staticmethod
            def create(*args, **kwargs):
                inj = getattr(tls, "adapter", None)
                if inj is not None:
                    return inj
                return orig.create(*args, **kwargs)

        self.mg_mod.ExchangeAdapterFactory = _InjectingFactory

    @contextlib.contextmanager
    def inject_adapter(self, adapter):
        prev = getattr(self._tls, "adapter", None)
        self._tls.adapter = adapter
        try:
            yield
        finally:
            self._tls.adapter = prev

    def robot_loggers(self) -> List[logging.Logger]:
        out = []
        for mod in (self.ma_mod, self.fut_mod, self.mg_mod):
            lg = getattr(mod, "logger", None) if mod else None
            if isinstance(lg, logging.Logger) and lg not in out:
                out.append(lg)
        for name in (
            "TinkoffAdapter",
            "TinkoffGrpc",
            "TBankHub",
            "AlorAdapter",
            "AlorHub",
            "FinamAdapter",
            "FinamHub",
            "BCSAdapter",
            "BcsHub",
            "PaperAdapter",
            "LongBot",
            "martingale",
        ):
            lg = logging.getLogger(name)
            if lg not in out:
                out.append(lg)
        return out

    def subscriber_modules(self) -> List[Any]:
        mods = []
        for n in ("trading_bot.tinkoff_subscriber", "tinkoff_subscriber"):
            m = sys.modules.get(n)
            if m is None and n.startswith("trading_bot."):
                try:
                    m = importlib.import_module(n)
                except ImportError:
                    m = None
            if m is not None and m not in mods and hasattr(m, "TinkoffStreamSubscriber"):
                mods.append(m)
        return mods

    def alor_subscriber_modules(self) -> List[Any]:
        mods = []
        for n in ("trading_bot.alor_subscriber", "alor_subscriber"):
            m = sys.modules.get(n)
            if m is None and n.startswith("trading_bot."):
                try:
                    m = importlib.import_module(n)
                except ImportError:
                    m = None
            if m is not None and m not in mods and hasattr(m, "AlorStreamSubscriber"):
                mods.append(m)
        return mods

    def finam_subscriber_modules(self) -> List[Any]:
        mods = []
        for n in ("trading_bot.finam_subscriber", "finam_subscriber"):
            m = sys.modules.get(n)
            if m is None and n.startswith("trading_bot."):
                try:
                    m = importlib.import_module(n)
                except ImportError:
                    m = None
            if m is not None and m not in mods and hasattr(m, "FinamStreamSubscriber"):
                mods.append(m)
        return mods

    def bcs_candle_modules(self) -> List[Any]:
        mods = []
        for n in ("trading_bot.candle_subscriber", "candle_subscriber", "trading_bot.base_bot", "base_bot"):
            m = sys.modules.get(n)
            if m is None and n == "trading_bot.candle_subscriber":
                try:
                    m = importlib.import_module(n)
                except ImportError:
                    m = None
            if m is not None and m not in mods and hasattr(m, "LastCandleSubscriber"):
                mods.append(m)
        return mods

    def bcs_longbot_modules(self) -> List[Any]:
        mods = []
        for n in ("martingale_v3", "trading_bot.martingale_v3"):
            m = sys.modules.get(n)
            if m is not None and m not in mods and hasattr(m, "BcsMarketDataWsClient"):
                mods.append(m)
        if self.mg_mod is not None and self.mg_mod not in mods and hasattr(self.mg_mod, "BcsMarketDataWsClient"):
            mods.append(self.mg_mod)
        return mods


# ============================================================================
# Клиент: токен, счёт, общий адаптер, свой recovery-lock
# ============================================================================
class ClientContext:
    def __init__(self, cfg: Dict[str, Any], token: str, base_dir: str, share_adapter: bool, mods: RobotModules):
        self.id = str(cfg["id"])
        self.user_id: Optional[str] = str(cfg.get("user_id") or "").strip() or None
        self.broker = str(cfg.get("broker") or "tinkoff").strip().lower()
        if self.broker == "tbank":
            self.broker = "tinkoff"
        self.account_id = str(cfg.get("account_id") or "").strip() or None
        self.token = token
        # Для paper-режима общий адаптер никогда не используется (у каждого бумажного робота свой виртуальный баланс)
        self.share_adapter = bool(share_adapter) and self.broker != "paper"
        self.dir = os.path.join(base_dir, "bot_data", "_clients", hashlib.sha1(self.id.encode("utf-8")).hexdigest()[:12])
        self.recovery_lock = threading.Lock()
        self._mods = mods
        self._adapter = None
        self._adapter_lock = threading.Lock()

    def shared_adapter(self):
        if not self.share_adapter:
            return None
        with self._adapter_lock:
            if self._adapter is None:
                if self._mods.adapters_mod is None:
                    raise ConfigError("share_adapter_per_client=true, но модуль adapters не найден")
                os.makedirs(self.dir, mode=0o700, exist_ok=True)
                self._adapter = self._mods.adapters_mod.ExchangeAdapterFactory.create(
                    broker=self.broker,
                    token=self.token,
                    account_id=self.account_id,
                    workdir=self.dir,
                )
                if self.broker in TBANK_BROKERS:
                    tbank_hub.install_per_ticker_price_cache(self._adapter)
                log.info(f"[{self.id}] создан общий адаптер {getattr(self._adapter, 'broker_name', self.broker)}")
            return self._adapter


# ============================================================================
# Ограничитель старта (защита от rate-limit шторма при массовом запуске)
# ============================================================================
class StartGate:
    def __init__(self, rate_per_sec: float = 5.0, max_concurrent: int = 10):
        self.interval = 1.0 / max(0.01, float(rate_per_sec))
        self.sem = threading.Semaphore(max(1, int(max_concurrent)))
        self._lock = threading.Lock()
        self._next = 0.0

    @contextlib.contextmanager
    def slot(self, stop_event: threading.Event):
        with self._lock:
            now = time.monotonic()
            wait = max(0.0, self._next - now)
            self._next = max(now, self._next) + self.interval
        if wait and stop_event.wait(wait):
            yield False
            return
        self.sem.acquire()
        try:
            yield not stop_event.is_set()
        finally:
            self.sem.release()


# ============================================================================
# Запуск одного робота в потоке с автоперезапуском и персональным bot.log
# ============================================================================
class RobotRunner:
    def __init__(
        self,
        client: ClientContext,
        spec: Dict[str, Any],
        mods: RobotModules,
        gate: StartGate,
        base_dir: str,
        max_restarts_per_hour: int = 20,
        restart_backoff_sec: float = 15.0,
    ):
        self.client = client
        self.spec = spec
        self.id = str(spec["id"])
        self.type = str(spec["type"]).strip().lower()
        self.ticker = str(spec["ticker"]).strip().upper()
        self.name = str(spec.get("name") or f"{self.client.id}/{self.id} {self.ticker}")
        self.user_id: Optional[str] = str(spec.get("user_id") or client.user_id or "").strip() or None
        self.mods = mods
        self.gate = gate

        # Родной путь bot_data/<botId>, полностью совместимый с веб-интерфейсом
        self.workdir = spec.get("workdir") or os.path.join(base_dir, "bot_data", self.id)
        if not os.path.isabs(self.workdir):
            self.workdir = os.path.join(base_dir, self.workdir)
        os.makedirs(self.workdir, mode=0o700, exist_ok=True)
        self.bot_log_path = os.path.join(self.workdir, "bot.log")

        self.max_restarts_per_hour = max_restarts_per_hour
        self.restart_backoff_sec = max(1.0, float(restart_backoff_sec))
        self.stop_event = threading.Event()
        self.thread: Optional[threading.Thread] = None
        self.bot = None
        self.status = "pending"
        self.started_at: Optional[float] = None
        self.restarts: List[float] = []
        self.last_error: Optional[str] = None
        self._proxies: List[Any] = []
        self._lock_fd: Optional[int] = None
        self._factory, self._run_name, self._stop_attr = self._build_factory()

    def _build_factory(self) -> Tuple[Callable[[], Any], str, str]:
        params = dict(self.spec.get("params") or {})

        if self.type in ("ma", "futures"):
            is_fut = self.type == "futures"
            hosted_cls = self.mods.HostedFuturesBot if is_fut else self.mods.HostedMABot
            orig_cls = getattr(self.mods.fut_mod, "FuturesBot", None) if is_fut else getattr(self.mods.ma_mod, "MABot", None)
            if hosted_cls is None or orig_cls is None:
                raise ConfigError(f"модуль {'futures_bot' if is_fut else 'ma_bot'} не загружен")
            daily_loss = params.pop("daily_loss_limit_rub", None)
            bad = MA_RESERVED & set(params)
            if bad:
                raise ConfigError(f"параметры {sorted(bad)} задаёт хост, уберите их из params")
            params = normalize_ma_params(params)
            sig = inspect.signature(orig_cls.__init__)
            unknown = [k for k in params if k not in sig.parameters]
            if unknown:
                raise ConfigError(f"неизвестные параметры {orig_cls.__name__}: {unknown}")

            def factory():
                shared_ad = self.client.shared_adapter()
                effective_acc_id = getattr(shared_ad, "account_id", None) or self.client.account_id
                bot = hosted_cls(
                    refresh_token=self.client.token,
                    ticker=self.ticker,
                    bot_id=self.id,
                    name=self.name,
                    workdir=self.workdir,
                    adapter=shared_ad,
                    broker=self.client.broker,
                    account_id=effective_acc_id,
                    user_id=self.user_id,
                    clear_console=False,
                    host_recovery_lock=self.client.recovery_lock,
                    **params,
                )
                if daily_loss and float(daily_loss) > 0:
                    bot.set_daily_loss_limit(float(daily_loss))
                return bot

            return factory, "run", "is_active"

        if self.type == "martingale":
            if self.mods.HostedLongBot is None:
                raise ConfigError("модуль martingale_v3 не загружен")
            bad = MG_RESERVED & set(params)
            if bad:
                raise ConfigError(f"параметры {sorted(bad)} задаёт хост, уберите их из params")
            config = {
                **params,
                "id": self.id,
                "name": self.name,
                "ticker": self.ticker,
                "classCode": "TQBR",
                "workdir": self.workdir,
                "broker": self.client.broker,
                "accountId": self.client.account_id or "",
                "userId": self.user_id or "",
            }

            def factory():
                shared_ad = self.client.shared_adapter()
                resolved_acc_id = getattr(shared_ad, "account_id", None) or self.client.account_id or ""
                run_cfg = {**config, "accountId": resolved_acc_id}
                with self.mods.inject_adapter(shared_ad):
                    return self.mods.HostedLongBot(
                        config=run_cfg,
                        token=self.client.token,
                        bot_id=self.id,
                        workdir=self.workdir,
                        user_id=self.user_id,
                    )

            return factory, "run_loop", "is_running"

        raise ConfigError(f"неизвестный type={self.type} (ожидается ma, futures или martingale)")

    def start(self):
        self.thread = threading.Thread(
            target=self._thread_main,
            name=f"bot:{self.client.id}/{self.id}",
            daemon=True,
        )
        self.thread.start()

    def _bind_thread_context(self) -> None:
        tbank_hub.CTX.client = self.client
        tbank_hub.CTX.label = f"{self.client.id}/{self.id}"
        tbank_hub.CTX.bot_id = self.id
        tbank_hub.CTX.user_id = self.user_id
        tbank_hub.CTX.bot_log_path = self.bot_log_path
        tbank_hub.CTX.proxies = self._proxies
        BOT_EVENT_CTX.bot_id = self.id
        BOT_EVENT_CTX.user_id = self.user_id

    def _clear_thread_context(self) -> None:
        tbank_hub.CTX.client = None
        tbank_hub.CTX.label = None
        tbank_hub.CTX.bot_id = None
        tbank_hub.CTX.user_id = None
        tbank_hub.CTX.bot_log_path = None
        tbank_hub.CTX.proxies = None
        BOT_EVENT_CTX.bot_id = None
        BOT_EVENT_CTX.user_id = None

    def _acquire_bot_lock(self) -> bool:
        """
        Один робот (bot_data/<botId>) — один работающий экземпляр на сервере. Блокировка держится,
        пока поток робота жив. Защищает от двойной торговли, когда:
          * робота перезапустили, а прежний поток ещё досыпает цикл (LongBot ждёт до 60 с);
          * после рестарта Node остался старый шард, а робота запустили в новом.
        """
        path = os.path.join(self.workdir, ".robot.lock")
        warned = False
        while not self.stop_event.is_set():
            fd = try_flock(path)
            if fd is not None:
                self._lock_fd = fd
                return True
            if not warned:
                holder = ""
                try:
                    with open(path, "r", encoding="utf-8") as f:
                        holder = f.read().strip()
                except OSError:
                    pass
                log.warning(
                    f"робот {self.id} уже работает в другом потоке/процессе (PID {holder or '?'}) — "
                    f"ждём его остановки, второй экземпляр не запускается"
                )
                warned = True
            self.status = "waiting_previous_instance"
            if self.stop_event.wait(2.0):
                break
        return False

    def _thread_main(self):
        self._bind_thread_context()
        backoff = self.restart_backoff_sec
        try:
            if not self._acquire_bot_lock():
                return
            while not self.stop_event.is_set():
                self.status = "waiting_start_slot"
                with self.gate.slot(self.stop_event) as ok:
                    if not ok:
                        break
                    self.status = "starting"
                    try:
                        self.bot = self._factory()
                    except BaseException as e:
                        self.bot = None
                        self._record_error("ошибка запуска", e)
                        self._cleanup_bot()
                if self.stop_event.is_set():
                    self._cleanup_bot()
                    break
                if self.bot is not None:
                    self.status = "running"
                    self.started_at = time.time()
                    backoff = self.restart_backoff_sec
                    crashed = False
                    try:
                        getattr(self.bot, self._run_name)()
                    except BaseException as e:
                        crashed = True
                        self._record_error("робот упал", e)
                    self._cleanup_bot()
                    if self.stop_event.is_set():
                        break
                    if not crashed:
                        log.warning("основной цикл робота завершился без команды остановки — перезапуск")

                now = time.time()
                self.restarts = [t for t in self.restarts if now - t < 3600] + [now]
                if len(self.restarts) > self.max_restarts_per_hour:
                    self.status = "failed"
                    log.error(f"больше {self.max_restarts_per_hour} перезапусков за час — робот остановлен")
                    return
                self.status = f"restart_wait_{int(backoff)}s"
                if self.stop_event.wait(backoff):
                    break
                backoff = min(backoff * 2, 300.0)
        finally:
            release_flock(self._lock_fd)
            self._lock_fd = None
            self.status = "stopped"
            self._clear_thread_context()

    def _cleanup_bot(self):
        bot = self.bot
        self.bot = None
        if bot is not None:
            try:
                setattr(bot, self._stop_attr, False)
            except Exception:
                pass
            if hasattr(bot, "save_state"):
                try:
                    bot.save_state()
                except Exception:
                    pass
            for attr in ("candle_subscriber", "tinkoff_ws_client", "finam_ws_client", "bcs_ws_client", "_bcs_trading_proxy"):
                sub = getattr(bot, attr, None)
                if sub is not None and hasattr(sub, "stop"):
                    try:
                        sub.stop()
                    except Exception:
                        pass
        for p in list(self._proxies):
            try:
                p.stop()
            except Exception:
                pass
        self._proxies.clear()

    def _record_error(self, what: str, e: BaseException):
        self.last_error = f"{what}: {type(e).__name__}: {e}"
        log.error(f"{self.last_error}\n{traceback.format_exc()}")

    def _request_bot_stop(self):
        bot = self.bot
        if bot is not None:
            try:
                setattr(bot, self._stop_attr, False)
            except Exception:
                pass

    def stop(self):
        self.stop_event.set()
        self._request_bot_stop()

    def info(self) -> Dict[str, Any]:
        now = time.time()
        return {
            "botId": self.id,
            "robot": self.id,
            "client": self.client.id,
            "userId": self.user_id,
            "broker": self.client.broker,
            "type": self.type,
            "ticker": self.ticker,
            "name": self.name,
            "status": self.status,
            "thread_alive": bool(self.thread and self.thread.is_alive()),
            "started_at": self.started_at,
            "uptime_seconds": int(now - self.started_at) if self.started_at and self.status == "running" else 0,
            "restarts_last_hour": len([t for t in self.restarts if now - t < 3600]),
            "last_error": self.last_error,
        }


# ============================================================================
# Динамический менеджер шарда + локальный HTTP Control API
# ============================================================================
def read_rss_mb() -> Optional[float]:
    try:
        import psutil  # type: ignore
        return round(psutil.Process().memory_info().rss / 1024 / 1024, 1)
    except Exception:
        pass
    try:
        with open("/proc/self/status", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return round(int(line.split()[1]) / 1024, 1)
    except Exception:
        pass
    return None


def setup_tbank_hub_dynamic(
    base_dir: str,
    mods: RobotModules,
    md_token: str = "",
    max_subscriptions_per_stream: int = 250,
    dispatch_workers: int = 8,
    dispatch_max_queue: int = 20000,
) -> Optional[tbank_hub.HubRegistry]:
    """Устанавливает HubSubscriberProxy с ленивой инициализацией MarketDataHub."""
    sub_mods = mods.subscriber_modules()
    if not sub_mods:
        log.warning("tbank_hub: модуль tinkoff_subscriber не найден — Т-Банк хаб не активирован")
        return None
    sm = sub_mods[0]
    real_cls = sm.TinkoffStreamSubscriber
    if getattr(real_cls, "_host_is_proxy", False):
        return None

    grpc_mods = [m for m in (sys.modules.get("trading_bot.tinkoff_grpc"), sys.modules.get("tinkoff_grpc")) if m is not None]
    for gm in grpc_mods:
        tbank_hub.install_subscription_status_decoding(gm)

    def _make_md_adapter(tok: str):
        if mods.adapters_mod is None:
            return None
        md_dir = os.path.join(base_dir, "bot_data", "_market_data")
        os.makedirs(md_dir, mode=0o700, exist_ok=True)
        return mods.adapters_mod.ExchangeAdapterFactory.create(
            broker="tinkoff",
            token=tok,
            account_id=None,
            workdir=md_dir,
        )

    dispatcher = tbank_hub.Dispatcher(workers=dispatch_workers, max_queue=dispatch_max_queue)
    md_hub = None
    if md_token:
        md_hub = tbank_hub.MarketDataHub(
            token=md_token,
            adapter=_make_md_adapter(md_token),
            real_cls=real_cls,
            candle_cls=sm.Candle,
            quotation_to_float=sm.quotation_to_float,
            dispatcher=dispatcher,
            max_subscriptions_per_stream=max_subscriptions_per_stream,
        )

    registry = tbank_hub.HubRegistry(
        real_cls=real_cls,
        md_hub=md_hub,
        dispatcher=dispatcher,
        candle_cls=sm.Candle,
        quotation_to_float=sm.quotation_to_float,
        max_subscriptions_per_stream=max_subscriptions_per_stream,
        md_token_override=md_token,
        md_adapter_factory=_make_md_adapter,
    )
    proxy_cls = tbank_hub.make_proxy_class(registry)
    proxy_cls._host_is_proxy = True
    for m in sub_mods:
        m.TinkoffStreamSubscriber = proxy_cls

    log.info(
        f"tbank_hub активирован (ленивый MarketDataHub: до {max_subscriptions_per_stream} подписок/стрим, "
        f"воркеров: {len(dispatcher.queues)})"
    )
    return registry


def setup_alor_hub_dynamic(
    mods: RobotModules,
    dispatcher: Optional[tbank_hub.Dispatcher] = None,
    dispatch_workers: int = 4,
    dispatch_max_queue: int = 20000,
) -> Optional[alor_hub.AlorHubRegistry]:
    """Устанавливает AlorHubSubscriberProxy для мультиплексирования WebSocket Алор по счетам."""
    sub_mods = mods.alor_subscriber_modules()
    if not sub_mods:
        log.warning("alor_hub: модуль alor_subscriber не найден — Алор хаб не активирован")
        return None
    sm = sub_mods[0]
    real_cls = sm.AlorStreamSubscriber
    if getattr(real_cls, "_host_is_proxy", False):
        return None

    registry = alor_hub.AlorHubRegistry(
        real_cls=real_cls,
        dispatcher=dispatcher,
        candle_cls=getattr(sm, "Candle", alor_hub.Candle),
        dispatch_workers=dispatch_workers,
        dispatch_max_queue=dispatch_max_queue,
    )
    proxy_cls = alor_hub.make_alor_proxy_class(registry)
    proxy_cls._host_is_proxy = True
    for m in sub_mods:
        m.AlorStreamSubscriber = proxy_cls

    log.info("alor_hub активирован (единый WebSocket wss://api.alor.ru/ws на брокерский счёт клиента)")
    return registry


def setup_finam_hub_dynamic(
    mods: RobotModules,
    dispatcher: Optional[tbank_hub.Dispatcher] = None,
    dispatch_workers: int = 4,
    dispatch_max_queue: int = 20000,
) -> Optional[finam_hub.FinamHubRegistry]:
    """Устанавливает FinamHubSubscriberProxy для мультиплексирования gRPC/WS Финам по счетам."""
    sub_mods = mods.finam_subscriber_modules()
    if not sub_mods:
        log.warning("finam_hub: модуль finam_subscriber не найден — Финам хаб не активирован")
        return None
    sm = sub_mods[0]
    real_cls = sm.FinamStreamSubscriber
    if getattr(real_cls, "_host_is_proxy", False):
        return None

    registry = finam_hub.FinamHubRegistry(
        real_cls=real_cls,
        dispatcher=dispatcher,
        candle_cls=getattr(sm, "Candle", finam_hub.Candle),
        dispatch_workers=dispatch_workers,
        dispatch_max_queue=dispatch_max_queue,
    )
    proxy_cls = finam_hub.make_finam_proxy_class(registry)
    proxy_cls._host_is_proxy = True
    for m in sub_mods:
        m.FinamStreamSubscriber = proxy_cls

    log.info("finam_hub активирован (общие gRPC/WS потоки Account, Orders, Trades, Quotes и Bars на счёт клиента)")
    return registry


def setup_bcs_hub_dynamic(
    mods: RobotModules,
    dispatcher: Optional[tbank_hub.Dispatcher] = None,
    dispatch_workers: int = 4,
    dispatch_max_queue: int = 20000,
) -> Optional[bcs_hub.BcsHubRegistry]:
    """Устанавливает прокси БКС для мультиплексирования MarketData и Portfolio/Orders/Execution WS."""
    candle_mods = mods.bcs_candle_modules()
    longbot_mods = mods.bcs_longbot_modules()
    if not candle_mods and not longbot_mods:
        log.warning("bcs_hub: модули candle_subscriber / martingale_v3 не найдены — БКС хаб не активирован")
        return None

    real_candle_cls = getattr(candle_mods[0], "LastCandleSubscriber", None) if candle_mods else None
    real_longbot_ws_cls = getattr(longbot_mods[0], "BcsMarketDataWsClient", None) if longbot_mods else None
    if getattr(real_candle_cls, "_host_is_proxy", False) or getattr(real_longbot_ws_cls, "_host_is_proxy", False):
        return mods.bcs_hub_reg

    candle_cls = getattr(candle_mods[0], "Candle", bcs_hub.Candle) if candle_mods else bcs_hub.Candle
    registry = bcs_hub.BcsHubRegistry(
        real_candle_cls=real_candle_cls,
        real_longbot_ws_cls=real_longbot_ws_cls,
        dispatcher=dispatcher,
        candle_cls=candle_cls,
        dispatch_workers=dispatch_workers,
        dispatch_max_queue=dispatch_max_queue,
    )

    if candle_mods and real_candle_cls is not None:
        candle_proxy_cls = bcs_hub.make_bcs_candle_proxy_class(registry)
        candle_proxy_cls._host_is_proxy = True
        for m in candle_mods:
            m.LastCandleSubscriber = candle_proxy_cls

    if longbot_mods and real_longbot_ws_cls is not None:
        lb_proxy_cls = bcs_hub.make_bcs_longbot_ws_proxy_class(registry)
        lb_proxy_cls._host_is_proxy = True
        for m in longbot_mods:
            m.BcsMarketDataWsClient = lb_proxy_cls

    mods.bcs_hub_reg = registry
    log.info(
        "bcs_hub активирован (общие Market Data, Portfolio, Orders и Execution WebSocket-потоки БКС на счёт клиента)"
    )
    return registry


class ShardController:
    def __init__(
        self,
        shard_name: str,
        base_dir: str,
        mods: RobotModules,
        gate: StartGate,
        hub: Optional[tbank_hub.HubRegistry],
        alor_hub_reg: Optional[alor_hub.AlorHubRegistry] = None,
        finam_hub_reg: Optional[finam_hub.FinamHubRegistry] = None,
        bcs_hub_reg: Optional[bcs_hub.BcsHubRegistry] = None,
        share_adapter_per_client: bool = True,
        max_restarts_per_hour: int = 20,
        restart_backoff_sec: float = 15.0,
        stop_all_event: Optional[threading.Event] = None,
    ):
        self.shard_name = shard_name
        self.base_dir = base_dir
        self.mods = mods
        self.gate = gate
        self.hub = hub
        self.alor_hub = alor_hub_reg
        self.finam_hub = finam_hub_reg
        self.bcs_hub = bcs_hub_reg
        self.share_adapter_per_client = share_adapter_per_client
        self.max_restarts_per_hour = max_restarts_per_hour
        self.restart_backoff_sec = restart_backoff_sec
        self.stop_all_event = stop_all_event or threading.Event()

        self._lock = threading.RLock()
        self.clients: Dict[str, ClientContext] = {}
        self.runners: Dict[str, RobotRunner] = {}
        self._stopping_runners: List[RobotRunner] = []
        self.baseline_rss_mb: Optional[float] = None

    def add_initial_runners(self, runners: List[RobotRunner]) -> None:
        with self._lock:
            for r in runners:
                self.clients[r.client.id] = r.client
                self.runners[r.id] = r

    def _get_or_create_client(self, client_cfg: Dict[str, Any], token: str) -> ClientContext:
        cid = str(client_cfg["id"])
        with self._lock:
            existing = self.clients.get(cid)
            if existing is not None and existing.token == token and existing.account_id == client_cfg.get("account_id"):
                return existing
            ctx = ClientContext(client_cfg, token, self.base_dir, self.share_adapter_per_client, self.mods)
            self.clients[cid] = ctx
            return ctx

    def start_bot_from_payload(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        cfg = payload.get("config") if isinstance(payload.get("config"), dict) else payload
        if not isinstance(cfg, dict):
            raise ConfigError("ожидается JSON объект config")
        token = str(payload.get("token") or cfg.get("token") or "").strip()
        workdir = payload.get("workdir")
        if payload.get("clientKey") and "clientKey" not in cfg:
            cfg = {**cfg, "clientKey": payload["clientKey"]}
        restart = bool(payload.get("restart", False))

        client_cfg, robot_spec = api_config_to_robot_spec(cfg, token, self.base_dir, workdir=workdir)
        bot_id = robot_spec["id"]

        old_runner: Optional[RobotRunner] = None
        with self._lock:
            existing = self.runners.get(bot_id)
            if existing is not None and existing.thread and existing.thread.is_alive() and not existing.stop_event.is_set():
                if not restart:
                    return {
                        "success": True,
                        "alreadyRunning": True,
                        "botId": bot_id,
                        "pid": os.getpid(),
                        "shard": self.shard_name,
                        "status": existing.status,
                    }
                old_runner = self.runners.pop(bot_id, None)

        if old_runner is not None:
            old_runner.stop()
            if old_runner.thread:
                old_runner.thread.join(timeout=5.0)

        ctx = self._get_or_create_client(client_cfg, token)
        runner = RobotRunner(
            client=ctx,
            spec=robot_spec,
            mods=self.mods,
            gate=self.gate,
            base_dir=self.base_dir,
            max_restarts_per_hour=self.max_restarts_per_hour,
            restart_backoff_sec=self.restart_backoff_sec,
        )
        with self._lock:
            self.runners[bot_id] = runner
        runner.start()
        log.info(f"[{ctx.id}/{bot_id}] динамический запуск {runner.type} {runner.ticker} (broker={ctx.broker})")
        return {
            "success": True,
            "botId": bot_id,
            "pid": os.getpid(),
            "shard": self.shard_name,
            "status": runner.status,
        }

    def stop_bot(self, bot_id: str, wait_sec: float = 5.0) -> Dict[str, Any]:
        bid = str(bot_id or "").strip()
        if not bid:
            return {"success": False, "error": "botId is required"}
        with self._lock:
            runner = self.runners.pop(bid, None)
            if runner is not None:
                self._stopping_runners.append(runner)
        if runner is None:
            return {"success": True, "botId": bid, "found": False, "wasRunning": False}

        if getattr(runner, "bot_log_path", None):
            log.info(
                f"🛑 [RobotHost] Получена команда остановки робота {bid} — завершаем работу...",
                extra={"bot_log_paths": [runner.bot_log_path]},
            )
        runner.stop()
        if runner.thread and runner.thread.is_alive():
            runner.thread.join(timeout=max(0.2, min(float(wait_sec), 15.0)))
        _PER_BOT_HANDLER.close_path(runner.bot_log_path)
        still_alive = bool(runner.thread and runner.thread.is_alive())
        log.info(f"[{runner.client.id}/{bid}] бот остановлен (alive={still_alive})")
        if not still_alive:
            with self._lock:
                self._stopping_runners = [r for r in self._stopping_runners if r is not runner]
            self._release_idle_clients()
        else:
            # поток ещё досыпает цикл — освободим клиента только после фактического выхода потока
            def _later(r=runner):
                if r.thread:
                    r.thread.join(120)
                with self._lock:
                    self._stopping_runners = [x for x in self._stopping_runners if x is not r]
                self._release_idle_clients()
            threading.Thread(target=_later, name=f"release:{bid}", daemon=True).start()
        return {
            "success": True,
            "botId": bid,
            "found": True,
            "wasRunning": True,
            "threadAlive": still_alive,
        }

    def _release_idle_clients(self) -> None:
        """Клиент без живых (в т.ч. завершающихся) роботов: закрыть общий адаптер и забыть контекст."""
        with self._lock:
            self._stopping_runners = [
                r for r in self._stopping_runners
                if r.thread is not None and r.thread.is_alive()
            ]
            busy = {r.client.id for r in self.runners.values()} | {
                r.client.id for r in self._stopping_runners
            }
            idle = [cid for cid in self.clients if cid not in busy]
            ctxs = [self.clients.pop(cid) for cid in idle]
        for ctx in ctxs:
            ad = getattr(ctx, "_adapter", None)
            ctx._adapter = None
            if ad is not None and hasattr(ad, "close"):
                try:
                    ad.close()
                except Exception as e:
                    log.warning(f"[{ctx.id}] ошибка закрытия адаптера: {e}")
            if ad is not None:
                log.info(f"[{ctx.id}] роботов не осталось — общий адаптер закрыт")

    def stop_all_bots(self, timeout_sec: float = 15.0) -> Dict[str, Any]:
        with self._lock:
            runners = list(self.runners.values())
            self.runners.clear()
            self._stopping_runners.extend(runners)
        log_paths = [r.bot_log_path for r in runners if getattr(r, "bot_log_path", None)]
        if log_paths:
            log.info(
                f"🛑 [RobotHost] Остановка шарда {self.shard_name}: завершаем работу робота...",
                extra={"bot_log_paths": log_paths},
            )
        for r in runners:
            r.stop()
        deadline = time.time() + max(1.0, float(timeout_sec))
        for r in runners:
            if r.thread and r.thread.is_alive():
                r.thread.join(max(0.1, deadline - time.time()))
            _PER_BOT_HANDLER.close_path(r.bot_log_path)
        self._release_idle_clients()
        return {"success": True, "stoppedCount": len(runners)}

    def _dispatcher_stats(self) -> Optional[Dict[str, Any]]:
        for reg in (self.hub, self.alor_hub, self.finam_hub, self.bcs_hub):
            disp = getattr(reg, "dispatcher", None) if reg is not None else None
            if disp is not None:
                queues = disp.queue_sizes()
                return {
                    "workers": len(queues),
                    "queues": queues,
                    "queued_total": sum(queues),
                    "dropped": disp.dropped,
                    "errors": disp.errors,
                }
        return None

    def status_snapshot(self) -> Dict[str, Any]:
        with self._lock:
            runners = list(self.runners.values())
        infos = [r.info() for r in runners]
        by_status: Dict[str, int] = {}
        by_broker: Dict[str, int] = {}
        for i in infos:
            by_status[i["status"]] = by_status.get(i["status"], 0) + 1
            br = str(i.get("broker") or "unknown").lower()
            by_broker[br] = by_broker.get(br, 0) + 1

        tb = self.hub.stats() if self.hub else None
        al = self.alor_hub.stats() if self.alor_hub else None
        fn = self.finam_hub.stats() if self.finam_hub else None
        bc = self.bcs_hub.stats() if self.bcs_hub else None

        tb_md = (tb or {}).get("market_data") or {}
        hubs_summary = {
            "tinkoff": {
                "enabled": bool(self.hub is not None and getattr(self.hub, "enabled", False)),
                "clients": int((tb or {}).get("orders_streams", 0)),
                "streams": int(tb_md.get("streams", 0)) + int((tb or {}).get("orders_streams", 0)),
                "connected": int(tb_md.get("connected", 0)) + int((tb or {}).get("orders_connected", 0)),
                "subscriptions": sum(tb_md.get("subscriptions") or []),
                "details": tb,
            },
            "alor": {
                "enabled": bool(self.alor_hub is not None and getattr(self.alor_hub, "enabled", False)),
                "clients": int((al or {}).get("clients", 0)),
                "streams": int((al or {}).get("clients", 0)),
                "connected": int((al or {}).get("connected", 0)),
                "subscriptions": int((al or {}).get("bar_subscriptions", 0)) + int((al or {}).get("quote_subscriptions", 0)),
                "details": al,
            },
            "finam": {
                "enabled": bool(self.finam_hub is not None and getattr(self.finam_hub, "enabled", False)),
                "clients": int((fn or {}).get("clients", 0)),
                "streams": int((fn or {}).get("clients", 0)),
                "connected": int((fn or {}).get("connected", 0)),
                "subscriptions": int((fn or {}).get("bar_subscriptions", 0)) + int((fn or {}).get("quote_subscriptions", 0)),
                "details": fn,
            },
            "bcs": {
                "enabled": bool(self.bcs_hub is not None and getattr(self.bcs_hub, "enabled", False)),
                "clients": max(int((bc or {}).get("market_data_clients", 0)), int((bc or {}).get("trading_clients", 0))),
                "streams": int((bc or {}).get("market_data_clients", 0)) + int((bc or {}).get("trading_clients", 0)) * 3,
                "connected": (
                    int((bc or {}).get("market_data_connected", 0))
                    + int((bc or {}).get("portfolio_connected", 0))
                    + int((bc or {}).get("orders_connected", 0))
                    + int((bc or {}).get("execution_connected", 0))
                ),
                "subscriptions": int((bc or {}).get("candle_subscriptions", 0)) + int((bc or {}).get("orderbook_subscriptions", 0)),
                "details": bc,
            },
        }

        return {
            "shard": self.shard_name,
            "pid": os.getpid(),
            "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "rss_mb": read_rss_mb(),
            "baseline_rss_mb": self.baseline_rss_mb,
            "threads": threading.active_count(),
            "robots_total": len(infos),
            "robots_by_status": by_status,
            "robots_by_broker": by_broker,
            "dispatcher": self._dispatcher_stats(),
            "hubs": hubs_summary,
            "tbank_hub": tb,
            "alor_hub": al,
            "finam_hub": fn,
            "bcs_hub": bc,
            "robots": infos,
        }


def start_control_http_server(
    port: int,
    secret: str,
    controller: ShardController,
) -> ThreadingHTTPServer:
    """Поднимает локальный HTTP сервер управления шардом на 127.0.0.1:<port>."""

    class ControlHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            # Не засоряем stdout стандартными access-логами на каждый health-check
            return

        def _check_auth(self) -> bool:
            provided = str(self.headers.get("X-Internal-Secret") or "")
            if not secret or not hmac.compare_digest(provided, secret):
                self._send_json(401, {"success": False, "error": "Unauthorized"})
                return False
            return True

        def _read_json(self) -> Dict[str, Any]:
            try:
                length = int(self.headers.get("Content-Length") or "0")
            except ValueError:
                length = 0
            if length <= 0 or length > 2 * 1024 * 1024:
                return {}
            raw = self.rfile.read(length)
            return json.loads(raw.decode("utf-8"))

        def _send_json(self, code: int, body: Dict[str, Any]) -> None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            if not self._check_auth():
                return
            path = self.path.split("?", 1)[0]
            if path == "/health":
                snap = controller.status_snapshot()
                enabled_hubs = [k for k, v in (snap.get("hubs") or {}).items() if v.get("enabled")]
                self._send_json(200, {
                    "ok": True,
                    "pid": os.getpid(),
                    "shard": controller.shard_name,
                    "robotsTotal": snap["robots_total"],
                    "rssMb": snap["rss_mb"],
                    "enabledHubs": enabled_hubs,
                })
                return
            if path == "/status":
                self._send_json(200, controller.status_snapshot())
                return
            self._send_json(404, {"success": False, "error": "Not Found"})

        def do_POST(self) -> None:
            if not self._check_auth():
                return
            path = self.path.split("?", 1)[0]
            try:
                body = self._read_json()
            except Exception as e:
                self._send_json(400, {"success": False, "error": f"Invalid JSON: {e}"})
                return

            try:
                if path == "/bot/start":
                    res = controller.start_bot_from_payload(body)
                    self._send_json(200, res)
                    return
                if path == "/bot/stop":
                    res = controller.stop_bot(body.get("botId", ""), wait_sec=float(body.get("waitSec", 5.0)))
                    self._send_json(200, res)
                    return
                if path == "/bot/stop-all":
                    res = controller.stop_all_bots(timeout_sec=float(body.get("timeoutSec", 15.0)))
                    self._send_json(200, res)
                    return
                if path == "/shutdown":
                    controller.stop_all_event.set()
                    self._send_json(200, {"success": True, "message": "Shutting down shard"})
                    return
                self._send_json(404, {"success": False, "error": "Not Found"})
            except ConfigError as ce:
                self._send_json(400, {"success": False, "error": str(ce)})
            except Exception as e:
                log.error(f"Ошибка обработки {path}: {e}\n{traceback.format_exc()}")
                self._send_json(500, {"success": False, "error": str(e)})

    server = ThreadingHTTPServer(("127.0.0.1", int(port)), ControlHandler)
    t = threading.Thread(target=server.serve_forever, name=f"control-http-{port}", daemon=True)
    t.start()
    log.info(f"Локальный HTTP API управления шардом запущен на http://127.0.0.1:{port}")
    return server


# ============================================================================
# Статический режим (clients.json) + единая точка входа
# ============================================================================
def build_runners(
    clients: List[Dict[str, Any]],
    cfg: Dict[str, Any],
    base_dir: str,
    mods: RobotModules,
    gate: StartGate,
) -> List[RobotRunner]:
    share = bool(cfg.get("share_adapter_per_client", True))
    default_restarts = int(os.environ.get("BOT_MAX_RESTARTS_PER_HOUR", "20") or "20")
    max_restarts = int(cfg.get("max_restarts_per_hour", default_restarts))
    max_robots = int(cfg.get("max_robots_per_client", 10))
    backoff = float(cfg.get("restart_backoff_sec", 15))
    runners: List[RobotRunner] = []
    seen_robot_ids = set()
    for c in clients:
        cid = str(c["id"])
        try:
            token = resolve_token(c, base_dir)
        except ConfigError as e:
            log.error(f"[{cid}] клиент пропущен: {e}")
            continue
        ctx = ClientContext(c, token, base_dir, share, mods)
        robots = list(c.get("robots") or [])
        if len(robots) > max_robots:
            log.error(f"[{cid}] роботов {len(robots)} > max_robots_per_client={max_robots}; лишние пропущены")
            robots = robots[:max_robots]
        tickers_on_account: Dict[str, str] = {}
        for r in robots:
            rid = str(r.get("id") or "").strip()
            if not rid or not r.get("type") or not r.get("ticker"):
                log.error(f"[{cid}] робот пропущен: нужны id, type, ticker ({r})")
                continue
            if rid in seen_robot_ids:
                log.error(f"[{cid}/{rid}] робот пропущен: id уже используется")
                continue
            ticker = str(r["ticker"]).strip().upper()
            if ctx.broker not in ("paper", "simulation", "demo") and ticker in tickers_on_account:
                log.error(
                    f"[{cid}/{rid}] робот пропущен: тикер {ticker} на этом счёте уже торгует "
                    f"робот {tickers_on_account[ticker]}"
                )
                continue
            try:
                runner = RobotRunner(ctx, r, mods, gate, base_dir, max_restarts, backoff)
            except ConfigError as e:
                log.error(f"[{cid}/{rid}] робот пропущен: {e}")
                continue
            if ctx.broker not in ("paper", "simulation", "demo"):
                tickers_on_account[ticker] = rid
            seen_robot_ids.add(rid)
            runners.append(runner)
    return runners


def write_status_file(path: str, data: Dict[str, Any]) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Управляемый шард-хост торговых роботов")
    ap.add_argument("--config", default=None, help="путь к clients.json (опционально в динамическом режиме)")
    ap.add_argument("--control-port", type=int, default=int(os.environ.get("HOST_CONTROL_PORT", "0") or "0"),
                    help="порт локального HTTP API управления (127.0.0.1:<port>)")
    ap.add_argument("--shard", type=int, default=None, help="номер шарда (0..N-1)")
    ap.add_argument("--shards", type=int, default=None, help="всего шардов N")
    ap.add_argument("--clients", default=None, help="явный список id клиентов через запятую")
    ap.add_argument("--base-dir", default=None, help="корневая папка для bot_data, logs, status")
    ap.add_argument("--max-subs-per-stream", type=int, default=int(os.environ.get("TBANK_MAX_SUBS_PER_STREAM", "250") or "250"))
    ap.add_argument("--dispatch-workers", type=int, default=int(os.environ.get("TBANK_DISPATCH_WORKERS", "8") or "8"))
    ap.add_argument("--start-rate", type=float, default=float(os.environ.get("HOST_START_RATE", "5") or "5"))
    ap.add_argument("--start-concurrent", type=int, default=int(os.environ.get("HOST_START_CONCURRENT", "10") or "10"))
    ap.add_argument("--max-restarts-per-hour", type=int, default=int(os.environ.get("BOT_MAX_RESTARTS_PER_HOUR", "20") or "20"))
    ap.add_argument("--check", action="store_true", help="проверить конфиг и выйти")
    ap.add_argument("--plan", type=int, default=None, metavar="N", help="показать раскладку по N шардам и выйти")
    ap.add_argument("--thread-stack-kb", type=int, default=0, help="размер стека потоков роботов (0 = по умолчанию)")
    args = ap.parse_args(argv)

    cfg: Dict[str, Any] = {}
    cfg_path: Optional[str] = None
    if args.config:
        cfg_path = os.path.abspath(args.config)
        cfg = load_config(cfg_path)
    elif not args.control_port and os.path.exists("clients.json"):
        cfg_path = os.path.abspath("clients.json")
        cfg = load_config(cfg_path)

    base_dir = os.path.abspath(
        args.base_dir
        or cfg.get("base_dir")
        or (os.path.dirname(cfg_path) if cfg_path else ROOT_DIR)
    )

    if args.plan:
        if not cfg.get("clients"):
            raise ConfigError("--plan требует --config clients.json")
        counts = [[0, 0] for _ in range(args.plan)]
        for c in cfg["clients"]:
            s = stable_shard(str(c["id"]), args.plan)
            counts[s][0] += 1
            counts[s][1] += len(c.get("robots") or [])
        for i, (nc, nr) in enumerate(counts):
            print(f"shard {i}: клиентов {nc}, роботов {nr}")
        return 0

    if (args.shard is None) != (args.shards is None):
        ap.error("--shard и --shards задаются вместе")
    if args.shards is not None and not (0 <= args.shard < args.shards):
        ap.error("--shard должен быть в диапазоне 0..shards-1")

    only_ids = [x.strip() for x in args.clients.split(",") if x.strip()] if args.clients else None
    shard_name = f"{args.shard}of{args.shards}" if args.shards else ("custom" if only_ids else "0of1")

    setup_logging(os.path.join(base_dir, "logs"), shard_name)

    robots_path = cfg.get("robots_path") or ROOT_DIR
    if robots_path and not os.path.isabs(robots_path):
        robots_path = os.path.join(os.path.dirname(cfg_path) if cfg_path else base_dir, robots_path)

    clients = select_clients(cfg, args.shard, args.shards, only_ids) if cfg.get("clients") else []
    need_ma = True if args.control_port else any(str(r.get("type", "")).lower() in ("ma", "futures") for c in clients for r in (c.get("robots") or []))
    need_mg = True if args.control_port else any(str(r.get("type", "")).lower() == "martingale" for c in clients for r in (c.get("robots") or []))

    mods = RobotModules(robots_path, need_ma=need_ma, need_mg=need_mg, need_futures=need_ma)
    attach_prefix_to_loggers(mods.robot_loggers())

    hcfg = cfg.get("tbank_hub") or {}
    hub_enabled = bool(args.control_port) or bool(hcfg.get("enabled", True))
    md_token = os.environ.get("TBANK_MD_TOKEN", "").strip()
    if not md_token and any(k in hcfg for k in ("token_env", "token_file", "token")):
        md_token = resolve_token(hcfg, base_dir)

    hub = None
    alor_hub_reg = None
    finam_hub_reg = None
    bcs_hub_reg = None
    hubs_on = enabled_hubs()
    log.info(f"хабы общих стримов: {', '.join(sorted(hubs_on)) or 'выключены'} (BOT_HUBS)")
    if not md_token and "tinkoff" in hubs_on:
        log.warning(
            "TBANK_MD_TOKEN не задан: общий стрим котировок Т-Банка откроется на токене первого клиента шарда "
            "и останется на нём. Задайте отдельный боевой read-only токен в .env (TBANK_MD_TOKEN)."
        )
    if not args.check and hub_enabled and "tinkoff" in hubs_on:
        hub = setup_tbank_hub_dynamic(
            base_dir=base_dir,
            mods=mods,
            md_token=md_token,
            max_subscriptions_per_stream=int(hcfg.get("max_subscriptions_per_stream", args.max_subs_per_stream)),
            dispatch_workers=int(hcfg.get("dispatch_workers", args.dispatch_workers)),
            dispatch_max_queue=int(hcfg.get("dispatch_max_queue", 20000)),
        )
    if not args.check and hub_enabled:
        shared_dispatcher = hub.dispatcher if hub is not None else None
        alor_cfg = cfg.get("alor_hub") or {}
        if "alor" in hubs_on and (bool(args.control_port) or bool(alor_cfg.get("enabled", True))):
            alor_hub_reg = setup_alor_hub_dynamic(
                mods=mods,
                dispatcher=shared_dispatcher,
                dispatch_workers=int(alor_cfg.get("dispatch_workers", args.dispatch_workers)),
                dispatch_max_queue=int(alor_cfg.get("dispatch_max_queue", 20000)),
            )
            if shared_dispatcher is None and alor_hub_reg is not None:
                shared_dispatcher = alor_hub_reg.dispatcher
        finam_cfg = cfg.get("finam_hub") or {}
        if "finam" in hubs_on and (bool(args.control_port) or bool(finam_cfg.get("enabled", True))):
            finam_hub_reg = setup_finam_hub_dynamic(
                mods=mods,
                dispatcher=shared_dispatcher,
                dispatch_workers=int(finam_cfg.get("dispatch_workers", args.dispatch_workers)),
                dispatch_max_queue=int(finam_cfg.get("dispatch_max_queue", 20000)),
            )
            if shared_dispatcher is None and finam_hub_reg is not None:
                shared_dispatcher = finam_hub_reg.dispatcher
        bcs_cfg = cfg.get("bcs_hub") or {}
        if "bcs" in hubs_on and (bool(args.control_port) or bool(bcs_cfg.get("enabled", True))):
            bcs_hub_reg = setup_bcs_hub_dynamic(
                mods=mods,
                dispatcher=shared_dispatcher,
                dispatch_workers=int(bcs_cfg.get("dispatch_workers", args.dispatch_workers)),
                dispatch_max_queue=int(bcs_cfg.get("dispatch_max_queue", 20000)),
            )
            if shared_dispatcher is None and bcs_hub_reg is not None:
                shared_dispatcher = bcs_hub_reg.dispatcher
        attach_prefix_to_loggers(mods.robot_loggers())

    gate = StartGate(
        rate_per_sec=float(cfg.get("start_rate_per_sec", args.start_rate)),
        max_concurrent=int(cfg.get("start_max_concurrent", args.start_concurrent)),
    )
    initial_runners = build_runners(clients, cfg, base_dir, mods, gate) if clients else []

    if args.check:
        for r in initial_runners:
            print(f"OK  {r.client.id}/{r.id}  {r.type:<10} {r.ticker:<6} workdir={r.workdir}")
        return 0

    stop_all = threading.Event()

    def on_signal(signum, _frame):
        log.info(f"получен сигнал {signum}, останавливаем шард {shard_name}...")
        stop_all.set()

    for sname in ("SIGINT", "SIGTERM", "SIGBREAK"):
        if hasattr(signal, sname):
            try:
                signal.signal(getattr(signal, sname), on_signal)
            except (ValueError, OSError):
                pass

    if args.thread_stack_kb:
        threading.stack_size(args.thread_stack_kb * 1024)

    controller = ShardController(
        shard_name=shard_name,
        base_dir=base_dir,
        mods=mods,
        gate=gate,
        hub=hub,
        alor_hub_reg=alor_hub_reg,
        finam_hub_reg=finam_hub_reg,
        bcs_hub_reg=bcs_hub_reg,
        share_adapter_per_client=bool(cfg.get("share_adapter_per_client", True)),
        max_restarts_per_hour=max(1, int(cfg.get("max_restarts_per_hour", args.max_restarts_per_hour))),
        restart_backoff_sec=float(cfg.get("restart_backoff_sec", 15)),
        stop_all_event=stop_all,
    )
    controller.add_initial_runners(initial_runners)
    controller.baseline_rss_mb = read_rss_mb()

    # Один процесс на номер шарда: второй экземпляр (остался от прошлого запуска Node) не стартует
    shard_lock_dir = os.path.join(base_dir, "state", "shards")
    os.makedirs(shard_lock_dir, mode=0o700, exist_ok=True)
    shard_lock_fd = try_flock(os.path.join(shard_lock_dir, f"shard-{shard_name}.lock"))
    if shard_lock_fd is None:
        log.error(f"шард {shard_name} уже запущен другим процессом (state/shards/shard-{shard_name}.lock) — выход")
        return 3

    control_server: Optional[ThreadingHTTPServer] = None
    if args.control_port > 0:
        internal_secret = os.environ.get("INTERNAL_API_SECRET", "").strip()
        if not internal_secret:
            log.error("INTERNAL_API_SECRET не задан — запуск локального HTTP API управления отклонён")
            return 2
        control_server = start_control_http_server(args.control_port, internal_secret, controller)

    for r in initial_runners:
        r.start()

    log.info(
        f"Шард {shard_name} запущен (PID: {os.getpid()}, control_port={args.control_port or 'off'}, "
        f"стартовых роботов: {len(initial_runners)})"
    )

    status_dir = os.path.join(base_dir, "state", "shards")
    os.makedirs(status_dir, mode=0o700, exist_ok=True)
    status_file = os.path.join(status_dir, f"shard-{shard_name}.json")
    status_every = float(cfg.get("status_interval_sec", 15))

    try:
        while not stop_all.is_set():
            try:
                write_status_file(status_file, controller.status_snapshot())
            except Exception as e:
                log.warning(f"не удалось записать статус шарда: {e}")
            stop_all.wait(status_every)
    except KeyboardInterrupt:
        stop_all.set()

    if control_server is not None:
        try:
            control_server.shutdown()
            control_server.server_close()
        except Exception:
            pass

    controller.stop_all_bots(timeout_sec=float(cfg.get("shutdown_timeout_sec", 30)))
    if bcs_hub_reg:
        bcs_hub_reg.stop()
    if finam_hub_reg:
        finam_hub_reg.stop()
    if alor_hub_reg:
        alor_hub_reg.stop()
    if hub:
        hub.stop()
    try:
        write_status_file(status_file, controller.status_snapshot())
    except Exception:
        pass
    _PER_BOT_HANDLER.close()
    release_flock(shard_lock_fd)
    log.info(f"Шард {shard_name} остановлен")
    return 0


if __name__ == "__main__":
    sys.exit(main())
