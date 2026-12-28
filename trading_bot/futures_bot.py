# trading_bot/futures_bot.py
# Торговый бот "Futures" для срочного рынка MOEX FORTS (SPBFUT / RFUD) на базе ядра MABot

import time as time_module
from datetime import datetime, date, time as dt_time, timedelta, timezone
from typing import Dict, Optional, List, Any, Tuple

try:
    from .common import logger, emit_trading_event
    from .ma_bot import MABot
    from .adapters.base import MSK_TZ, is_futures_class_code, classify_forts_msk_window, get_forts_clearing_window_end_utc
    from .utils import get_futures_spec_moex, get_exchange_now_utc, get_exchange_clock_offset_sec
except ImportError:
    from common import logger, emit_trading_event
    from ma_bot import MABot
    from adapters.base import MSK_TZ, is_futures_class_code, classify_forts_msk_window, get_forts_clearing_window_end_utc
    from utils import get_futures_spec_moex, get_exchange_now_utc, get_exchange_clock_offset_sec


class FuturesBot(MABot):
    """
    Торговый бот "Futures" для фьючерсных контрактов MOEX FORTS (SPBFUT / RFUD).
    Наследует всю сигнальную, ордерную, защитную и WS/REST-инфраструктуру MABot ("Multik"),
    добавляя:
    - Расчет размера позиции от Гарантийного Обеспечения (ГО / initial_margin) в целых контрактах
    - Расчет вариационной маржи (P&L) и задействованного капитала в рублях через step_price / price_step
    - Оценку ROE % доходности по заблокированному ГО и общего эквити портфеля
    - Защиту от клиринга FORTS (буфер avoid_clearing_minutes перед 14:00 и 18:50 МСК)
    - Контроль экспирации контракта (блокировка новых входов и опциональное автозакрытие)
    - Ограничение максимального объема позиции в контрактах (max_contracts)
    """

    def __init__(
        self,
        refresh_token: str,
        ticker: str,
        fast_period: int = 9,
        slow_period: int = 21,
        interval_minutes: int = 5,
        max_position_percent: float = 50,
        trade_mode: str = "both",
        order_type: str = "market",
        clear_console: bool = True,
        strategies: Optional[List[str]] = None,
        signal_combine_mode: str = "any",
        strategy_weights: Optional[Dict[str, float]] = None,
        ma_strategy: str = "cross",
        divergence_percent: float = 0.5,
        divergence_entry_distance: float = 0.01,
        ma_hysteresis: float = 0.0,
        macd_hysteresis: float = 0.0,
        use_ma: bool = True,
        use_macd: bool = False,
        use_macd_hist: bool = False,
        macd_fast: int = 12,
        macd_slow: int = 26,
        macd_signal: int = 9,
        hist_bars_threshold: int = 3,
        adverse_exit_percent: float = 0.7,
        use_trailing_stop: bool = False,
        use_breakeven: bool = False,
        breakeven_percent: float = 1.5,
        use_bias: bool = False,
        use_rsi: bool = False,
        rsi_period: int = 14,
        rsi_overbought: int = 70,
        rsi_oversold: int = 30,
        use_elliott: bool = False,
        elliott_zigzag_pct: float = 0.8,
        elliott_pivot_bars: int = 3,
        elliott_cluster_tolerance_pct: float = 0.45,
        elliott_require_confirmation: bool = True,
        use_tema: bool = False,
        tema_period: int = 9,
        tema_long_bars: int = 3,
        tema_short_bars: int = 1,
        tema_flat_exit_bars: int = 0,
        use_candle_subscription: bool = True,
        candle_timeframe: str = "M5",
        bot_id: Optional[str] = None,
        name: Optional[str] = None,
        workdir: str = ".",
        adapter: Optional[Any] = None,
        broker: str = "bcs",
        account_id: Optional[str] = None,
        user_id: Optional[str] = None,
        backtest_mode: bool = False,
        closed_candles_only: bool = False,
        class_code: str = "SPBFUT",
        bot_type: str = "futures",
        max_contracts: Optional[int] = None,
        close_before_expiration_days: int = 1,
        auto_close_on_expiration: bool = True,
        avoid_clearing_minutes: int = 2,
        allow_min_one_contract: bool = False,
        fallback_step_price: Optional[float] = None,
        fallback_initial_margin: Optional[float] = None,
    ):
        norm_cc = str(class_code or "SPBFUT").strip().upper() or "SPBFUT"
        if not is_futures_class_code(norm_cc):
            norm_cc = "SPBFUT"

        self.max_contracts: Optional[int] = (
            int(max_contracts) if (max_contracts is not None and int(max_contracts) > 0) else None
        )
        self.close_before_expiration_days: int = max(
            0, int(close_before_expiration_days if close_before_expiration_days is not None else 1)
        )
        self.auto_close_on_expiration: bool = (
            True if auto_close_on_expiration is None else bool(auto_close_on_expiration)
        )
        self.avoid_clearing_minutes: int = max(
            0, min(15, int(avoid_clearing_minutes if avoid_clearing_minutes is not None else 2))
        )
        self.allow_min_one_contract: bool = bool(allow_min_one_contract)
        self.fallback_step_price: Optional[float] = (
            float(fallback_step_price)
            if (fallback_step_price is not None and float(fallback_step_price) > 0)
            else None
        )
        self.fallback_initial_margin: Optional[float] = (
            float(fallback_initial_margin)
            if (fallback_initial_margin is not None and float(fallback_initial_margin) > 0)
            else None
        )

        # Откладываем сверку/санацию realized_pl_state до загрузки step_price и price_step инструмента
        self._futures_spec_ready: bool = False
        self._expiration_warned_key: Optional[str] = None
        self._expiration_auto_closed: bool = False
        self._last_clearing_guard_log: float = 0.0
        self._last_expiration_guard_log: float = 0.0
        self._last_max_contracts_log: float = 0.0
        self._last_margin_limit_log: float = 0.0
        self._last_spec_refresh_slot: Optional[str] = None
        self._last_spec_refresh_ts: float = 0.0
        self._last_spec_refresh_attempt_ts: float = 0.0
        self._initial_margin_source: str = "unavailable"
        self._broker_margin_stale: bool = False
        self._last_broker_margin_ts: float = 0.0
        self._last_cached_margin_log_ts: float = 0.0

        super().__init__(
            refresh_token=refresh_token,
            ticker=ticker,
            fast_period=fast_period,
            slow_period=slow_period,
            interval_minutes=interval_minutes,
            max_position_percent=max_position_percent,
            trade_mode=trade_mode,
            order_type=order_type,
            clear_console=clear_console,
            strategies=strategies,
            signal_combine_mode=signal_combine_mode,
            strategy_weights=strategy_weights,
            ma_strategy=ma_strategy,
            divergence_percent=divergence_percent,
            divergence_entry_distance=divergence_entry_distance,
            ma_hysteresis=ma_hysteresis,
            macd_hysteresis=macd_hysteresis,
            use_ma=use_ma,
            use_macd=use_macd,
            use_macd_hist=use_macd_hist,
            macd_fast=macd_fast,
            macd_slow=macd_slow,
            macd_signal=macd_signal,
            hist_bars_threshold=hist_bars_threshold,
            adverse_exit_percent=adverse_exit_percent,
            use_trailing_stop=use_trailing_stop,
            use_breakeven=use_breakeven,
            breakeven_percent=breakeven_percent,
            use_bias=use_bias,
            use_rsi=use_rsi,
            rsi_period=rsi_period,
            rsi_overbought=rsi_overbought,
            rsi_oversold=rsi_oversold,
            use_elliott=use_elliott,
            elliott_zigzag_pct=elliott_zigzag_pct,
            elliott_pivot_bars=elliott_pivot_bars,
            elliott_cluster_tolerance_pct=elliott_cluster_tolerance_pct,
            elliott_require_confirmation=elliott_require_confirmation,
            use_tema=use_tema,
            tema_period=tema_period,
            tema_long_bars=tema_long_bars,
            tema_short_bars=tema_short_bars,
            tema_flat_exit_bars=tema_flat_exit_bars,
            use_candle_subscription=use_candle_subscription,
            candle_timeframe=candle_timeframe,
            bot_id=bot_id,
            name=name,
            workdir=workdir,
            adapter=adapter,
            broker=broker,
            account_id=account_id,
            user_id=user_id,
            backtest_mode=backtest_mode,
            closed_candles_only=closed_candles_only,
            class_code=norm_cc,
            bot_type="futures",
        )

        # Если при старте на реальном брокере (например, в клиринг или при сбое API) брокер не вернул ГО,
        # пробуем восстановить последнее сохранённое брокерское ГО из state.json (никогда не подставляя MOEX ISS)
        if self._is_real_broker():
            self._restore_cached_broker_margin_from_state()

        # Страховка параметров на случай неполных данных от адаптера при инициализации
        self._apply_futures_spec_fallbacks()
        self._futures_spec_ready = True
        if self.has_valid_futures_spec() and not getattr(self, "_broker_margin_stale", False):
            self._last_spec_refresh_slot = self._compute_spec_refresh_slot()
            self._last_spec_refresh_ts = time_module.time()

        # Пересчитываем задействованный капитал (ГО) для восстановленных с диска позиций
        if self.position_open and self.current_quantity > 0:
            self.current_invested = self._compute_position_invested(
                self.current_quantity, self.average_price, side="long"
            )
        if self.short_position_open and self.short_quantity > 0:
            self.short_invested = self._compute_position_invested(
                self.short_quantity, self.short_average_price, side="short"
            )

        if not self.backtest_mode:
            if self.execution_history:
                self._sanitize_corrupted_pl_history()
            self.save_state()

    @staticmethod
    def _get_bot_label() -> str:
        return "Futures"

    def _sanitize_corrupted_pl_history(self):
        # Пока спецификация фьючерса (step_price / price_step) не загружена,
        # базовый чек ожидает 1:1 рубли-пункты и удалил бы валидные фьючерсные сделки.
        if not getattr(self, "_futures_spec_ready", False):
            return
        return super()._sanitize_corrupted_pl_history()

    def _is_real_broker(self) -> bool:
        """Возвращает True для реальных брокерских счетов (БКС, Финам, Т-Банк, Алор), False для paper/backtest."""
        if getattr(self, "backtest_mode", False):
            return False
        broker_id = str(getattr(self, "broker_id", "bcs") or "bcs").strip().lower()
        return broker_id not in ("paper", "backtest", "")

    def _restore_cached_broker_margin_from_state(self) -> bool:
        """
        Восстанавливает последнее подтверждённое брокерское ГО из state.json, если при старте
        брокер временно вернул пустое/нулевое ГО (ночной клиринг, техработы, 503).
        Восстанавливаются ТОЛЬКО значения с источником 'broker' или 'broker_cached' (никогда MOEX).
        """
        cur_buy = float(getattr(self, "initial_margin_buy", 0.0) or 0.0)
        cur_sell = float(getattr(self, "initial_margin_sell", 0.0) or 0.0)
        if cur_buy > 0 or cur_sell > 0:
            return False
        state_file = getattr(self, "state_file", None)
        if not state_file:
            return False
        try:
            import json
            import os
            if not os.path.exists(state_file):
                return False
            with open(state_file, "r", encoding="utf-8") as f:
                data = json.load(f)
            fstate = (data or {}).get("futures_state") or {}
            src = str(fstate.get("initial_margin_source") or "").strip().lower()
            if src not in ("broker", "broker_cached"):
                return False
            saved_buy = float(fstate.get("initial_margin_buy") or 0.0)
            saved_sell = float(fstate.get("initial_margin_sell") or 0.0)
            if saved_buy <= 0 and saved_sell <= 0:
                return False
            self.initial_margin_buy = saved_buy if saved_buy > 0 else saved_sell
            self.initial_margin_sell = saved_sell if saved_sell > 0 else saved_buy
            self._initial_margin_source = "broker_cached"
            self._broker_margin_stale = True
            logger.info(
                f"🛡️ [Futures ГО] Брокер при старте не вернул ГО для {self.ticker} — "
                f"восстановлено последнее брокерское ГО из state.json "
                f"(buy={self.initial_margin_buy:,.2f} ₽, sell={self.initial_margin_sell:,.2f} ₽) до обновления от брокера."
            )
            return True
        except Exception as e:
            logger.debug(f"[Futures ГО] Не удалось восстановить сохранённое брокерское ГО из state.json: {e}")
            return False

    def _apply_futures_spec_fallbacks(self) -> None:
        if (not self.step_price or float(self.step_price) <= 0) and self.fallback_step_price:
            self.step_price = float(self.fallback_step_price)
        if not self._is_real_broker():
            if (not self.initial_margin_buy or float(self.initial_margin_buy) <= 0) and self.fallback_initial_margin:
                self.initial_margin_buy = float(self.fallback_initial_margin)
            if (not self.initial_margin_sell or float(self.initial_margin_sell) <= 0) and self.fallback_initial_margin:
                self.initial_margin_sell = float(self.fallback_initial_margin)
        if (not self.initial_margin_sell or float(self.initial_margin_sell) <= 0) and (
            self.initial_margin_buy and float(self.initial_margin_buy) > 0
        ):
            self.initial_margin_sell = float(self.initial_margin_buy)
        if (not self.initial_margin_buy or float(self.initial_margin_buy) <= 0) and (
            self.initial_margin_sell and float(self.initial_margin_sell) > 0
        ):
            self.initial_margin_buy = float(self.initial_margin_sell)
        if not is_futures_class_code(getattr(self, "class_code", None)):
            self.class_code = "SPBFUT"
        self.is_can_short = True
        ps = getattr(self, "price_step", None)
        if ps is not None and float(ps) > 0:
            self.price_step = float(ps)
            self.minimum_step = self.price_step
            if getattr(self, "price_scale", None) is None:
                self.price_scale = 0 if self.price_step >= 1.0 else 2
        else:
            self.price_step = None
            self.minimum_step = None

    def get_instrument_info(self, ticker: str, class_code: Optional[str] = None, force_refresh: bool = False) -> Optional[Dict]:
        target_cc = str(class_code or getattr(self, "class_code", "SPBFUT") or "SPBFUT").strip().upper() or "SPBFUT"
        if not is_futures_class_code(target_cc):
            target_cc = "SPBFUT"
        prev_sp = getattr(self, "step_price", None)
        prev_im_buy = getattr(self, "initial_margin_buy", None)
        prev_im_sell = getattr(self, "initial_margin_sell", None)

        res = super().get_instrument_info(ticker, class_code=target_cc, force_refresh=force_refresh)

        is_real = self._is_real_broker()
        broker_im_buy = float(self.initial_margin_buy) if (self.initial_margin_buy is not None and float(self.initial_margin_buy) > 0) else 0.0
        broker_im_sell = float(self.initial_margin_sell) if (self.initial_margin_sell is not None and float(self.initial_margin_sell) > 0) else 0.0

        # Для реальных брокеров MOEX ISS используется ТОЛЬКО для биржевых констант контракта
        # (price_step, step_price, expiration_date, basic_asset) — ГО с MOEX никогда не подставляется!
        needs_moex_enrich = (
            force_refresh
            or (not getattr(self, "price_step", None) or float(self.price_step or 0.0) <= 0)
            or (not getattr(self, "step_price", None) or float(self.step_price or 0.0) <= 0)
            or not getattr(self, "expiration_date", None)
            or (
                not is_real
                and (
                    (not getattr(self, "initial_margin_buy", None) or float(self.initial_margin_buy or 0.0) <= 0)
                    or (not getattr(self, "initial_margin_sell", None) or float(self.initial_margin_sell or 0.0) <= 0)
                )
            )
        )
        if needs_moex_enrich and not getattr(self, "backtest_mode", False):
            try:
                moex_spec = get_futures_spec_moex(ticker, force_refresh=force_refresh)
            except Exception:
                moex_spec = None
            if moex_spec:
                adapter_changed_sp = (
                    self.step_price is not None
                    and float(self.step_price) > 0
                    and prev_sp is not None
                    and abs(float(self.step_price) - float(prev_sp)) > 1e-9
                )
                if ((not self.step_price or float(self.step_price) <= 0) or (force_refresh and not adapter_changed_sp)) and moex_spec.get("step_price"):
                    self.step_price = float(moex_spec["step_price"])
                if not is_real:
                    adapter_changed_im = (
                        self.initial_margin_buy is not None
                        and float(self.initial_margin_buy) > 0
                        and prev_im_buy is not None
                        and abs(float(self.initial_margin_buy) - float(prev_im_buy)) > 1e-6
                    )
                    if ((not self.initial_margin_buy or float(self.initial_margin_buy) <= 0) or (force_refresh and not adapter_changed_im)) and moex_spec.get("initial_margin_buy"):
                        self.initial_margin_buy = float(moex_spec["initial_margin_buy"])
                    if ((not self.initial_margin_sell or float(self.initial_margin_sell) <= 0) or (force_refresh and not adapter_changed_im)) and moex_spec.get("initial_margin_sell"):
                        self.initial_margin_sell = float(moex_spec["initial_margin_sell"])
                if (not self.expiration_date or force_refresh) and moex_spec.get("expiration_date"):
                    self.expiration_date = str(moex_spec["expiration_date"])
                if not self.basic_asset and moex_spec.get("basic_asset"):
                    self.basic_asset = str(moex_spec["basic_asset"])
                if (not self.price_step or float(self.price_step) <= 0) and moex_spec.get("price_step"):
                    self.price_step = float(moex_spec["price_step"])
                    self.minimum_step = self.price_step
                if getattr(self, "price_scale", None) is None and moex_spec.get("price_scale") is not None:
                    self.price_scale = int(moex_spec["price_scale"])

        # Сохранение последнего валидного step_price при временном сбое
        if (not self.step_price or float(self.step_price) <= 0) and prev_sp and float(prev_sp) > 0:
            self.step_price = float(prev_sp)

        # Строгий учёт источника ГО и защита от ночного сброса ГО брокером
        if is_real:
            if broker_im_buy > 0 or broker_im_sell > 0:
                self.initial_margin_buy = broker_im_buy if broker_im_buy > 0 else (
                    float(prev_im_buy) if (prev_im_buy and float(prev_im_buy) > 0) else broker_im_sell
                )
                self.initial_margin_sell = broker_im_sell if broker_im_sell > 0 else (
                    float(prev_im_sell) if (prev_im_sell and float(prev_im_sell) > 0) else broker_im_buy
                )
                self._initial_margin_source = "broker"
                self._broker_margin_stale = False
                self._last_broker_margin_ts = time_module.time()
            else:
                # Брокер временно вернул 0 / None (ночной клиринг, техработы, 503):
                # сохраняем последнее валидное БРОКЕРСКОЕ ГО, никогда не затирая его нулём или MOEX ISS.
                restored_buy = float(prev_im_buy) if (prev_im_buy and float(prev_im_buy) > 0) else None
                restored_sell = float(prev_im_sell) if (prev_im_sell and float(prev_im_sell) > 0) else None
                self.initial_margin_buy = restored_buy
                self.initial_margin_sell = restored_sell
                self._broker_margin_stale = True
                if restored_buy or restored_sell:
                    self._initial_margin_source = "broker_cached"
                    now_ts = time_module.time()
                    if now_ts - float(getattr(self, "_last_cached_margin_log_ts", 0.0) or 0.0) >= 300.0:
                        self._last_cached_margin_log_ts = now_ts
                        logger.warning(
                            f"🛡️ [Futures ГО] Брокер временно не вернул ГО для {ticker} (клиринг/сбой) — "
                            f"сохранено последнее брокерское ГО (buy={restored_buy or restored_sell:,.2f} ₽, "
                            f"sell={restored_sell or restored_buy:,.2f} ₽); подстановка MOEX ISS отключена."
                        )
                else:
                    self._initial_margin_source = "unavailable"
        else:
            if (not self.initial_margin_buy or float(self.initial_margin_buy) <= 0) and prev_im_buy and float(prev_im_buy) > 0:
                self.initial_margin_buy = float(prev_im_buy)
            if (not self.initial_margin_sell or float(self.initial_margin_sell) <= 0) and prev_im_sell and float(prev_im_sell) > 0:
                self.initial_margin_sell = float(prev_im_sell)
            if (self.initial_margin_buy and float(self.initial_margin_buy) > 0) or (self.initial_margin_sell and float(self.initial_margin_sell) > 0):
                self._initial_margin_source = "backtest" if getattr(self, "backtest_mode", False) else "moex_paper"
            else:
                self._initial_margin_source = "unavailable"
            self._broker_margin_stale = False

        self._apply_futures_spec_fallbacks()
        self.lot_size = 1

        if isinstance(res, dict):
            res["classCode"] = self.class_code
            res["lotSize"] = 1
            res["priceStep"] = self.price_step
            res["minimumStep"] = self.minimum_step
            res["stepPrice"] = self.step_price
            res["initialMarginBuy"] = self.initial_margin_buy
            res["initialMarginSell"] = self.initial_margin_sell
            res["initialMarginSource"] = self._initial_margin_source
            res["expirationDate"] = self.expiration_date
            res["basicAsset"] = self.basic_asset
            res["canShort"] = True
        elif getattr(self, "step_price", None) or getattr(self, "initial_margin_buy", None) or getattr(self, "price_step", None):
            res = {
                "ticker": str(ticker or "").strip().upper(),
                "classCode": self.class_code,
                "lotSize": 1,
                "priceStep": self.price_step,
                "minimumStep": self.minimum_step,
                "stepPrice": self.step_price,
                "initialMarginBuy": self.initial_margin_buy,
                "initialMarginSell": self.initial_margin_sell,
                "initialMarginSource": self._initial_margin_source,
                "expirationDate": self.expiration_date,
                "basicAsset": self.basic_asset,
                "scale": self.price_scale,
                "settleCode": self.settle_code or "T0",
                "canShort": True,
            }
        return res

    def _compute_spec_refresh_slot(self, now_utc: Optional[datetime] = None) -> str:
        """
        Определяет текущий расчётный слот спецификации FORTS по московскому времени биржи:
        - до 14:05 МСК: YYYY-MM-DD:morning
        - с 14:05 до 19:05 МСК (после дневного клиринга): YYYY-MM-DD:post_day_clearing
        - с 19:05 МСК (после вечернего клиринга, когда фиксируется новый курс STEPPRICE и ГО): YYYY-MM-DD:post_evening_clearing
        """
        ref_utc = self.get_exchange_now_utc(now_utc)
        msk_dt = ref_utc.astimezone(MSK_TZ)
        day_str = msk_dt.date().isoformat()
        hm = (msk_dt.hour, msk_dt.minute)
        if hm >= (19, 5):
            phase = "post_evening_clearing"
        elif hm >= (14, 5):
            phase = "post_day_clearing"
        else:
            phase = "morning"
        return f"{day_str}:{phase}"

    def refresh_futures_spec(self, force: bool = False, now_utc: Optional[datetime] = None) -> bool:
        """
        Периодически (при смене торгового дня, после дневного клиринга 14:05 МСК, после вечернего
        клиринга 19:05 МСК, раз в 4 часа, либо при устаревшем брокерском ГО) перезапрашивает
        актуальные step_price и брокерское ГО контракта.
        """
        if not self.ticker:
            return False
        now_ts = time_module.time()
        target_slot = self._compute_spec_refresh_slot(now_utc)
        last_slot = getattr(self, "_last_spec_refresh_slot", None)
        last_ts = float(getattr(self, "_last_spec_refresh_ts", 0.0) or 0.0)
        last_attempt = float(getattr(self, "_last_spec_refresh_attempt_ts", 0.0) or 0.0)

        slot_changed = last_slot != target_slot
        margin_stale = bool(self._is_real_broker() and getattr(self, "_broker_margin_stale", False))
        need_refresh = (
            force
            or not self.has_valid_futures_spec()
            or slot_changed
            or margin_stale
            or (not getattr(self, "backtest_mode", False) and (now_ts - last_ts >= 14400.0))
        )
        if not need_refresh:
            return False
        if not force and not getattr(self, "backtest_mode", False):
            if margin_stale and (now_ts - last_attempt < 60.0):
                return False
            if not margin_stale and not slot_changed and (now_ts - last_attempt < 30.0):
                return False

        self._last_spec_refresh_attempt_ts = now_ts
        old_sp = self.get_effective_step_price()
        old_im_buy = self.get_effective_initial_margin("buy")
        old_im_sell = self.get_effective_initial_margin("sell")

        try:
            self.get_instrument_info(self.ticker, class_code=self.class_code, force_refresh=True)
        except Exception as e:
            logger.debug(f"[Futures Spec Refresh] Ошибка обновления спецификации {self.ticker}: {e}")
            return False

        if not self.has_valid_futures_spec():
            return False

        # Фиксируем слот только если получено свежее ГО от брокера (иначе повторим опрос через 60с)
        if not (self._is_real_broker() and getattr(self, "_broker_margin_stale", False)):
            self._last_spec_refresh_slot = target_slot
            self._last_spec_refresh_ts = now_ts

        new_sp = self.get_effective_step_price()
        new_im_buy = self.get_effective_initial_margin("buy")
        new_im_sell = self.get_effective_initial_margin("sell")

        changed = (
            (old_sp > 0 and abs(new_sp - old_sp) > 1e-6)
            or (old_im_buy > 0 and abs(new_im_buy - old_im_buy) > 1e-2)
            or (old_im_sell > 0 and abs(new_im_sell - old_im_sell) > 1e-2)
        )
        if changed:
            if self.position_open and self.current_quantity > 0:
                self.current_invested = self._compute_position_invested(
                    self.current_quantity, self.average_price, side="long"
                )
            if self.short_position_open and self.short_quantity > 0:
                self.short_invested = self._compute_position_invested(
                    self.short_quantity, self.short_average_price, side="short"
                )
            logger.info(
                f"🔄 [Futures Spec Refresh] Обновлена спецификация {self.ticker} ({target_slot}, ГО={self._initial_margin_source}): "
                f"step_price {old_sp:.4f} -> {new_sp:.4f} ₽, "
                f"ГО buy {old_im_buy:,.2f} -> {new_im_buy:,.2f} ₽, "
                f"ГО sell {old_im_sell:,.2f} -> {new_im_sell:,.2f} ₽."
            )
            if not getattr(self, "backtest_mode", False):
                self.save_state()
        return True

    def _on_quotes_margin_update(
        self,
        buy_depo: Optional[float] = None,
        sell_depo: Optional[float] = None,
        source: str = "broker_quotes_ws",
    ) -> bool:
        """
        Мгновенно обновляет брокерское ГО фьючерса по событию из потока брокера
        (например, БКС Market Data WS Quotes `buyDepo`/`sellDepo` или MarginalIndicators WS),
        снимая блокировку Futures Spec Guard без ожидания следующего клирингового слота.
        """
        if not self._is_real_broker():
            return False
        try:
            b_val = float(buy_depo) if buy_depo is not None else 0.0
        except (TypeError, ValueError):
            b_val = 0.0
        try:
            s_val = float(sell_depo) if sell_depo is not None else 0.0
        except (TypeError, ValueError):
            s_val = 0.0
        if b_val <= 0 and s_val <= 0:
            return False

        old_buy = float(getattr(self, "initial_margin_buy", 0.0) or 0.0)
        old_sell = float(getattr(self, "initial_margin_sell", 0.0) or 0.0)
        was_stale_or_missing = (
            old_buy <= 0
            or old_sell <= 0
            or bool(getattr(self, "_broker_margin_stale", False))
            or str(getattr(self, "_initial_margin_source", "") or "") != "broker"
        )

        new_buy = b_val if b_val > 0 else (old_buy if old_buy > 0 else s_val)
        new_sell = s_val if s_val > 0 else (old_sell if old_sell > 0 else b_val)

        self.initial_margin_buy = new_buy
        self.initial_margin_sell = new_sell
        self._initial_margin_source = "broker"
        self._broker_margin_stale = False
        self._last_broker_margin_ts = time_module.time()

        if self.position_open and self.current_quantity > 0:
            self.current_invested = self._compute_position_invested(
                self.current_quantity, self.average_price, side="long"
            )
        if self.short_position_open and self.short_quantity > 0:
            self.short_invested = self._compute_position_invested(
                self.short_quantity, self.short_average_price, side="short"
            )

        sig_change = (
            was_stale_or_missing
            or (old_buy > 0 and abs(new_buy - old_buy) / old_buy >= 0.005)
            or (old_sell > 0 and abs(new_sell - old_sell) / old_sell >= 0.005)
        )
        if sig_change:
            logger.info(
                f"✅ [Futures ГО] Получено актуальное брокерское ГО для {self.ticker} ({source}): "
                f"buy={new_buy:,.2f} ₽, sell={new_sell:,.2f} ₽."
            )
            if not getattr(self, "backtest_mode", False) and hasattr(self, "save_state"):
                try:
                    self.save_state()
                except Exception:
                    pass
        return True

    # ---------- Контрактная математика FORTS (шаг цены, стоимость шага, ГО, вариационная маржа) ----------

    def get_effective_step_price(self) -> float:
        """
        Возвращает биржевую стоимость шага цены (в ₽).
        Если параметр не получен от брокера/MOEX ISS (и не задан явно для бэктеста), возвращает 0.0
        без подстановки фиктивного 1.0 или price_step.
        """
        sp = getattr(self, "step_price", None)
        if sp is not None and float(sp) > 0:
            return float(sp)
        fb = getattr(self, "fallback_step_price", None)
        if fb is not None and float(fb) > 0:
            return float(fb)
        return 0.0

    def points_to_rubles(self, points: float, contracts: float = 1.0) -> float:
        """Переводит изменение цены контракта в пунктах/котировке в рубли вариационной маржи."""
        step = float(getattr(self, "price_step", 0.0) or 0.0)
        sp = self.get_effective_step_price()
        if step <= 0 or sp <= 0:
            return 0.0
        return (float(points) / step) * sp * float(contracts or 0.0)

    def get_contract_notional_rub(self, price: Optional[float] = None) -> float:
        """Номинальная стоимость 1 фьючерсного контракта в рублях = (price / price_step) * step_price."""
        p = float(
            price
            or getattr(self, "cached_price", None)
            or getattr(self, "average_price", None)
            or getattr(self, "short_average_price", None)
            or 0.0
        )
        if p <= 0:
            return 0.0
        step = float(getattr(self, "price_step", 0.0) or 0.0)
        sp = self.get_effective_step_price()
        if step <= 0 or sp <= 0:
            return 0.0
        return (p / step) * sp

    def get_effective_initial_margin(self, side: str = "buy", ref_price: Optional[float] = None) -> float:
        """
        Возвращает ГО (начальную маржу в ₽) за 1 контракт с учетом направления сделки.
        Для реальных брокеров — СТРОГО индивидуальное ГО брокера (КНУР/КСУР/КПУР/КВАЛ).
        Для paper/backtest допускается fallback_initial_margin.
        """
        is_short = str(side or "").strip().lower() in ("sell", "short", "2")
        primary = self.initial_margin_sell if is_short else self.initial_margin_buy
        secondary = self.initial_margin_buy if is_short else self.initial_margin_sell
        if primary is not None and float(primary) > 0:
            return float(primary)
        if secondary is not None and float(secondary) > 0:
            return float(secondary)
        if not self._is_real_broker():
            fb = getattr(self, "fallback_initial_margin", None)
            if fb is not None and float(fb) > 0:
                return float(fb)
        return 0.0

    def has_valid_futures_spec(self, side: str = "buy") -> bool:
        """Проверяет, что от биржи/брокера получены все обязательные параметры контракта FORTS."""
        ps = float(getattr(self, "price_step", 0.0) or 0.0)
        sp = self.get_effective_step_price()
        im = self.get_effective_initial_margin(side=side)
        return ps > 0 and sp > 0 and im > 0

    def ensure_futures_spec_loaded(self, side: str = "buy") -> bool:
        """
        Гарантирует наличие спецификации (price_step, step_price и брокерского ГО) перед расчетом объема и отправкой заявок.
        При отсутствии параметров пытается повторно загрузить их; для реальных брокеров ГО с MOEX не подставляется,
        а новые входы безопасно блокируются до получения ГО от брокера.
        """
        if self.has_valid_futures_spec(side=side):
            self.refresh_futures_spec(force=False)
            return True
        now_ts = time_module.time()
        last_retry = float(getattr(self, "_last_spec_retry_ts", 0.0) or 0.0)
        if self.ticker and (getattr(self, "backtest_mode", False) or (now_ts - last_retry >= 5.0)):
            self._last_spec_retry_ts = now_ts
            try:
                self.get_instrument_info(self.ticker, class_code=self.class_code, force_refresh=True)
            except Exception as e:
                logger.debug(f"[Futures Spec Guard] Повторный запрос спецификации {self.ticker} не удался: {e}")
        if self.has_valid_futures_spec(side=side):
            if not (self._is_real_broker() and getattr(self, "_broker_margin_stale", False)):
                self._last_spec_refresh_slot = self._compute_spec_refresh_slot()
                self._last_spec_refresh_ts = now_ts
            return True
        if now_ts - float(getattr(self, "_last_missing_spec_log_ts", 0.0) or 0.0) >= 60.0:
            self._last_missing_spec_log_ts = now_ts
            go_note = "брокерское ГО (MOEX ISS не подставляется)" if self._is_real_broker() else "ГО"
            logger.warning(
                f"🛑 [Futures Spec Guard] Не получены обязательные параметры {self.ticker} "
                f"(price_step={getattr(self, 'price_step', None)}, step_price={self.get_effective_step_price() or None}, "
                f"{go_note}={self.get_effective_initial_margin(side=side) or None}). "
                f"Выставление новых заявок заблокировано до получения данных от брокера."
            )
        return False

    def _calculate_raw_trade_pl(self, side: str, qty: float, entry_price: float, exit_price: float) -> float:
        pts = (float(entry_price) - float(exit_price)) if str(side) == "1" else (float(exit_price) - float(entry_price))
        return self.points_to_rubles(pts, contracts=float(qty or 0.0))

    def _compute_position_invested(self, qty: float, avg_price: float, side: str = "long") -> float:
        q = float(qty or 0.0)
        if q <= 0:
            return 0.0
        side_norm = "sell" if str(side or "").strip().lower() in ("short", "sell", "2") else "buy"
        margin = self.get_effective_initial_margin(side=side_norm, ref_price=avg_price)
        if margin > 0:
            return q * margin
        return 0.0

    def _get_min_order_cash_cost(self, side: str, price: float) -> float:
        lot = float(max(1, int(getattr(self, "lot_size", 1) or 1)))
        margin = self.get_effective_initial_margin(side=side, ref_price=price)
        if margin > 0:
            return lot * margin
        return 0.0

    def _get_unit_notional_rub(self, price: float) -> float:
        notional = self.get_contract_notional_rub(price)
        return notional if notional > 0 else float(price or 0.0)

    def _get_position_invested_rub(self, side: str, ref_price: float) -> float:
        is_short = str(side or "").strip().lower() in ("sell", "short", "2")
        if is_short:
            if self.short_position_open and self.short_quantity > 0:
                return self._compute_position_invested(self.short_quantity, ref_price, side="short")
            return 0.0
        if self.position_open and self.current_quantity > 0:
            return self._compute_position_invested(self.current_quantity, ref_price, side="long")
        return 0.0

    def calculate_quantity(self, price: float, size_percent: float, side: str = "buy") -> int:
        if price <= 0 or float(size_percent or 0.0) <= 0:
            return 0
        if not self.ensure_futures_spec_loaded(side=side):
            return 0
        cash = self.get_available_cash()
        if cash is None or cash <= 0:
            return 0

        lot = max(1, int(getattr(self, "lot_size", 1) or 1))
        margin = self.get_effective_initial_margin(side=side, ref_price=price)
        if margin <= 0:
            return 0

        min_req = lot * margin
        if cash < min_req:
            return 0

        target_margin = cash * (min(100.0, float(size_percent)) / 100.0)
        lots = int(target_margin // min_req)
        if lots <= 0:
            if getattr(self, "allow_min_one_contract", False):
                lots = 1
            else:
                now_ts = time_module.time()
                if now_ts - float(getattr(self, "_last_margin_limit_log", 0.0) or 0.0) >= 300.0:
                    self._last_margin_limit_log = now_ts
                    logger.warning(
                        f"⚠️ [Futures Position Limit] Лимит {float(size_percent):.1f}% ({target_margin:,.2f} ₽) "
                        f"меньше ГО одного контракта ({min_req:,.2f} ₽) по {self.ticker} — вход пропущен."
                    )
                return 0
        contracts = lots * lot

        if self.max_contracts is not None and self.max_contracts > 0:
            is_short = str(side or "").strip().lower() in ("sell", "short", "2")
            existing_qty = (
                int(self.short_quantity or 0)
                if (is_short and self.short_position_open)
                else (int(self.current_quantity or 0) if (not is_short and self.position_open) else 0)
            )
            allowed_more = max(0, int(self.max_contracts) - existing_qty)
            if allowed_more <= 0:
                return 0
            if lot > 1 and allowed_more < lot:
                now_ts = time_module.time()
                if now_ts - getattr(self, "_last_max_contracts_log", 0.0) >= 60.0:
                    self._last_max_contracts_log = now_ts
                    logger.warning(
                        f"⚠️ [Futures Max Contracts] Доступный лимит ({allowed_more} шт. из {self.max_contracts}) "
                        f"меньше размера лота ({lot} шт.) по {self.ticker} — вход пропущен."
                    )
                return 0
            max_lots = allowed_more // lot
            contracts = min(contracts, max_lots * lot)
        return max(0, int(contracts))

    # ---------- Доходность ROE % и эквити портфеля на ГО ----------

    def get_unrealized_pnl_rub(self, current_price: Optional[float] = None) -> float:
        curr = float(current_price or self.cached_price or 0.0)
        if curr <= 0:
            return 0.0
        if self.position_open and self.current_quantity > 0 and self.average_price > 0:
            return self.points_to_rubles(curr - float(self.average_price), contracts=float(self.current_quantity))
        if self.short_position_open and self.short_quantity > 0 and self.short_average_price > 0:
            return self.points_to_rubles(float(self.short_average_price) - curr, contracts=float(self.short_quantity))
        return 0.0

    def get_unrealized_pnl_pct(self, current_price: Optional[float] = None) -> float:
        pnl_rub = self.get_unrealized_pnl_rub(current_price=current_price)
        if self.position_open and self.current_quantity > 0:
            margin_used = (
                float(self.current_invested)
                if float(self.current_invested or 0.0) > 0
                else self._compute_position_invested(self.current_quantity, self.average_price, side="long")
            )
        elif self.short_position_open and self.short_quantity > 0:
            margin_used = (
                float(self.short_invested)
                if float(self.short_invested or 0.0) > 0
                else self._compute_position_invested(self.short_quantity, self.short_average_price, side="short")
            )
        else:
            return 0.0
        if margin_used <= 0:
            return 0.0
        return round((pnl_rub / margin_used) * 100.0, 2)

    def get_effective_capital(self) -> float:
        """Рабочий капитал по фьючерсам: среднее заблокированное ГО по сделкам или текущей позиции."""
        try:
            if isinstance(self.execution_history, list) and self.execution_history:
                trade_capitals = []
                for item in self.execution_history:
                    if not isinstance(item, dict):
                        continue
                    cap = float(item.get("capital") or 0.0)
                    if cap <= 0:
                        q = float(item.get("quantity") or 0.0)
                        ep = float(item.get("entry_price") or item.get("price") or 0.0)
                        side_code = str(item.get("side") or "").strip()
                        pos_side = "short" if side_code == "1" else "long"
                        if q > 0:
                            cap = self._compute_position_invested(q, ep, side=pos_side)
                    if cap > 0:
                        trade_capitals.append(cap)
                if trade_capitals:
                    return round(sum(trade_capitals) / len(trade_capitals), 2)

            if self.position_open and self.current_quantity > 0:
                inv = float(self.current_invested or 0.0)
                if inv <= 0:
                    inv = self._compute_position_invested(self.current_quantity, self.average_price, side="long")
                if inv > 0:
                    return round(inv, 2)
            if self.short_position_open and self.short_quantity > 0:
                inv = float(self.short_invested or 0.0)
                if inv <= 0:
                    inv = self._compute_position_invested(self.short_quantity, self.short_average_price, side="short")
                if inv > 0:
                    return round(inv, 2)

            cash = float(self.available_cash or self.free_cash or 0.0)
            if cash > 0:
                max_pct = float(getattr(self, "max_position_percent", 50.0) or 50.0)
                return round(cash * (min(100.0, max(1.0, max_pct)) / 100.0), 2)
        except Exception:
            pass
        return 0.0

    def get_realized_pnl_pct(self) -> float:
        """ROE % по фьючерсной стратегии: сумма (pl_i / blocked_margin_i * 100)."""
        try:
            if isinstance(self.execution_history, list) and self.execution_history:
                total_pct = 0.0
                valid_trades = 0
                for item in self.execution_history:
                    if not isinstance(item, dict):
                        continue
                    cap = float(item.get("capital") or 0.0)
                    if cap <= 0:
                        q = float(item.get("quantity") or 0.0)
                        ep = float(item.get("entry_price") or item.get("price") or 0.0)
                        side_code = str(item.get("side") or "").strip()
                        pos_side = "short" if side_code == "1" else "long"
                        if q > 0:
                            cap = self._compute_position_invested(q, ep, side=pos_side)
                    pl_val = float(item.get("pl") or 0.0)
                    if cap > 0:
                        total_pct += (pl_val / cap) * 100.0
                        valid_trades += 1
                if valid_trades > 0:
                    return round(total_pct, 2)

            if self.realized_pl != 0:
                eff_cap = self.get_effective_capital()
                if eff_cap > 0:
                    return round((float(self.realized_pl) / eff_cap) * 100.0, 2)
        except Exception:
            pass
        return 0.0

    def _calculate_total_equity(self) -> float:
        """Эквити фьючерсного счета = свободные средства + заблокированное ГО + нереализованная ВМ."""
        cash = float(self.free_cash or 0.0)
        blocked_margin = 0.0
        if self.position_open and self.current_quantity > 0:
            blocked_margin = (
                float(self.current_invested)
                if float(self.current_invested or 0.0) > 0
                else self._compute_position_invested(self.current_quantity, self.average_price, side="long")
            )
        elif self.short_position_open and self.short_quantity > 0:
            blocked_margin = (
                float(self.short_invested)
                if float(self.short_invested or 0.0) > 0
                else self._compute_position_invested(self.short_quantity, self.short_average_price, side="short")
            )
        return cash + blocked_margin + self.get_unrealized_pnl_rub()

    # ---------- Защитные выходы (Adverse Exit / Trailing / Breakeven) от ГО (ROE %) ----------

    @staticmethod
    def _get_max_breakeven_percent() -> float:
        return 1000.0

    def _get_protection_margin_and_qty(self, side: str, ref_price: float) -> Tuple[float, float]:
        is_short = str(side or "").strip().lower() in ("short", "sell", "2")
        if is_short:
            qty = float(getattr(self, "short_quantity", 0.0) or 0.0)
            inv = float(getattr(self, "short_invested", 0.0) or 0.0)
            avg_p = float(getattr(self, "short_average_price", 0.0) or ref_price or 0.0)
        else:
            qty = float(getattr(self, "current_quantity", 0.0) or 0.0)
            inv = float(getattr(self, "current_invested", 0.0) or 0.0)
            avg_p = float(getattr(self, "average_price", 0.0) or ref_price or 0.0)

        eff_qty = qty if qty > 0 else 1.0
        margin_used = (
            inv
            if (qty > 0 and inv > 0)
            else self._compute_position_invested(eff_qty, avg_p, side=("short" if is_short else "long"))
        )
        if margin_used <= 0:
            unit_im = self.get_effective_initial_margin(
                side=("sell" if is_short else "buy"),
                ref_price=avg_p,
            )
            if unit_im > 0:
                margin_used = eff_qty * unit_im
        return eff_qty, margin_used

    def _roe_pct_to_price_delta(self, roe_pct: float, side: str = "buy", ref_price: float = 0.0) -> float:
        """Переводит процент от ГО (ROE %) в изменение цены контракта в пунктах."""
        unit_im = self.get_effective_initial_margin(side=side, ref_price=ref_price)
        ps = float(getattr(self, "price_step", 0.0) or 0.0)
        sp = self.get_effective_step_price()
        if unit_im <= 0 or ps <= 0 or sp <= 0:
            return 0.0
        rub_per_point = sp / ps
        if rub_per_point <= 0:
            return 0.0
        return (float(roe_pct) / 100.0) * unit_im / rub_per_point

    def _compute_protection_gain_pct(self, side: str, curr_p: float, entry_p: float) -> float:
        if entry_p <= 0 or curr_p <= 0:
            return 0.0
        is_short = str(side or "").strip().lower() in ("short", "sell", "2")
        delta_pts = (entry_p - curr_p) if is_short else (curr_p - entry_p)
        eff_qty, margin_used = self._get_protection_margin_and_qty(side, entry_p)
        ps = float(getattr(self, "price_step", 0.0) or 0.0)
        sp = self.get_effective_step_price()
        if margin_used > 0 and ps > 0 and sp > 0:
            rub = self.points_to_rubles(delta_pts, contracts=eff_qty)
            return (rub / margin_used) * 100.0
        return super()._compute_protection_gain_pct(side, curr_p, entry_p)

    def _compute_protection_loss_pct(self, side: str, curr_p: float, ref_p: float) -> float:
        if ref_p <= 0 or curr_p <= 0:
            return 0.0
        is_short = str(side or "").strip().lower() in ("short", "sell", "2")
        loss_pts = (curr_p - ref_p) if is_short else (ref_p - curr_p)
        eff_qty, margin_used = self._get_protection_margin_and_qty(side, ref_p)
        ps = float(getattr(self, "price_step", 0.0) or 0.0)
        sp = self.get_effective_step_price()
        if margin_used > 0 and ps > 0 and sp > 0:
            rub = self.points_to_rubles(loss_pts, contracts=eff_qty)
            return (rub / margin_used) * 100.0
        return super()._compute_protection_loss_pct(side, curr_p, ref_p)

    def _get_deferred_adverse_threshold_pct(self, sig_price: float, side: str) -> float:
        adv_roe_pct = float(getattr(self, "adverse_exit_percent", 1.0) or 1.0) * 1.5
        delta_pts = self._roe_pct_to_price_delta(adv_roe_pct, side=side, ref_price=sig_price)
        if delta_pts > 0 and sig_price > 0:
            return max(0.3, (delta_pts / sig_price) * 100.0)
        return super()._get_deferred_adverse_threshold_pct(sig_price, side)

    # ---------- Защита от клиринга FORTS и экспирации контракта (с синхронизацией биржевых часов) ----------

    def get_exchange_now_utc(self, now_utc: Optional[datetime] = None) -> datetime:
        """
        Возвращает текущее время биржи MOEX FORTS в UTC с учетом смещения серверных часов
        (MOEX ISS SYSTIME / HTTP Date / время адаптера брокера).
        """
        if now_utc is not None:
            return now_utc if now_utc.tzinfo is not None else now_utc.replace(tzinfo=timezone.utc)
        return get_exchange_now_utc(adapter=getattr(self, "adapter", None))

    def get_calendar_days_to_expiration(self, ref_date: Optional[date] = None) -> Optional[int]:
        """Возвращает количество календарных дней до LASTTRADEDATE (expiration_date)."""
        raw_exp = str(getattr(self, "expiration_date", None) or "").strip()
        if not raw_exp:
            return None
        try:
            date_part = raw_exp.split("T")[0].split(" ")[0]
            exp_dt = date.fromisoformat(date_part)
            today_msk = ref_date or self.get_exchange_now_utc().astimezone(MSK_TZ).date()
            return (exp_dt - today_msk).days
        except Exception:
            return None

    def get_days_to_expiration(self, ref_date: Optional[date] = None, calendar_days: bool = False) -> Optional[int]:
        """
        Возвращает количество торговых дней (пн–пт, с пропуском субботы и воскресенья) до LASTTRADEDATE.
        Если экспирация приходится на понедельник, в пятницу возвращается 1 торговый день (а не 3 календарных),
        благодаря чему порог close_before_expiration_days=1 закроет позицию в пятницу до выходных.
        При calendar_days=True возвращает календарные дни.
        """
        if calendar_days:
            return self.get_calendar_days_to_expiration(ref_date=ref_date)
        raw_exp = str(getattr(self, "expiration_date", None) or "").strip()
        if not raw_exp:
            return None
        try:
            date_part = raw_exp.split("T")[0].split(" ")[0]
            exp_dt = date.fromisoformat(date_part)
            today_msk = ref_date or self.get_exchange_now_utc().astimezone(MSK_TZ).date()
            cal_diff = (exp_dt - today_msk).days
            if cal_diff == 0:
                return 0
            if cal_diff > 0:
                trading_days = 0
                cur = today_msk
                while cur < exp_dt:
                    cur += timedelta(days=1)
                    if cur.weekday() < 5:
                        trading_days += 1
                if trading_days == 0 and today_msk.weekday() < 5:
                    return 1
                return trading_days
            else:
                trading_days = 0
                cur = exp_dt
                while cur < today_msk:
                    cur += timedelta(days=1)
                    if cur.weekday() < 5:
                        trading_days += 1
                return -max(1, trading_days)
        except Exception:
            return None

    def is_expiration_entry_blocked(self, ref_date: Optional[date] = None) -> bool:
        days = self.get_days_to_expiration(ref_date=ref_date)
        return days is not None and days <= self.close_before_expiration_days

    def is_in_actual_clearing(self, now_utc: Optional[datetime] = None) -> Tuple[bool, str, Optional[datetime]]:
        """
        Возвращает (True, reason, clearing_end_utc), если синхронизированное биржевое время МСК
        находится непосредственно внутри окна дневного (14:00–14:05) или вечернего (18:50–19:05) клиринга FORTS.
        """
        ref_utc = self.get_exchange_now_utc(now_utc)
        return get_forts_clearing_window_end_utc(ref_utc, pre_buffer_minutes=0)

    def _should_defer_exit_for_clearing(self) -> Tuple[bool, str, float]:
        """
        Во время фактического клиринга FORTS (14:00–14:05 и 18:50–19:05 МСК) или активного
        клирингового кулдауна откладывает защитный выход в deferred_order до окончания клиринга,
        чтобы не отправлять заявки в клиринговую паузу и не вызывать серию реджектов.
        При этом в предклиринговый буфер (avoid_clearing_minutes до 14:00 / 18:50) возвращает False,
        позволяя защитному выходу закрыть позицию на открытом рынке до начала клиринга.
        """
        now_ts = time_module.time()
        clr_until = float(getattr(self, "_clearing_cooldown_until_ts", 0.0) or 0.0)
        if now_ts < clr_until:
            return True, "clearing_reject_cooldown", max(1.0, clr_until - now_ts)
        if getattr(self, "backtest_mode", False) and self.is_market_open():
            return False, "", 0.0
        ref_utc = self.get_exchange_now_utc()
        in_actual, reason, end_utc = self.is_in_actual_clearing(ref_utc)
        if in_actual:
            rem_sec = max(5.0, (end_utc - ref_utc).total_seconds() + 5.0) if end_utc else 60.0
            return True, reason, rem_sec
        return False, "", 0.0

    def is_in_clearing_or_buffer(self, now_utc: Optional[datetime] = None) -> Tuple[bool, str]:
        """
        Возвращает (True, reason), если синхронизированное биржевое время (МСК) попадает в клиринг FORTS
        (14:00–14:05 или 18:50–19:05) либо в защитный буфер avoid_clearing_minutes до его начала.
        """
        ref_utc = self.get_exchange_now_utc(now_utc)
        win_key, _, _, _ = classify_forts_msk_window(ref_utc)
        if ":FORTS_DAY_CLEARING" in win_key:
            return True, "day_clearing"
        if ":FORTS_EVENING_CLEARING" in win_key:
            return True, "evening_clearing"

        buf_min = max(0, int(getattr(self, "avoid_clearing_minutes", 2) or 0))
        if buf_min > 0:
            msk_now = ref_utc.astimezone(MSK_TZ)
            day_base = datetime(msk_now.year, msk_now.month, msk_now.day, tzinfo=MSK_TZ)
            day_clr_start = day_base + timedelta(hours=14, minutes=0)
            evn_clr_start = day_base + timedelta(hours=18, minutes=50)
            buf_delta = timedelta(minutes=buf_min)
            if (day_clr_start - buf_delta) <= msk_now < day_clr_start:
                return True, f"pre_day_clearing_buffer_{buf_min}m"
            if (evn_clr_start - buf_delta) <= msk_now < evn_clr_start:
                return True, f"pre_evening_clearing_buffer_{buf_min}m"
        return False, ""

    def can_open_new_position(self, is_short: bool = False) -> bool:
        if not super().can_open_new_position(is_short=is_short):
            return False
        if not self.ensure_futures_spec_loaded(side="sell" if is_short else "buy"):
            return False
        now_ts = time_module.time()

        if self.is_expiration_entry_blocked():
            days = self.get_days_to_expiration()
            if now_ts - getattr(self, "_last_expiration_guard_log", 0.0) >= 300.0:
                self._last_expiration_guard_log = now_ts
                logger.warning(
                    f"⏳ [Futures Expiration] Вход в новую позицию по {self.ticker} заблокирован: "
                    f"до экспирации ({self.expiration_date}) осталось {days} дн. (порог: <= {self.close_before_expiration_days} дн.)."
                )
            return False

        in_clearing, clr_reason = self.is_in_clearing_or_buffer()
        if in_clearing:
            if now_ts - getattr(self, "_last_clearing_guard_log", 0.0) >= 60.0:
                self._last_clearing_guard_log = now_ts
                logger.info(
                    f"⏸️ [Futures Clearing Guard] Открытие новой позиции по {self.ticker} приостановлено "
                    f"({clr_reason}). Защитное закрытие при этом остается активным."
                )
            return False

        if self.max_contracts is not None and self.max_contracts > 0:
            cur_qty = (
                int(self.short_quantity or 0)
                if (is_short and self.short_position_open)
                else (int(self.current_quantity or 0) if (not is_short and self.position_open) else 0)
            )
            if cur_qty >= self.max_contracts:
                if now_ts - getattr(self, "_last_max_contracts_log", 0.0) >= 120.0:
                    self._last_max_contracts_log = now_ts
                    logger.info(
                        f"🛑 [Futures Max Contracts] Достигнут лимит контрактов по {self.ticker}: "
                        f"{cur_qty} / {self.max_contracts} шт."
                    )
                return False

        return True

    def _pre_tick_guard(self, now_loop: float, curr_p: Optional[float], market_open: bool) -> Optional[float]:
        if not self.position_open and not self.short_position_open:
            self._expiration_auto_closed = False

        in_actual_clr, _, _ = self.is_in_actual_clearing()
        if not in_actual_clr:
            self.refresh_futures_spec(force=False)

        days = self.get_days_to_expiration()
        if days is not None:
            today_str = self.get_exchange_now_utc().astimezone(MSK_TZ).date().isoformat()
            warn_key = f"{today_str}:{days}:{self.expiration_date}"
            if 0 <= days <= 3 and self._expiration_warned_key != warn_key:
                self._expiration_warned_key = warn_key
                logger.warning(
                    f"📅 [Futures Expiration] Внимание: контракт {self.ticker} экспирируется {self.expiration_date} "
                    f"(осталось {days} дн.)."
                )

            if (
                days <= self.close_before_expiration_days
                and self.auto_close_on_expiration
                and (self.position_open or self.short_position_open)
                and not self._expiration_auto_closed
            ):
                defer_clr, clr_reason, clr_rem = self._should_defer_exit_for_clearing()
                if defer_clr or not market_open:
                    side_close = "sell" if self.position_open else "buy"
                    self._defer_protective_exit_until_session_open(
                        side_close,
                        float(curr_p or self.cached_price or 0.0),
                        "expiration",
                        clr_reason or "session_closed",
                        clr_rem or 60.0,
                        sources=["expiration_guard"],
                    )
                    return 2.0
                if self.has_pending_orders():
                    logger.debug(f"⏳ [Futures Expiration] Ожидание исполнения активной заявки перед автозакрытием {self.ticker}...")
                    return 2.0
                if getattr(self, "deferred_order", None) and not self.deferred_order.get("is_closing"):
                    self.clear_deferred_order("Автозакрытие перед экспирацией контракта")
                self._last_close_reason = "expiration"
                self._last_close_sources = ["expiration_guard"]
                self._next_order_context = {"reason": "expiration", "sources": ["expiration_guard"]}
                exp_phase_msg = (
                    f"Наступил день экспирации {self.ticker} ({self.expiration_date})"
                    if days <= 0
                    else f"До экспирации {self.ticker} ({self.expiration_date}) осталось {days} дн. (порог <= {self.close_before_expiration_days} дн.)"
                )
                closed_ok = False
                try:
                    if self.position_open and self.current_quantity > 0:
                        logger.warning(
                            f"🚨 [Futures Expiration] {exp_phase_msg}. "
                            f"Автоматическое закрытие LONG ({self.current_quantity:.0f} контр.)."
                        )
                        closed_ok = self.close_long()
                    elif self.short_position_open and self.short_quantity > 0:
                        logger.warning(
                            f"🚨 [Futures Expiration] {exp_phase_msg}. "
                            f"Автоматическое закрытие SHORT ({self.short_quantity:.0f} контр.)."
                        )
                        closed_ok = self.close_short()
                finally:
                    self._next_order_context = None
                    self._last_close_reason = "expiration"
                    self._last_close_sources = ["expiration_guard"]

                if closed_ok:
                    is_flat_now = not self.position_open and not self.short_position_open
                    self._expiration_auto_closed = is_flat_now
                    if is_flat_now:
                        self._peak_position_price = None
                    emit_trading_event(
                        bot_id=getattr(self, "bot_id", self.ticker),
                        user_id=getattr(self, "user_id", None),
                        category="risk_alerts",
                        severity="warn",
                        title=f"📅 {getattr(self, 'name', self.ticker)}: Автозакрытие к экспирации",
                        message=(
                            f"Позиция по фьючерсу {self.ticker} автоматически закрыта перед экспирацией "
                            f"({self.expiration_date}, осталось {days} дн.)."
                        ),
                        ticker=self.ticker,
                        bot_name=getattr(self, "name", self.ticker),
                        broker=getattr(self, "broker_name", "БКС"),
                        details={
                            "expirationDate": self.expiration_date,
                            "daysToExpiration": days,
                            "closeBeforeExpirationDays": self.close_before_expiration_days,
                            "price": curr_p,
                        },
                    )
                return 2.0
        return None

    # ---------- Расширение config_signature и state.json для UI/раннера ----------

    def _extra_signature_fields(self) -> Dict[str, Any]:
        return {
            "bot_type": getattr(self, "bot_type", "futures"),
            "class_code": getattr(self, "class_code", "SPBFUT"),
            "max_contracts": self.max_contracts,
            "close_before_expiration_days": self.close_before_expiration_days,
            "auto_close_on_expiration": self.auto_close_on_expiration,
            "avoid_clearing_minutes": self.avoid_clearing_minutes,
            "allow_min_one_contract": self.allow_min_one_contract,
        }

    def _extra_state_data(self) -> Dict[str, Any]:
        in_clr, clr_reason = self.is_in_clearing_or_buffer()
        days_exp = self.get_days_to_expiration()
        cal_days_exp = self.get_calendar_days_to_expiration()
        pos_side = "sell" if self.short_position_open else "buy"
        eff_margin = self.get_effective_initial_margin(side=pos_side, ref_price=self.cached_price)
        notional_rub = self.get_contract_notional_rub(self.cached_price)
        unr_rub = self.get_unrealized_pnl_rub()
        unr_pct = self.get_unrealized_pnl_pct()
        return {
            "futures_state": {
                "class_code": getattr(self, "class_code", "SPBFUT"),
                "step_price": self.get_effective_step_price(),
                "price_step": getattr(self, "price_step", None),
                "initial_margin_buy": getattr(self, "initial_margin_buy", None),
                "initial_margin_sell": getattr(self, "initial_margin_sell", None),
                "initial_margin_source": getattr(self, "_initial_margin_source", "unavailable"),
                "broker_margin_stale": bool(getattr(self, "_broker_margin_stale", False)),
                "effective_initial_margin": round(eff_margin, 2) if eff_margin > 0 else None,
                "contract_notional_rub": round(notional_rub, 2) if notional_rub > 0 else None,
                "expiration_date": getattr(self, "expiration_date", None),
                "days_to_expiration": days_exp,
                "calendar_days_to_expiration": cal_days_exp,
                "basic_asset": getattr(self, "basic_asset", None),
                "max_contracts": self.max_contracts,
                "close_before_expiration_days": self.close_before_expiration_days,
                "auto_close_on_expiration": self.auto_close_on_expiration,
                "avoid_clearing_minutes": self.avoid_clearing_minutes,
                "allow_min_one_contract": self.allow_min_one_contract,
                "in_clearing_or_buffer": bool(in_clr),
                "clearing_guard_reason": clr_reason or None,
                "exchange_clock_offset_sec": round(float(get_exchange_clock_offset_sec() or 0.0), 3),
                "spec_refresh_slot": getattr(self, "_last_spec_refresh_slot", None),
                "expiration_entry_blocked": bool(self.is_expiration_entry_blocked()),
                "unrealized_pnl_rub": round(unr_rub, 2),
                "unrealized_pnl_pct": round(unr_pct, 2),
            }
        }
