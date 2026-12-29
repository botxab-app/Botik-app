# -*- coding: utf-8 -*-
"""
Multik Bot CLI Runner
Запускает бота 'Multik' (MABot) в качестве фонового процесса, сохраняя состояние в workdir/state.json.
"""

import sys
import os
import argparse
import json
import signal

# Add current directory to path
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from trading_bot.ma_bot import MABot
from trading_bot.futures_bot import FuturesBot
from trading_bot.common import setup_logging, logger
from trading_bot.adapters import ExchangeAdapterFactory
from trading_bot.adapters.base import is_futures_class_code


def main():
    parser = argparse.ArgumentParser(description="Multik / Futures Bot Runner")
    parser.add_argument("--bot-id", required=True, help="Bot unique ID")
    parser.add_argument("--bot-type", default="multik", choices=["multik", "futures"], help="Bot type: multik or futures")
    parser.add_argument("--ticker", default="SBER", help="MOEX Ticker")
    parser.add_argument("--class-code", default="", help="MOEX Class Code (TQBR for equities, SPBFUT for futures)")
    parser.add_argument("--name", default="Multik Bot", help="Bot display name")
    parser.add_argument("--workdir", default=".", help="Working directory for state and logs")
    parser.add_argument("--trade-mode", default="both", choices=["long", "short", "both"], help="Trade mode")
    parser.add_argument("--order-type", default="market", choices=["market", "limit"], help="Order type")
    parser.add_argument("--timeframe", default="M5", help="Candle timeframe (M1, M5, M15, M30, H1, H4, D, W)")
    parser.add_argument("--strategies", default="ma_cross", help="Comma-separated strategies")
    parser.add_argument("--signal-combine-mode", default="any", choices=["any", "all", "majority", "weighted"])
    parser.add_argument("--strategy-weights", default="", help="JSON string or comma-separated pairs (e.g. '{\"ma_cross\": 1, \"macd\": 2}')")
    parser.add_argument("--fast-period", type=int, default=9)
    parser.add_argument("--slow-period", type=int, default=21)
    parser.add_argument("--ma-strategy", default="cross", choices=["cross", "divergence", "divergence_v2_price"])
    parser.add_argument("--divergence-percent", type=float, default=0.5)
    parser.add_argument("--divergence-distance", type=float, default=0.01)
    parser.add_argument("--ma-hysteresis", type=float, default=0.0)
    parser.add_argument("--macd-hysteresis", type=float, default=0.0)
    parser.add_argument("--use-ma", dest="use_ma", action="store_true", default=None, help="Enable Moving Averages strategy")
    parser.add_argument("--no-use-ma", dest="use_ma", action="store_false", help="Disable Moving Averages strategy")
    parser.add_argument("--use-macd", action="store_true")
    parser.add_argument("--use-macd-hist", action="store_true", help="Enable MACD histogram reversal strategy")
    parser.add_argument("--macd-fast", type=int, default=12)
    parser.add_argument("--macd-slow", type=int, default=26)
    parser.add_argument("--macd-signal", type=int, default=9)
    parser.add_argument("--hist-bars-threshold", type=int, default=3, help="MACD histogram bars threshold")
    parser.add_argument("--use-rsi", action="store_true")
    parser.add_argument("--rsi-period", type=int, default=14)
    parser.add_argument("--rsi-overbought", type=int, default=70)
    parser.add_argument("--rsi-oversold", type=int, default=30)
    parser.add_argument("--use-elliott", action="store_true", help="Enable Elliott Wave strategy")
    parser.add_argument("--elliott-zigzag-pct", type=float, default=0.8, help="ZigZag swing threshold (%%) for Elliott Wave pivots")
    parser.add_argument("--elliott-pivot-bars", type=int, default=3, help="Pivot confirmation bars for Elliott Wave")
    parser.add_argument("--elliott-cluster-tolerance-pct", type=float, default=0.45, help="Fibonacci cluster tolerance (%%)")
    parser.add_argument("--elliott-require-confirmation", dest="elliott_require_confirmation", action="store_true", default=True, help="Require MACD divergence or Price Action confirmation inside Fibo cluster")
    parser.add_argument("--no-elliott-require-confirmation", dest="elliott_require_confirmation", action="store_false", help="Allow Elliott entry without MACD/Price Action confirmation")
    parser.add_argument("--use-tema", action="store_true", help="Enable TEMA trend strategy (Triple Exponential Moving Average)")
    parser.add_argument("--tema-period", type=int, default=9, help="TEMA period (1-50)")
    parser.add_argument("--tema-long-bars", type=int, default=3, help="TEMA consecutive rising closed bars for LONG (1-10)")
    parser.add_argument("--tema-short-bars", type=int, default=1, help="TEMA consecutive falling closed bars for SHORT (1-10)")
    parser.add_argument("--tema-flat-exit-bars", type=int, default=0, help="TEMA consecutive flat closed bars for protective exit (0=off, 1-10)")
    parser.add_argument("--max-pos", type=float, default=50.0)
    parser.add_argument("--daily-loss", type=float, default=0.0)
    parser.add_argument("--adverse-exit-percent", type=float, default=0.7, help="Порог защитного выхода против тренда в процентах")
    parser.add_argument("--use-trailing-stop", action="store_true", help="Подтягивать порог защитного выхода (Трейлинг) за максимальной ценой в сделке")
    parser.add_argument("--use-breakeven", action="store_true", help="Включить защиту накопленной прибыли (Breakeven) внутри тренда")
    parser.add_argument("--breakeven-percent", type=float, default=1.5, help="Порог фиксации накопленной прибыли (Breakeven) в процентах (0.1 - 100)")
    parser.add_argument("--use-bias", action="store_true", help="Вход по текущему направлению тренда (Bias) только для первой сделки")
    parser.add_argument("--broker", default="bcs", choices=["bcs", "tinkoff", "tbank", "finam", "alor", "paper"], help="Биржевой адаптер")
    parser.add_argument("--account-id", default="", help="Идентификатор счета или портфеля")
    parser.add_argument("--token", default="")

    # FORTS / Futures-specific parameters
    parser.add_argument("--max-contracts", type=int, default=0, help="Жесткий лимит контрактов (0 = без жесткого лимита)")
    parser.add_argument("--close-before-expiration-days", type=int, default=1, help="За сколько дней до экспирации блокировать новые входы и автозакрывать")
    parser.add_argument("--auto-close-on-expiration", dest="auto_close_on_expiration", action="store_true", default=True, help="Принудительно закрывать позицию за N дней до экспирации (по умолчанию вкл.)")
    parser.add_argument("--no-auto-close-on-expiration", dest="auto_close_on_expiration", action="store_false", help="Отключить автозакрытие перед экспирацией")
    parser.add_argument("--avoid-clearing-minutes", type=int, default=2, help="Защитный буфер в минутах до клиринга FORTS")
    parser.add_argument("--allow-min-one-contract", action="store_true", default=False, help="Разрешить вход 1 контрактом, даже если ГО превышает процентный лимит депозита")
    parser.add_argument("--fallback-step-price", type=float, default=0.0, help="Резервная стоимость шага цены в рублях")
    parser.add_argument("--fallback-initial-margin", type=float, default=0.0, help="Резервное ГО на 1 контракт в рублях")

    args = parser.parse_args()

    # Determine broker and token: CLI flag > .secrets.json > env
    broker = args.broker.strip().lower()
    token = args.token.strip()
    if token.startswith(("enc:v1:", "enc:v2:")):
        token = ""

    if not token:
        secrets_path = os.path.join(args.workdir, ".secrets.json")
        if os.path.exists(secrets_path):
            try:
                with open(secrets_path, "r", encoding="utf-8") as f:
                    sec = json.load(f)
                    sec_broker = (sec.get("broker") or "").strip().lower()
                    if sec_broker and sec_broker != broker:
                        token = ""  # Секреты принадлежат другому брокеру!
                    else:
                        token = (sec.get("raw_token") or sec.get(f"{broker}_raw_token") or sec.get(f"{broker}_token") or "").strip()
                        if not token and broker == "bcs":
                            token = (sec.get("bcs_raw_token") or sec.get("bcs_refresh_token") or sec.get("token") or "").strip()
            except Exception:
                pass

    if token.startswith(("enc:v1:", "enc:v2:")):
        # Если в .secrets.json зашифрованная строка Node.js (AES-GCM) — сбрасываем и берем открытый токен из env
        token = ""

    if not token:
        env_map = {
            "bcs": ["BCS_TOKEN", "TOKEN", "REFRESH_TOKEN"],
            "tinkoff": ["TINKOFF_TOKEN", "TBANK_TOKEN", "T_TOKEN", "TOKEN"],
            "tbank": ["TINKOFF_TOKEN", "TBANK_TOKEN", "T_TOKEN", "TOKEN"],
            "finam": ["FINAM_TOKEN", "TOKEN"],
            "alor": ["ALOR_TOKEN", "TOKEN"],
        }
        for env_var in env_map.get(broker, ["TOKEN"]):
            val = os.environ.get(env_var, "").strip()
            if val and not val.startswith(("enc:v1:", "enc:v2:")):
                token = val
                break

    bot_type_norm = (args.bot_type or "multik").strip().lower()
    resolved_class_code = (
        args.class_code.strip().upper()
        if args.class_code and args.class_code.strip()
        else ("SPBFUT" if bot_type_norm == "futures" else "TQBR")
    )
    is_futures = bot_type_norm == "futures" or is_futures_class_code(resolved_class_code)

    # Configure logging directly into workdir/bot.log before adapter initialization
    log_file = os.path.join(args.workdir, "bot.log")
    is_tty = False
    try:
        is_tty = bool(sys.stdout and sys.stdout.isatty())
    except Exception:
        is_tty = False
    setup_logging(log_file=log_file, console_enabled=is_tty)
    runner_label = "Futures Runner" if is_futures else "Multik Runner"
    logger.info(f"Инициализация {runner_label} для {args.ticker} [{resolved_class_code}] (ID: {args.bot_id})")

    # Инициализация единого коннектора (Adapter / Facade)
    adapter = ExchangeAdapterFactory.create(
        broker=broker,
        token=token,
        account_id=args.account_id,
        workdir=args.workdir
    )

    # Map timeframe string to interval minutes
    interval_map = {"M1": 1, "M5": 5, "M15": 15, "M30": 30, "H1": 60, "H4": 240, "D": 1440, "W": 10080}
    interval_minutes = interval_map.get(args.timeframe.upper(), 5)

    strategy_list = [('ma_divergence_v2_price' if s.strip() == 'ma_divergence' else s.strip()) for s in args.strategies.split(",") if s.strip()]
    if not strategy_list:
        strategy_list = ["ma_cross"]

    strategy_weights = {}
    if args.strategy_weights:
        try:
            strategy_weights = json.loads(args.strategy_weights)
        except Exception:
            for part in args.strategy_weights.split(","):
                if ":" in part:
                    k, v = part.split(":", 1)
                    try:
                        strategy_weights[k.strip()] = float(v.strip())
                    except ValueError:
                        pass

    common_kwargs = dict(
        refresh_token=token,
        ticker=args.ticker,
        fast_period=args.fast_period,
        slow_period=args.slow_period,
        interval_minutes=interval_minutes,
        max_position_percent=args.max_pos,
        trade_mode=args.trade_mode,
        order_type=args.order_type,
        clear_console=False,
        strategies=strategy_list,
        signal_combine_mode=args.signal_combine_mode,
        strategy_weights=strategy_weights,
        ma_strategy="divergence_v2_price" if args.ma_strategy == "divergence" else args.ma_strategy,
        divergence_percent=args.divergence_percent,
        divergence_entry_distance=args.divergence_distance,
        ma_hysteresis=max(0.0, float(args.ma_hysteresis or 0.0)),
        macd_hysteresis=max(0.0, float(args.macd_hysteresis or 0.0)),
        use_ma=args.use_ma if args.use_ma is not None else any(s.startswith("ma_") for s in strategy_list),
        use_macd=args.use_macd or any("macd" in s for s in strategy_list),
        use_macd_hist=args.use_macd_hist or any("macd_hist" in s for s in strategy_list),
        macd_fast=args.macd_fast,
        macd_slow=args.macd_slow,
        macd_signal=args.macd_signal,
        hist_bars_threshold=args.hist_bars_threshold,
        adverse_exit_percent=args.adverse_exit_percent,
        use_trailing_stop=args.use_trailing_stop,
        use_breakeven=args.use_breakeven,
        breakeven_percent=args.breakeven_percent,
        use_bias=args.use_bias,
        use_rsi=args.use_rsi or any("rsi" in s for s in strategy_list),
        rsi_period=args.rsi_period,
        rsi_overbought=args.rsi_overbought,
        rsi_oversold=args.rsi_oversold,
        use_elliott=args.use_elliott or any("elliott" in s.lower() for s in strategy_list),
        elliott_zigzag_pct=max(0.05, float(args.elliott_zigzag_pct or 0.8)),
        elliott_pivot_bars=max(1, int(args.elliott_pivot_bars or 3)),
        elliott_cluster_tolerance_pct=max(0.05, float(args.elliott_cluster_tolerance_pct or 0.45)),
        elliott_require_confirmation=bool(args.elliott_require_confirmation),
        use_tema=args.use_tema or any(s.lower() == "tema" for s in strategy_list),
        tema_period=max(1, min(50, int(args.tema_period if args.tema_period is not None else 9))),
        tema_long_bars=max(1, min(10, int(args.tema_long_bars if args.tema_long_bars is not None else 3))),
        tema_short_bars=max(1, min(10, int(args.tema_short_bars if args.tema_short_bars is not None else 1))),
        tema_flat_exit_bars=max(0, min(10, int(args.tema_flat_exit_bars if args.tema_flat_exit_bars is not None else 0))),
        use_candle_subscription=bool(token and len(token) > 20),
        candle_timeframe=args.timeframe.upper(),
        bot_id=args.bot_id,
        name=args.name if args.name and args.name != "Multik Bot" else (f"Робот {args.ticker} (Futures)" if is_futures else args.name),
        workdir=args.workdir,
        adapter=adapter,
        broker=broker,
        account_id=args.account_id,
    )

    if is_futures:
        bot = FuturesBot(
            **common_kwargs,
            class_code=resolved_class_code,
            max_contracts=args.max_contracts if args.max_contracts and args.max_contracts > 0 else None,
            close_before_expiration_days=args.close_before_expiration_days,
            auto_close_on_expiration=args.auto_close_on_expiration,
            avoid_clearing_minutes=args.avoid_clearing_minutes,
            allow_min_one_contract=args.allow_min_one_contract,
            fallback_step_price=args.fallback_step_price if args.fallback_step_price and args.fallback_step_price > 0 else None,
            fallback_initial_margin=args.fallback_initial_margin if args.fallback_initial_margin and args.fallback_initial_margin > 0 else None,
        )
    else:
        bot = MABot(**common_kwargs)

    if args.daily_loss > 0:
        bot.set_daily_loss_limit(args.daily_loss)

    try:
        from trading_bot.common import release_unused_memory
        release_unused_memory()
    except Exception:
        pass

    # Handle termination signals
    def handle_signal(signum, frame):
        logger.info(f"Получен сигнал {signum}, завершение работы {'Futures' if is_futures else 'Multik'}...")
        bot.is_active = False
        bot.save_state()
        sys.exit(0)

    signal.signal(signal.SIGINT, handle_signal)
    signal.signal(signal.SIGTERM, handle_signal)

    # Run bot
    bot.run()


if __name__ == "__main__":
    main()
