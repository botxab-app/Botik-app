# -*- coding: utf-8 -*-
"""
Paper Simulation Adapter
Адаптер режима симуляции (Paper Trading): использует реальные котировки и свечи MOEX ISS,
эмулируя виртуальный кошелек, исполнение ордеров и учет позиций без риска реальных средств.
"""

import json
import os
import threading
import time as time_module
import uuid
from datetime import datetime, timezone, timedelta
from typing import Dict, List, Optional, Tuple, Any
try:
    import requests
except ImportError:
    try:
        from ..http_client import requests
    except ImportError:
        from trading_bot.http_client import requests

from .base import (
    BaseExchangeAdapter,
    MSK_TZ,
    OrderSide,
    OrderType,
    OrderStatus,
    OrderResult,
    AccountBalance,
    Position,
    TickerInfo,
    TradingSessionAvailability,
    is_futures_class_code,
    classify_market_msk_window,
    adjust_price_to_step_decimal,
    adjust_quantity_to_lot,
)


class PaperAdapter(BaseExchangeAdapter):
    PRICE_CACHE_TTL = 2.0

    def __init__(self, initial_balance: float = 100000.0, workdir: str = "."):
        self._broker_id = "paper"
        self._broker_name = "Симулятор торгов (MOEX ISS Demo)"
        self.workdir = workdir
        self.state_file = os.path.join(self.workdir, "paper_portfolio.json")
        self.session = requests.Session()
        self._lock = threading.RLock()

        self.cash = float(initial_balance)
        self.positions: Dict[str, Dict[str, Any]] = {}  # ticker -> {'qty': float, 'avg_price': float, ...}
        self.orders: Dict[str, OrderResult] = {}
        self._ticker_info_cache: Dict[str, TickerInfo] = {}
        self._ticker_class_cache: Dict[str, str] = {}
        self._price_cache: Dict[str, Tuple[float, float]] = {}

        self._load_state()

    def _resolve_class_code(self, ticker: str, class_code: Optional[str] = None) -> str:
        clean = (ticker or "").strip().upper()
        if class_code and str(class_code).strip():
            cc = str(class_code).strip().upper()
            if clean:
                self._ticker_class_cache[clean] = cc
            return cc
        if clean:
            cached_info = self._ticker_info_cache.get(clean)
            if cached_info and getattr(cached_info, "class_code", None):
                return str(cached_info.class_code).strip().upper() or "TQBR"
            cached_cc = self._ticker_class_cache.get(clean)
            if cached_cc:
                return cached_cc
        return "TQBR"

    @staticmethod
    def _load_moex_futures_spec(ticker: str, force_refresh: bool = False) -> Optional[Dict[str, Any]]:
        try:
            from ..utils import get_futures_spec_moex
        except ImportError:
            try:
                from utils import get_futures_spec_moex
            except ImportError:
                try:
                    from trading_bot.utils import get_futures_spec_moex
                except ImportError:
                    return None
        try:
            return get_futures_spec_moex(ticker, force_refresh=force_refresh)
        except Exception:
            return None

    @property
    def broker_id(self) -> str:
        return self._broker_id

    @property
    def broker_name(self) -> str:
        return self._broker_name

    def authenticate(self) -> bool:
        return True

    def invalidate_price_cache(self, ticker: Optional[str] = None) -> None:
        with self._lock:
            if ticker:
                self._price_cache.pop(ticker.strip().upper(), None)
            else:
                self._price_cache.clear()

    def _load_state(self):
        try:
            if os.path.exists(self.state_file):
                with open(self.state_file, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                with self._lock:
                    self.cash = float(data.get('cash', self.cash))
                    raw_positions = data.get('positions', {})
                    self.positions = raw_positions if isinstance(raw_positions, dict) else {}
                    for tkr, pdata in self.positions.items():
                        if isinstance(pdata, dict) and pdata.get("class_code"):
                            self._ticker_class_cache[str(tkr).strip().upper()] = str(pdata["class_code"]).strip().upper()
        except Exception:
            pass

    def _save_state(self):
        try:
            os.makedirs(self.workdir, exist_ok=True)
            with self._lock:
                payload = {
                    'cash': round(self.cash, 2),
                    'positions': {k: dict(v) for k, v in self.positions.items()},
                    'updated_at': datetime.now(timezone.utc).isoformat()
                }
            tmp_file = f"{self.state_file}.tmp"
            with open(tmp_file, 'w', encoding='utf-8') as f:
                json.dump(payload, f, indent=2, ensure_ascii=False)
            os.replace(tmp_file, self.state_file)
        except Exception:
            pass

    def get_balance(self, force_refresh: bool = False) -> Optional[AccountBalance]:
        with self._lock:
            cash_val = float(self.cash)
        return AccountBalance(
            currency="RUB",
            available=cash_val,
            blocked=0.0,
            total=cash_val,
            settle_terms={"T0": cash_val, "T1": cash_val, "T365": cash_val},
            broker=self._broker_id
        )

    def get_position(self, ticker: str, force_refresh: bool = False) -> Tuple[float, float]:
        clean = ticker.strip().upper()
        with self._lock:
            pos = self.positions.get(clean)
            if pos:
                return float(pos.get('qty', 0.0)), float(pos.get('avg_price', 0.0))
        return 0.0, 0.0

    def get_positions(self, force_refresh: bool = False) -> List[Position]:
        with self._lock:
            snapshot = [(t, dict(d)) for t, d in self.positions.items()]
        result = []
        for ticker, data in snapshot:
            qty = float(data.get('qty', 0.0))
            if abs(qty) > 0.0001:
                pos_cc = str(data.get("class_code") or self._resolve_class_code(ticker)).strip().upper()
                cur_price = self.get_ticker_price(ticker, class_code=pos_cc) or float(data.get('avg_price', 0.0))
                avg_p = float(data.get('avg_price', 0.0))
                if is_futures_class_code(pos_cc):
                    info = self.get_ticker_info(ticker, class_code=pos_cc)
                    step = float(getattr(info, "price_step", 1.0) or 1.0) if info else 1.0
                    step_pr = float(getattr(info, "step_price", None) or step) if info else step
                    pnl = ((cur_price - avg_p) / step) * step_pr * qty if step > 0 else (cur_price - avg_p) * qty
                else:
                    pnl = (cur_price - avg_p) * qty
                result.append(Position(
                    ticker=ticker,
                    quantity=qty,
                    average_price=avg_p,
                    current_price=cur_price,
                    unrealized_pnl=pnl,
                    currency="RUB",
                    broker=self._broker_id
                ))
        return result

    def _build_futures_ticker_info(self, clean: str, spec: Optional[Dict[str, Any]]) -> TickerInfo:
        if spec:
            step = float(spec.get("price_step") or 1.0)
            scale = int(spec.get("price_scale") if spec.get("price_scale") is not None else 0)
            return TickerInfo(
                ticker=clean,
                lot_size=int(spec.get("lot_size") or 1),
                price_step=step,
                price_scale=scale,
                can_short=True,
                class_code="SPBFUT",
                name=str(spec.get("shortname") or clean),
                step_price=spec.get("step_price"),
                initial_margin_buy=spec.get("initial_margin_buy"),
                initial_margin_sell=spec.get("initial_margin_sell"),
                expiration_date=spec.get("expiration_date"),
                basic_asset=spec.get("basic_asset"),
            )
        return TickerInfo(
            ticker=clean,
            lot_size=1,
            price_step=1.0,
            price_scale=0,
            can_short=True,
            class_code="SPBFUT",
            step_price=1.0,
        )

    def get_ticker_info(
        self,
        ticker: str,
        class_code: Optional[str] = None,
        force_refresh: bool = False,
    ) -> Optional[TickerInfo]:
        clean = ticker.strip().upper()
        hint_cc = self._resolve_class_code(clean, class_code)
        want_futures = is_futures_class_code(hint_cc)

        if not force_refresh:
            with self._lock:
                cached = self._ticker_info_cache.get(clean)
                if cached is not None and not (want_futures and not cached.is_futures):
                    return cached

        if want_futures:
            spec = self._load_moex_futures_spec(clean, force_refresh=force_refresh)
            info = self._build_futures_ticker_info(clean, spec)
            with self._lock:
                self._ticker_class_cache[clean] = "SPBFUT"
                self._ticker_info_cache[clean] = info
            return info

        try:
            url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}.json"
            resp = self.session.get(url, params={'iss.meta': 'off', 'iss.only': 'securities'}, timeout=5)
            if resp.status_code == 200:
                data = resp.json()
                sec = data.get('securities', {}).get('data', [])
                cols = data.get('securities', {}).get('columns', [])
                if sec and cols:
                    row = dict(zip(cols, sec[0]))
                    info = TickerInfo(
                        ticker=clean,
                        lot_size=int(row.get('LOTSIZE') or 1),
                        price_step=float(row.get('MINSTEP') or 0.01),
                        price_scale=int(row.get('DECIMALS') or 2),
                        can_short=True,
                        class_code="TQBR",
                        name=str(row.get('SECNAME') or clean)
                    )
                    with self._lock:
                        self._ticker_class_cache[clean] = "TQBR"
                        self._ticker_info_cache[clean] = info
                    return info
        except Exception:
            pass

        if class_code is None:
            spec = self._load_moex_futures_spec(clean, force_refresh=force_refresh)
            if spec:
                info = self._build_futures_ticker_info(clean, spec)
                with self._lock:
                    self._ticker_class_cache[clean] = "SPBFUT"
                    self._ticker_info_cache[clean] = info
                return info

        default_info = TickerInfo(ticker=clean, lot_size=1, price_step=0.01, price_scale=2, class_code="TQBR")
        with self._lock:
            self._ticker_info_cache[clean] = default_info
        return default_info

    def get_ticker_price(self, ticker: str, class_code: Optional[str] = None) -> Optional[float]:
        clean = ticker.strip().upper()
        eff_cc = self._resolve_class_code(clean, class_code)
        is_fut = is_futures_class_code(eff_cc)
        now_ts = time_module.time()
        with self._lock:
            cached = self._price_cache.get(clean)
            if cached and cached[0] > 0 and (now_ts - cached[1]) < self.PRICE_CACHE_TTL:
                return cached[0]

        try:
            if is_fut:
                url = f"https://iss.moex.com/iss/engines/futures/markets/forts/boards/rfud/securities/{clean}.json"
                md_fields = ('LAST', 'LCURRENTPRICE', 'CURRENTPRICE', 'SETTLEPRICE', 'OPEN')
                sec_fields = ('PREVSETTLEPRICE', 'SETTLEPRICE', 'PREVPRICE')
            else:
                url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}.json"
                md_fields = ('LAST', 'LCURRENTPRICE', 'LCLOSEPRICE', 'WAPRICE', 'MARKETPRICE2', 'MARKETPRICETODAY', 'MARKETPRICE', 'OPEN')
                sec_fields = ('PREVPRICE', 'PREVWAPRICE', 'PREVLEGALCLOSEPRICE')

            resp = self.session.get(url, params={'iss.meta': 'off'}, timeout=5)
            if resp.status_code == 200:
                data = resp.json()
                price: Optional[float] = None

                md = data.get('marketdata', {}).get('data', [])
                md_cols = data.get('marketdata', {}).get('columns', [])
                if md and md_cols:
                    row = dict(zip(md_cols, md[0]))
                    for field in md_fields:
                        raw_val = row.get(field)
                        if raw_val is not None:
                            try:
                                fval = float(raw_val)
                                if fval > 0:
                                    price = fval
                                    break
                            except (TypeError, ValueError):
                                pass

                if price is None:
                    sec = data.get('securities', {}).get('data', [])
                    sec_cols = data.get('securities', {}).get('columns', [])
                    if sec and sec_cols:
                        row = dict(zip(sec_cols, sec[0]))
                        for field in sec_fields:
                            raw_val = row.get(field)
                            if raw_val is not None:
                                try:
                                    fval = float(raw_val)
                                    if fval > 0:
                                        price = fval
                                        break
                                except (TypeError, ValueError):
                                    pass

                if price is not None and price > 0:
                    with self._lock:
                        self._price_cache[clean] = (price, time_module.time())
                    return price
        except Exception:
            pass

        with self._lock:
            cached = self._price_cache.get(clean)
            if cached and cached[0] > 0:
                return cached[0]
        return None

    @staticmethod
    def _resolve_iss_interval(interval_minutes: int) -> Tuple[int, int]:
        """Возвращает (базовый_интервал_MOEX_ISS, целевой_интервал_агрегации_в_минутах)."""
        mins = max(1, int(interval_minutes or 5))
        if mins <= 1:
            return 1, 1
        if mins < 10:
            return 1, mins
        if mins == 10:
            return 10, 10
        if mins < 60:
            return (10, mins) if mins % 10 == 0 else (1, mins)
        if mins < 1440:
            return (60, mins) if mins % 60 == 0 else (10, mins)
        if mins >= 10080:
            return 7, 10080
        return 24, 1440

    @staticmethod
    def _parse_moex_begin_utc(raw_begin: Any) -> Optional[datetime]:
        """Парсит MOEX ISS begin (московское время UTC+3) и переводит в UTC."""
        if not raw_begin:
            return None
        s = str(raw_begin).strip()
        if not s:
            return None
        try:
            iso = s.replace(" ", "T")
            dt = datetime.fromisoformat(iso.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=MSK_TZ)
            return dt.astimezone(timezone.utc)
        except Exception:
            pass
        for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
            try:
                dt = datetime.strptime(s[:19], fmt).replace(tzinfo=MSK_TZ)
                return dt.astimezone(timezone.utc)
            except Exception:
                continue
        return None

    @staticmethod
    def _bucket_dt_utc(dt_utc: datetime, agg_minutes: int) -> datetime:
        """Округляет UTC-метку к началу свечного интервала (совпадает с MABot._get_current_bucket_time)."""
        if agg_minutes >= 10080:
            msk_dt = dt_utc.astimezone(MSK_TZ)
            monday_msk = (msk_dt - timedelta(days=msk_dt.weekday())).replace(
                hour=0, minute=0, second=0, microsecond=0
            )
            return monday_msk.astimezone(timezone.utc)
        if agg_minutes >= 1440:
            return dt_utc
        if agg_minutes >= 60:
            bucket_hours = max(1, agg_minutes // 60)
            h = (dt_utc.hour // bucket_hours) * bucket_hours
            return dt_utc.replace(hour=h, minute=0, second=0, microsecond=0)
        m = (dt_utc.minute // agg_minutes) * agg_minutes
        return dt_utc.replace(minute=m, second=0, microsecond=0)

    def _fetch_iss_candles_window(
        self,
        clean: str,
        base_interval: int,
        agg_minutes: int,
        calendar_days: int,
        max_pages: int = 60,
        class_code: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        if is_futures_class_code(class_code):
            url = f"https://iss.moex.com/iss/engines/futures/markets/forts/boards/rfud/securities/{clean}/candles.json"
        else:
            url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}/candles.json"
        from_str = (datetime.now(MSK_TZ) - timedelta(days=calendar_days)).strftime("%Y-%m-%d")

        raw_rows: List[Tuple[datetime, float, float, float, float, int]] = []
        start = 0
        for _ in range(max_pages):
            resp = self.session.get(
                url,
                params={
                    'interval': base_interval,
                    'from': from_str,
                    'start': start,
                    'iss.meta': 'off',
                    'iss.only': 'candles',
                },
                timeout=10,
            )
            if resp.status_code != 200:
                break
            data = resp.json()
            cd = data.get('candles', {}).get('data', [])
            cols = data.get('candles', {}).get('columns', [])
            if not cd or not cols:
                break
            col_idx = {name: i for i, name in enumerate(cols)}
            i_begin = col_idx.get('begin')
            i_open = col_idx.get('open')
            i_high = col_idx.get('high')
            i_low = col_idx.get('low')
            i_close = col_idx.get('close')
            i_vol = col_idx.get('volume')
            if None in (i_begin, i_open, i_high, i_low, i_close):
                break

            for row in cd:
                dt_utc = self._parse_moex_begin_utc(row[i_begin])
                if dt_utc is None:
                    continue
                try:
                    c_val = float(row[i_close] or 0.0)
                    if c_val <= 0:
                        continue
                    o_val = float(row[i_open] or c_val)
                    h_val = float(row[i_high] or max(o_val, c_val))
                    l_val = float(row[i_low] or min(o_val, c_val))
                    v_val = int(float(row[i_vol] or 0)) if i_vol is not None else 0
                except (TypeError, ValueError):
                    continue
                raw_rows.append((dt_utc, o_val, h_val, l_val, c_val, v_val))

            if len(cd) < 500:
                break
            start += len(cd)

        if not raw_rows:
            return []

        raw_rows.sort(key=lambda r: r[0])

        # Агрегация базовых баров MOEX ISS в целевой таймфрейм в UTC
        aggregated: Dict[datetime, Dict[str, Any]] = {}
        for dt_utc, o_val, h_val, l_val, c_val, v_val in raw_rows:
            bucket_dt = self._bucket_dt_utc(dt_utc, agg_minutes)
            existing = aggregated.get(bucket_dt)
            if existing is None:
                aggregated[bucket_dt] = {
                    'time': bucket_dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    'open': o_val,
                    'high': h_val,
                    'low': l_val,
                    'close': c_val,
                    'volume': v_val,
                }
            else:
                if h_val > existing['high']:
                    existing['high'] = h_val
                if l_val < existing['low']:
                    existing['low'] = l_val
                existing['close'] = c_val
                existing['volume'] += v_val

        bars = [aggregated[k] for k in sorted(aggregated.keys())]
        return bars

    def get_candles(
        self,
        ticker: str,
        interval_minutes: int = 5,
        count: int = 100,
        class_code: Optional[str] = None,
    ) -> Optional[List[Dict[str, Any]]]:
        clean = ticker.strip().upper()
        eff_cc = self._resolve_class_code(clean, class_code)
        req_count = max(1, int(count or 100))
        base_interval, agg_minutes = self._resolve_iss_interval(interval_minutes)
        if agg_minutes >= 10080:
            req_count = min(req_count, 400)

        needed_mins = req_count * agg_minutes
        if agg_minutes >= 10080:
            calendar_days = max(180, min(2950, int(req_count * 7) + 45))
        elif agg_minutes >= 1440:
            calendar_days = max(30, int(req_count * 1.75) + 25)
        elif base_interval >= 60:
            calendar_days = max(14, int((needed_mins / 480.0 + 1.0) * 1.7) + 10)
        elif base_interval >= 10:
            calendar_days = max(10, int((needed_mins / 480.0 + 1.0) * 1.7) + 7)
        else:
            calendar_days = max(4, int((needed_mins / 480.0 + 1.0) * 1.7) + 4)

        try:
            bars = self._fetch_iss_candles_window(clean, base_interval, agg_minutes, calendar_days, class_code=eff_cc)
            # Запасная догрузка на случай длинных праздничных выходных на MOEX или нехватки до req_count
            if agg_minutes < 10080 and len(bars) < req_count:
                extra_days = max(14, int(calendar_days * 0.45))
                bars_retry = self._fetch_iss_candles_window(
                    clean, base_interval, agg_minutes, calendar_days + extra_days, class_code=eff_cc
                )
                if len(bars_retry) > len(bars):
                    bars = bars_retry
            if bars:
                return bars[-req_count:] if len(bars) > req_count else bars
        except Exception:
            pass
        return None

    def place_market_order(
        self,
        ticker: str,
        side: OrderSide,
        quantity: int,
        client_order_id: Optional[str] = None
    ) -> OrderResult:
        price = self.get_ticker_price(ticker)
        if not price or price <= 0:
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=client_order_id or str(uuid.uuid4()),
                status=OrderStatus.REJECTED,
                error_message=f"Рыночная цена для {ticker} недоступна",
                broker=self._broker_id
            )
        return self._simulate_fill(ticker, side, OrderType.MARKET, quantity, price, client_order_id)

    def place_limit_order(
        self,
        ticker: str,
        side: OrderSide,
        quantity: int,
        price: float,
        client_order_id: Optional[str] = None
    ) -> OrderResult:
        return self._simulate_fill(ticker, side, OrderType.LIMIT, quantity, price, client_order_id)

    def _simulate_fill(
        self,
        ticker: str,
        side: OrderSide,
        order_type: OrderType,
        quantity: int,
        price: float,
        client_order_id: Optional[str] = None
    ) -> OrderResult:
        clean = ticker.strip().upper()
        info = self.get_ticker_info(clean)
        lot_sz = int(getattr(info, "lot_size", 1) or 1) if info else 1
        step = float(getattr(info, "price_step", 0.01) or 0.01) if info else 0.01
        scale = int(getattr(info, "price_scale", 2) or 2) if info else 2
        adj_qty = adjust_quantity_to_lot(quantity, lot_sz)
        adj_price = adjust_price_to_step_decimal(price, step, scale) if price and price > 0 else price

        cid = (client_order_id or "").strip() or str(uuid.uuid4())
        oid = f"sim_{int(time_module.time() * 1000)}_{uuid.uuid4().hex[:6]}"
        raw_meta = {
            "ticker": clean,
            "side": side.value,
            "order_type": order_type.value,
            "price": adj_price,
            "quantity": adj_qty,
        }

        is_futures = bool(info and getattr(info, "is_futures", False))
        if is_futures:
            step_pr = float(getattr(info, "step_price", None) or step or 1.0)
            unit_go = info.effective_initial_margin("buy" if side.is_buy() else "sell")
            if unit_go is None or unit_go <= 0:
                notional_1 = ((adj_price / step) * step_pr) if (step > 0) else adj_price
                unit_go = max(1.0, notional_1 * 0.15)
            notional = (((adj_price / step) * step_pr) if step > 0 else adj_price) * adj_qty
            commission = notional * 0.0004
            delta = float(adj_qty) if side.is_buy() else -float(adj_qty)

            with self._lock:
                pos = self.positions.get(clean, {'qty': 0.0, 'avg_price': 0.0, 'margin_blocked': 0.0, 'class_code': 'SPBFUT'})
                prev_qty = float(pos.get('qty', 0.0))
                prev_avg = float(pos.get('avg_price', 0.0))
                prev_margin = float(pos.get('margin_blocked', abs(prev_qty) * unit_go))

                same_direction = (prev_qty == 0) or (prev_qty > 0 and delta > 0) or (prev_qty < 0 and delta < 0)
                if same_direction:
                    req_margin = adj_qty * unit_go
                    if self.cash < req_margin + commission:
                        res = OrderResult(
                            success=False,
                            order_id=oid,
                            client_order_id=cid,
                            status=OrderStatus.REJECTED,
                            error_message=f"Недостаточно виртуального ГО: требуется {req_margin+commission:.2f} ₽, доступно {self.cash:.2f} ₽",
                            raw_data=raw_meta,
                            broker=self._broker_id
                        )
                        self.orders[cid] = res
                        self.orders[oid] = res
                        return res
                    self.cash -= (req_margin + commission)
                    new_qty = prev_qty + delta
                    new_avg = ((abs(prev_qty) * prev_avg) + (adj_qty * adj_price)) / abs(new_qty) if abs(new_qty) > 0 else 0.0
                    new_margin = prev_margin + req_margin
                else:
                    closed_qty = min(abs(prev_qty), float(adj_qty))
                    rem_open_qty = float(adj_qty) - closed_qty
                    released_margin = prev_margin * (closed_qty / abs(prev_qty)) if abs(prev_qty) > 0 else 0.0
                    price_diff = (adj_price - prev_avg) if prev_qty > 0 else (prev_avg - adj_price)
                    realized_pnl = ((price_diff / step) * step_pr if step > 0 else price_diff) * closed_qty
                    new_open_margin = rem_open_qty * unit_go

                    if self.cash + released_margin + realized_pnl < new_open_margin + commission:
                        res = OrderResult(
                            success=False,
                            order_id=oid,
                            client_order_id=cid,
                            status=OrderStatus.REJECTED,
                            error_message=f"Недостаточно виртуального ГО для разворота позиции: требуется {new_open_margin+commission:.2f} ₽",
                            raw_data=raw_meta,
                            broker=self._broker_id
                        )
                        self.orders[cid] = res
                        self.orders[oid] = res
                        return res

                    self.cash += released_margin + realized_pnl - new_open_margin - commission
                    new_qty = prev_qty + delta
                    if rem_open_qty > 0:
                        new_avg = adj_price
                        new_margin = new_open_margin
                    else:
                        new_avg = prev_avg if abs(new_qty) > 1e-9 else 0.0
                        new_margin = max(0.0, prev_margin - released_margin)

                self.positions[clean] = {
                    'qty': new_qty,
                    'avg_price': new_avg,
                    'margin_blocked': new_margin,
                    'class_code': 'SPBFUT',
                }

                res = OrderResult(
                    success=True,
                    order_id=oid,
                    client_order_id=cid,
                    status=OrderStatus.FILLED,
                    executed_qty=float(adj_qty),
                    avg_price=adj_price,
                    commission=commission,
                    raw_data=raw_meta,
                    broker=self._broker_id
                )
                self.orders[cid] = res
                self.orders[oid] = res

            self._save_state()
            return res

        cost = adj_qty * adj_price
        commission = cost * 0.0004  # 0.04% commission simulation

        with self._lock:
            if side.is_buy():
                if self.cash < cost + commission:
                    res = OrderResult(
                        success=False,
                        order_id=oid,
                        client_order_id=cid,
                        status=OrderStatus.REJECTED,
                        error_message=f"Недостаточно виртуальных средств: требуется {cost+commission:.2f} ₽, доступно {self.cash:.2f} ₽",
                        raw_data=raw_meta,
                        broker=self._broker_id
                    )
                    self.orders[cid] = res
                    self.orders[oid] = res
                    return res

                self.cash -= (cost + commission)
                pos = self.positions.get(clean, {'qty': 0.0, 'avg_price': 0.0})
                current_qty = float(pos.get('qty', 0.0))
                current_avg = float(pos.get('avg_price', 0.0))
                if current_qty >= 0:
                    new_qty = current_qty + adj_qty
                    new_avg = ((current_qty * current_avg) + (adj_qty * adj_price)) / new_qty if new_qty > 0 else 0.0
                else:
                    new_qty = current_qty + adj_qty
                    new_avg = current_avg if new_qty < 0 else (adj_price if new_qty > 0 else 0.0)

                self.positions[clean] = {'qty': new_qty, 'avg_price': new_avg}
            else:
                self.cash += (cost - commission)
                pos = self.positions.get(clean, {'qty': 0.0, 'avg_price': 0.0})
                current_qty = float(pos.get('qty', 0.0))
                current_avg = float(pos.get('avg_price', 0.0))
                if current_qty <= 0:
                    new_qty = current_qty - adj_qty
                    new_avg = ((abs(current_qty) * current_avg) + (adj_qty * adj_price)) / abs(new_qty) if abs(new_qty) > 0 else 0.0
                else:
                    new_qty = current_qty - adj_qty
                    new_avg = current_avg if new_qty > 0 else (adj_price if new_qty < 0 else 0.0)

                self.positions[clean] = {'qty': new_qty, 'avg_price': new_avg}

            res = OrderResult(
                success=True,
                order_id=oid,
                client_order_id=cid,
                status=OrderStatus.FILLED,
                executed_qty=float(adj_qty),
                avg_price=adj_price,
                commission=commission,
                raw_data=raw_meta,
                broker=self._broker_id
            )
            self.orders[cid] = res
            self.orders[oid] = res

        self._save_state()
        return res

    def cancel_order(self, order_id: str) -> bool:
        key = (order_id or "").strip()
        if not key:
            return False
        with self._lock:
            ord_res = self.orders.get(key)
            if ord_res is not None:
                ord_res.status = OrderStatus.CANCELLED
                return True
        return False

    def get_order_status(self, order_id: str, client_order_id: Optional[str] = None) -> Optional[OrderResult]:
        cid = (client_order_id or "").strip()
        oid = (order_id or "").strip()
        with self._lock:
            if cid and cid in self.orders:
                return self.orders[cid]
            if oid and oid in self.orders:
                return self.orders[oid]
        return None

    def get_active_orders(self, ticker: Optional[str] = None) -> List[OrderResult]:
        clean = (ticker or "").strip().upper()
        res: List[OrderResult] = []
        seen: set = set()
        with self._lock:
            for ord_res in self.orders.values():
                obj_id = id(ord_res)
                if obj_id in seen:
                    continue
                seen.add(obj_id)
                if ord_res.is_active:
                    if clean and ord_res.raw_data and str(ord_res.raw_data.get("ticker") or "").upper() != clean:
                        continue
                    res.append(ord_res)
        return res

    def get_trading_availability(
        self,
        ticker: Optional[str] = None,
        order_type: str = "market",
        class_code: Optional[str] = None,
    ) -> TradingSessionAvailability:
        """В режиме симуляции (Paper) статус торгов определяется общими правилами MOEX (TQBR/FORTS + MOEX ISS)."""
        clean = (ticker or "SBER").strip().upper()
        eff_cc = self._resolve_class_code(clean, class_code)
        moex_board = "RFUD" if is_futures_class_code(eff_cc) else "TQBR"
        is_market = (order_type or "market").strip().lower() == "market"
        now_utc = datetime.now(timezone.utc)
        win_key, mkt_win, lim_win, win_label = classify_market_msk_window(now_utc, class_code=eff_cc)

        if not lim_win:
            return TradingSessionAvailability(
                available=False,
                reason=f"Paper: торги закрыты — {win_label}",
                market_available=False,
                limit_available=False,
                session_key=win_key,
            )

        try:
            from ..utils import get_moex_trading_status
        except ImportError:
            try:
                from utils import get_moex_trading_status
            except ImportError:
                get_moex_trading_status = None

        if get_moex_trading_status:
            moex_st, moex_sess = get_moex_trading_status(clean, moex_board)
            if moex_st == "N":
                return TradingSessionAvailability(
                    available=False,
                    reason="MOEX ISS: торги закрыты (статус N)",
                    market_available=False,
                    limit_available=False,
                    session_key=f"{win_key}:CLOSED",
                )
            if moex_st == "A":
                return TradingSessionAvailability(
                    available=(not is_market),
                    reason=(
                        "MOEX ISS: фаза дискретного аукциона (статус A) — рыночные заявки временно недоступны"
                        if is_market
                        else f"MOEX ISS: фаза дискретного аукциона (статус A, лимитные заявки разрешены, сессия {moex_sess or '1'})"
                    ),
                    market_available=False,
                    limit_available=True,
                    session_key=f"{win_key}:AUCTION_A",
                )
            if moex_st == "T":
                avail = mkt_win if is_market else lim_win
                return TradingSessionAvailability(
                    available=avail,
                    reason=(
                        f"MOEX ISS: {win_label} — разрешены только лимитные заявки"
                        if not mkt_win
                        else f"MOEX ISS: торги активны (статус {moex_st}, сессия {moex_sess or '1'})"
                    ),
                    market_available=mkt_win,
                    limit_available=lim_win,
                    session_key=win_key,
                )

        avail = mkt_win if is_market else lim_win
        return TradingSessionAvailability(
            available=avail,
            reason=(
                f"MOEX: {win_label} — разрешены только лимитные заявки"
                if not mkt_win
                else f"MOEX: {win_label}"
            ),
            market_available=mkt_win,
            limit_available=lim_win,
            session_key=win_key,
        )

    def is_trading_available(
        self,
        ticker: Optional[str] = None,
        order_type: str = "market",
        class_code: Optional[str] = None,
    ) -> Tuple[bool, str]:
        res = self.get_trading_availability(ticker, order_type=order_type, class_code=class_code)
        return res.available, res.reason
