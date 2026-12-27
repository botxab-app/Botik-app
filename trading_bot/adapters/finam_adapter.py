# -*- coding: utf-8 -*-
"""
Finam Trade API Adapter
Реализация гибридного адаптера для брокера Финам:
1. Основной высокопроизводительный протокол: gRPC (HTTP/2) на базе официального SDK finam-sdk (finam_trade_api).
   Документация и спецификация: https://github.com/FinamWeb/finam-trade-api
2. Резервный протокол: REST API v1 (https://api.finam.ru/v1) с двухэтапной JWT авторизацией.
3. Автоматическое определение счета, сверка эталонных часов биржи (AssetsService.Clock),
   подача, отмена и сверка статусов заявок через OrdersService, портфель и баланс через AccountsService.
"""

import base64
import json
import logging
import re
import threading
import time as time_module
import uuid
from datetime import datetime, timezone, timedelta
from typing import Dict, List, Optional, Tuple, Any

try:
    import requests
    from requests.adapters import HTTPAdapter
except ImportError:
    try:
        from ..http_client import requests, HTTPAdapter
    except ImportError:
        from trading_bot.http_client import requests, HTTPAdapter

# Официальный gRPC SDK Финам
try:
    import grpc
    from finam_trade_api import FinamClient, from_rpc_error
    from finam_trade_api.orders import (
        Order as GrpcOrder,
        CancelOrderRequest,
        OrdersRequest,
        GetOrderRequest,
        Side as GrpcSide,
        OrderType as GrpcOrderType,
        OrderStatus as GrpcOrderStatus,
        TimeInForce as GrpcTimeInForce,
    )
    from finam_trade_api.accounts import GetAccountRequest
    from finam_trade_api.market_data import (
        BarsRequest,
        QuoteRequest,
        OrderBookRequest,
        TimeFrame as GrpcTimeFrame,
    )
    from finam_trade_api.assets import (
        ClockRequest,
        ScheduleRequest,
        GetAssetRequest,
    )
    try:
        from finam_trade_api.assets import GetAssetParamsRequest
    except ImportError:
        GetAssetParamsRequest = None
    from finam_trade_api.auth_messages import TokenDetailsRequest
    from google.type.decimal_pb2 import Decimal as ProtoDecimal
    GRPC_AVAILABLE = True
except ImportError:
    GRPC_AVAILABLE = False
    FinamClient = None
    grpc = None
    ProtoDecimal = None
    GetAssetParamsRequest = None
    QuoteRequest = None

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
    parse_broker_datetime,
    classify_moex_msk_window,
    classify_market_msk_window,
    adjust_price_to_step_decimal,
    adjust_quantity_to_lot,
)

logger = logging.getLogger("FinamAdapter")


KNOWN_LOT_SIZES: Dict[str, int] = {
    "SNGS": 100,
    "SNGSP": 10,
    "SBER": 1,
    "SBERP": 1,
    "GAZP": 10,
    "VTBR": 1,
    "LKOH": 1,
    "ROSN": 1,
    "GMKN": 10,
    "YNDX": 1,
    "YDEX": 1,
    "MOEX": 10,
    "ALRS": 10,
    "NLMK": 10,
    "CHMF": 1,
    "TATN": 1,
    "TATNP": 1,
    "NVTK": 1,
    "MGNT": 1,
    "PLZL": 1,
    "GLRX": 1,
    "FLOT": 10,
    "MAGN": 10,
    "MTSS": 10,
    "AFLT": 10,
    "IRAO": 100,
    "FEES": 10000,
    "HYDR": 1000,
    "RUAL": 10,
    "SELG": 10,
    "PIKK": 1,
    "OZON": 1,
    "VKCO": 1,
    "POSI": 1,
    "T": 1,
    "TCSG": 1,
    "SVCB": 100,
    "SOFL": 1,
    "BSPB": 10,
    "CBOM": 100,
    "TRNFP": 1,
}


def _extract_jwt_expiry(token: str) -> float:
    """Извлекает unix timestamp окончания действия (exp) из полезной нагрузки JWT."""
    try:
        parts = token.split(".")
        if len(parts) >= 2:
            payload_b64 = parts[1]
            pad = len(payload_b64) % 4
            if pad:
                payload_b64 += "=" * (4 - pad)
            payload_bytes = base64.urlsafe_b64decode(payload_b64.encode("utf-8"))
            payload = json.loads(payload_bytes.decode("utf-8"))
            if "exp" in payload and isinstance(payload["exp"], (int, float)):
                return float(payload["exp"])
    except Exception:
        pass
    return time_module.time() + 900.0


def _to_decimal(val: Any, default: float = 0.0) -> float:
    """Безопасное извлечение вещественного числа из форматов Finam Trade API (JSON/dict/число)."""
    if val is None or val == "":
        return default
    if isinstance(val, (int, float)):
        return float(val)
    if isinstance(val, dict):
        if "value" in val:
            return _to_decimal(val.get("value"), default)
        if "units" in val:
            units = _to_decimal(val.get("units", 0), 0.0)
            nanos = _to_decimal(val.get("nanos", 0), 0.0) / 1e9
            return units + nanos
    try:
        return float(str(val).replace(",", ".").strip())
    except (ValueError, TypeError):
        return default


def _proto_decimal_to_float(dec: Any, default: float = 0.0) -> float:
    """Извлекает float из Protobuf Google Type Decimal / Money."""
    if dec is None:
        return default
    if hasattr(dec, "value") and dec.value:
        try:
            return float(dec.value)
        except (ValueError, TypeError):
            pass
    if hasattr(dec, "units"):
        units = float(dec.units or 0)
        nanos = float(dec.nanos or 0) / 1e9
        return units + nanos
    return _to_decimal(dec, default)


def _get_grpc_order_status_name(raw_status: Any) -> str:
    """Возвращает нормализованное строковое имя статуса из Protobuf enum int/объекта/строки."""
    if raw_status is None:
        return ""
    if isinstance(raw_status, int) and GRPC_AVAILABLE:
        try:
            return str(GrpcOrderStatus.DESCRIPTOR.values_by_number[raw_status].name).upper()
        except Exception:
            return str(raw_status).upper()
    if hasattr(raw_status, "name"):
        return str(raw_status.name).upper()
    return str(raw_status).strip().upper()


def _map_grpc_order_status(raw_status: Any) -> OrderStatus:
    """
    Маппинг всех 29 статусов заявок Finam Trade API (Protobuf gRPC / REST) в доменную модель OrderStatus.
    Полный список enum OrderStatus Финам:
    - UNSPECIFIED -> UNKNOWN
    - FILLED, EXECUTED, SL_EXECUTED, TP_EXECUTED -> FILLED
    - PARTIALLY_FILLED -> PARTIALLY_FILLED
    - PENDING_CANCEL, PENDING_NEW, SUSPENDED, FORWARDING, SL_FORWARDING, TP_FORWARDING,
      WAIT, LINK_WAIT, SL_GUARD_TIME, TP_GUARD_TIME, TP_CORRECTION, TP_CORR_GUARD_TIME -> PENDING
    - NEW, WATCHING -> NEW
    - CANCELED, REPLACED, DONE_FOR_DAY, EXPIRED -> CANCELLED
    - REJECTED, DENIED_BY_BROKER, REJECTED_BY_EXCHANGE, FAILED, DISABLED -> REJECTED
    """
    status_name = _get_grpc_order_status_name(raw_status)
    if not status_name or "UNSPECIFIED" in status_name:
        return OrderStatus.UNKNOWN

    # 1. Частичное исполнение (проверяем до FILLED)
    if "PARTIAL" in status_name:
        return OrderStatus.PARTIALLY_FILLED

    # 2. Полное исполнение (включая исполненные SL/TP и условные заявки)
    if (
        status_name in ("ORDER_STATUS_FILLED", "FILLED", "ORDER_STATUS_EXECUTED", "EXECUTED")
        or "SL_EXECUTED" in status_name
        or "TP_EXECUTED" in status_name
        or ("FILLED" in status_name and "PARTIAL" not in status_name)
        or "EXECUTED" in status_name
    ):
        return OrderStatus.FILLED

    # 3. Переходные и условные активные состояния (включая ORDER_STATUS_PENDING_CANCEL и ORDER_STATUS_PENDING_NEW)
    if (
        "PENDING_CANCEL" in status_name
        or "PENDING_NEW" in status_name
        or "PENDING" in status_name
        or "FORWARDING" in status_name
        or "SUSPENDED" in status_name
        or "GUARD_TIME" in status_name
        or "CORRECTION" in status_name
        or "LINK_WAIT" in status_name
        or status_name in ("ORDER_STATUS_WAIT", "WAIT")
    ):
        return OrderStatus.PENDING

    # 4. Активные заявки, выставленные в стакан или находящиеся в режиме наблюдения
    if "NEW" in status_name or "WATCHING" in status_name:
        return OrderStatus.NEW

    # 5. Терминальные статусы отмены / снятия / истечения
    if (
        "CANCEL" in status_name
        or "REPLACED" in status_name
        or "DONE_FOR_DAY" in status_name
        or "EXPIRED" in status_name
    ):
        return OrderStatus.CANCELLED

    # 6. Терминальные статусы отказа брокера или биржи
    if (
        "REJECT" in status_name
        or "DENIED" in status_name
        or "FAILED" in status_name
        or "DISABLED" in status_name
    ):
        return OrderStatus.REJECTED

    return OrderStatus.UNKNOWN


def _extract_order_state_error(state: Any) -> str:
    """Извлекает текстовую причину отказа/статуса из OrderState.status_description (Protobuf StringValue или str)."""
    if state is None:
        return ""
    desc = getattr(state, "status_description", None)
    if desc is None:
        return ""
    if hasattr(desc, "value"):
        return str(desc.value or "").strip()
    return str(desc or "").strip()


def _extract_clean_grpc_error(err: Any) -> str:
    """
    Извлекает человекочитаемое сообщение об ошибке из gRPC исключения (_InactiveRpcError) Финам,
    убирая технический дамп debug_error_string и управляющий символ \\x0c (form feed).
    При наличии двуязычного текста (EN + \\x0c + RU) сохраняет код ошибки (например [257]) и русскую часть.
    """
    raw = ""
    try:
        if hasattr(err, "details") and callable(err.details):
            raw = str(err.details() or "").strip()
    except Exception:
        raw = ""

    if not raw:
        err_str = str(err or "").strip()
        m_det = re.search(r'details\s*=\s*"(.*)"\s*(?:\n\s*debug_error_string|\n\s*>|$)', err_str, flags=re.DOTALL)
        if m_det:
            raw = m_det.group(1).strip()
        else:
            raw = err_str

    # Убираем дублирующиеся префиксы вида INVALID_ARGUMENT:
    raw = re.sub(r"^(?:INVALID_ARGUMENT|FAILED_PRECONDITION|PERMISSION_DENIED|INTERNAL|UNKNOWN)\s*:\s*", "", raw, flags=re.IGNORECASE).strip()
    raw = re.sub(r"^(?:INVALID_ARGUMENT|FAILED_PRECONDITION|PERMISSION_DENIED|INTERNAL|UNKNOWN)\s*:\s*", "", raw, flags=re.IGNORECASE).strip()

    # Сохраняем код ошибки в начале строки, например [257] или {-2007}
    code_match = re.match(r"^(\[\d+\]|\{-?\d+\})", raw)
    code_prefix = code_match.group(1) if code_match else ""

    if "\x0c" in raw:
        parts = [p.strip() for p in raw.split("\x0c") if p.strip()]
        if len(parts) >= 2:
            ru_part = parts[-1].strip()
            if code_prefix and not ru_part.startswith(code_prefix):
                raw = f"{code_prefix} {ru_part}"
            else:
                raw = ru_part
        elif parts:
            raw = parts[0]

    # Очищаем пустые двойные кавычки "" и лишние пробелы
    raw = raw.replace('""', '').strip()
    raw = re.sub(r"\s{2,}", " ", raw)
    return raw


_KNUR_666_CHECKSUM_RE = re.compile(r"(?:^|[\s.])([0-9a-f]{8})\s*$", re.IGNORECASE)


def _is_finam_knur_666_error(err_text: Optional[str]) -> bool:
    """
    Определяет отказ шлюза Финам/Transaq с кодом [666] (КНУР — требование подтверждения
    непокрытой позиции через <insist>, которое отсутствует в протоколе Finam Trade API gRPC/REST).
    """
    if not err_text:
        return False
    s = str(err_text)
    lower = s.lower()
    if "[666]" in lower or "код 666" in lower or "code 666" in lower:
        return True
    if "может возникнуть/увеличиться непокрытая позиция" in lower:
        return True
    if "непокрытая позиция" in lower and ("внимание" in lower or _KNUR_666_CHECKSUM_RE.search(s)):
        return True
    return False


def _extract_knur_666_checksum(err_text: Optional[str]) -> str:
    """Извлекает 8-символьную контрольную сумму <insist> из конца сообщения Transaq [666]."""
    if not err_text:
        return ""
    m = _KNUR_666_CHECKSUM_RE.search(str(err_text).strip())
    return m.group(1) if m else ""


def _format_finam_order_error(err_text: Optional[str]) -> str:
    """
    Добавляет понятную диагностику для отказа [666] (КНУР / <insist>),
    сохраняя исходный код [666] и контрольную сумму.
    """
    raw = str(err_text or "").strip()
    if not raw or not _is_finam_knur_666_error(raw):
        return raw
    if "КНУР" in raw and "КСУР" in raw:
        return raw
    checksum = _extract_knur_666_checksum(raw)
    cs_note = f" (контрольная сумма <insist>: {checksum})" if checksum else ""
    return (
        f"[666] Счёт в статусе КНУР (начальный уровень риска): шлюз Финам/Transaq требует "
        f"подтверждение непокрытой позиции{cs_note}, которое не поддерживается в Finam Trade API gRPC/REST. "
        f"Переведите счёт в категорию КСУР в Личном кабинете Финам (исходный ответ: {raw})"
    )


def _extract_finam_asset_obj(resp: Any) -> Any:
    """
    Возвращает объект спецификации инструмента из GetAssetResponse.
    В актуальном gRPC v1 (assets_service.proto) поля лежат в корне GetAssetResponse,
    но сохраняем совместимость с обёртками/моками, где данные лежат в resp.asset.
    """
    if resp is None:
        return None
    nested = getattr(resp, "asset", None)
    return nested if nested is not None else resp


def _parse_finam_asset_min_step(asset_obj: Any) -> Tuple[float, int]:
    """
    Извлекает (price_step, price_scale) из GetAssetResponse строго по assets_service.proto:
    - decimals: int32 (кол-во десятичных знаков в цене)
    - min_step: int64 -> шаг = min_step / (10 ** decimals) через Decimal без float-артефактов
    - price_step: PriceStep (используется, когда min_step == 0)
    Также поддерживает legacy/mock ProtoDecimal в min_step.
    """
    if asset_obj is None:
        return 0.0, -1

    from decimal import Decimal as _PyDecimal

    raw_dec = getattr(asset_obj, "decimals", None)
    if isinstance(asset_obj, dict):
        raw_dec = asset_obj.get("decimals", raw_dec)
    decimals = -1
    if raw_dec is not None and not isinstance(raw_dec, bool):
        try:
            decimals = max(0, int(raw_dec))
        except (ValueError, TypeError):
            decimals = -1

    raw_ms = asset_obj.get("min_step") if isinstance(asset_obj, dict) else getattr(asset_obj, "min_step", None)
    step_val = 0.0
    if raw_ms is not None:
        if hasattr(raw_ms, "value") or isinstance(raw_ms, dict):
            # ProtoDecimal / dict {"value": "..."}
            step_val = _proto_decimal_to_float(raw_ms, 0.0)
        elif isinstance(raw_ms, int) and not isinstance(raw_ms, bool):
            if raw_ms > 0:
                if decimals >= 0:
                    step_val = float(_PyDecimal(raw_ms) / (_PyDecimal(10) ** decimals))
                else:
                    step_val = float(raw_ms)
        elif isinstance(raw_ms, str):
            s_ms = raw_ms.strip()
            if s_ms:
                try:
                    if "." in s_ms or "," in s_ms:
                        step_val = float(s_ms.replace(",", "."))
                    else:
                        int_ms = int(s_ms)
                        if int_ms > 0:
                            step_val = float(_PyDecimal(int_ms) / (_PyDecimal(10) ** max(0, decimals))) if decimals >= 0 else float(int_ms)
                except (ValueError, TypeError):
                    step_val = 0.0
        else:
            try:
                f_ms = float(raw_ms)
                if f_ms > 0:
                    step_val = f_ms
            except (ValueError, TypeError):
                step_val = 0.0

    # Если min_step == 0, смотрим объект price_step (assets_service.proto: PriceStep)
    if step_val <= 0:
        ps_obj = asset_obj.get("price_step") if isinstance(asset_obj, dict) else getattr(asset_obj, "price_step", None)
        if ps_obj is not None:
            ps_step = ps_obj.get("step") if isinstance(ps_obj, dict) else getattr(ps_obj, "step", None)
            step_val = _proto_decimal_to_float(ps_step, 0.0)

    return step_val, decimals


def _parse_finam_asset_expiration(asset_obj: Any) -> Optional[str]:
    """Извлекает дату экспирации фьючерса (YYYY-MM-DD) из future_details.expiration_date или expiration_date."""
    if asset_obj is None:
        return None
    fut_det = asset_obj.get("future_details") if isinstance(asset_obj, dict) else getattr(asset_obj, "future_details", None)
    if fut_det is not None:
        exp_ts = fut_det.get("expiration_date") if isinstance(fut_det, dict) else getattr(fut_det, "expiration_date", None)
        if exp_ts is not None:
            if isinstance(exp_ts, str) and exp_ts.strip():
                return exp_ts.strip()[:10]
            secs = exp_ts.get("seconds") if isinstance(exp_ts, dict) else getattr(exp_ts, "seconds", None)
            if secs is not None and int(secs or 0) > 0:
                try:
                    return datetime.fromtimestamp(int(secs), tz=timezone.utc).strftime("%Y-%m-%d")
                except Exception:
                    pass
    exp_d = asset_obj.get("expiration_date") if isinstance(asset_obj, dict) else getattr(asset_obj, "expiration_date", None)
    if exp_d is not None:
        if isinstance(exp_d, str) and exp_d.strip():
            return exp_d.strip()[:10]
        y = exp_d.get("year") if isinstance(exp_d, dict) else getattr(exp_d, "year", 0)
        m = exp_d.get("month") if isinstance(exp_d, dict) else getattr(exp_d, "month", 0)
        d = exp_d.get("day") if isinstance(exp_d, dict) else getattr(exp_d, "day", 0)
        if y and m and d:
            return f"{int(y):04d}-{int(m):02d}-{int(d):02d}"
    return None


def _parse_finam_status_flag(obj: Any) -> str:
    """Нормализует enum Longable.Status / Shortable.Status в верхний регистр (AVAILABLE, NOT_AVAILABLE, ACCOUNT_NOT_APPROVED, ...)."""
    if obj is None:
        return ""
    val = obj.get("value") if isinstance(obj, dict) else getattr(obj, "value", obj)
    if val is None:
        return ""
    if isinstance(val, int):
        # В assets_service.proto: Longable/Shortable 0=NOT_AVAILABLE, 1=AVAILABLE;
        # Longable 2=ACCOUNT_NOT_APPROVED; Shortable 2=HTB, 3=ACCOUNT_NOT_APPROVED, 4=AVAILABLE_STRATEGY
        # Если доступно имя enum через DESCRIPTOR — берем его точно
        desc = getattr(type(obj), "DESCRIPTOR", None)
        if desc is not None:
            try:
                val_field = desc.fields_by_name.get("value")
                if val_field and val_field.enum_type:
                    return str(val_field.enum_type.values_by_number[val].name).upper()
            except Exception:
                pass
        return str(val)
    if hasattr(val, "name"):
        return str(val.name).upper()
    return str(val).strip().upper()


def _extract_finam_account_balance(acc_obj: Any) -> Tuple[float, float, float]:
    """
    Унифицированный разбор GetAccountResponse (gRPC protobuf или REST dict) по accounts_service.proto.
    Возвращает (available_rub, equity_rub, blocked_rub):
    - cash[RUB] — собственные свободные средства без маржи.
    - portfolio_forts — приоритет для FORTS-счетов (available_cash, money_reserved).
    - portfolio_mc — для единых счетов Мосбиржи (ЕДП): учитывает initial_margin/available_cash,
      не завышая доступные собственные средства за счёт плеча, когда cash > 0.
    """
    if acc_obj is None:
        return 0.0, 0.0, 0.0

    is_dict = isinstance(acc_obj, dict)
    get_f = (lambda obj, k, alt=None: obj.get(k, obj.get(alt)) if isinstance(obj, dict) else getattr(obj, k, None))
    to_f = (lambda v: _to_decimal(v, 0.0) if is_dict else _proto_decimal_to_float(v, 0.0))

    equity = to_f(get_f(acc_obj, "equity"))
    rub_val = 0.0
    blocked_margin = 0.0
    has_margin_blocked = False

    cash_list = get_f(acc_obj, "cash")
    if cash_list:
        for c in cash_list:
            cur = str(get_f(c, "currency_code", "currency") or "").upper()
            if cur == "RUB" or not cur:
                rub_val = to_f(c)
                break

    pforts = get_f(acc_obj, "portfolio_forts", "portfolioForts")
    if pforts is not None:
        forts_avail = to_f(get_f(pforts, "available_cash", "availableCash"))
        forts_res = to_f(get_f(pforts, "money_reserved", "moneyReserved"))
        if forts_res > 0:
            has_margin_blocked = True
            blocked_margin = max(blocked_margin, forts_res)
        if forts_avail > 0 or (rub_val == 0.0 and forts_res > 0):
            rub_val = forts_avail

    pmc = get_f(acc_obj, "portfolio_mc", "portfolioMc")
    if pmc is not None:
        mc_avail = to_f(get_f(pmc, "available_cash", "availableCash"))
        mc_im = to_f(get_f(pmc, "initial_margin", "initialMargin"))
        if mc_im > 0:
            has_margin_blocked = True
            blocked_margin = max(blocked_margin, mc_im)
        if rub_val == 0.0 and (mc_avail > 0 or mc_im > 0):
            rub_val = mc_avail
        elif rub_val > 0.0 and mc_im > 0 and 0.0 < mc_avail < rub_val:
            # На ЕДП с открытой FORTS/маржинальной позицией available_cash отражает свободное ГО
            rub_val = mc_avail

    if rub_val == 0.0 and equity > 0 and not has_margin_blocked:
        rub_val = equity
    if equity == 0.0 and rub_val > 0:
        equity = rub_val

    blocked = max(blocked_margin, max(0.0, equity - rub_val))
    return rub_val, equity, blocked


def _extract_finam_position_entry(pos: Any, resolve_cc_fn, record_hint_fn) -> Optional[Tuple[Position, Dict[str, Any]]]:
    """
    Разбирает Position из GetAccountResponse (gRPC protobuf или REST dict) с учётом специфики FORTS:
    - Поле symbol с @RTSX -> class_code='SPBFUT', term='T0'.
    - По accounts_service.proto для FORTS average_price и daily_pnl не заполняются (остаются 0.0;
      не подставляем туда current_price, чтобы не затереть реальную цену входа из сделок).
    - Считывает maintenance_margin (заполняется только для FORTS).
    """
    if pos is None:
        return None
    is_dict = isinstance(pos, dict)
    raw_sym = str((pos.get("symbol") or pos.get("securityCode") if is_dict else getattr(pos, "symbol", "")) or "").strip().upper()
    if raw_sym and record_hint_fn:
        record_hint_fn(raw_sym)
    ticker = raw_sym.split("@")[0]
    if not ticker:
        return None

    to_f = (lambda v: _to_decimal(v, 0.0) if is_dict else _proto_decimal_to_float(v, 0.0))
    qty = to_f(pos.get("quantity") if is_dict else getattr(pos, "quantity", 0))
    avg_p = to_f(pos.get("average_price") if is_dict else getattr(pos, "average_price", 0))
    cur_p = to_f(pos.get("current_price") if is_dict else getattr(pos, "current_price", 0)) or avg_p
    pnl = to_f(pos.get("unrealized_pnl") if is_dict else getattr(pos, "unrealized_pnl", 0))
    daily_pnl = to_f(pos.get("daily_pnl") if is_dict else getattr(pos, "daily_pnl", 0))
    maint_margin = to_f(pos.get("maintenance_margin") if is_dict else getattr(pos, "maintenance_margin", 0))

    is_forts_pos = ("@RTSX" in raw_sym) or (maint_margin > 0)
    pos_cc = "SPBFUT" if is_forts_pos else (resolve_cc_fn(ticker) if resolve_cc_fn else "TQBR")
    if is_futures_class_code(pos_cc):
        is_forts_pos = True
    term = "T0" if is_forts_pos else "T1"

    pos_obj = Position(
        ticker=ticker,
        quantity=qty,
        average_price=avg_p,
        current_price=cur_p,
        unrealized_pnl=pnl,
        daily_pnl=daily_pnl,
        currency="RUB",
        broker="finam",
        term=term,
        class_code=pos_cc,
    )
    pos_dict = {
        "ticker": ticker,
        "symbol": raw_sym,
        "quantity": qty,
        "average_price": avg_p,
        "current_price": cur_p,
        "unrealized_pnl": pnl,
        "daily_pnl": daily_pnl,
        "maintenance_margin": maint_margin,
        "class_code": pos_cc,
        "term": term,
    }
    return pos_obj, pos_dict




class FinamAdapter(BaseExchangeAdapter):
    """
    Адаптер для взаимодействия с брокером Финам:
    - Приоритет: официальный gRPC клиент finam-sdk (HTTP/2, двунаправленные каналы) с автоматическим Failback.
    - Резерв: REST API v1 (api.finam.ru/v1) с периодическим обновлением JWT.
    """
    BASE_URL = "https://api.finam.ru/v1"
    GRPC_FAILBACK_INTERVAL = 60.0
    AUTH_BACKOFF_STEPS = (5.0, 15.0, 30.0, 60.0)
    AUTH_ERROR_LOG_INTERVAL = 300.0

    def __init__(self, api_token: str, client_id: Optional[str] = None, workdir: str = "."):
        self._broker_id = "finam"
        self._broker_name = "Финам (Trade API gRPC)"
        self.api_token = (api_token or "").strip()
        self.client_id = (client_id or "").strip()
        self.available_account_ids: List[str] = []
        self.jwt_token: Optional[str] = None
        self.jwt_expiry: float = 0.0
        self._auth_verified: bool = False
        self.workdir = workdir
        self._last_error: Optional[str] = None
        self.clock_drift_seconds: Optional[float] = None
        self.last_clock_sync_time: float = 0.0

        # Флаг использования gRPC vs REST fallback + таймер возврата на ведущий gRPC
        self._use_grpc: bool = False
        self._grpc_client: Optional[Any] = None
        self._last_grpc_attempt_time: float = 0.0

        # Защита от шторма повторных запросов и флуда в логах при аварии API (например, HTTP 503)
        self._auth_fail_count: int = 0
        self._auth_backoff_until: float = 0.0
        self._last_auth_error_log_ts: float = 0.0
        self._suppressed_auth_errors: int = 0

        # Маппинг client_order_id <-> системный order_id и кэш реальных сделок (из SubscribeTrades / SubscribeOrderTrade)
        self._client_to_order_id: Dict[str, str] = {}
        self._order_to_client_id: Dict[str, str] = {}
        self._order_trades_cache: Dict[str, Dict[str, Any]] = {}

        # Кэш состояния счёта и позиций из gRPC стрима SubscribeAccount + защита от отключения Transaq (-2007)
        self._auth_lock = threading.RLock()
        self._account_cache_lock = threading.Lock()
        self._cached_account_balance: Optional[AccountBalance] = None
        self._cached_account_positions: Optional[List[Position]] = None
        self._cached_account_update_ts: float = 0.0
        self._transaq_disconnected_until: float = 0.0
        self._last_transaq_warn_ts: float = 0.0

        self.session = requests.Session()
        retries = HTTPAdapter(max_retries=2)
        self.session.mount("https://", retries)
        self._ticker_info_cache: Dict[str, TickerInfo] = {}
        self._ticker_class_cache: Dict[str, str] = {}
        self._ticker_symbol_cache: Dict[str, str] = {}
        self._price_cache_lock = threading.Lock()
        self._cached_stream_prices_by_ticker: Dict[str, Tuple[float, float]] = {}
        self._cached_stream_price: Optional[float] = None
        self._cached_stream_price_time: float = 0.0
        self.stream_subscriber: Optional[Any] = None

    def _record_symbol_hint(self, raw_symbol: Optional[str]) -> None:
        sym = str(raw_symbol or "").strip().upper()
        if "@" not in sym:
            return
        base, mic = sym.split("@", 1)
        if not base or not mic:
            return
        full_sym = f"{base}@{mic}"
        self._ticker_symbol_cache[base] = full_sym
        if mic == "RTSX":
            self._ticker_class_cache[base] = "SPBFUT"
        elif mic == "MISX":
            self._ticker_class_cache.setdefault(base, "TQBR")

    def _resolve_class_code(self, ticker: Optional[str], class_code: Optional[str] = None) -> str:
        raw = str(ticker or "").strip().upper()
        if "@" in raw:
            base, mic = raw.split("@", 1)
            if mic == "RTSX":
                return "SPBFUT"
            if mic == "MISX":
                return "TQBR"
        if class_code:
            cc_up = str(class_code).strip().upper()
            if is_futures_class_code(cc_up) or cc_up == "RTSX":
                return "SPBFUT"
            if cc_up:
                return cc_up
        clean = raw.split("@")[0].strip().upper()
        if clean:
            cached_cc = self._ticker_class_cache.get(clean)
            if cached_cc:
                return "SPBFUT" if is_futures_class_code(cached_cc) else cached_cc
            cached_info = self._ticker_info_cache.get(clean)
            if cached_info and getattr(cached_info, "class_code", None):
                cc_up = str(cached_info.class_code).strip().upper()
                return "SPBFUT" if is_futures_class_code(cc_up) else cc_up
        return "TQBR"

    def resolve_symbol(self, ticker: str, class_code: Optional[str] = None) -> str:
        """Возвращает полный символ Финам ('SBER@MISX' для акций, 'SiM6@RTSX' для фьючерсов FORTS)."""
        raw = (ticker or "").strip().upper()
        if not raw:
            return ""
        if "@" in raw:
            self._record_symbol_hint(raw)
            return raw
        if class_code:
            cc_up = str(class_code).strip().upper()
            if is_futures_class_code(cc_up) or cc_up == "RTSX":
                return f"{raw}@RTSX"
            if cc_up in ("TQBR", "MISX"):
                return f"{raw}@MISX"
        cached_sym = self._ticker_symbol_cache.get(raw)
        if cached_sym:
            return cached_sym
        eff_cc = self._resolve_class_code(raw)
        if is_futures_class_code(eff_cc):
            return f"{raw}@RTSX"
        return f"{raw}@MISX"

    def mark_transaq_disconnected(self, reason: str = "") -> None:
        """
        Фиксирует временный разрыв связи шлюза Финам с сервером Transaq (ошибка {-2007} No connection to Transaq server
        или DEADLINE_EXCEEDED на GetAccount). На время разрыва блокирует ложный фоллбэк на пустой REST-ответ,
        чтобы робот не обнулял и не забывал свои открытые позиции.
        """
        now = time_module.time()
        self._transaq_disconnected_until = max(self._transaq_disconnected_until, now + 45.0)
        if now - self._last_transaq_warn_ts >= 30.0:
            self._last_transaq_warn_ts = now
            logger.warning(
                f"🛡️ [Финам Защита Позиции] Обнаружена недоступность сервера Transaq ({reason}). "
                f"Состояние открытых позиций заморожено на 45с (блокировка ложного обнуления через REST)."
            )

    def update_account_from_stream(
        self,
        available_rub: float,
        equity_rub: float,
        positions_data: Optional[List[Dict[str, Any]]] = None,
    ) -> None:
        """
        Обновляет кэш баланса и открытых позиций из потоковой подписки gRPC SubscribeAccount.
        """
        now = time_module.time()
        with self._account_cache_lock:
            self._transaq_disconnected_until = 0.0
            if available_rub > 0 or equity_rub > 0:
                avail_val = float(available_rub)
                self._cached_account_balance = AccountBalance(
                    currency="RUB",
                    available=avail_val,
                    blocked=max(0.0, float(equity_rub) - avail_val),
                    total=float(equity_rub),
                    settle_terms={"T0": avail_val, "T1": avail_val, "T365": avail_val},
                    broker=self._broker_id,
                )
            if positions_data is not None:
                pos_list: List[Position] = []
                for p in positions_data:
                    raw_sym = str(p.get("symbol") or "").strip().upper()
                    if raw_sym:
                        self._record_symbol_hint(raw_sym)
                    ticker = str(p.get("ticker") or "").split("@")[0].strip().upper()
                    if not ticker:
                        continue
                    pos_cc = str(p.get("class_code") or "").strip().upper() or (
                        "SPBFUT" if ("@RTSX" in raw_sym or float(p.get("maintenance_margin") or 0.0) > 0)
                        else self._resolve_class_code(ticker)
                    )
                    pos_term = str(p.get("term") or "").strip().upper() or ("T0" if is_futures_class_code(pos_cc) else "T1")
                    pos_list.append(
                        Position(
                            ticker=ticker,
                            quantity=float(p.get("quantity") or 0.0),
                            average_price=float(p.get("average_price") or 0.0),
                            current_price=float(p.get("current_price") or 0.0),
                            unrealized_pnl=float(p.get("unrealized_pnl") or 0.0),
                            daily_pnl=float(p.get("daily_pnl") or 0.0),
                            currency="RUB",
                            broker=self._broker_id,
                            term=pos_term,
                            class_code=pos_cc,
                        )
                    )
                self._cached_account_positions = pos_list
            self._cached_account_update_ts = now

    @staticmethod
    def _normalize_client_order_id(raw_cid: Optional[str]) -> str:
        """Нормализует client_order_id к 20-символьному формату Finam Trade API (без дефисов)."""
        s = str(raw_cid or "").strip()
        if not s:
            return ""
        return s.replace("-", "")[:20]

    def record_order_mapping(self, order_id: Optional[str], client_order_id: Optional[str]) -> None:
        """Сохраняет двустороннюю связь между биржевым order_id и клиентским client_order_id (включая усечённый 20-символьный вариант)."""
        oid = str(order_id or "").strip()
        cid = str(client_order_id or "").strip()
        if oid and cid and oid != cid:
            self._client_to_order_id[cid] = oid
            norm_cid = self._normalize_client_order_id(cid)
            if norm_cid and norm_cid != cid:
                self._client_to_order_id[norm_cid] = oid
            self._order_to_client_id[oid] = cid

    def record_trade_execution(
        self,
        order_id: str,
        trade_id: str,
        price: float,
        qty: float,
        commission: float = 0.0,
    ) -> None:
        """
        Агрегирует фактические сделки из потока SubscribeTrades / SubscribeOrderTrade
        для точного расчета средневзвешенной цены исполнения (avg_price) и комиссии по order_id.
        """
        oid = str(order_id or "").strip()
        if not oid or price <= 0 or qty <= 0:
            return
        tid = str(trade_id or f"{oid}_{price}_{qty}").strip()
        entry = self._order_trades_cache.get(oid)
        if entry is None:
            entry = {
                "trade_ids": set(),
                "total_qty": 0.0,
                "total_cost": 0.0,
                "avg_price": 0.0,
                "commission": 0.0,
            }
            self._order_trades_cache[oid] = entry
        if tid in entry["trade_ids"]:
            return
        entry["trade_ids"].add(tid)
        entry["total_qty"] += float(qty)
        entry["total_cost"] += float(price) * float(qty)
        entry["commission"] += abs(float(commission or 0.0))
        if entry["total_qty"] > 0:
            entry["avg_price"] = entry["total_cost"] / entry["total_qty"]

    def get_cached_order_trade_stats(self, order_id: str) -> Tuple[float, float, float]:
        """Возвращает (executed_qty, avg_price, commission) из кэша потоковых сделок."""
        oid = str(order_id or "").strip()
        entry = self._order_trades_cache.get(oid)
        if not entry:
            return 0.0, 0.0, 0.0
        return (
            float(entry.get("total_qty", 0.0) or 0.0),
            float(entry.get("avg_price", 0.0) or 0.0),
            float(entry.get("commission", 0.0) or 0.0),
        )

    def _resolve_exchange_order_id(self, order_or_client_id: str, client_order_id: Optional[str] = None) -> str:
        """
        Преобразует переданный идентификатор в системный биржевой order_id Финам.
        Если передан client_order_id (в том числе полный 36-символьный UUID), ищет системный order_id в кэше или через GetOrders.
        """
        raw_id = str(order_or_client_id or "").strip()
        cid = str(client_order_id or "").strip()
        norm_raw = self._normalize_client_order_id(raw_id)
        norm_cid = self._normalize_client_order_id(cid)
        candidates = [c for c in (raw_id, cid, norm_raw, norm_cid) if c]

        for cand in candidates:
            if cand in self._client_to_order_id:
                return self._client_to_order_id[cand]
        if raw_id in self._order_to_client_id:
            return raw_id

        # Если raw_id выглядит как нечисловой client_order_id (hex/uuid), пробуем синхронизировать карту через GetOrders
        if raw_id and not raw_id.isdigit() and self._use_grpc and self._grpc_client and GRPC_AVAILABLE and self.client_id:
            try:
                orders_resp = self._grpc_client.orders.GetOrders(OrdersRequest(account_id=self.client_id))
                for st in getattr(orders_resp, "orders", []):
                    st_oid = str(getattr(st, "order_id", "") or "").strip()
                    st_cid = str(getattr(getattr(st, "order", None), "client_order_id", "") or "").strip()
                    if st_oid and st_cid:
                        self.record_order_mapping(st_oid, st_cid)
                for cand in candidates:
                    if cand in self._client_to_order_id:
                        return self._client_to_order_id[cand]
            except Exception:
                pass
        return raw_id

    def _match_or_select_account_id(self, available_ids: List[str]) -> None:
        """
        Сверяет и валидирует client_id со списком счетов из TokenDetails.
        - Всегда логирует полученный список доступных счетов.
        - Сохраняет доступные счета в self.available_account_ids.
        - Если указанный пользователем client_id не совпадает точь-в-точь (например, 1066979RMF7E),
          производит сопоставление (по подстроке или цифрам) или переключается на доступный счет.
        """
        clean_accs = [str(a).strip() for a in (available_ids or []) if str(a).strip()]
        self.available_account_ids = clean_accs

        if not clean_accs:
            logger.warning("⚠️ [Финам] В TokenDetails не найдено привязанных счетов для данного токена!")
            return

        logger.info(f"📋 [Финам] Доступные счета по токену ({len(clean_accs)} шт.): {clean_accs}")

        if not self.client_id:
            self.client_id = clean_accs[0]
            logger.info(f"📋 [Финам] Автоматически определен торговый счет клиента: {self.client_id}")
            return

        current_id = self.client_id.strip()

        # 1. Точное совпадение
        if current_id in clean_accs:
            logger.info(f"✅ [Финам] Торговый счет {current_id} подтвержден в токене")
            return

        # 2. Неточное совпадение (по подстроке / префиксу / суффиксу)
        matched = None
        for acc in clean_accs:
            if current_id.upper() in acc.upper() or acc.upper() in current_id.upper():
                matched = acc
                break

        # 3. Совпадение по цифрам (номер договора/счета без суффиксов КЛФ/букв)
        if not matched:
            import re
            cur_digits = "".join(re.findall(r"\d+", current_id))
            if cur_digits:
                for acc in clean_accs:
                    acc_digits = "".join(re.findall(r"\d+", acc))
                    if acc_digits and (cur_digits == acc_digits or cur_digits in acc_digits or acc_digits in cur_digits):
                        matched = acc
                        break

        if matched:
            logger.warning(
                f"⚠️ [Финам] Указанный счет «{current_id}» скорректирован на точный системный идентификатор из токена: «{matched}»"
            )
            self.client_id = matched
        else:
            fallback = clean_accs[0]
            logger.warning(
                f"⚠️ [Финам] Указанный счет «{current_id}» отсутствует в списке счетов токена {clean_accs}. "
                f"Автоматическое переключение на доступный счет: «{fallback}»"
            )
            self.client_id = fallback

    def _handle_account_not_found(self, failed_account_id: str) -> bool:
        """
        Обрабатывает ошибку StatusCode.NOT_FOUND или HTTP 404 по счету.
        Пытается переключить self.client_id на другой доступный счет из токена.
        Возвращает True, если счет был изменен.
        """
        if not self.available_account_ids:
            try:
                if self._use_grpc and self._grpc_client and GRPC_AVAILABLE:
                    tok = self._grpc_client.get_token() or self.jwt_token
                    if tok:
                        det = self._grpc_client.auth.TokenDetails(TokenDetailsRequest(token=tok))
                        raw_accs = getattr(det, "account_ids", []) or []
                        self.available_account_ids = [str(a).strip() for a in raw_accs if str(a).strip()]
                elif self.jwt_token:
                    self._fetch_account_details_if_needed()
            except Exception as e:
                logger.debug(f"[Финам] Ошибка запроса счетов при NOT_FOUND: {e}")

        candidates = [a for a in self.available_account_ids if a != failed_account_id]
        if candidates:
            new_acc = candidates[0]
            logger.warning(
                f"🔄 [Финам] Счет «{failed_account_id}» не найден на сервере. "
                f"Автоматическое переключение на валидный счет «{new_acc}» (из списка {self.available_account_ids})"
            )
            self.client_id = new_acc
            return True
        return False

    def get_grpc_client(self) -> Optional[Any]:
        """Возвращает инициализированный gRPC клиент FinamClient при его наличии (с авто-восстановлением)."""
        if self._use_grpc and self._grpc_client:
            return self._grpc_client
        if self.probe_or_restore_grpc():
            return self._grpc_client
        return None

    def probe_or_restore_grpc(self, force: bool = False) -> bool:
        """
        Проверяет работоспособность или восстанавливает ведущий gRPC-канал FinamClient (Failback).
        Если соединение активно — проверяет актуальность токена; если ранее был переход на REST/WS —
        пересоздает FinamClient и возвращает адаптер в ведущий режим gRPC.
        """
        if not GRPC_AVAILABLE or not self.api_token or self.api_token.startswith("ey"):
            return False

        with self._auth_lock:
            now = time_module.time()
            if self._use_grpc and self._grpc_client is not None and not force:
                try:
                    tok = self._grpc_client.get_token()
                    if tok:
                        self.jwt_token = tok
                        return True
                except Exception:
                    self._use_grpc = False

            if not force and (now - self._last_grpc_attempt_time < self.GRPC_FAILBACK_INTERVAL):
                return False

            self._last_grpc_attempt_time = now
            was_fallback = not self._use_grpc and self._auth_verified
            try:
                if self._grpc_client is not None:
                    try:
                        self._grpc_client.close()
                    except Exception:
                        pass
                    self._grpc_client = None

                client = FinamClient(secret=self.api_token)
                tok = client.get_token()
                if tok:
                    self._grpc_client = client
                    self._use_grpc = True
                    self.jwt_token = tok
                    self.jwt_expiry = _extract_jwt_expiry(tok)
                    self._auth_verified = True
                    if was_fallback:
                        logger.info("🔄 [Финам gRPC Failback] Ведущий gRPC-канал FinamClient успешно восстановлен!")
                    else:
                        logger.info("🟢 [Финам gRPC] Успешная аутентификация через официальный finam-sdk (gRPC)!")

                    try:
                        det = client.auth.TokenDetails(TokenDetailsRequest(token=tok))
                        raw_accs = getattr(det, "account_ids", []) or []
                        acc_list = [str(a).strip() for a in raw_accs if str(a).strip()]
                        self._match_or_select_account_id(acc_list)
                    except Exception as det_err:
                        logger.debug(f"[Финам gRPC] Запрос TokenDetails: {det_err}")

                    self.sync_server_clock()
                    return True
            except Exception as grpc_err:
                logger.debug(f"[Финам gRPC Probe] Канал gRPC пока недоступен: {grpc_err}")
                self._use_grpc = False
                self._grpc_client = None
            return False

    def get_jwt_token(self, force: bool = False) -> Optional[str]:
        """Возвращает актуальный JWT токен, при необходимости обновляя его."""
        if self.authenticate(force=force):
            if self._use_grpc and self._grpc_client:
                try:
                    tok = self._grpc_client.get_token()
                    if tok:
                        self.jwt_token = tok
                except Exception:
                    pass
            return self.jwt_token
        return None

    def update_cached_stream_price(self, price: float, ticker: Optional[str] = None) -> None:
        """Обновляет тиковую цену, полученную из gRPC / WebSocket стрима Финам (с изоляцией по тикеру)."""
        if not price or price <= 0:
            return
        now = time_module.time()
        val = float(price)
        clean = (ticker or "").split("@")[0].strip().upper()
        with self._price_cache_lock:
            self._cached_stream_price_time = now
            if clean:
                self._cached_stream_prices_by_ticker[clean] = (val, now)
                if len(self._cached_stream_prices_by_ticker) > 1:
                    self._cached_stream_price = None
                else:
                    self._cached_stream_price = val
            elif not self._cached_stream_prices_by_ticker:
                self._cached_stream_price = val

    def get_cached_stream_price(self, ticker: Optional[str] = None, max_age: float = 2.0) -> Optional[float]:
        """Возвращает свежую потоковую цену строго для указанного тикера."""
        now = time_module.time()
        clean = (ticker or "").split("@")[0].strip().upper()
        with self._price_cache_lock:
            if clean:
                rec = self._cached_stream_prices_by_ticker.get(clean)
                if rec and rec[0] > 0 and (now - rec[1]) <= max_age:
                    return rec[0]
                if self._cached_stream_prices_by_ticker:
                    return None
            if self._cached_stream_price and self._cached_stream_price > 0 and (now - self._cached_stream_price_time) <= max_age:
                return self._cached_stream_price
        return None

    def _reset_session(self) -> None:
        """Пересоздает HTTP сессию requests для сброса разорванных сокетов Envoy."""
        try:
            self.session.close()
        except Exception:
            pass
        self.session = requests.Session()
        retries = HTTPAdapter(max_retries=2)
        self.session.mount("https://", retries)

    @property
    def broker_id(self) -> str:
        return self._broker_id

    @property
    def broker_name(self) -> str:
        if self._use_grpc:
            return "Финам (Trade API gRPC)"
        if self._auth_verified:
            return "Финам (Trade API REST)"
        return "Финам (Trade API)"

    def _headers(self) -> Dict[str, str]:
        token = self.jwt_token or self.api_token
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "Botik-Trade/1.0"
        }
        if token:
            headers["Authorization"] = token if token.startswith("Bearer ") else f"Bearer {token}"
        return headers

    def _reset_auth_backoff(self) -> None:
        if self._auth_fail_count > 0:
            suppressed = self._suppressed_auth_errors
            extra = f" (после {self._auth_fail_count} неудач, подавлено {suppressed} повторных сообщений)" if suppressed > 0 else ""
            logger.info(f"🟢 [Финам Adapter] Связь с API авторизации восстановлена{extra}.")
        self._auth_fail_count = 0
        self._auth_backoff_until = 0.0
        self._last_auth_error_log_ts = 0.0
        self._suppressed_auth_errors = 0

    def _record_auth_failure(self, err_detail: str) -> None:
        now = time_module.time()
        self._auth_fail_count += 1
        step_idx = min(self._auth_fail_count - 1, len(self.AUTH_BACKOFF_STEPS) - 1)
        backoff_sec = self.AUTH_BACKOFF_STEPS[step_idx]
        self._auth_backoff_until = now + backoff_sec
        self._last_error = err_detail

        should_log = (
            self._auth_fail_count == 1
            or (now - self._last_auth_error_log_ts) >= self.AUTH_ERROR_LOG_INTERVAL
        )
        if should_log:
            suppressed = self._suppressed_auth_errors
            self._suppressed_auth_errors = 0
            self._last_auth_error_log_ts = now
            supp_txt = f" (подавлено {suppressed} повторных ошибок)" if suppressed > 0 else ""
            logger.error(
                f"❌ [Финам REST] {err_detail}{supp_txt}. Повтор через {int(backoff_sec)}с..."
            )
        else:
            self._suppressed_auth_errors += 1
            logger.debug(
                f"[Финам REST] Повторная ошибка авторизации (#{self._auth_fail_count}, пауза {int(backoff_sec)}с): {err_detail}"
            )

    def get_auth_backoff_remaining(self) -> float:
        rem = float(self._auth_backoff_until) - time_module.time()
        return max(0.0, rem)

    def authenticate(self, force: bool = False) -> bool:
        """
        Выполняет авторизацию в Finam Trade API:
        1. Ведущий канал: официальный gRPC клиент finam-sdk. Если ранее произошел временный переход на REST,
           каждые GRPC_FAILBACK_INTERVAL (60 сек) предпринимается автоматическая попытка вернуться на gRPC.
        2. Фоновый поток TokenManager в finam-sdk автоматически поддерживает и обновляет JWT.
        3. Если gRPC недоступен или токен передан в виде чистого JWT (ey...) — используется REST sessions.
        4. При серии ошибок (например, HTTP 503) применяется экспоненциальный backoff и троттлинг логов.
        """
        if not self.api_token:
            logger.error("❌ [Финам Adapter] API токен / Secret Key не указан!")
            return False

        with self._auth_lock:
            now = time_module.time()
            # Во время активной аварии (backoff) не долбим API на каждом тике из всех потоков
            if self._auth_fail_count > 0 and now < self._auth_backoff_until:
                return False

            # Шаг 1: Пробуем ведущий gRPC клиент finam-sdk (или восстанавливаем его по таймеру Failback)
            if GRPC_AVAILABLE and not self.api_token.startswith("ey"):
                if self._use_grpc and self._grpc_client is not None and not force:
                    try:
                        tok = self._grpc_client.get_token()
                        if tok:
                            self.jwt_token = tok
                            self._auth_verified = True
                            self._reset_auth_backoff()
                            return True
                    except Exception:
                        self._use_grpc = False

                # Передаём только явный force (не принуждаем при _auth_verified=False, чтобы работал GRPC_FAILBACK_INTERVAL)
                if self.probe_or_restore_grpc(force=force):
                    self._reset_auth_backoff()
                    return True
                if not self._auth_verified and (
                    self._auth_fail_count == 0
                    or (now - self._last_auth_error_log_ts) >= self.AUTH_ERROR_LOG_INTERVAL
                ):
                    logger.warning("⚠️ [Финам Adapter] Не удалось подключиться через gRPC. Переход на временный REST fallback...")

            # Шаг 2: Резервный REST API fallback
            now = time_module.time()
            if not force and self.jwt_token and self._auth_verified and (now < self.jwt_expiry - 120):
                if now - self.last_clock_sync_time >= 300:
                    self.sync_server_clock()
                self._reset_auth_backoff()
                return True

            if self.api_token.startswith("ey"):
                self.jwt_token = self.api_token
                self.jwt_expiry = _extract_jwt_expiry(self.jwt_token)
                self._auth_verified = True
                self._reset_auth_backoff()
                exp_str = datetime.fromtimestamp(self.jwt_expiry, tz=timezone.utc).strftime("%H:%M:%S UTC")
                logger.info(f"🔑 [Финам Adapter] Использован прямой JWT токен Финам (действителен до {exp_str})")
                self._fetch_account_details_if_needed()
                self.sync_server_clock()
                return True

            try:
                url = f"{self.BASE_URL}/sessions"
                payload = {"secret": self.api_token}
                resp = self.session.post(
                    url,
                    json=payload,
                    headers={"Content-Type": "application/json", "Accept": "application/json"},
                    timeout=10
                )

                if resp.status_code == 200:
                    raw_text = resp.text.strip()
                    if raw_text:
                        data = resp.json()
                        token = data.get("token")
                        if token:
                            self.jwt_token = str(token).strip()
                            self.jwt_expiry = _extract_jwt_expiry(self.jwt_token)
                            self._auth_verified = True
                            self._reset_auth_backoff()
                            exp_str = datetime.fromtimestamp(self.jwt_expiry, tz=timezone.utc).strftime("%H:%M:%S UTC")
                            logger.info(f"🟢 [Финам REST] Сессионный JWT токен получен (действует до {exp_str})")
                            self._fetch_account_details_if_needed()
                            self.sync_server_clock()
                            return True

                err_text = resp.text[:300] if resp.text else f"status {resp.status_code}"
                self._record_auth_failure(f"Ошибка авторизации в sessions (HTTP {resp.status_code}): {err_text}")
            except Exception as e:
                self._record_auth_failure(f"Исключение при подключении к sessions: {e}")

            self.jwt_token = None
            self._auth_verified = False
            return False

    def _fetch_account_details_if_needed(self) -> None:
        """Запрашивает детали сессии для проверки и автоопределения торгового счета через REST."""
        if not self.jwt_token:
            return
        try:
            det_url = f"{self.BASE_URL}/sessions/details"
            det_resp = self.session.post(
                det_url,
                json={"token": self.jwt_token},
                headers=self._headers(),
                timeout=10
            )
            if det_resp.status_code == 200:
                det_data = det_resp.json()
                accounts = det_data.get("account_ids") or det_data.get("accountIds") or det_data.get("accounts") or []
                acc_list = [str(a).strip() for a in accounts if str(a).strip()]
                self._match_or_select_account_id(acc_list)
        except Exception as det_err:
            logger.debug(f"[Финам REST] Запрос деталей сессии: {det_err}")

    def get_server_clock(self) -> Optional[datetime]:
        """Запрашивает эталонное время торгового сервера Финам через gRPC или REST."""
        # 1. Попытка через gRPC AssetsService.Clock
        if self._use_grpc and self._grpc_client:
            try:
                clk = self._grpc_client.assets.Clock(ClockRequest())
                if hasattr(clk, "timestamp") and clk.timestamp:
                    return clk.timestamp.ToDatetime().replace(tzinfo=timezone.utc)
            except Exception as e:
                logger.debug(f"[Финам gRPC] Clock error: {e}")

        # 2. Попытка через REST AssetsService/Clock
        if not self.jwt_token:
            return None
        try:
            url = f"{self.BASE_URL}/assets/clock"
            resp = self.session.get(url, headers=self._headers(), timeout=5)
            if resp.status_code == 200:
                data = resp.json()
                raw_ts = data.get("timestamp")
                if raw_ts:
                    cleaned_ts = str(raw_ts).replace("Z", "+00:00")
                    server_dt = datetime.fromisoformat(cleaned_ts)
                    if server_dt.tzinfo is None:
                        server_dt = server_dt.replace(tzinfo=timezone.utc)
                    return server_dt
        except Exception:
            pass
        return None

    def sync_server_clock(self, max_allowed_drift_sec: float = 5.0) -> Optional[float]:
        """Сверяет локальные системные часы машины с эталонным сервером Финам."""
        now = time_module.time()
        if self.clock_drift_seconds is not None and (now - self.last_clock_sync_time < 300):
            return self.clock_drift_seconds

        server_dt = self.get_server_clock()
        if not server_dt:
            return None

        local_dt = datetime.now(timezone.utc)
        drift = (server_dt - local_dt).total_seconds()
        self.clock_drift_seconds = drift
        self.last_clock_sync_time = now

        proto_label = "gRPC" if self._use_grpc else "REST"
        if abs(drift) > max_allowed_drift_sec:
            logger.warning(
                f"⚠️ [Финам {proto_label}] Рассинхронизация системных часов: сдвиг {drift:+.1f} сек "
                f"(Хост: {local_dt.strftime('%H:%M:%S UTC')}, Сервер: {server_dt.strftime('%H:%M:%S UTC')})."
            )
        else:
            logger.info(f"⏱️ [Финам {proto_label}] Часы синхронизированы: сдвиг {drift:+.2f} сек (Сервер: {server_dt.strftime('%H:%M:%S UTC')})")
        return drift

    def get_synced_now(self) -> datetime:
        """Возвращает текущее время UTC с учетом сдвига часов сервера Финам."""
        now = datetime.now(timezone.utc)
        if self.clock_drift_seconds is not None:
            return now + timedelta(seconds=self.clock_drift_seconds)
        return now

    def _request_api(
        self,
        method: str,
        path: str,
        json_data: Any = None,
        timeout: int = 10,
        extra_headers: Optional[Dict[str, str]] = None,
        params: Optional[Dict[str, Any]] = None,
    ) -> Optional[requests.Response]:
        """Выполняет HTTP запрос к REST API Финам с защитой от сброса Keep-Alive Envoy."""
        self._last_error = None
        if not self.authenticate():
            self._last_error = "Не удалось подтвердить авторизацию в Финам"
            return None
        url = f"{self.BASE_URL}/{path.lstrip('/')}"
        headers = self._headers()
        if extra_headers:
            headers.update(extra_headers)

        for attempt in range(2):
            try:
                resp = self.session.request(method, url, json=json_data, params=params, headers=headers, timeout=timeout)
                if resp.status_code == 401:
                    logger.warning("⚠️ [Финам REST] HTTP 401 Unauthorized, обновление токена...")
                    if self.authenticate(force=True):
                        headers = self._headers()
                        if extra_headers:
                            headers.update(extra_headers)
                        resp = self.session.request(method, url, json=json_data, params=params, headers=headers, timeout=timeout)
                return resp
            except (requests.exceptions.ConnectionError, requests.exceptions.ChunkedEncodingError) as conn_err:
                err_msg = f"{type(conn_err).__name__}: {conn_err}"
                self._last_error = err_msg
                logger.warning(f"⚠️ [Финам REST] Сброс сокета ({method} {url}, попытка {attempt + 1}): {err_msg}")
                self._reset_session()
                if attempt == 1:
                    return None
            except Exception as e:
                err_msg = f"{type(e).__name__}: {e}"
                self._last_error = err_msg
                logger.error(f"[Финам REST] Ошибка сети {method} {url}: {err_msg}")
                return None
        return None

    def _is_transaq_error(self, err_str: str) -> bool:
        """Определяет, связана ли ошибка gRPC с отключением/недоступностью сервера Transaq."""
        s = (err_str or "").upper()
        return any(
            token in s
            for token in (
                "-2007",
                "TRANSAQ",
                "NO CONNECTION TO TRANSAQ",
                "DEADLINE_EXCEEDED",
                "UNAVAILABLE",
                "INTERNAL",
            )
        )

    def get_balance(self, force_refresh: bool = False) -> Optional[AccountBalance]:
        """Запрашивает актуальный портфель и доступные средства через стрим SubscribeAccount, gRPC GetAccount или REST."""
        if not self.authenticate():
            return None
        if not self.client_id:
            logger.warning("⚠️ [Финам Adapter] Не указан account_id для запроса баланса")
            return None

        now = time_module.time()
        sub_obj = getattr(self, "stream_subscriber", None)
        acc_stream_active = bool(sub_obj and getattr(sub_obj, "account_stream_connected", False))
        cache_ttl = 15.0 if force_refresh else 60.0

        with self._account_cache_lock:
            if (
                self._cached_account_balance is not None
                and (now - self._cached_account_update_ts) <= (60.0 if acc_stream_active else cache_ttl)
            ):
                return self._cached_account_balance
            if now < self._transaq_disconnected_until and self._cached_account_balance is not None:
                return self._cached_account_balance

        # 1. Попытка через gRPC AccountsService.GetAccount
        if self._use_grpc and self._grpc_client:
            for retry in range(2):
                try:
                    acc_resp = self._grpc_client.accounts.GetAccount(GetAccountRequest(account_id=self.client_id))
                    rub_val, equity, blocked = _extract_finam_account_balance(acc_resp)

                    bal = AccountBalance(
                        currency="RUB",
                        available=rub_val,
                        blocked=blocked,
                        total=equity,
                        settle_terms={"T0": rub_val, "T1": rub_val, "T365": rub_val},
                        broker=self._broker_id
                    )
                    # Одновременно обновляем кэш позиций и баланса из успешного ответа GetAccount
                    parsed_pos: List[Dict[str, Any]] = []
                    for pos in getattr(acc_resp, "positions", []) or []:
                        extracted = _extract_finam_position_entry(pos, self._resolve_class_code, self._record_symbol_hint)
                        if extracted:
                            parsed_pos.append(extracted[1])
                    self.update_account_from_stream(
                        available_rub=rub_val,
                        equity_rub=equity,
                        positions_data=parsed_pos,
                    )
                    return bal
                except Exception as e:
                    err_str = str(e)
                    if ("NOT_FOUND" in err_str or "not found" in err_str.lower()) and retry == 0:
                        if self._handle_account_not_found(self.client_id):
                            continue
                    if self._is_transaq_error(err_str):
                        self.mark_transaq_disconnected(err_str)
                        with self._account_cache_lock:
                            return self._cached_account_balance
                    logger.warning(f"[Финам gRPC] Ошибка get_balance: {e}. Переход на REST...")
                    break

        if time_module.time() < self._transaq_disconnected_until:
            with self._account_cache_lock:
                return self._cached_account_balance

        # 2. Резерв через REST /v1/accounts/{account_id}
        for retry in range(2):
            try:
                resp = self._request_api("GET", f"accounts/{self.client_id}", timeout=10)
                if resp and resp.status_code == 200 and resp.text.strip():
                    data = resp.json()
                    rub_val, equity, blocked = _extract_finam_account_balance(data)

                    return AccountBalance(
                        currency="RUB",
                        available=rub_val,
                        blocked=blocked,
                        total=equity,
                        settle_terms={"T0": rub_val, "T1": rub_val, "T365": rub_val},
                        broker=self._broker_id
                    )
                elif resp and resp.status_code == 404 and retry == 0:
                    if self._handle_account_not_found(self.client_id):
                        continue
            except Exception as e:
                logger.error(f"[Финам REST] Ошибка получения баланса: {e}")
            break

        return None

    def get_position(self, ticker: str, force_refresh: bool = False) -> Tuple[Optional[float], Optional[float]]:
        positions = self.get_positions(force_refresh=force_refresh)
        if positions is None:
            return None, None
        clean = ticker.split("@")[0].strip().upper()
        for p in positions:
            p_ticker = p.ticker.split("@")[0].strip().upper()
            if p_ticker == clean:
                return p.quantity, p.average_price
        return 0.0, 0.0

    def get_positions(self, force_refresh: bool = False) -> Optional[List[Position]]:
        """
        Запрашивает список открытых позиций через стрим SubscribeAccount, gRPC AccountsService.GetAccount или REST.
        КРИТИЧЕСКАЯ ЗАЩИТА: Если сервер Transaq временно недоступен ({-2007} No connection to Transaq server / DEADLINE_EXCEEDED),
        НЕ выполняет фоллбэк на REST (который при отключенном Transaq возвращает HTTP 200 с пустым списком positions: []),
        а возвращает None, чтобы робот сохранил свои открытые позиции в неприкосновенности.
        """
        if not self.authenticate() or not self.client_id:
            return None

        now = time_module.time()
        if now < self._transaq_disconnected_until:
            return None

        sub_obj = getattr(self, "stream_subscriber", None)
        acc_stream_active = bool(sub_obj and getattr(sub_obj, "account_stream_connected", False))
        cache_ttl = 12.0 if force_refresh else 60.0

        with self._account_cache_lock:
            if (
                self._cached_account_positions is not None
                and (now - self._cached_account_update_ts) <= (45.0 if acc_stream_active else cache_ttl)
            ):
                return list(self._cached_account_positions)

        # 1. Попытка через gRPC AccountsService.GetAccount
        if self._use_grpc and self._grpc_client:
            for retry in range(2):
                try:
                    acc_resp = self._grpc_client.accounts.GetAccount(GetAccountRequest(account_id=self.client_id))
                    positions = []
                    parsed_pos: List[Dict[str, Any]] = []
                    for pos in getattr(acc_resp, "positions", []) or []:
                        extracted = _extract_finam_position_entry(pos, self._resolve_class_code, self._record_symbol_hint)
                        if not extracted:
                            continue
                        pos_obj, pos_dict = extracted
                        pos_obj.broker = self._broker_id
                        positions.append(pos_obj)
                        parsed_pos.append(pos_dict)
                    rub_val, equity, _ = _extract_finam_account_balance(acc_resp)
                    self.update_account_from_stream(
                        available_rub=rub_val,
                        equity_rub=equity,
                        positions_data=parsed_pos,
                    )
                    return positions
                except Exception as e:
                    err_str = str(e)
                    if ("NOT_FOUND" in err_str or "not found" in err_str.lower()) and retry == 0:
                        if self._handle_account_not_found(self.client_id):
                            continue
                    if self._is_transaq_error(err_str):
                        self.mark_transaq_disconnected(err_str)
                        return None
                    logger.warning(f"[Финам gRPC] Ошибка get_positions: {e}. Переход на REST...")
                    break

        if time_module.time() < self._transaq_disconnected_until:
            return None

        # 2. Резерв через REST (только когда gRPC отключен не из-за аварии Transaq)
        for retry in range(2):
            try:
                resp = self._request_api("GET", f"accounts/{self.client_id}", timeout=10)
                if resp and resp.status_code == 200 and resp.text.strip():
                    data = resp.json()
                    if not isinstance(data, dict) or "positions" not in data:
                        return None
                    positions_raw = data.get("positions")
                    if not isinstance(positions_raw, list):
                        return None
                    # Если REST вернул пустой список позиций и нулевой equity/cash — это признак недоступности Transaq
                    equity_chk = _to_decimal(data.get("equity"))
                    cash_chk = data.get("cash", [])
                    if not positions_raw and equity_chk <= 0 and not cash_chk:
                        logger.warning(
                            "🛡️ [Финам REST] Получен пустой профиль счёта (positions=[], equity=0) — игнорируем во избежание сброса позиций."
                        )
                        return None
                    positions = []
                    for pos in positions_raw:
                        if not isinstance(pos, dict):
                            continue
                        extracted = _extract_finam_position_entry(pos, self._resolve_class_code, self._record_symbol_hint)
                        if not extracted:
                            continue
                        pos_obj = extracted[0]
                        pos_obj.broker = self._broker_id
                        positions.append(pos_obj)
                    return positions
                elif resp and resp.status_code == 404 and retry == 0:
                    if self._handle_account_not_found(self.client_id):
                        continue
            except Exception as e:
                logger.error(f"[Финам REST] Ошибка получения позиций: {e}")
            break

        return None

    @staticmethod
    def _load_moex_futures_spec(ticker: str, force_refresh: bool = False) -> Optional[Dict[str, Any]]:
        try:
            from ..utils import get_futures_spec_moex
        except ImportError:
            try:
                from utils import get_futures_spec_moex
            except ImportError:
                return None
        try:
            return get_futures_spec_moex(ticker, force_refresh=force_refresh)
        except Exception as e:
            logger.debug(f"[Финам Adapter] Ошибка запроса MOEX ISS FORTS {ticker}: {e}")
            return None

    def get_asset_params(
        self,
        ticker: str,
        class_code: Optional[str] = None,
        force_refresh: bool = False,
    ) -> Optional[Dict[str, Any]]:
        """
        Запрашивает торговые параметры инструмента для текущего счёта через
        AssetsService.GetAssetParams (gRPC с REST fallback GET /v1/assets/{symbol}/params).
        Для FORTS long_initial_margin / short_initial_margin равны биржевому ГО.
        """
        if not self.client_id:
            return None
        symbol = self.resolve_symbol(ticker, class_code)
        cache_key = (self.client_id, symbol)
        if not hasattr(self, "_asset_params_cache"):
            self._asset_params_cache: Dict[Tuple[str, str], Tuple[float, Dict[str, Any]]] = {}

        now = time_module.time()
        if not force_refresh and cache_key in self._asset_params_cache:
            ts, cached_val = self._asset_params_cache[cache_key]
            if (now - ts) <= 300.0:
                return dict(cached_val)

        raw_obj: Any = None
        if self._use_grpc and self._grpc_client and GetAssetParamsRequest is not None:
            try:
                req = GetAssetParamsRequest(symbol=symbol, account_id=self.client_id)
                raw_obj = self._grpc_client.assets.GetAssetParams(req)
            except Exception as e:
                logger.debug(f"[Финам gRPC] GetAssetParams({symbol}, {self.client_id}): {e}")

        if raw_obj is None:
            try:
                resp = self._request_api(
                    "GET",
                    f"assets/{symbol}/params",
                    params={"account_id": self.client_id},
                    timeout=8,
                )
                if resp and resp.status_code == 200 and resp.text.strip():
                    raw_obj = resp.json()
            except Exception as e:
                logger.debug(f"[Финам REST] GetAssetParams({symbol}, {self.client_id}): {e}")

        if raw_obj is None:
            return None

        is_dict = isinstance(raw_obj, dict)
        to_f = (lambda v: _to_decimal(v, 0.0) if is_dict else _proto_decimal_to_float(v, 0.0))

        # is_tradable (google.protobuf.BoolValue или bool; при отсутствии не приравниваем к запрету по FAQ Финам)
        raw_trad = raw_obj.get("is_tradable") if is_dict else getattr(raw_obj, "is_tradable", None)
        is_tradable: Optional[bool] = None
        if isinstance(raw_trad, bool):
            is_tradable = raw_trad
        elif raw_trad is not None and hasattr(raw_trad, "value"):
            try:
                if hasattr(raw_obj, "HasField") and raw_obj.HasField("is_tradable"):
                    is_tradable = bool(raw_trad.value)
                elif not hasattr(raw_obj, "HasField"):
                    is_tradable = bool(raw_trad.value)
            except Exception:
                is_tradable = bool(raw_trad.value)
        elif is_dict and "tradeable" in raw_obj:
            is_tradable = bool(raw_obj.get("tradeable"))

        long_obj = raw_obj.get("longable") if is_dict else getattr(raw_obj, "longable", None)
        short_obj = raw_obj.get("shortable") if is_dict else getattr(raw_obj, "shortable", None)
        long_status = _parse_finam_status_flag(long_obj)
        short_status = _parse_finam_status_flag(short_obj)

        long_im = to_f(raw_obj.get("long_initial_margin") if is_dict else getattr(raw_obj, "long_initial_margin", None))
        short_im = to_f(raw_obj.get("short_initial_margin") if is_dict else getattr(raw_obj, "short_initial_margin", None))
        raw_lot = raw_obj.get("trade_lot_size") if is_dict else getattr(raw_obj, "trade_lot_size", 0)
        try:
            trade_lot = max(0, int(raw_lot or 0))
        except (ValueError, TypeError):
            trade_lot = 0

        can_short: Optional[bool] = None
        if short_status in ("NOT_AVAILABLE", "ACCOUNT_NOT_APPROVED", "0", "3"):
            can_short = False
        elif short_status in ("AVAILABLE", "HTB", "AVAILABLE_STRATEGY", "1", "2", "4"):
            can_short = True

        parsed = {
            "symbol": symbol,
            "is_tradable": is_tradable,
            "longable": long_status,
            "shortable": short_status,
            "can_short": can_short,
            "long_initial_margin": long_im,
            "short_initial_margin": short_im,
            "trade_lot_size": trade_lot,
        }
        self._asset_params_cache[cache_key] = (now, parsed)
        return dict(parsed)

    def get_ticker_info(
        self,
        ticker: str,
        class_code: Optional[str] = None,
        force_refresh: bool = False,
    ) -> Optional[TickerInfo]:
        self._record_symbol_hint(ticker)
        clean = ticker.split("@")[0].strip().upper()
        hint_cc: Optional[str] = None
        if "@" in ticker:
            hint_cc = "SPBFUT" if "@RTSX" in ticker.upper() else "TQBR"
        elif class_code:
            hint_cc = "SPBFUT" if (is_futures_class_code(class_code) or str(class_code).strip().upper() == "RTSX") else "TQBR"
        elif clean in self._ticker_class_cache:
            hint_cc = self._ticker_class_cache[clean]

        if not force_refresh and clean in self._ticker_info_cache:
            cached = self._ticker_info_cache[clean]
            if not hint_cc or cached.class_code == hint_cc or (is_futures_class_code(hint_cc) and cached.is_futures):
                return cached

        known_lot = KNOWN_LOT_SIZES.get(clean)

        def _cache_and_return(ti: TickerInfo) -> TickerInfo:
            self._ticker_info_cache[clean] = ti
            self._ticker_class_cache[clean] = ti.class_code
            self._ticker_symbol_cache[clean] = f"{clean}@{'RTSX' if ti.is_futures else 'MISX'}"
            return ti

        # 0. Если явно указан фьючерс FORTS — MOEX ISS FORTS + gRPC GetAsset(symbol@RTSX) + GetAssetParams
        if hint_cc and is_futures_class_code(hint_cc):
            moex_fut = self._load_moex_futures_spec(clean, force_refresh=force_refresh)
            grpc_asset = None
            if self._use_grpc and self._grpc_client:
                try:
                    req = GetAssetRequest(symbol=f"{clean}@RTSX", account_id=self.client_id or "")
                    ast = self._grpc_client.assets.GetAsset(req)
                    grpc_asset = _extract_finam_asset_obj(ast)
                except Exception as e:
                    logger.debug(f"[Финам gRPC] GetAsset({clean}@RTSX): {e}")

            asset_params = self.get_asset_params(clean, class_code="SPBFUT", force_refresh=force_refresh)

            if moex_fut or grpc_asset or asset_params:
                raw_lot = _proto_decimal_to_float(getattr(grpc_asset, "lot_size", None), 0.0) if grpc_asset is not None else 0.0
                lot_val = int(asset_params.get("trade_lot_size") or 0) if asset_params else 0
                if lot_val <= 0 and raw_lot >= 1:
                    lot_val = int(raw_lot)
                if lot_val <= 0 and moex_fut:
                    lot_val = int(moex_fut.get("lot_size") or 1)
                lot_val = max(1, lot_val or 1)

                grpc_step, grpc_dec = _parse_finam_asset_min_step(grpc_asset)
                step_val = grpc_step if grpc_step > 0 else (float(moex_fut.get("price_step") or 0.0) if moex_fut else 0.0)
                if step_val <= 0:
                    step_val = 1.0
                scale_val = grpc_dec if grpc_dec >= 0 else (int(moex_fut.get("price_scale", 2)) if moex_fut else 0)
                name_val = (
                    str(getattr(grpc_asset, "name", "") or "")
                    or (str(moex_fut.get("name") or "") if moex_fut else "")
                    or clean
                )
                # Стоимость шага цены: из MOEX ISS, либо из GetAsset.price_cost * step_val (спецификация v2.26.0)
                step_price_val = float(moex_fut.get("step_price") or 0.0) if moex_fut else 0.0
                if step_price_val <= 0 and grpc_asset is not None:
                    p_cost = _to_decimal(getattr(grpc_asset, "price_cost", 0.0), 0.0)
                    if p_cost > 0 and step_val > 0:
                        step_price_val = round(p_cost * step_val, 6)

                # ГО (начальная маржа): строго из Finam GetAssetParams (индивидуальное ГО счёта с учётом КНУР/КСУР/КПУР/КВАЛ).
                # MOEX ISS INITIALMARGIN НЕ подставляется, чтобы не ломать риск-логику брокера.
                raw_im_buy = float((asset_params or {}).get("long_initial_margin") or 0.0)
                raw_im_sell = float((asset_params or {}).get("short_initial_margin") or 0.0)
                im_buy: Optional[float] = raw_im_buy if raw_im_buy > 0 else None
                im_sell: Optional[float] = raw_im_sell if raw_im_sell > 0 else None

                can_short_val = True
                if asset_params and asset_params.get("can_short") is False:
                    can_short_val = False
                    logger.warning(
                        f"⚠️ [Финам GetAssetParams] Короткие позиции (SHORT) по {clean}@RTSX отмечены как недоступные "
                        f"для счёта {self.client_id} (shortable={asset_params.get('shortable')})."
                    )

                exp_val = (moex_fut.get("expiration_date") if moex_fut else None) or _parse_finam_asset_expiration(grpc_asset)
                return _cache_and_return(TickerInfo(
                    ticker=clean,
                    lot_size=lot_val,
                    price_step=step_val,
                    price_scale=max(0, scale_val),
                    can_short=can_short_val,
                    class_code="SPBFUT",
                    settle_code="T0",
                    name=name_val,
                    step_price=step_price_val,
                    initial_margin_buy=im_buy,
                    initial_margin_sell=im_sell,
                    expiration_date=exp_val,
                    basic_asset=moex_fut.get("basic_asset") if moex_fut else None,
                ))

            return _cache_and_return(TickerInfo(
                ticker=clean,
                lot_size=1,
                price_step=1.0,
                price_scale=0,
                can_short=True,
                class_code="SPBFUT",
                settle_code="T0",
                name=clean,
            ))

        # 1. Приоритетный источник актуальной спецификации акций TQBR — официальный MOEX ISS API
        try:
            url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}.json"
            resp = requests.get(url, timeout=5)
            if resp.status_code == 200:
                data = resp.json()
                sec = data.get("securities", {}).get("data", [])
                cols = data.get("securities", {}).get("columns", [])
                if sec and cols:
                    row = dict(zip(cols, sec[0]))
                    raw_lot = row.get("LOTSIZE")
                    lot = int(raw_lot) if raw_lot is not None and int(raw_lot) > 0 else (known_lot or 1)
                    step = float(row.get("MINSTEP", 0.01))
                    scale = int(row.get("DECIMALS", 2))
                    short_name = str(row.get("SHORTNAME") or clean)
                    return _cache_and_return(TickerInfo(
                        ticker=clean,
                        lot_size=lot,
                        price_step=step,
                        price_scale=scale,
                        can_short=True,
                        class_code="TQBR",
                        name=short_name
                    ))
        except Exception:
            pass

        # 1b. Если TQBR не дал результата и class_code не задан — проверяем MOEX ISS FORTS (RFUD)
        if not hint_cc:
            moex_fut = self._load_moex_futures_spec(clean, force_refresh=force_refresh)
            if moex_fut and float(moex_fut.get("price_step") or 0) > 0:
                asset_params = self.get_asset_params(clean, class_code="SPBFUT", force_refresh=force_refresh)
                raw_im_buy = float((asset_params or {}).get("long_initial_margin") or 0.0)
                raw_im_sell = float((asset_params or {}).get("short_initial_margin") or 0.0)
                im_buy = raw_im_buy if raw_im_buy > 0 else None
                im_sell = raw_im_sell if raw_im_sell > 0 else None
                can_short_val = False if (asset_params and asset_params.get("can_short") is False) else True
                return _cache_and_return(TickerInfo(
                    ticker=clean,
                    lot_size=max(1, int((asset_params or {}).get("trade_lot_size") or moex_fut.get("lot_size") or 1)),
                    price_step=float(moex_fut["price_step"]),
                    price_scale=int(moex_fut.get("price_scale", 2)),
                    can_short=can_short_val,
                    class_code="SPBFUT",
                    settle_code="T0",
                    name=str(moex_fut.get("name") or clean),
                    step_price=float(moex_fut.get("step_price") or 0.0),
                    initial_margin_buy=im_buy,
                    initial_margin_sell=im_sell,
                    expiration_date=moex_fut.get("expiration_date"),
                    basic_asset=moex_fut.get("basic_asset"),
                ))

        # 2. Попытка через gRPC AssetsService.GetAsset (поля в корне GetAssetResponse)
        if self._use_grpc and self._grpc_client:
            for suffix, cc_label in (("@MISX", "TQBR"), ("@RTSX", "SPBFUT")):
                if hint_cc and ((hint_cc == "TQBR" and suffix == "@RTSX") or (is_futures_class_code(hint_cc) and suffix == "@MISX")):
                    continue
                try:
                    symbol = f"{clean}{suffix}"
                    req = GetAssetRequest(symbol=symbol, account_id=self.client_id or "")
                    ast = self._grpc_client.assets.GetAsset(req)
                    asset_obj = _extract_finam_asset_obj(ast)
                    if asset_obj is not None:
                        raw_lot = _proto_decimal_to_float(getattr(asset_obj, "lot_size", None), 0.0)
                        lot_val = int(raw_lot) if raw_lot >= 1 else (1 if suffix == "@RTSX" else (known_lot or 1))
                        step_val, dec_val = _parse_finam_asset_min_step(asset_obj)
                        if step_val <= 0:
                            step_val = 1.0 if suffix == "@RTSX" else 0.01
                        scale_val = dec_val if dec_val >= 0 else (0 if suffix == "@RTSX" else 2)
                        p_cost = _to_decimal(getattr(asset_obj, "price_cost", 0.0), 0.0)
                        step_price_val = round(p_cost * step_val, 6) if (p_cost > 0 and step_val > 0) else None
                        asset_params = self.get_asset_params(clean, class_code=cc_label, force_refresh=force_refresh) if suffix == "@RTSX" else None
                        return _cache_and_return(TickerInfo(
                            ticker=clean,
                            lot_size=max(1, int((asset_params or {}).get("trade_lot_size") or lot_val)),
                            price_step=step_val,
                            price_scale=scale_val,
                            can_short=False if (asset_params and asset_params.get("can_short") is False) else True,
                            class_code=cc_label,
                            settle_code="T0" if cc_label == "SPBFUT" else "T1",
                            name=str(getattr(asset_obj, "name", "") or clean),
                            step_price=step_price_val,
                            initial_margin_buy=float((asset_params or {}).get("long_initial_margin") or 0.0) or None,
                            initial_margin_sell=float((asset_params or {}).get("short_initial_margin") or 0.0) or None,
                            expiration_date=_parse_finam_asset_expiration(asset_obj),
                        ))
                except Exception:
                    pass

        default_info = TickerInfo(ticker=clean, lot_size=known_lot or 1, price_step=0.01, price_scale=2, class_code=hint_cc or "TQBR")
        return _cache_and_return(default_info)

    def invalidate_price_cache(self, ticker: Optional[str] = None) -> None:
        """Сбрасывает кэш последней цены стрима (вызывается сразу после выставления/исполнения ордера)."""
        clean = (ticker or "").split("@")[0].strip().upper()
        with self._price_cache_lock:
            if clean:
                self._cached_stream_prices_by_ticker.pop(clean, None)
            else:
                self._cached_stream_prices_by_ticker.clear()
                self._cached_stream_price_time = 0.0

    def get_best_bid_ask(self, ticker: str, class_code: Optional[str] = None) -> Optional[Tuple[float, float]]:
        """Запрашивает свежие лучшие цены стакана (best_bid, best_ask) через gRPC LastQuote или REST quotes/latest."""
        symbol = self.resolve_symbol(ticker, class_code)
        if self._use_grpc and self._grpc_client and QuoteRequest is not None:
            try:
                q_resp = self._grpc_client.market_data.LastQuote(QuoteRequest(symbol=symbol))
                if q_resp and q_resp.quote:
                    b = _proto_decimal_to_float(q_resp.quote.bid)
                    a = _proto_decimal_to_float(q_resp.quote.ask)
                    if b > 0 and a > 0 and a >= b:
                        return (b, a)
            except Exception as e:
                logger.debug(f"[Финам gRPC] get_best_bid_ask({symbol}): {e}")

        if self.authenticate():
            try:
                resp = self._request_api("GET", f"instruments/{symbol}/quotes/latest", timeout=5)
                if resp and resp.status_code == 200:
                    data = resp.json()
                    q_obj = data.get("quote") if isinstance(data.get("quote"), dict) else data
                    if isinstance(q_obj, dict):
                        b = float(_to_decimal(q_obj.get("bid"), 0.0)) if q_obj.get("bid") is not None else 0.0
                        a = float(_to_decimal(q_obj.get("ask"), 0.0)) if q_obj.get("ask") is not None else 0.0
                        if b > 0 and a > 0 and a >= b:
                            return (b, a)
            except Exception as e:
                logger.debug(f"[Финам REST] get_best_bid_ask({symbol}): {e}")
        return None

    def get_ticker_price(self, ticker: str, class_code: Optional[str] = None) -> Optional[float]:
        clean = ticker.split("@")[0].strip().upper()
        symbol = self.resolve_symbol(ticker, class_code)
        eff_cc = self._resolve_class_code(ticker, class_code)

        # 0. Приоритетный источник: мгновенная цена из стрима Финам строго по тикеру (TTL 2.0 сек)
        cached_fresh = self.get_cached_stream_price(clean, max_age=2.0)
        if cached_fresh and cached_fresh > 0:
            return cached_fresh

        # 1. Попытка через gRPC MarketDataService.LastQuote
        if self._use_grpc and self._grpc_client:
            try:
                q_resp = self._grpc_client.market_data.LastQuote(QuoteRequest(symbol=symbol))
                if q_resp and q_resp.quote:
                    b = _proto_decimal_to_float(q_resp.quote.bid)
                    a = _proto_decimal_to_float(q_resp.quote.ask)
                    sane_mid = (
                        (b + a) / 2.0
                        if (b > 0 and a > 0 and a >= b and ((a - b) / b) <= 0.02)
                        else 0.0
                    )
                    p = _proto_decimal_to_float(q_resp.quote.last) or _proto_decimal_to_float(q_resp.quote.close)
                    if p > 0:
                        # Защита от устаревшей/аномальной цены close/last при живом двухстороннем стакане в том же ответе
                        if sane_mid > 0 and abs(p - sane_mid) / sane_mid > 0.03:
                            logger.warning(
                                f"🛡️ [Финам Quote Guard] {clean}: last/close={p} отклоняется от живого стакана "
                                f"bid={b}/ask={a} (mid={sane_mid:.4f}) >3% — используем mid."
                            )
                            self.update_cached_stream_price(sane_mid, ticker=clean)
                            return sane_mid
                        self.update_cached_stream_price(p, ticker=clean)
                        return p
                    # Используем mid-price стакана ТОЛЬКО если оба уровня присутствуют и спред узкий (<= 2%).
                    # Никогда не берем одиночный bid или ask при пустом стакане (защита от планок в неторговое время).
                    if sane_mid > 0:
                        ref_p = self.get_cached_stream_price(clean, max_age=3600.0)
                        if not ref_p or abs(sane_mid - ref_p) / ref_p <= 0.10:
                            return sane_mid
            except Exception as e:
                logger.debug(f"[Финам gRPC] LastQuote error for {symbol}: {e}")

        # 2. Попытка через REST Trade API Финам
        if self.authenticate():
            try:
                resp = self._request_api("GET", f"instruments/{symbol}/quotes/latest", timeout=5)
                if resp and resp.status_code == 200:
                    data = resp.json()
                    q_obj = data.get("quote") if isinstance(data.get("quote"), dict) else data
                    raw_b = q_obj.get("bid") if isinstance(q_obj, dict) else None
                    raw_a = q_obj.get("ask") if isinstance(q_obj, dict) else None
                    b = float(_to_decimal(raw_b, 0.0)) if raw_b is not None else 0.0
                    a = float(_to_decimal(raw_a, 0.0)) if raw_a is not None else 0.0
                    sane_mid = (
                        (b + a) / 2.0
                        if (b > 0 and a > 0 and a >= b and ((a - b) / b) <= 0.02)
                        else 0.0
                    )
                    p = data.get("price") or data.get("last") or data.get("close")
                    if isinstance(data.get("quote"), dict):
                        p = p or data["quote"].get("price") or data["quote"].get("last") or data["quote"].get("close")
                    if p:
                        val = float(_to_decimal(p))
                        if val > 0:
                            if sane_mid > 0 and abs(val - sane_mid) / sane_mid > 0.03:
                                logger.warning(
                                    f"🛡️ [Финам REST Quote Guard] {clean}: last/close={val} отклоняется от стакана "
                                    f"bid={b}/ask={a} (mid={sane_mid:.4f}) >3% — используем mid."
                                )
                                return sane_mid
                            return val
                    if sane_mid > 0:
                        return sane_mid
            except Exception:
                pass

        # 3. Резервный источник: котировка MOEX ISS (FORTS RFUD или TQBR)
        try:
            if is_futures_class_code(eff_cc):
                url = f"https://iss.moex.com/iss/engines/futures/markets/forts/boards/RFUD/securities/{clean}.json"
            else:
                url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}.json"
            resp = requests.get(url, timeout=5)
            if resp.status_code == 200:
                data = resp.json()
                md = data.get("marketdata", {}).get("data", [])
                cols = data.get("marketdata", {}).get("columns", [])
                if md and cols:
                    row = dict(zip(cols, md[0]))
                    p = row.get("LAST") or row.get("LCURRENTPRICE") or row.get("CURRENTPRICE") or row.get("SETTLEPRICE")
                    if p and float(p) > 0:
                        return float(p)
        except Exception:
            pass

        return None

    def get_candles(
        self,
        ticker: str,
        interval_minutes: int = 5,
        count: int = 100,
        class_code: Optional[str] = None,
    ) -> Optional[List[Dict[str, Any]]]:
        clean = ticker.split("@")[0].strip().upper()
        symbol = self.resolve_symbol(ticker, class_code)

        end_date = datetime.now(timezone.utc)
        if interval_minutes <= 1:
            needed_calendar_days = max(2, min(12, int(count / 480.0 * 1.75) + 2))
            max_chunk_days = 3
        elif interval_minutes <= 5:
            needed_calendar_days = max(4, min(22, int(count * 5 / 480.0 * 1.75) + 3))
            max_chunk_days = 7
        elif interval_minutes <= 15:
            needed_calendar_days = max(7, min(42, int(count * 15 / 480.0 * 1.75) + 4))
            max_chunk_days = 14
        elif interval_minutes <= 30:
            needed_calendar_days = max(12, min(75, int(count * 30 / 480.0 * 1.75) + 5))
            max_chunk_days = 25
        elif interval_minutes <= 60:
            needed_calendar_days = max(20, min(145, int(count * 60 / 480.0 * 1.75) + 7))
            max_chunk_days = 30
        elif interval_minutes <= 240:
            needed_calendar_days = max(45, min(500, int(count * 240 / 480.0 * 1.75) + 14))
            max_chunk_days = 60
        elif interval_minutes <= 1440:
            needed_calendar_days = max(90, int(count * 1.85) + 30)
            max_chunk_days = 365
        else:
            count = min(max(1, int(count or 400)), 400)
            needed_calendar_days = max(180, min(2950, int(count * 7) + 45))
            max_chunk_days = 365

        start_date = end_date - timedelta(days=needed_calendar_days)

        # Формируем список временных окон (чанков), обходя от самых свежих к более ранним,
        # чтобы остановиться сразу после набора нужного числа валидных свечей
        windows: List[Tuple[datetime, datetime]] = []
        cur_e = end_date
        while cur_e > start_date:
            cur_s = max(start_date, cur_e - timedelta(days=max_chunk_days))
            windows.append((cur_s, cur_e))
            cur_e = cur_s

        # 1. Основной источник: gRPC MarketDataService.Bars (с обязательным interval: start_time / end_time)
        if self._use_grpc and self._grpc_client and GRPC_AVAILABLE:
            try:
                tf_map = {
                    1: GrpcTimeFrame.TIME_FRAME_M1,
                    5: GrpcTimeFrame.TIME_FRAME_M5,
                    15: GrpcTimeFrame.TIME_FRAME_M15,
                    30: GrpcTimeFrame.TIME_FRAME_M30,
                    60: GrpcTimeFrame.TIME_FRAME_H1,
                    240: GrpcTimeFrame.TIME_FRAME_H4,
                    1440: GrpcTimeFrame.TIME_FRAME_D,
                    10080: getattr(GrpcTimeFrame, "TIME_FRAME_W", GrpcTimeFrame.TIME_FRAME_D),
                }
                grpc_tf = tf_map.get(interval_minutes, GrpcTimeFrame.TIME_FRAME_M5)
                by_time: Dict[str, Dict[str, Any]] = {}
                empty_streak = 0

                for w_start, w_end in windows:
                    if len(by_time) >= count:
                        break
                    req = BarsRequest(symbol=symbol, timeframe=grpc_tf)
                    if hasattr(req, "interval"):
                        req.interval.start_time.FromDatetime(w_start)
                        req.interval.end_time.FromDatetime(w_end)
                    bars_resp = self._grpc_client.market_data.Bars(req)
                    added_in_chunk = 0
                    if bars_resp and bars_resp.bars:
                        for b in bars_resp.bars:
                            dt = b.timestamp.ToDatetime().replace(tzinfo=timezone.utc)
                            t_iso = dt.strftime("%Y-%m-%dT%H:%M:%SZ")
                            o_g = _proto_decimal_to_float(b.open)
                            h_g = _proto_decimal_to_float(b.high)
                            l_g = _proto_decimal_to_float(b.low)
                            c_g = _proto_decimal_to_float(b.close)
                            v_g = int(_proto_decimal_to_float(b.volume, 0))
                            if min(o_g, h_g, l_g, c_g) > 0 and v_g > 0:
                                by_time[t_iso] = {
                                    "time": t_iso,
                                    "open": o_g,
                                    "high": h_g,
                                    "low": l_g,
                                    "close": c_g,
                                    "volume": v_g
                                }
                                added_in_chunk += 1
                    if added_in_chunk == 0 and by_time:
                        empty_streak += 1
                        if empty_streak >= 3:
                            break
                    elif added_in_chunk > 0:
                        empty_streak = 0

                if by_time:
                    result_bars = sorted(by_time.values(), key=lambda x: str(x.get("time") or ""))
                    return result_bars[-count:] if len(result_bars) > count else result_bars
            except Exception as e:
                logger.debug(f"[Финам gRPC] Ошибка запроса Bars ({symbol}): {e}")

        # 2. Резервный источник внутри самого Финам: REST Trade API v1 (/v1/instruments/{symbol}/bars)
        if self.authenticate():
            try:
                rest_tf_map = {
                    1: "TIME_FRAME_M1",
                    5: "TIME_FRAME_M5",
                    15: "TIME_FRAME_M15",
                    30: "TIME_FRAME_M30",
                    60: "TIME_FRAME_H1",
                    240: "TIME_FRAME_H4",
                    1440: "TIME_FRAME_D",
                    10080: "TIME_FRAME_W",
                }
                rest_tf = rest_tf_map.get(interval_minutes, "TIME_FRAME_M5")
                by_time_rest: Dict[str, Dict[str, Any]] = {}
                empty_streak_rest = 0

                for w_start, w_end in windows:
                    if len(by_time_rest) >= count:
                        break
                    params = {
                        "timeframe": rest_tf,
                        "interval.start_time": w_start.strftime("%Y-%m-%dT%H:%M:%SZ"),
                        "interval.end_time": w_end.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    }
                    resp = self._request_api("GET", f"instruments/{symbol}/bars", params=params, timeout=10)
                    added_in_chunk = 0
                    if resp and resp.status_code == 200:
                        data = resp.json()
                        bars_list = data.get("bars", []) if isinstance(data, dict) else []
                        for b in bars_list:
                            if not isinstance(b, dict):
                                continue
                            raw_t = str(b.get("timestamp") or b.get("time") or "").strip()
                            if not raw_t:
                                continue
                            try:
                                dt = datetime.fromisoformat(raw_t.replace("Z", "+00:00")).astimezone(timezone.utc)
                                t_iso = dt.strftime("%Y-%m-%dT%H:%M:%SZ")
                            except Exception:
                                t_iso = raw_t[:19] + "Z" if not raw_t.endswith("Z") else raw_t
                            o_val = float(_to_decimal(b.get("open")))
                            h_val = float(_to_decimal(b.get("high")))
                            l_val = float(_to_decimal(b.get("low")))
                            c_val = float(_to_decimal(b.get("close")))
                            v_val = int(float(_to_decimal(b.get("volume", 0))))
                            if min(o_val, h_val, l_val, c_val) > 0 and v_val > 0:
                                by_time_rest[t_iso] = {
                                    "time": t_iso,
                                    "open": o_val,
                                    "high": h_val,
                                    "low": l_val,
                                    "close": c_val,
                                    "volume": v_val,
                                }
                                added_in_chunk += 1
                    if added_in_chunk == 0 and by_time_rest:
                        empty_streak_rest += 1
                        if empty_streak_rest >= 3:
                            break
                    elif added_in_chunk > 0:
                        empty_streak_rest = 0

                if by_time_rest:
                    result_bars = sorted(by_time_rest.values(), key=lambda x: str(x.get("time") or ""))
                    return result_bars[-count:] if len(result_bars) > count else result_bars
            except Exception as e:
                logger.debug(f"[Финам REST] Ошибка запроса свечей ({symbol}): {e}")

        return None

    def place_market_order(
        self,
        ticker: str,
        side: OrderSide,
        quantity: int,
        client_order_id: Optional[str] = None
    ) -> OrderResult:
        return self._send_order(ticker, side, OrderType.MARKET, quantity, price=None, client_order_id=client_order_id)

    def place_limit_order(
        self,
        ticker: str,
        side: OrderSide,
        quantity: int,
        price: float,
        client_order_id: Optional[str] = None
    ) -> OrderResult:
        return self._send_order(ticker, side, OrderType.LIMIT, quantity, price=price, client_order_id=client_order_id)

    def _send_order(
        self,
        ticker: str,
        side: OrderSide,
        order_type: OrderType,
        quantity: int,
        price: Optional[float] = None,
        client_order_id: Optional[str] = None
    ) -> OrderResult:
        """Выставление торговой заявки в Finam Trade API через gRPC OrdersService (с REST fallback)."""
        if not self.authenticate():
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=client_order_id or "",
                status=OrderStatus.REJECTED,
                error_message="Не удалось авторизоваться в Финам",
                broker=self._broker_id
            )
        if not self.client_id:
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=client_order_id or "",
                status=OrderStatus.REJECTED,
                error_message="Не указан account_id для заявки в Финам",
                broker=self._broker_id
            )

        # Ограничение длины client_order_id у Финам (не более 20 символов)
        raw_cid = str(client_order_id or "").strip() or uuid.uuid4().hex[:16]
        cid = self._normalize_client_order_id(raw_cid)

        clean = ticker.split("@")[0].strip().upper()
        info = self.get_ticker_info(ticker)
        eff_cc = getattr(info, "class_code", None) if info else None
        symbol = self.resolve_symbol(ticker, eff_cc)
        scale = info.price_scale if info else 2
        price_step = float(getattr(info, "price_step", 0.01) or 0.01) if info else 0.01
        lot_sz = max(1, int(info.lot_size or 1)) if info else 1
        adj_quantity = adjust_quantity_to_lot(quantity, lot_sz)

        # 1. Основной путь: отправка через gRPC OrdersService.PlaceOrder
        if self._use_grpc and self._grpc_client and GRPC_AVAILABLE:
            try:
                grpc_side = GrpcSide.SIDE_BUY if side.is_buy() else GrpcSide.SIDE_SELL
                grpc_type = GrpcOrderType.ORDER_TYPE_LIMIT if order_type == OrderType.LIMIT else GrpcOrderType.ORDER_TYPE_MARKET

                order_kwargs = {
                    "account_id": self.client_id,
                    "symbol": symbol,
                    "quantity": ProtoDecimal(value=str(adj_quantity)),
                    "side": grpc_side,
                    "type": grpc_type,
                    "time_in_force": GrpcTimeInForce.TIME_IN_FORCE_DAY,
                    "client_order_id": cid,
                }
                if order_type == OrderType.LIMIT:
                    if price is None or price <= 0:
                        cur_p = self.get_ticker_price(clean)
                        if cur_p and cur_p > 0:
                            price = cur_p
                    if price is not None and price > 0:
                        price = adjust_price_to_step_decimal(price, price_step, scale)
                        order_kwargs["limit_price"] = ProtoDecimal(value=f"{price:.{scale}f}")

                req = GrpcOrder(**order_kwargs)
                state = self._grpc_client.orders.PlaceOrder(req)
                self.invalidate_price_cache()
                oid = str(getattr(state, "order_id", "") or cid).strip()
                self.record_order_mapping(oid, cid)
                if raw_cid and raw_cid != cid:
                    self.record_order_mapping(oid, raw_cid)
                mapped_status = _map_grpc_order_status(getattr(state, "status", None))
                if mapped_status == OrderStatus.UNKNOWN:
                    mapped_status = OrderStatus.NEW
                exec_qty = _proto_decimal_to_float(getattr(state, "executed_quantity", None), 0.0)
                err_desc = _extract_order_state_error(state)

                if mapped_status == OrderStatus.REJECTED:
                    diag_err = _format_finam_order_error(err_desc) if err_desc else ""
                    logger.error(
                        f"❌ [Финам gRPC] Заявка {side.value} {adj_quantity} {clean} отклонена биржей/шлюзом "
                        f"[ID: {oid}]: {diag_err or state.status}"
                    )
                    return OrderResult(
                        success=False,
                        order_id=oid,
                        client_order_id=cid,
                        status=OrderStatus.REJECTED,
                        executed_qty=exec_qty,
                        avg_price=0.0,
                        error_message=diag_err or f"Заявка отклонена ({state.status})",
                        broker=self._broker_id,
                        raw_data={
                            "order_id": oid,
                            "client_order_id": cid,
                            "status": state.status,
                            "status_description": err_desc,
                            "knur_666": _is_finam_knur_666_error(err_desc),
                        },
                    )

                # Для рыночных заявок (MARKET) шлюз Финам в PlaceOrder возвращает статус NEW и executed_quantity=0.
                # Дожидаемся фактического сведения сделки в стакане и получения реальной цены из SubscribeTrades / GetOrder.
                trade_qty, cached_avg_p, _ = self.get_cached_order_trade_stats(oid)
                if order_type == OrderType.MARKET and (not mapped_status.is_filled() or cached_avg_p <= 0):
                    wait_deadline = time_module.time() + 3.5
                    while time_module.time() < wait_deadline:
                        time_module.sleep(0.25)
                        trade_qty, cached_avg_p, _ = self.get_cached_order_trade_stats(oid)
                        polled = self.get_order_status(oid, client_order_id=cid)
                        if polled:
                            if polled.status != OrderStatus.UNKNOWN:
                                mapped_status = polled.status
                            if polled.executed_qty and polled.executed_qty > exec_qty:
                                exec_qty = polled.executed_qty
                            if polled.avg_price and polled.avg_price > 0 and cached_avg_p <= 0:
                                cached_avg_p = polled.avg_price
                            if mapped_status == OrderStatus.REJECTED:
                                return polled
                        if trade_qty > exec_qty:
                            exec_qty = trade_qty
                        if mapped_status.is_filled() and cached_avg_p > 0:
                            break

                self.invalidate_price_cache()
                fresh_quote_p = 0.0
                if cached_avg_p <= 0 and (mapped_status.is_filled() or order_type == OrderType.MARKET):
                    fresh_quote_p = self.get_ticker_price(clean) or 0.0

                eff_price = cached_avg_p or price or fresh_quote_p
                if mapped_status.is_filled() and exec_qty <= 0:
                    exec_qty = float(adj_quantity)

                logger.info(
                    f"⚡ [Финам gRPC] Заявка {side.value} {adj_quantity} {clean} принята! "
                    f"[order_id: {oid}, client_order_id: {cid}, статус: {mapped_status.value}, цена: {eff_price:.2f} ₽]"
                )
                return OrderResult(
                    success=True,
                    order_id=oid,
                    client_order_id=cid,
                    status=mapped_status,
                    executed_qty=exec_qty,
                    avg_price=eff_price,
                    broker=self._broker_id,
                    raw_data={"order_id": oid, "client_order_id": cid, "status": state.status, "status_description": err_desc}
                )
            except Exception as e:
                raw_err_msg = str(e)
                clean_err = _extract_clean_grpc_error(e)
                diag_err = _format_finam_order_error(clean_err)
                logger.error(f"❌ [Финам gRPC] Ошибка PlaceOrder: {diag_err}")
                if ("NOT_FOUND" in raw_err_msg or "not found" in raw_err_msg.lower()) and self._handle_account_not_found(self.client_id):
                    logger.warning(f"🔄 [Финам gRPC] Повтор отправки заявки со скорректированным счетом {self.client_id}...")
                    order_kwargs["account_id"] = self.client_id
                    try:
                        req = GrpcOrder(**order_kwargs)
                        state = self._grpc_client.orders.PlaceOrder(req)
                        oid = str(getattr(state, "order_id", "") or cid).strip()
                        self.record_order_mapping(oid, cid)
                        if raw_cid and raw_cid != cid:
                            self.record_order_mapping(oid, raw_cid)
                        mapped_status = _map_grpc_order_status(getattr(state, "status", None))
                        if mapped_status == OrderStatus.UNKNOWN:
                            mapped_status = OrderStatus.NEW
                        exec_qty = _proto_decimal_to_float(getattr(state, "executed_quantity", None), 0.0)
                        err_desc = _extract_order_state_error(state)
                        if mapped_status == OrderStatus.REJECTED:
                            diag_desc = _format_finam_order_error(err_desc) if err_desc else ""
                            return OrderResult(
                                success=False,
                                order_id=oid,
                                client_order_id=cid,
                                status=OrderStatus.REJECTED,
                                executed_qty=exec_qty,
                                error_message=diag_desc or f"Заявка отклонена ({state.status})",
                                broker=self._broker_id,
                                raw_data={
                                    "order_id": oid,
                                    "client_order_id": cid,
                                    "status": state.status,
                                    "knur_666": _is_finam_knur_666_error(err_desc),
                                },
                            )
                        logger.info(f"⚡ [Финам gRPC] Заявка {side.value} {adj_quantity} {clean} отправлена! [ID: {oid}]")
                        return OrderResult(
                            success=True,
                            order_id=oid,
                            client_order_id=cid,
                            status=mapped_status,
                            executed_qty=exec_qty,
                            avg_price=price or 0.0,
                            broker=self._broker_id,
                            raw_data={"order_id": oid, "client_order_id": cid, "status": state.status}
                        )
                    except Exception as retry_err:
                        raw_err_msg = str(retry_err)
                        clean_err = _extract_clean_grpc_error(retry_err)
                        diag_err = _format_finam_order_error(clean_err)
                        logger.error(f"❌ [Финам gRPC] Повторная ошибка PlaceOrder: {diag_err}")

                # Если ошибка сетевая/gRPC недоступен — пробуем REST fallback
                if "UNAVAILABLE" in raw_err_msg or "DeadlineExceeded" in raw_err_msg or "DEADLINE_EXCEEDED" in raw_err_msg:
                    logger.warning("[Финам Adapter] Повтор отправки через резервный REST...")
                else:
                    return OrderResult(
                        success=False,
                        order_id="",
                        client_order_id=cid,
                        status=OrderStatus.REJECTED,
                        error_message=diag_err if _is_finam_knur_666_error(clean_err) else f"Ошибка Финам gRPC: {diag_err}",
                        broker=self._broker_id,
                        raw_data={"knur_666": _is_finam_knur_666_error(clean_err)} if _is_finam_knur_666_error(clean_err) else None,
                    )

        # 2. Резервный путь: отправка через REST POST /v1/accounts/{id}/orders
        side_val = "SIDE_BUY" if side.is_buy() else "SIDE_SELL"
        type_val = "ORDER_TYPE_LIMIT" if order_type == OrderType.LIMIT else "ORDER_TYPE_MARKET"
        payload: Dict[str, Any] = {
            "symbol": symbol,
            "quantity": {"value": str(adj_quantity)},
            "side": side_val,
            "type": type_val,
            "time_in_force": "TIME_IN_FORCE_DAY",
            "client_order_id": cid
        }
        if order_type == OrderType.LIMIT:
            if price is None or price <= 0:
                cur_p = self.get_ticker_price(clean)
                if cur_p and cur_p > 0:
                    price = cur_p
            if price is not None and price > 0:
                price = adjust_price_to_step_decimal(price, price_step, scale)
                payload["limit_price"] = {"value": f"{price:.{scale}f}"}

        for rest_attempt in range(2):
            try:
                resp = self._request_api(
                    "POST",
                    f"accounts/{self.client_id}/orders",
                    json_data=payload,
                    timeout=10,
                    extra_headers={"Connection": "close"}
                )
                if resp is None:
                    network_err = f"Ошибка сети Финам REST: {self._last_error or 'разрыв соединения'}"
                    return OrderResult(
                        success=False,
                        order_id="",
                        client_order_id=cid,
                        status=OrderStatus.REJECTED,
                        error_message=network_err,
                        broker=self._broker_id
                    )

                if resp.status_code == 200:
                    res = resp.json() if resp.text.strip() else {}
                    oid = str(res.get("order_id") or res.get("orderId") or cid).strip()
                    self.record_order_mapping(oid, cid)
                    if raw_cid and raw_cid != cid:
                        self.record_order_mapping(oid, raw_cid)
                    mapped_st = _map_grpc_order_status(res.get("status"))
                    if mapped_st == OrderStatus.UNKNOWN:
                        mapped_st = OrderStatus.NEW
                    err_desc = str(res.get("status_description") or res.get("message") or "").strip()
                    if mapped_st == OrderStatus.REJECTED:
                        diag_desc = _format_finam_order_error(err_desc) if err_desc else ""
                        return OrderResult(
                            success=False,
                            order_id=oid,
                            client_order_id=cid,
                            status=OrderStatus.REJECTED,
                            error_message=diag_desc or "Заявка отклонена (REST)",
                            broker=self._broker_id,
                            raw_data=res,
                        )
                    logger.info(f"⚡ [Финам REST] Заявка {side.value} {adj_quantity} {clean} отправлена! [ID: {oid}]")
                    return OrderResult(
                        success=True,
                        order_id=oid,
                        client_order_id=cid,
                        status=mapped_st,
                        executed_qty=_to_decimal(res.get("executed_quantity"), 0.0),
                        avg_price=price or 0.0,
                        broker=self._broker_id,
                        raw_data=res
                    )
                elif resp.status_code == 404 and rest_attempt == 0 and self._handle_account_not_found(self.client_id):
                    logger.warning(f"🔄 [Финам REST] Повтор отправки со скорректированным счетом {self.client_id}...")
                    continue
                else:
                    err_msg = ""
                    try:
                        err_json = resp.json()
                        msg = err_json.get("message") or err_json.get("error") or err_json.get("description")
                        err_msg = str(msg) if msg else resp.text[:200]
                    except Exception:
                        err_msg = resp.text[:200]
                    diag_rest = _format_finam_order_error(err_msg)
                    return OrderResult(
                        success=False,
                        order_id="",
                        client_order_id=cid,
                        status=OrderStatus.REJECTED,
                        error_message=diag_rest if _is_finam_knur_666_error(err_msg) else f"Ошибка Финам REST ({resp.status_code}): {diag_rest}",
                        broker=self._broker_id,
                        raw_data={"knur_666": True} if _is_finam_knur_666_error(err_msg) else None,
                    )
            except Exception as e:
                return OrderResult(
                    success=False,
                    order_id="",
                    client_order_id=cid,
                    status=OrderStatus.REJECTED,
                    error_message=str(e),
                    broker=self._broker_id
                )

    def cancel_order(self, order_id: str, client_order_id: Optional[str] = None) -> bool:
        """
        Отмена активной заявки через gRPC OrdersService.CancelOrder (с REST fallback).
        Автоматически разрешает client_order_id в системный биржевой order_id Финам.
        Возвращает True, если заявка перешла в CANCELED / PENDING_CANCEL (или уже была снята).
        Возвращает False, если заявка уже успела исполниться (FILLED/EXECUTED) или отмена отклонена.
        """
        if not self.authenticate() or not self.client_id or not (order_id or client_order_id):
            return False

        target_oid = self._resolve_exchange_order_id(order_id, client_order_id)
        if not target_oid:
            return False

        cancel_accepted_keywords = (
            "CANCELED",
            "CANCELLED",
            "PENDING_CANCEL",
            "DONE_FOR_DAY",
            "EXPIRED",
            "REPLACED",
            "DISABLED",
        )

        # 1. Попытка через ведущий gRPC OrdersService.CancelOrder
        if self._use_grpc and self._grpc_client and GRPC_AVAILABLE:
            try:
                req = CancelOrderRequest(account_id=self.client_id, order_id=target_oid)
                state = self._grpc_client.orders.CancelOrder(req)
                raw_st_name = _get_grpc_order_status_name(getattr(state, "status", None)) if state else "ORDER_STATUS_CANCELED"
                st_mapped = _map_grpc_order_status(getattr(state, "status", None)) if state else OrderStatus.CANCELLED
                if any(k in raw_st_name for k in cancel_accepted_keywords) or st_mapped == OrderStatus.CANCELLED:
                    logger.info(
                        f"🛑 [Финам gRPC] Заявка {target_oid} (client_id={client_order_id or order_id}) "
                        f"принята к отмене / отменена (статус={raw_st_name or st_mapped.value})"
                    )
                    return True
                if st_mapped in (OrderStatus.FILLED, OrderStatus.REJECTED):
                    logger.warning(
                        f"⚠️ [Финам gRPC] Заявка {target_oid} не может быть отменена: "
                        f"текущий статус на бирже {raw_st_name} ({st_mapped.value})"
                    )
                    return False
                logger.info(
                    f"🛑 [Финам gRPC] Запрос отмены заявки {target_oid} выполнен (статус={raw_st_name or st_mapped.value})"
                )
                return True
            except Exception as e:
                err_str = str(e).lower()
                if "already" in err_str or "canceled" in err_str or "cancelled" in err_str:
                    return True
                if "filled" in err_str or "executed" in err_str:
                    return False
                logger.debug(f"[Финам gRPC] Ошибка CancelOrder({target_oid}): {e}")

        # 2. Резерв через REST DELETE /v1/accounts/{account_id}/orders/{order_id}
        try:
            resp = self._request_api("DELETE", f"accounts/{self.client_id}/orders/{target_oid}", timeout=10)
            if resp and resp.status_code == 200:
                if resp.text and resp.text.strip():
                    try:
                        data = resp.json()
                        if isinstance(data, dict) and data.get("status"):
                            raw_rest_st = _get_grpc_order_status_name(data.get("status"))
                            mapped_rest_st = _map_grpc_order_status(data.get("status"))
                            if mapped_rest_st in (OrderStatus.FILLED, OrderStatus.REJECTED) and not any(
                                k in raw_rest_st for k in cancel_accepted_keywords
                            ):
                                logger.warning(
                                    f"⚠️ [Финам REST] Заявка {target_oid} не отменена (статус={raw_rest_st})"
                                )
                                return False
                    except Exception:
                        pass
                return True
            return False
        except Exception:
            return False

    def _build_order_result_from_grpc_state(
        self,
        state: Any,
        fallback_order_id: str,
        fallback_client_order_id: Optional[str] = None,
    ) -> OrderResult:
        """Конвертирует protobuf OrderState в унифицированный OrderResult с учетом сделок из SubscribeTrades."""
        oid = str(getattr(state, "order_id", "") or fallback_order_id).strip()
        ord_msg = getattr(state, "order", None)
        cid = str(
            getattr(ord_msg, "client_order_id", "")
            or self._order_to_client_id.get(oid)
            or fallback_client_order_id
            or oid
        ).strip()
        self.record_order_mapping(oid, cid)

        status = _map_grpc_order_status(getattr(state, "status", None))
        exec_qty = _proto_decimal_to_float(getattr(state, "executed_quantity", None), 0.0)
        trade_qty, trade_avg_price, trade_comm = self.get_cached_order_trade_stats(oid)
        if trade_qty > exec_qty:
            exec_qty = trade_qty

        avg_p = trade_avg_price
        if avg_p <= 0 and ord_msg and getattr(ord_msg, "limit_price", None):
            avg_p = _proto_decimal_to_float(ord_msg.limit_price, 0.0)
        if avg_p <= 0 and status in (OrderStatus.FILLED, OrderStatus.PARTIALLY_FILLED):
            sym_ticker = str(getattr(ord_msg, "symbol", "") or "").split("@")[0].strip().upper() if ord_msg else ""
            cached_exec_p = self.get_cached_stream_price(sym_ticker or None, max_age=2.0)
            if cached_exec_p and cached_exec_p > 0:
                avg_p = float(cached_exec_p)

        err_desc = _extract_order_state_error(state)
        res = OrderResult(
            success=True,
            order_id=oid,
            client_order_id=cid,
            status=status,
            executed_qty=exec_qty,
            avg_price=avg_p,
            error_message=err_desc if status == OrderStatus.REJECTED else None,
            broker=self._broker_id,
            raw_data={
                "order_id": oid,
                "client_order_id": cid,
                "status": getattr(state, "status", None),
                "status_description": err_desc,
                "commission": trade_comm,
            },
        )
        setattr(res, "commission", trade_comm)
        return res

    def get_order_status(self, order_id: str, client_order_id: Optional[str] = None) -> Optional[OrderResult]:
        """
        Проверка статуса заявки через gRPC OrdersService.GetOrder (с fallback на gRPC GetOrders и REST).
        Корректно разрешает как биржевой order_id, так и клиентский client_order_id.
        """
        if not self.authenticate() or not self.client_id or not (order_id or client_order_id):
            return None

        clean_id = str(order_id or "").strip()
        c_target = str(client_order_id or clean_id).strip()
        norm_clean = self._normalize_client_order_id(clean_id)
        norm_c_target = self._normalize_client_order_id(c_target)
        cid_candidates = {x for x in (clean_id, c_target, norm_clean, norm_c_target) if x}
        target_oid = self._resolve_exchange_order_id(clean_id, c_target)

        # 1. Основной путь: gRPC OrdersService.GetOrder по системному order_id
        if self._use_grpc and self._grpc_client and GRPC_AVAILABLE:
            if target_oid:
                try:
                    req = GetOrderRequest(account_id=self.client_id, order_id=target_oid)
                    state = self._grpc_client.orders.GetOrder(req)
                    if state:
                        return self._build_order_result_from_grpc_state(state, target_oid, c_target)
                except Exception as e:
                    logger.debug(f"[Финам gRPC] GetOrder({target_oid}) fallback к GetOrders: {e}")

            # 1b. Резервный поиск внутри gRPC через OrdersService.GetOrders (по order_id или client_order_id)
            try:
                orders_resp = self._grpc_client.orders.GetOrders(OrdersRequest(account_id=self.client_id))
                for st in getattr(orders_resp, "orders", []):
                    st_oid = str(getattr(st, "order_id", "") or "").strip()
                    st_cid = str(getattr(getattr(st, "order", None), "client_order_id", "") or "").strip()
                    if st_oid and st_cid:
                        self.record_order_mapping(st_oid, st_cid)
                    if (
                        (target_oid and st_oid == target_oid)
                        or (st_oid and st_oid in cid_candidates)
                        or (st_cid and st_cid in cid_candidates)
                    ):
                        return self._build_order_result_from_grpc_state(st, st_oid or target_oid, c_target)
            except Exception as e:
                logger.debug(f"[Финам gRPC] GetOrders fallback error: {e}")

        # 2. Резерв через REST
        data = None
        if target_oid:
            try:
                resp = self._request_api("GET", f"accounts/{self.client_id}/orders/{target_oid}", timeout=8)
                if resp and resp.status_code == 200 and resp.text.strip():
                    data = resp.json()
            except Exception:
                pass

        if not data or not isinstance(data, dict):
            try:
                resp = self._request_api("GET", f"accounts/{self.client_id}/orders", timeout=10)
                if resp and resp.status_code == 200 and resp.text.strip():
                    raw_json = resp.json()
                    orders = raw_json.get("orders", []) if isinstance(raw_json, dict) else (raw_json if isinstance(raw_json, list) else [])
                    for o in (orders if isinstance(orders, list) else []):
                        if not isinstance(o, dict):
                            continue
                        oid = str(o.get("order_id") or o.get("orderId") or "").strip()
                        ord_nested = o.get("order") if isinstance(o.get("order"), dict) else {}
                        cid = str(
                            o.get("client_order_id")
                            or o.get("clientOrderId")
                            or ord_nested.get("client_order_id")
                            or ""
                        ).strip()
                        if oid and cid:
                            self.record_order_mapping(oid, cid)
                        if (
                            (target_oid and oid == target_oid)
                            or (oid and oid in cid_candidates)
                            or (cid and cid in cid_candidates)
                        ):
                            data = o
                            break
            except Exception:
                pass

        if not data or not isinstance(data, dict):
            return None

        oid_str = str(data.get("order_id") or data.get("orderId") or target_oid or clean_id).strip()
        ord_nested = data.get("order") if isinstance(data.get("order"), dict) else {}
        cid_str = str(
            client_order_id
            or data.get("client_order_id")
            or ord_nested.get("client_order_id")
            or self._order_to_client_id.get(oid_str)
            or clean_id
        ).strip()
        self.record_order_mapping(oid_str, cid_str)

        status = _map_grpc_order_status(data.get("status"))
        exec_qty = _to_decimal(data.get("executed_quantity") or data.get("filled_quantity") or 0.0)
        trade_qty, trade_avg_p, trade_comm = self.get_cached_order_trade_stats(oid_str)
        if trade_qty > exec_qty:
            exec_qty = trade_qty

        avg_p = (
            trade_avg_p
            or _to_decimal(data.get("average_price") or data.get("price") or ord_nested.get("limit_price") or 0.0)
        )
        if avg_p <= 0 and status in (OrderStatus.FILLED, OrderStatus.PARTIALLY_FILLED):
            sym_ticker = str(data.get("symbol") or ord_nested.get("symbol") or "").split("@")[0].strip().upper()
            cached_exec_p = self.get_cached_stream_price(sym_ticker or None, max_age=15.0)
            if cached_exec_p and cached_exec_p > 0:
                avg_p = float(cached_exec_p)

        err_desc = str(
            data.get("status_description")
            or data.get("statusDescription")
            or data.get("reject_reason")
            or data.get("message")
            or ""
        ).strip()

        res = OrderResult(
            success=True,
            order_id=oid_str,
            client_order_id=cid_str,
            status=status,
            executed_qty=exec_qty,
            avg_price=avg_p,
            error_message=err_desc if status == OrderStatus.REJECTED else None,
            broker=self._broker_id,
            raw_data=data
        )
        setattr(res, "commission", trade_comm)
        return res

    def get_active_orders(self, ticker: Optional[str] = None) -> List[OrderResult]:
        """
        Получение списка ТОЛЬКО активных заявок (NEW, PARTIALLY_FILLED, PENDING)
        через gRPC OrdersService.GetOrders или REST.
        Исключает уже исполненные (FILLED), отмененные (CANCELLED) и отклоненные (REJECTED) ордера.
        """
        if not self.authenticate() or not self.client_id:
            return []

        clean = (ticker or "").split("@")[0].strip().upper()
        active_statuses = (OrderStatus.NEW, OrderStatus.PARTIALLY_FILLED, OrderStatus.PENDING)

        # 1. Попытка через ведущий gRPC OrdersService.GetOrders
        if self._use_grpc and self._grpc_client and GRPC_AVAILABLE:
            try:
                orders_resp = self._grpc_client.orders.GetOrders(OrdersRequest(account_id=self.client_id))
                results: List[OrderResult] = []
                for st in getattr(orders_resp, "orders", []):
                    ord_msg = getattr(st, "order", None)
                    oid = str(getattr(st, "order_id", "") or "").strip()
                    cid = str(getattr(ord_msg, "client_order_id", "") or oid).strip()
                    if oid and cid:
                        self.record_order_mapping(oid, cid)
                    sym = str(getattr(ord_msg, "symbol", "") or "").split("@")[0].strip().upper()
                    if clean and sym and sym != clean:
                        continue
                    status = _map_grpc_order_status(getattr(st, "status", None))
                    if status not in active_statuses:
                        continue
                    results.append(self._build_order_result_from_grpc_state(st, oid, cid))
                return results
            except Exception as e:
                logger.debug(f"[Финам gRPC] GetOrders error: {e}")

        # 2. Резерв через REST
        try:
            resp = self._request_api("GET", f"accounts/{self.client_id}/orders", timeout=10)
            if resp and resp.status_code == 200 and resp.text.strip():
                data = resp.json()
                orders = data.get("orders", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
                results = []
                for o in (orders if isinstance(orders, list) else []):
                    if not isinstance(o, dict):
                        continue
                    ord_nested = o.get("order") if isinstance(o.get("order"), dict) else {}
                    oid = str(o.get("order_id") or o.get("orderId") or "").strip()
                    cid = str(o.get("client_order_id") or ord_nested.get("client_order_id") or oid).strip()
                    if oid and cid:
                        self.record_order_mapping(oid, cid)
                    raw_sym = str(o.get("symbol") or ord_nested.get("symbol") or "").split("@")[0].strip().upper()
                    if clean and raw_sym and raw_sym != clean:
                        continue
                    status = _map_grpc_order_status(o.get("status"))
                    if status not in active_statuses:
                        continue
                    exec_qty = _to_decimal(o.get("executed_quantity") or o.get("filled_quantity") or 0.0)
                    avg_p = _to_decimal(o.get("average_price") or o.get("price") or ord_nested.get("limit_price") or 0.0)
                    results.append(OrderResult(
                        success=True,
                        order_id=oid,
                        client_order_id=cid,
                        status=status,
                        executed_qty=exec_qty,
                        avg_price=avg_p,
                        broker=self._broker_id,
                        raw_data=o
                    ))
                return results
        except Exception:
            pass

        return []

    def get_trading_schedule(self, ticker: str, class_code: Optional[str] = None) -> Optional[Dict[str, Any]]:
        """Запрашивает расписание торгов инструмента через gRPC AssetsService.Schedule или REST."""
        if not self.authenticate():
            return None
        clean = ticker.split("@")[0].strip().upper()
        symbol = self.resolve_symbol(ticker, class_code)

        if not hasattr(self, "_schedule_cache"):
            self._schedule_cache = {}

        now_ts = time_module.time()
        cache_key = f"{clean}:{symbol}"
        cached = self._schedule_cache.get(cache_key)
        if cached and (now_ts - cached[0] < 60.0):
            return cached[1]

        # 1. Попытка через gRPC AssetsService.Schedule
        if self._use_grpc and self._grpc_client and GRPC_AVAILABLE:
            try:
                sch_resp = self._grpc_client.assets.Schedule(ScheduleRequest(symbol=symbol))
                if sch_resp:
                    sessions = []
                    for s in getattr(sch_resp, "sessions", []):
                        st_dt = None
                        et_dt = None
                        interval = getattr(s, "interval", None)
                        start_pb = getattr(s, "start", None) or (getattr(interval, "start_time", None) if interval else None) or getattr(s, "start_time", None)
                        end_pb = getattr(s, "end", None) or (getattr(interval, "end_time", None) if interval else None) or getattr(s, "end_time", None)
                        if start_pb and hasattr(start_pb, "ToDatetime"):
                            st_dt = start_pb.ToDatetime().replace(tzinfo=timezone.utc)
                        if end_pb and hasattr(end_pb, "ToDatetime"):
                            et_dt = end_pb.ToDatetime().replace(tzinfo=timezone.utc)
                        raw_type = getattr(s, "type", None) or getattr(s, "trading_session_type", None) or getattr(s, "status", None)
                        s_type = str(getattr(raw_type, "name", raw_type) or "").strip().upper()
                        sessions.append({
                            "type": s_type,
                            "start": st_dt.isoformat() if st_dt else "",
                            "end": et_dt.isoformat() if et_dt else ""
                        })
                    res = {"symbol": symbol, "sessions": sessions}
                    self._schedule_cache[cache_key] = (now_ts, res)
                    return res
            except Exception:
                pass

        # 2. Резерв через REST
        try:
            resp = self._request_api("GET", f"assets/{symbol}/schedule", timeout=6)
            if resp and resp.status_code == 200:
                data = resp.json()
                self._schedule_cache[cache_key] = (now_ts, data)
                return data
        except Exception:
            pass

        return cached[1] if cached else None

    def _normalize_schedule_data(self, sched: Optional[Dict[str, Any]], now_utc: Optional[datetime] = None) -> List[Dict[str, Any]]:
        if not sched or not isinstance(sched, dict):
            return []
        ref_utc = now_utc or datetime.now(timezone.utc)
        sessions = sched.get("sessions") or sched.get("schedule", []) or []
        closed_markers = ("CLOSED", "NON_TRADING", "HALT", "STANDBY", "NOT_AVAILABLE", "NIGHT")
        clearing_markers = ("CLEARING", "BREAK", "PAUSE")
        norm: List[Dict[str, Any]] = []
        for s in sessions:
            if not isinstance(s, dict):
                continue
            s_type = str(
                s.get("type")
                or s.get("tradingSessionType")
                or s.get("status")
                or s.get("tradingSessionStatus")
                or ""
            ).strip().upper()
            interval = s.get("interval") if isinstance(s.get("interval"), dict) else {}
            st_str = s.get("start") or s.get("startDate") or s.get("start_time") or interval.get("start_time") or interval.get("startTime")
            et_str = s.get("end") or s.get("endDate") or s.get("end_time") or interval.get("end_time") or interval.get("endTime")
            st_dt = parse_broker_datetime(st_str, now_utc=ref_utc, default_tz=MSK_TZ)
            et_dt = parse_broker_datetime(et_str, now_utc=ref_utc, default_tz=MSK_TZ)
            if not st_dt or not et_dt:
                continue
            if et_dt < st_dt:
                et_dt = et_dt + timedelta(days=1)
            is_closed = any(m in s_type for m in closed_markers)
            is_clearing = any(m in s_type for m in clearing_markers)
            norm.append({
                "start": st_dt,
                "end": et_dt,
                "status": "CLOSED" if is_closed else "OPEN",
                "type": s_type or "OPEN",
                "is_clearing": is_clearing,
            })
        return norm

    def get_normalized_schedule(self, ticker: str, class_code: Optional[str] = None) -> Optional[Dict[str, Any]]:
        clean = (ticker or "SBER").split("@")[0].strip().upper()
        eff_cc = self._resolve_class_code(ticker, class_code)
        sched = self.get_trading_schedule(clean, eff_cc)
        if not sched or not isinstance(sched, dict):
            return None
        return {"sessions": self._normalize_schedule_data(sched)}

    def get_trading_availability(
        self,
        ticker: Optional[str] = None,
        order_type: str = "market",
        class_code: Optional[str] = None,
    ) -> TradingSessionAvailability:
        """Проверяет доступность торговой сессии Финам (TQBR и FORTS @RTSX) в UTC/МСК с учётом клиринга и вечерней сессии."""
        clean = (ticker or "SBER").split("@")[0].strip().upper()
        eff_cc = self._resolve_class_code(ticker, class_code)
        is_futures = is_futures_class_code(eff_cc)
        is_market = (order_type or "market").strip().lower() == "market"

        now_utc = datetime.now(timezone.utc)
        win_key, mkt_win, lim_win, win_label = classify_market_msk_window(now_utc, class_code=eff_cc)

        sched = self.get_trading_schedule(clean, eff_cc)
        norm_sessions = self._normalize_schedule_data(sched, now_utc=now_utc)

        if not lim_win:
            return TradingSessionAvailability(
                available=False,
                reason=f"Финам Trade API: перерыв торгов — {win_label}",
                market_available=False,
                limit_available=False,
                session_key=win_key,
                sessions=norm_sessions,
            )

        for s in norm_sessions:
            if s["start"] <= now_utc <= s["end"]:
                s_type = s["type"]
                if s["status"] == "CLOSED":
                    return TradingSessionAvailability(
                        available=False,
                        reason=f"Финам Trade API: неторговый период ({s_type})",
                        market_available=False,
                        limit_available=False,
                        session_key=f"{win_key}:CLOSED",
                        sessions=norm_sessions,
                    )
                is_clearing = bool(s.get("is_clearing"))
                if is_clearing and is_futures:
                    return TradingSessionAvailability(
                        available=False,
                        reason=f"Финам Trade API: клиринг FORTS ({s_type}) — подача заявок приостановлена",
                        market_available=False,
                        limit_available=False,
                        session_key=f"{win_key}:CLEARING",
                        sessions=norm_sessions,
                    )
                if is_clearing and ("CLEARING" not in win_key and "CLEARING" not in s_type):
                    return TradingSessionAvailability(
                        available=False,
                        reason=f"Финам Trade API: приостановка торгов ({s_type})",
                        market_available=False,
                        limit_available=False,
                        session_key=f"{win_key}:BREAK",
                        sessions=norm_sessions,
                    )
                is_auction = any(k in s_type.lower() for k in ("аукцион", "auction"))
                is_evening = ":EVENING" in win_key
                block_evening_mkt = is_evening and not is_futures
                eff_mkt = bool(mkt_win and not is_auction and not is_clearing and not block_evening_mkt)
                eff_lim = bool(lim_win)
                avail = eff_mkt if is_market else eff_lim
                if not eff_mkt:
                    reason = (
                        f"Финам Trade API: '{s_type}' ({win_label}) — рыночные заявки недоступны, разрешены только лимитные"
                        if is_market
                        else f"Финам Trade API: '{s_type}' ({win_label}) — лимитные заявки разрешены"
                    )
                else:
                    reason = f"Финам Trade API: торговая сессия ({s_type})"
                return TradingSessionAvailability(
                    available=avail,
                    reason=reason,
                    market_available=eff_mkt,
                    limit_available=eff_lim,
                    session_key=win_key,
                    sessions=norm_sessions,
                )

        # Fallback: пропуск вечерней сессии/клиринга в ответе Финам или недоступность расписания -> MOEX ISS + МСК окна
        try:
            from ..utils import get_moex_trading_status
        except ImportError:
            try:
                from utils import get_moex_trading_status
            except ImportError:
                get_moex_trading_status = None

        if get_moex_trading_status:
            moex_st, moex_sess = get_moex_trading_status(clean, eff_cc)
            if moex_st == "N":
                return TradingSessionAvailability(
                    available=False,
                    reason="MOEX ISS: торги закрыты (статус N)",
                    market_available=False,
                    limit_available=False,
                    session_key=f"{win_key}:CLOSED",
                    sessions=norm_sessions,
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
                    sessions=norm_sessions,
                )
            if moex_st == "T":
                avail = mkt_win if is_market else lim_win
                return TradingSessionAvailability(
                    available=avail,
                    reason=(
                        f"MOEX ISS: {win_label} — разрешены только лимитные заявки"
                        if not mkt_win
                        else f"MOEX ISS: торги активны (статус T, сессия {moex_sess or '1'})"
                    ),
                    market_available=mkt_win,
                    limit_available=lim_win,
                    session_key=win_key,
                    sessions=norm_sessions,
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
            sessions=norm_sessions,
        )

    def is_trading_available(
        self,
        ticker: Optional[str] = None,
        order_type: str = "market",
        class_code: Optional[str] = None,
    ) -> Tuple[bool, str]:
        res = self.get_trading_availability(ticker, order_type=order_type, class_code=class_code)
        return res.available, res.reason
