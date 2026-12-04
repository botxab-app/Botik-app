# -*- coding: utf-8 -*-
"""
robot_host — один процесс (шард) на много клиентов и роботов.

Что делает:
  * читает clients.json (клиенты -> их роботы MA / Martingale);
  * берёт только «свою» часть клиентов (--shard i --shards N или --clients id1,id2);
  * на каждого клиента создаёт ClientContext (токен, счёт, свой recovery-lock,
    при share_adapter_per_client=true — ОДИН адаптер брокера на все роботы клиента);
  * каждый робот запускается в своём потоке внутри общего процесса, а не отдельным процессом;
  * роботы стартуют порциями (start_rate_per_sec), чтобы не упереться в лимиты API по IP;
  * упавший робот перезапускается с экспоненциальной паузой;
  * раз в N секунд пишет status/<shard>.json (живые роботы, рестарты, ошибки, память).

Код стратегий НЕ меняется: используются ваши MABot (ma_bot.py) и LongBot (martingale_v3.py).
Хост лишь отключает то, что ломает работу нескольких роботов в одном процессе:
  * обработчики сигналов в BCSBaseBot.__init__ (последний робот перехватывал SIGTERM у всех);
  * общий для всех экземпляров BCSBaseBot._GLOBAL_RECOVERY_LOCK (восстановление одного
    робота блокировало остальных) — теперь отдельный lock на клиента;
  * PID-lock и sys.exit() в LongBot (в одном процессе у всех роботов один PID).
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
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
from logging.handlers import RotatingFileHandler
from typing import Any, Callable, Dict, List, Optional, Tuple

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import tbank_hub  # noqa: E402

log = logging.getLogger("RobotHost")
TBANK_BROKERS = {"tbank", "tinkoff"}

TIMEFRAME_MINUTES = {"M1": 1, "M5": 5, "M15": 15, "M30": 30, "H1": 60, "H4": 240, "D": 1440}

# Параметры MABot, которые хост заполняет сам — в params их задавать нельзя
MA_RESERVED = {"refresh_token", "ticker", "bot_id", "name", "workdir", "adapter", "broker", "account_id", "clear_console"}
# Ключи конфига LongBot, которые хост заполняет сам
MG_RESERVED = {"id", "ticker", "name", "workdir", "broker", "accountId", "brokerAccountId", "token"}


class ConfigError(Exception):
    pass


# ============================================================================
# Логирование: префикс [клиент/робот] у каждой строки из потока робота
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


_PREFIX_FILTER = BotPrefixFilter()


def setup_logging(log_dir: str, shard_name: str) -> None:
    os.makedirs(log_dir, exist_ok=True)
    fmt = logging.Formatter("%(asctime)s [%(levelname)s] %(name)s: %(message)s", "%Y-%m-%d %H:%M:%S")
    root = logging.getLogger()
    root.setLevel(logging.INFO)
    console = logging.StreamHandler(sys.stdout)
    console.setFormatter(fmt)
    fileh = RotatingFileHandler(os.path.join(log_dir, f"host-{shard_name}.log"),
                                maxBytes=20 * 1024 * 1024, backupCount=5, encoding="utf-8")
    fileh.setFormatter(fmt)
    for h in (console, fileh):
        h.addFilter(_PREFIX_FILTER)
        root.addHandler(h)


def attach_prefix_to_loggers(loggers: List[logging.Logger]) -> None:
    """Роботы пишут в собственные логгеры (common.logger, 'LongBot') — добавляем префикс и туда."""
    for lg in loggers:
        if lg is None:
            continue
        for h in lg.handlers:
            if _PREFIX_FILTER not in h.filters:
                # первым: иначе DeduplicateFilter из common.py склеит одинаковые строки разных роботов
                h.filters.insert(0, _PREFIX_FILTER)


# ============================================================================
# Конфигурация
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
    if client.get("token"):
        log.warning(f"[{client.get('id')}] токен задан прямо в clients.json — лучше token_env или token_file")
        return str(client["token"]).strip()
    raise ConfigError("не задан token_env / token_file / token")


def stable_shard(client_id: str, shards: int) -> int:
    return int(hashlib.sha1(client_id.encode("utf-8")).hexdigest(), 16) % shards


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


def select_clients(cfg: Dict[str, Any], shard: Optional[int], shards: Optional[int],
                   only_ids: Optional[List[str]]) -> List[Dict[str, Any]]:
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


# ============================================================================
# Импорт роботов и «хостовые» подклассы
# ============================================================================
class RobotModules:
    def __init__(self, robots_path: str, need_ma: bool, need_mg: bool):
        if robots_path and robots_path not in sys.path:
            sys.path.insert(0, robots_path)
        self.ma_mod = self._import(["trading_bot.ma_bot", "ma_bot"]) if need_ma else None
        self.mg_mod = self._import(["trading_bot.martingale_v3", "martingale_v3"]) if need_mg else None
        self.adapters_mod = self._import(["trading_bot.adapters", "adapters"], required=False)
        self._tls = threading.local()
        self.HostedMABot = self._make_hosted_ma() if self.ma_mod else None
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

    def _make_hosted_ma(self):
        MABot = self.ma_mod.MABot

        class HostedMABot(MABot):
            def __init__(self, *args, host_recovery_lock: threading.Lock, **kwargs):
                self._host_recovery_lock = host_recovery_lock
                super().__init__(*args, **kwargs)

            def _setup_signal_handlers(self):
                # Сигналы ловит хост; иначе каждый робот перехватывает SIGTERM у всего процесса
                pass

            @property
            def _GLOBAL_RECOVERY_LOCK(self):
                # В BCSBaseBot это общий lock класса: восстановление одного робота блокировало всех.
                return self._host_recovery_lock

        HostedMABot.__name__ = "HostedMABot"
        return HostedMABot

    def _make_hosted_longbot(self):
        LongBot = self.mg_mod.LongBot

        class HostedLongBot(LongBot):
            def _acquire_pid_lock(self):
                # Уникальность робота гарантирует хост (один runner на bot_id).
                # Оригинал вызывает sys.exit(1), что в общем процессе недопустимо.
                pass

            def _release_pid_lock(self):
                pass

        HostedLongBot.__name__ = "HostedLongBot"
        return HostedLongBot

    def _install_mg_adapter_injection(self):
        """
        LongBot создаёт адаптер внутри __init__ через ExchangeAdapterFactory.create(...).
        Подменяем фабрику в модуле martingale_v3 на потокобезопасную обёртку:
        если в текущем потоке задан общий адаптер клиента — отдаём его, иначе создаём как раньше.
        """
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
        for mod in (self.ma_mod, self.mg_mod):
            lg = getattr(mod, "logger", None) if mod else None
            if isinstance(lg, logging.Logger) and lg not in out:
                out.append(lg)
        for name in ("TinkoffAdapter", "TinkoffGrpc", "TBankHub"):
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


# ============================================================================
# Клиент: токен, счёт, общий адаптер, свой recovery-lock
# ============================================================================
class ClientContext:
    def __init__(self, cfg: Dict[str, Any], token: str, base_dir: str, share_adapter: bool, mods: RobotModules):
        self.id = str(cfg["id"])
        self.broker = str(cfg.get("broker") or "tbank").strip().lower()
        self.account_id = str(cfg.get("account_id") or "").strip() or None
        self.token = token
        self.dir = os.path.join(base_dir, "bot_data", self.id)
        os.makedirs(self.dir, exist_ok=True)
        self.recovery_lock = threading.Lock()
        self.share_adapter = share_adapter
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
                self._adapter = self._mods.adapters_mod.ExchangeAdapterFactory.create(
                    broker=self.broker, token=self.token, account_id=self.account_id, workdir=self.dir,
                )
                if self.broker in TBANK_BROKERS:
                    tbank_hub.install_per_ticker_price_cache(self._adapter)
                log.info(f"[{self.id}] создан общий адаптер {getattr(self._adapter, 'broker_name', self.broker)}")
            return self._adapter


# ============================================================================
# Ограничитель старта: не больше rate роботов в секунду и не больше N одновременно
# ============================================================================
class StartGate:
    def __init__(self, rate_per_sec: float, max_concurrent: int):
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
# Запуск одного робота в потоке с перезапуском
# ============================================================================
class RobotRunner:
    def __init__(self, client: ClientContext, spec: Dict[str, Any], mods: RobotModules,
                 gate: StartGate, base_dir: str, max_restarts_per_hour: int, restart_backoff_sec: float = 15.0):
        self.client = client
        self.spec = spec
        self.id = str(spec["id"])
        self.type = str(spec["type"]).strip().lower()
        self.ticker = str(spec["ticker"]).strip().upper()
        self.mods = mods
        self.gate = gate
        self.workdir = spec.get("workdir") or os.path.join(client.dir, self.id)
        if not os.path.isabs(self.workdir):
            self.workdir = os.path.join(base_dir, self.workdir)
        os.makedirs(self.workdir, exist_ok=True)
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
        self._factory, self._run_name, self._stop_attr = self._build_factory()

    # --- построение конструктора робота ---
    def _build_factory(self) -> Tuple[Callable[[], Any], str, str]:
        params = dict(self.spec.get("params") or {})
        name = self.spec.get("name") or f"{self.client.id}/{self.id} {self.ticker}"

        if self.type == "ma":
            if self.mods.HostedMABot is None:
                raise ConfigError("модуль ma_bot не загружен")
            daily_loss = params.pop("daily_loss_limit_rub", None)
            bad = MA_RESERVED & set(params)
            if bad:
                raise ConfigError(f"параметры {sorted(bad)} задаёт хост, уберите их из params")
            params = normalize_ma_params(params)
            sig = inspect.signature(self.mods.ma_mod.MABot.__init__)
            unknown = [k for k in params if k not in sig.parameters]
            if unknown:
                raise ConfigError(f"неизвестные параметры MABot: {unknown}")

            def factory():
                bot = self.mods.HostedMABot(
                    refresh_token=self.client.token,
                    ticker=self.ticker,
                    bot_id=self.id,
                    name=name,
                    workdir=self.workdir,
                    adapter=self.client.shared_adapter(),
                    broker=self.client.broker,
                    account_id=self.client.account_id,
                    clear_console=False,
                    host_recovery_lock=self.client.recovery_lock,
                    **params,
                )
                if daily_loss:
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
                "name": name,
                "ticker": self.ticker,
                "classCode": "TQBR",
                "workdir": self.workdir,
                "broker": self.client.broker,
                "accountId": self.client.account_id or "",
            }

            def factory():
                with self.mods.inject_adapter(self.client.shared_adapter()):
                    return self.mods.HostedLongBot(config=config, token=self.client.token,
                                                   bot_id=self.id, workdir=self.workdir)

            return factory, "run_loop", "is_running"

        raise ConfigError(f"неизвестный type={self.type} (ожидается ma или martingale)")

    # --- жизненный цикл ---
    def start(self):
        self.thread = threading.Thread(target=self._thread_main, name=f"bot:{self.client.id}/{self.id}", daemon=True)
        self.thread.start()

    def _thread_main(self):
        tbank_hub.CTX.client = self.client
        tbank_hub.CTX.label = f"{self.client.id}/{self.id}"
        tbank_hub.CTX.proxies = self._proxies
        backoff = self.restart_backoff_sec
        while not self.stop_event.is_set():
            self.status = "waiting_start_slot"
            with self.gate.slot(self.stop_event) as ok:
                if not ok:
                    break
                self.status = "starting"
                try:
                    self.bot = self._factory()
                except BaseException as e:  # noqa: BLE001 — ловим и SystemExit из кода робота
                    self.bot = None
                    self._record_error("ошибка запуска", e)
                    self._cleanup_bot()
            if self.stop_event.is_set():
                self._request_bot_stop()
                break
            if self.bot is not None:
                self.status = "running"
                self.started_at = time.time()
                backoff = self.restart_backoff_sec
                crashed = False
                try:
                    getattr(self.bot, self._run_name)()
                except BaseException as e:  # noqa: BLE001
                    crashed = True
                    self._record_error("робот упал", e)
                self._cleanup_bot()
                if self.stop_event.is_set():
                    break
                if not crashed:
                    log.warning("основной цикл робота завершился без команды остановки — перезапуск")
            # перезапуск
            now = time.time()
            self.restarts = [t for t in self.restarts if now - t < 3600] + [now]
            if len(self.restarts) > self.max_restarts_per_hour:
                self.status = "failed"
                log.error(f"больше {self.max_restarts_per_hour} перезапусков за час — робот остановлен до рестарта шарда")
                return
            self.status = f"restart_wait_{int(backoff)}s"
            if self.stop_event.wait(backoff):
                break
            backoff = min(backoff * 2, 300.0)
        self.status = "stopped"

    def _cleanup_bot(self):
        """
        Останавливает стримы упавшего/завершившегося экземпляра робота. Иначе его подписчик продолжает
        вызывать колбэки «мёртвого» объекта (save_state и т.п.) параллельно с перезапущенным.
        LongBot.stop() не останавливает tinkoff_ws_client — останавливаем сами.
        """
        bot = self.bot
        if bot is not None:
            try:
                setattr(bot, self._stop_attr, False)
            except Exception:
                pass
            for attr in ("candle_subscriber", "tinkoff_ws_client", "finam_ws_client", "bcs_ws_client"):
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
        return {
            "client": self.client.id,
            "robot": self.id,
            "type": self.type,
            "ticker": self.ticker,
            "status": self.status,
            "thread_alive": bool(self.thread and self.thread.is_alive()),
            "started_at": self.started_at,
            "restarts_last_hour": len([t for t in self.restarts if time.time() - t < 3600]),
            "last_error": self.last_error,
        }


# ============================================================================
# Шард
# ============================================================================
def build_runners(clients: List[Dict[str, Any]], cfg: Dict[str, Any], base_dir: str, mods: RobotModules,
                  gate: StartGate, hub_enabled: bool = False) -> List[RobotRunner]:
    share = bool(cfg.get("share_adapter_per_client", False))
    max_restarts = int(cfg.get("max_restarts_per_hour", 6))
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
        if share and ctx.broker in TBANK_BROKERS and not hub_enabled:
            # Без хаба цену в общий адаптер пишут подписчики роботов без тикера → цены тикеров смешаются
            log.error(f"[{cid}] share_adapter_per_client для Т-Банка работает только с tbank_hub.enabled=true — "
                      f"для клиента используется адаптер на робота")
            ctx.share_adapter = False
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
            # Оба робота сверяют свою позицию с позицией счёта по тикеру. Два робота на одном
            # тикере одного счёта будут принимать сделки друг друга за свои — запрещаем.
            if ticker in tickers_on_account:
                log.error(f"[{cid}/{rid}] робот пропущен: тикер {ticker} на этом счёте уже торгует "
                          f"робот {tickers_on_account[ticker]}")
                continue
            try:
                runner = RobotRunner(ctx, r, mods, gate, base_dir, max_restarts, backoff)
            except ConfigError as e:
                log.error(f"[{cid}/{rid}] робот пропущен: {e}")
                continue
            tickers_on_account[ticker] = rid
            seen_robot_ids.add(rid)
            runners.append(runner)
    return runners


def read_rss_mb() -> Optional[float]:
    try:
        import psutil  # type: ignore
        return round(psutil.Process().memory_info().rss / 1024 / 1024, 1)
    except Exception:
        pass
    try:
        with open("/proc/self/status", "r") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return round(int(line.split()[1]) / 1024, 1)
    except Exception:
        pass
    return None


def setup_tbank_hub(cfg: Dict[str, Any], clients: List[Dict[str, Any]], base_dir: str,
                    mods: RobotModules) -> Optional["tbank_hub.HubRegistry"]:
    hcfg = cfg.get("tbank_hub") or {}
    if not hcfg.get("enabled"):
        return None
    if not any(str(c.get("broker") or "tbank").lower() in TBANK_BROKERS for c in clients):
        return None
    sub_mods = mods.subscriber_modules()
    if not sub_mods:
        raise ConfigError("tbank_hub: не найден модуль tinkoff_subscriber")
    if mods.adapters_mod is None:
        raise ConfigError("tbank_hub: не найден модуль adapters")
    sm = sub_mods[0]
    real_cls = sm.TinkoffStreamSubscriber
    if getattr(real_cls, "_host_is_proxy", False):
        raise ConfigError("tbank_hub уже установлен")

    # Токен для общего стрима котировок: отдельный (лучше read-only) или токен первого клиента шарда
    try:
        md_token = resolve_token(hcfg, base_dir) if any(k in hcfg for k in ("token_env", "token_file", "token")) else ""
    except ConfigError as e:
        raise ConfigError(f"tbank_hub: {e}")
    if not md_token:
        for c in clients:
            if str(c.get("broker") or "tbank").lower() in TBANK_BROKERS:
                try:
                    md_token = resolve_token(c, base_dir)
                    log.warning(f"tbank_hub: отдельный токен котировок не задан — используется токен клиента {c['id']}. "
                                f"Если этот токен отзовут, котировки пропадут у всего шарда.")
                    break
                except ConfigError:
                    continue
    if not md_token:
        raise ConfigError("tbank_hub: нет токена для стрима котировок")

    md_dir = os.path.join(base_dir, "bot_data", "_market_data")
    os.makedirs(md_dir, exist_ok=True)
    md_adapter = mods.adapters_mod.ExchangeAdapterFactory.create(broker="tbank", token=md_token, account_id=None, workdir=md_dir)
    dispatcher = tbank_hub.Dispatcher(workers=int(hcfg.get("dispatch_workers", 8)),
                                      max_queue=int(hcfg.get("dispatch_max_queue", 20000)))
    md_hub = tbank_hub.MarketDataHub(
        token=md_token, adapter=md_adapter, real_cls=real_cls, candle_cls=sm.Candle,
        quotation_to_float=sm.quotation_to_float, dispatcher=dispatcher,
        max_subscriptions_per_stream=int(hcfg.get("max_subscriptions_per_stream", 250)),
    )
    grpc_mods = [m for m in (sys.modules.get("trading_bot.tinkoff_grpc"), sys.modules.get("tinkoff_grpc")) if m is not None]
    if not grpc_mods:
        log.warning("tbank_hub: модуль tinkoff_grpc не загружен — статусы подписки по gRPC не разбираются")
    for gm in grpc_mods:
        if tbank_hub.install_subscription_status_decoding(gm):
            log.info(f"tbank_hub: включён разбор статусов подписки ({gm.__name__})")
    registry = tbank_hub.HubRegistry(real_cls, md_hub, dispatcher)
    proxy_cls = tbank_hub.make_proxy_class(registry)
    proxy_cls._host_is_proxy = True
    for m in sub_mods:
        m.TinkoffStreamSubscriber = proxy_cls
    log.info(f"tbank_hub включён: общий MarketDataStream на шард, один OrderStateStream на клиента "
             f"(до {md_hub.max_subs} подписок на стрим, исполнителей колбэков: {len(dispatcher.queues)})")
    return registry


def write_status(path: str, shard_name: str, runners: List[RobotRunner],
                 hub: Optional["tbank_hub.HubRegistry"] = None) -> None:
    infos = [r.info() for r in runners]
    by_status: Dict[str, int] = {}
    for i in infos:
        by_status[i["status"]] = by_status.get(i["status"], 0) + 1
    data = {
        "shard": shard_name,
        "pid": os.getpid(),
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "rss_mb": read_rss_mb(),
        "threads": threading.active_count(),
        "robots_total": len(infos),
        "robots_by_status": by_status,
        "tbank_hub": hub.stats() if hub else None,
        "robots": infos,
    }
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Хост торговых роботов: один процесс на много клиентов")
    ap.add_argument("--config", default="clients.json")
    ap.add_argument("--shard", type=int, default=None, help="номер шарда (0..N-1)")
    ap.add_argument("--shards", type=int, default=None, help="всего шардов N")
    ap.add_argument("--clients", default=None, help="явный список id клиентов через запятую (вместо --shard)")
    ap.add_argument("--base-dir", default=None, help="папка для bot_data, logs, status (по умолчанию — рядом с конфигом)")
    ap.add_argument("--check", action="store_true", help="только проверить конфиг и показать план, роботов не запускать")
    ap.add_argument("--plan", type=int, default=None, metavar="N", help="показать раскладку клиентов по N шардам и выйти")
    ap.add_argument("--thread-stack-kb", type=int, default=0, help="размер стека потоков роботов (0 = по умолчанию)")
    args = ap.parse_args(argv)

    cfg_path = os.path.abspath(args.config)
    cfg = load_config(cfg_path)
    base_dir = os.path.abspath(args.base_dir or cfg.get("base_dir") or os.path.dirname(cfg_path))

    if args.plan:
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
    shard_name = f"{args.shard}of{args.shards}" if args.shards else ("custom" if only_ids else "all")

    setup_logging(os.path.join(base_dir, "logs"), shard_name)

    # Роботы при импорте создают ./logs и ./state относительно текущей папки — даём шарду свою
    run_dir = os.path.join(base_dir, "run", shard_name)
    os.makedirs(run_dir, exist_ok=True)
    os.chdir(run_dir)

    clients = select_clients(cfg, args.shard, args.shards, only_ids)
    types = {str(r.get("type", "")).lower() for c in clients for r in (c.get("robots") or [])}
    robots_path = cfg.get("robots_path") or ""
    if robots_path and not os.path.isabs(robots_path):
        robots_path = os.path.join(os.path.dirname(cfg_path), robots_path)
    mods = RobotModules(robots_path, need_ma="ma" in types, need_mg="martingale" in types)
    attach_prefix_to_loggers(mods.robot_loggers())

    hub = None if args.check else setup_tbank_hub(cfg, clients, base_dir, mods)
    attach_prefix_to_loggers(mods.robot_loggers())
    gate = StartGate(float(cfg.get("start_rate_per_sec", 5)), int(cfg.get("start_max_concurrent", 10)))
    runners = build_runners(clients, cfg, base_dir, mods, gate,
                            hub_enabled=bool((cfg.get("tbank_hub") or {}).get("enabled")))
    log.info(f"шард {shard_name}: клиентов {len(clients)}, роботов к запуску {len(runners)}, "
             f"общий адаптер на клиента: {'да' if cfg.get('share_adapter_per_client') else 'нет'}")

    if args.check:
        for r in runners:
            print(f"OK  {r.client.id}/{r.id}  {r.type:<10} {r.ticker:<6} workdir={r.workdir}")
        return 0

    stop_all = threading.Event()

    def on_signal(signum, _frame):
        log.info(f"получен сигнал {signum}, останавливаем роботов...")
        stop_all.set()

    # Ставим после импорта роботов: martingale_v3 при импорте вешает свои обработчики с sys.exit
    for sname in ("SIGINT", "SIGTERM", "SIGBREAK"):
        if hasattr(signal, sname):
            try:
                signal.signal(getattr(signal, sname), on_signal)
            except (ValueError, OSError):
                pass

    if args.thread_stack_kb:
        threading.stack_size(args.thread_stack_kb * 1024)

    for r in runners:
        r.start()

    status_path = os.path.join(base_dir, "status")
    os.makedirs(status_path, exist_ok=True)
    status_file = os.path.join(status_path, f"{shard_name}.json")
    status_every = float(cfg.get("status_interval_sec", 30))
    try:
        while not stop_all.is_set():
            try:
                write_status(status_file, shard_name, runners, hub)
            except Exception as e:
                log.warning(f"не удалось записать статус: {e}")
            stop_all.wait(status_every)
    except KeyboardInterrupt:
        stop_all.set()

    for r in runners:
        r.stop()
    # Роботы спят в своих циклах до 5 с (MA) и до 60 с (Martingale вне торгов) — ждём их
    deadline = time.time() + float(cfg.get("shutdown_timeout_sec", 75))
    for r in runners:
        if r.thread:
            r.thread.join(max(0.1, deadline - time.time()))
    alive = [r.id for r in runners if r.thread and r.thread.is_alive()]
    if alive:
        log.warning(f"не успели остановиться за таймаут: {alive}")
    if hub:
        hub.stop()
    try:
        write_status(status_file, shard_name, runners, hub)
    except Exception:
        pass
    log.info("шард остановлен")
    return 0


if __name__ == "__main__":
    sys.exit(main())
