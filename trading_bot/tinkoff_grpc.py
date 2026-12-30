# -*- coding: utf-8 -*-
"""
T-Bank (T-Invest API v1) Native gRPC Client & Protobuf Wire Codec
Спецификация протокола: https://developer.tbank.ru/invest/intro/developer/protocols/grpc
Пакет контрактов: tinkoff.public.invest.api.contract.v1

Обеспечивает:
1. Нативное взаимодействие по протоколу gRPC (HTTP/2 + Protocol Buffers v3) через порт 443:
   - Боевой контур: invest-public-api.tbank.ru:443 (резерв: invest-public-api.tinkoff.ru:443)
   - Песочница: sandbox-invest-public-api.tbank.ru:443
2. Независимую от версий генератора protoc бинарную сериализацию/десериализацию Protobuf v3
   для всех сервисов T-Invest API:
   - UsersService (GetAccounts)
   - InstrumentsService (FindInstrument, GetInstrumentBy, TradingSchedules)
   - OperationsService (GetPositions, GetPortfolio)
   - MarketDataService (GetLastPrices, GetCandles, GetTradingStatus, GetOrderBook)
   - OrdersService (PostOrder, CancelOrder, GetOrderState, GetOrders)
   - MarketDataStreamService (MarketDataStream — двунаправленный поток свечей, тиков, стакана)
   - OrdersStreamService (TradesStream — поток сделок по заявкам)
3. Извлечение метаданных ответа gRPC (x-tracking-id, x-ratelimit-remaining, x-ratelimit-reset, message).
"""

import logging
import os
import queue
import ssl
import struct
import threading
import time
from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple

_SYSTEM_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt"
if os.path.exists(_SYSTEM_CA_BUNDLE):
    os.environ.setdefault("GRPC_DEFAULT_SSL_ROOTS_FILE_PATH", _SYSTEM_CA_BUNDLE)

try:
    import grpc
    GRPC_AVAILABLE = True
except ImportError:
    grpc = None
    GRPC_AVAILABLE = False

logger = logging.getLogger("TinkoffGrpc")


# =====================================================================
# 1. КОНСТАНТЫ И ЭНУМЕРАЦИИ ПРОТОКОЛА T-INVEST API V1
# =====================================================================

PACKAGE = "tinkoff.public.invest.api.contract.v1"

PROD_GRPC_TARGETS = [
    "invest-public-api.tbank.ru:443",
    "invest-public-api.tinkoff.ru:443",
]
SANDBOX_GRPC_TARGET = "sandbox-invest-public-api.tbank.ru:443"

APP_NAME_DEFAULT = "botik.martingale"

# Enum: InstrumentIdType
INSTRUMENT_ID_UNSPECIFIED = 0
INSTRUMENT_ID_TYPE_FIGI = 1
INSTRUMENT_ID_TYPE_TICKER = 2
INSTRUMENT_ID_TYPE_UID = 3
INSTRUMENT_ID_TYPE_POSITION_UID = 4

# Enum: SecurityTradingStatus
SECURITY_TRADING_STATUS_MAP = {
    0: "SECURITY_TRADING_STATUS_UNSPECIFIED",
    1: "SECURITY_TRADING_STATUS_NOT_AVAILABLE_FOR_TRADING",
    2: "SECURITY_TRADING_STATUS_OPENING_PERIOD",
    3: "SECURITY_TRADING_STATUS_CLOSING_PERIOD",
    4: "SECURITY_TRADING_STATUS_BREAK_IN_TRADING",
    5: "SECURITY_TRADING_STATUS_NORMAL_TRADING",
    6: "SECURITY_TRADING_STATUS_CLOSING_AUCTION",
    7: "SECURITY_TRADING_STATUS_DARK_POOL_AUCTION",
    8: "SECURITY_TRADING_STATUS_DISCRETE_AUCTION",
    9: "SECURITY_TRADING_STATUS_OPENING_AUCTION_PERIOD",
    10: "SECURITY_TRADING_STATUS_TRADING_AT_CLOSING_AUCTION_PRICE",
    11: "SECURITY_TRADING_STATUS_SESSION_ASSIGNED",
    12: "SECURITY_TRADING_STATUS_SESSION_CLOSE",
    13: "SECURITY_TRADING_STATUS_SESSION_OPEN",
    14: "SECURITY_TRADING_STATUS_DEALER_NORMAL_TRADING",
    15: "SECURITY_TRADING_STATUS_DEALER_BREAK_IN_TRADING",
    16: "SECURITY_TRADING_STATUS_DEALER_NOT_AVAILABLE_FOR_TRADING",
}

# Enum: OrderDirection
ORDER_DIRECTION_UNSPECIFIED = 0
ORDER_DIRECTION_BUY = 1
ORDER_DIRECTION_SELL = 2

ORDER_DIRECTION_MAP = {
    0: "ORDER_DIRECTION_UNSPECIFIED",
    1: "ORDER_DIRECTION_BUY",
    2: "ORDER_DIRECTION_SELL",
    "ORDER_DIRECTION_BUY": 1,
    "ORDER_DIRECTION_SELL": 2,
}

# Enum: OrderType
ORDER_TYPE_UNSPECIFIED = 0
ORDER_TYPE_LIMIT = 1
ORDER_TYPE_MARKET = 2
ORDER_TYPE_BESTPRICE = 3

ORDER_TYPE_MAP = {
    0: "ORDER_TYPE_UNSPECIFIED",
    1: "ORDER_TYPE_LIMIT",
    2: "ORDER_TYPE_MARKET",
    3: "ORDER_TYPE_BESTPRICE",
    "ORDER_TYPE_LIMIT": 1,
    "ORDER_TYPE_MARKET": 2,
    "ORDER_TYPE_BESTPRICE": 3,
}

# Enum: OrderExecutionReportStatus
EXECUTION_REPORT_STATUS_MAP = {
    0: "EXECUTION_REPORT_STATUS_UNSPECIFIED",
    1: "EXECUTION_REPORT_STATUS_FILL",
    2: "EXECUTION_REPORT_STATUS_REJECTED",
    3: "EXECUTION_REPORT_STATUS_CANCELLED",
    4: "EXECUTION_REPORT_STATUS_NEW",
    5: "EXECUTION_REPORT_STATUS_PARTIALLYFILL",
}

# Enum: OrderIdType (OrdersService: CancelOrderRequest / GetOrderStateRequest)
ORDER_ID_TYPE_UNSPECIFIED = 0
ORDER_ID_TYPE_EXCHANGE = 1
ORDER_ID_TYPE_REQUEST = 2

ORDER_ID_TYPE_MAP = {
    0: "ORDER_ID_TYPE_UNSPECIFIED",
    1: "ORDER_ID_TYPE_EXCHANGE",
    2: "ORDER_ID_TYPE_REQUEST",
    "ORDER_ID_TYPE_UNSPECIFIED": 0,
    "ORDER_ID_TYPE_EXCHANGE": 1,
    "ORDER_ID_TYPE_REQUEST": 2,
}

# Enum: PriceType
PRICE_TYPE_UNSPECIFIED = 0
PRICE_TYPE_POINT = 1
PRICE_TYPE_CURRENCY = 2


def detect_order_id_type(order_id: str, order_id_type: Optional[Any] = None) -> int:
    """
    Определяет тип идентификатора заявки по контракту T-Invest API (OrderIdType):
    - ORDER_ID_TYPE_REQUEST (2) — если передан 36-символьный UUID ключ идемпотентности (orderRequestId)
    - ORDER_ID_TYPE_EXCHANGE (1) — если передан биржевой номер заявки (например, '86221996826' или 'REX0H54KSL387UF8I28Y')
    """
    if order_id_type is not None:
        if isinstance(order_id_type, str):
            return ORDER_ID_TYPE_MAP.get(order_id_type.strip().upper(), ORDER_ID_TYPE_UNSPECIFIED)
        return int(order_id_type)
    oid = str(order_id or "").strip()
    if len(oid) == 36 and oid.count("-") == 4:
        return ORDER_ID_TYPE_REQUEST
    if oid:
        return ORDER_ID_TYPE_EXCHANGE
    return ORDER_ID_TYPE_UNSPECIFIED


# Enum: CandleInterval (MarketDataService.GetCandles)
CANDLE_INTERVAL_ENUM_MAP = {
    "CANDLE_INTERVAL_UNSPECIFIED": 0,
    "CANDLE_INTERVAL_1_MIN": 1,
    "CANDLE_INTERVAL_5_MIN": 2,
    "CANDLE_INTERVAL_15_MIN": 3,
    "CANDLE_INTERVAL_HOUR": 4,
    "CANDLE_INTERVAL_DAY": 5,
    "CANDLE_INTERVAL_2_MIN": 6,
    "CANDLE_INTERVAL_3_MIN": 7,
    "CANDLE_INTERVAL_10_MIN": 8,
    "CANDLE_INTERVAL_30_MIN": 9,
    "CANDLE_INTERVAL_2_HOUR": 10,
    "CANDLE_INTERVAL_4_HOUR": 11,
    "CANDLE_INTERVAL_WEEK": 12,
    "CANDLE_INTERVAL_MONTH": 13,
}

# Enum: SubscriptionAction (MarketDataStreamService)
SUBSCRIPTION_ACTION_UNSPECIFIED = 0
SUBSCRIPTION_ACTION_SUBSCRIBE = 1
SUBSCRIPTION_ACTION_UNSUBSCRIBE = 2

# Enum: SubscriptionInterval (MarketDataStreamService)
SUBSCRIPTION_INTERVAL_ENUM_MAP = {
    "SUBSCRIPTION_INTERVAL_UNSPECIFIED": 0,
    "SUBSCRIPTION_INTERVAL_ONE_MINUTE": 1,
    "SUBSCRIPTION_INTERVAL_FIVE_MINUTES": 2,
    "SUBSCRIPTION_INTERVAL_FIFTEEN_MINUTES": 3,
    "SUBSCRIPTION_INTERVAL_ONE_HOUR": 4,
    "SUBSCRIPTION_INTERVAL_ONE_DAY": 5,
    "SUBSCRIPTION_INTERVAL_2_MIN": 6,
    "SUBSCRIPTION_INTERVAL_3_MIN": 7,
    "SUBSCRIPTION_INTERVAL_10_MIN": 8,
    "SUBSCRIPTION_INTERVAL_30_MIN": 9,
    "SUBSCRIPTION_INTERVAL_2_HOUR": 10,
    "SUBSCRIPTION_INTERVAL_4_HOUR": 11,
    "SUBSCRIPTION_INTERVAL_WEEK": 12,
    "SUBSCRIPTION_INTERVAL_MONTH": 13,
}

# Enum: SubscriptionStatus (MarketDataStreamService, marketdata.proto)
SUBSCRIPTION_STATUS_ENUM_MAP = {
    0: "SUBSCRIPTION_STATUS_UNSPECIFIED",
    1: "SUBSCRIPTION_STATUS_SUCCESS",
    2: "SUBSCRIPTION_STATUS_INSTRUMENT_NOT_FOUND",
    3: "SUBSCRIPTION_STATUS_SUBSCRIPTION_ACTION_IS_INVALID",
    4: "SUBSCRIPTION_STATUS_DEPTH_IS_INVALID",
    5: "SUBSCRIPTION_STATUS_INTERVAL_IS_INVALID",
    6: "SUBSCRIPTION_STATUS_LIMIT_IS_EXCEEDED",
    7: "SUBSCRIPTION_STATUS_INTERNAL_ERROR",
    8: "SUBSCRIPTION_STATUS_TOO_MANY_REQUESTS",
    9: "SUBSCRIPTION_STATUS_SUBSCRIPTION_NOT_FOUND",
    10: "SUBSCRIPTION_STATUS_SOURCE_IS_INVALID",
}


# =====================================================================
# 2. ТОЧНАЯ КОНВЕРТАЦИЯ QUOTATION / MONEYVALUE (UNITS & NANO)
# =====================================================================

def float_to_quotation_parts(value: float) -> Tuple[int, int]:
    """
    Переводит float в (units: int64, nano: int32) по правилам T-Invest API:
    Для отрицательных чисел и units, и nano имеют одинаковый знак (или 0).
    Использует Decimal для исключения погрешностей плавающей точки.
    """
    dec = Decimal(str(value))
    units = int(dec)
    rem = (dec - Decimal(units)) * Decimal(1_000_000_000)
    nano = int(rem.quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    if nano >= 1_000_000_000:
        units += 1
        nano -= 1_000_000_000
    elif nano <= -1_000_000_000:
        units -= 1
        nano += 1_000_000_000
    return units, nano


def float_to_quotation_dict(value: float) -> Dict[str, Any]:
    """Формат JSON для REST/WS прокси Т-Инвестиций."""
    units, nano = float_to_quotation_parts(value)
    return {"units": str(units), "nano": nano}


def quotation_to_float(q: Optional[Dict[str, Any]]) -> float:
    """Переводит словарь Quotation или MoneyValue {'units': ..., 'nano': ...} во float."""
    if not q or not isinstance(q, dict):
        return 0.0
    try:
        units = int(q.get("units", 0) or 0)
        nano = int(q.get("nano", 0) or 0)
        return float(units) + (float(nano) / 1e9)
    except (ValueError, TypeError):
        return 0.0


# =====================================================================
# 3. БИНАРНЫЙ КОДЕК PROTOBUF V3 (WIRE FORMAT)
# =====================================================================
# Позволяет работать с gRPC без зависимости от конкретной версии скомпилированных
# файлов _pb2.py и исключает конфликты дескрипторов с другими SDK (например, finam-sdk).

WIRE_VARINT = 0
WIRE_64BIT = 1
WIRE_LEN = 2
WIRE_32BIT = 5


def _encode_varint(value: int) -> bytes:
    """Кодирует знаковое или беззнаковое 64-битное целое в Protobuf Base-128 Varint."""
    if value < 0:
        value += (1 << 64)
    out = bytearray()
    while value > 0x7F:
        out.append((value & 0x7F) | 0x80)
        value >>= 7
    out.append(value & 0x7F)
    return bytes(out)


def _decode_varint(buf: bytes, pos: int) -> Tuple[int, int]:
    """Декодирует varint из буфера начиная с позиции pos. Возвращает (uint64_val, new_pos)."""
    result = 0
    shift = 0
    length = len(buf)
    while pos < length:
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if not (b & 0x80):
            return result, pos
        shift += 7
        if shift >= 64:
            raise ValueError("Malformed Protobuf varint")
    raise ValueError("Unexpected EOF while decoding Protobuf varint")


def _to_signed_int64(val: int) -> int:
    return val - (1 << 64) if val >= (1 << 63) else val


def _to_signed_int32(val: int) -> int:
    val &= 0xFFFFFFFF
    return val - (1 << 32) if val >= (1 << 31) else val


def _encode_tag(field_number: int, wire_type: int) -> bytes:
    return _encode_varint((field_number << 3) | wire_type)


def _encode_varint_field(field_number: int, value: int) -> bytes:
    if not value:
        return b""
    return _encode_tag(field_number, WIRE_VARINT) + _encode_varint(int(value))


def _encode_bool_field(field_number: int, value: bool) -> bytes:
    if not value:
        return b""
    return _encode_tag(field_number, WIRE_VARINT) + b"\x01"


def _encode_string_field(field_number: int, value: str) -> bytes:
    if not value:
        return b""
    raw = value.encode("utf-8")
    return _encode_tag(field_number, WIRE_LEN) + _encode_varint(len(raw)) + raw


def _encode_bytes_field(field_number: int, raw: bytes) -> bytes:
    """Кодирует вложенное сообщение (даже если оно пустое, когда требуется присутствие)."""
    return _encode_tag(field_number, WIRE_LEN) + _encode_varint(len(raw)) + raw


def _parse_proto_fields(buf: bytes) -> Dict[int, List[Tuple[int, Any]]]:
    """
    Универсальный парсер буфера Protobuf v3 в словарь:
    {field_number: [(wire_type, raw_value), ...]}
    """
    fields: Dict[int, List[Tuple[int, Any]]] = {}
    pos = 0
    n = len(buf)
    while pos < n:
        tag, pos = _decode_varint(buf, pos)
        field_num = tag >> 3
        wire_type = tag & 0x07
        if wire_type == WIRE_VARINT:
            val, pos = _decode_varint(buf, pos)
        elif wire_type == WIRE_64BIT:
            val = buf[pos:pos + 8]
            pos += 8
        elif wire_type == WIRE_LEN:
            length, pos = _decode_varint(buf, pos)
            val = buf[pos:pos + length]
            pos += length
        elif wire_type == WIRE_32BIT:
            val = buf[pos:pos + 4]
            pos += 4
        else:
            break
        fields.setdefault(field_num, []).append((wire_type, val))
    return fields


def _get_str(fields: Dict[int, List[Tuple[int, Any]]], num: int, default: str = "") -> str:
    items = fields.get(num)
    if not items:
        return default
    _, raw = items[-1]
    if isinstance(raw, bytes):
        return raw.decode("utf-8", errors="replace")
    return default


def _get_str_list(fields: Dict[int, List[Tuple[int, Any]]], num: int) -> List[str]:
    res = []
    for wt, raw in fields.get(num, []):
        if wt == WIRE_LEN and isinstance(raw, bytes):
            res.append(raw.decode("utf-8", errors="replace"))
    return res


def _get_int64(fields: Dict[int, List[Tuple[int, Any]]], num: int, default: int = 0) -> int:
    items = fields.get(num)
    if not items:
        return default
    wt, raw = items[-1]
    if wt == WIRE_VARINT:
        return _to_signed_int64(int(raw))
    return default


def _get_int32(fields: Dict[int, List[Tuple[int, Any]]], num: int, default: int = 0) -> int:
    items = fields.get(num)
    if not items:
        return default
    wt, raw = items[-1]
    if wt == WIRE_VARINT:
        return _to_signed_int32(int(raw))
    return default


def _get_double(fields: Dict[int, List[Tuple[int, Any]]], num: int, default: float = 0.0) -> float:
    items = fields.get(num)
    if not items:
        return default
    wt, raw = items[-1]
    if wt == WIRE_64BIT and isinstance(raw, bytes) and len(raw) == 8:
        return float(struct.unpack("<d", raw)[0])
    return default


def _get_bool(fields: Dict[int, List[Tuple[int, Any]]], num: int, default: bool = False) -> bool:
    items = fields.get(num)
    if not items:
        return default
    wt, raw = items[-1]
    if wt == WIRE_VARINT:
        return bool(raw)
    return default


def _get_bytes_list(fields: Dict[int, List[Tuple[int, Any]]], num: int) -> List[bytes]:
    return [raw for wt, raw in fields.get(num, []) if wt == WIRE_LEN and isinstance(raw, bytes)]


def _get_bytes(fields: Dict[int, List[Tuple[int, Any]]], num: int) -> Optional[bytes]:
    items = _get_bytes_list(fields, num)
    return items[-1] if items else None


# --- Базовые типы T-Invest API (Quotation, MoneyValue, Timestamp) ---

def encode_quotation(units: int, nano: int) -> bytes:
    return _encode_varint_field(1, units) + _encode_varint_field(2, nano)


def encode_quotation_from_float(value: float) -> bytes:
    u, n = float_to_quotation_parts(value)
    return encode_quotation(u, n)


def decode_quotation(buf: Optional[bytes]) -> Dict[str, Any]:
    if not buf:
        return {"units": "0", "nano": 0}
    f = _parse_proto_fields(buf)
    return {
        "units": str(_get_int64(f, 1, 0)),
        "nano": _get_int32(f, 2, 0),
    }


def decode_money_value(buf: Optional[bytes]) -> Dict[str, Any]:
    if not buf:
        return {"currency": "", "units": "0", "nano": 0}
    f = _parse_proto_fields(buf)
    return {
        "currency": _get_str(f, 1, ""),
        "units": str(_get_int64(f, 2, 0)),
        "nano": _get_int32(f, 3, 0),
    }


def encode_timestamp(dt_or_iso: Any) -> bytes:
    if isinstance(dt_or_iso, str):
        dt = datetime.fromisoformat(dt_or_iso.replace("Z", "+00:00"))
    elif isinstance(dt_or_iso, datetime):
        dt = dt_or_iso
    else:
        dt = datetime.now(timezone.utc)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    ts = dt.timestamp()
    seconds = int(ts)
    nanos = int(round((ts - seconds) * 1e9))
    return _encode_varint_field(1, seconds) + _encode_varint_field(2, nanos)


def decode_timestamp_iso(buf: Optional[bytes]) -> str:
    if not buf:
        return ""
    f = _parse_proto_fields(buf)
    seconds = _get_int64(f, 1, 0)
    nanos = _get_int32(f, 2, 0)
    if seconds <= 0 and nanos <= 0:
        return ""
    dt = datetime.fromtimestamp(seconds + nanos / 1e9, tz=timezone.utc)
    return dt.isoformat().replace("+00:00", "Z")


# =====================================================================
# 4. СЕРИАЛИЗАТОРЫ И ДЕСЕРИАЛИЗАТОРЫ СЕРВИСОВ T-INVEST API V1
# =====================================================================

# --- UsersService ---
def encode_get_accounts_req(status: int = 0) -> bytes:
    return _encode_varint_field(1, status)


def decode_get_accounts_resp(buf: bytes) -> Dict[str, Any]:
    f = _parse_proto_fields(buf)
    accounts = []
    for acc_buf in _get_bytes_list(f, 1):
        af = _parse_proto_fields(acc_buf)
        accounts.append({
            "id": _get_str(af, 1),
            "type": _get_int32(af, 2),
            "name": _get_str(af, 3),
            "status": _get_int32(af, 4),
            "openedDate": decode_timestamp_iso(_get_bytes(af, 5)),
            "accessLevel": _get_int32(af, 7),
        })
    return {"accounts": accounts}


# --- InstrumentsService ---
def encode_find_instrument_req(query: str, instrument_kind: int = 0, api_trade_available_flag: Optional[bool] = None) -> bytes:
    out = _encode_string_field(1, query) + _encode_varint_field(2, instrument_kind)
    if api_trade_available_flag is not None:
        out += _encode_bool_field(3, api_trade_available_flag)
    return out


def decode_find_instrument_resp(buf: bytes) -> Dict[str, Any]:
    f = _parse_proto_fields(buf)
    instruments = []
    for inst_buf in _get_bytes_list(f, 1):
        inf = _parse_proto_fields(inst_buf)
        instruments.append({
            "isin": _get_str(inf, 1),
            "figi": _get_str(inf, 2),
            "ticker": _get_str(inf, 3),
            "classCode": _get_str(inf, 4),
            "instrumentType": _get_str(inf, 5),
            "name": _get_str(inf, 6),
            "uid": _get_str(inf, 7),
            "positionUid": _get_str(inf, 8),
            "instrumentKind": _get_int32(inf, 10),
            "apiTradeAvailableFlag": _get_bool(inf, 11, True),
            "forIisFlag": _get_bool(inf, 12, False),
            "forQualInvestorFlag": _get_bool(inf, 28, False),
            "weekendFlag": _get_bool(inf, 29, False),
            "lot": _get_int32(inf, 31, 1) or 1,
        })
    return {"instruments": instruments}


def encode_instrument_req(id_type: int, class_code: str, instrument_id: str) -> bytes:
    return (
        _encode_varint_field(1, id_type)
        + _encode_string_field(2, class_code)
        + _encode_string_field(3, instrument_id)
    )


def decode_instrument_resp(buf: bytes) -> Dict[str, Any]:
    f = _parse_proto_fields(buf)
    inst_buf = _get_bytes(f, 1)
    if not inst_buf:
        return {}
    inf = _parse_proto_fields(inst_buf)
    ts_enum = _get_int32(inf, 19, 0)
    return {
        "instrument": {
            "figi": _get_str(inf, 1),
            "ticker": _get_str(inf, 2),
            "classCode": _get_str(inf, 3),
            "isin": _get_str(inf, 4),
            "lot": _get_int32(inf, 5, 1) or 1,
            "currency": _get_str(inf, 6, "rub"),
            "dlong": decode_quotation(_get_bytes(inf, 9)),
            "dshort": decode_quotation(_get_bytes(inf, 10)),
            "dlongMin": decode_quotation(_get_bytes(inf, 11)),
            "dshortMin": decode_quotation(_get_bytes(inf, 12)),
            "shortEnabledFlag": _get_bool(inf, 13, False),
            "name": _get_str(inf, 14),
            "exchange": _get_str(inf, 15),
            "instrumentType": _get_str(inf, 18),
            "tradingStatus": SECURITY_TRADING_STATUS_MAP.get(ts_enum, "SECURITY_TRADING_STATUS_UNSPECIFIED"),
            "buyAvailableFlag": _get_bool(inf, 21, True),
            "sellAvailableFlag": _get_bool(inf, 22, True),
            "minPriceIncrement": decode_quotation(_get_bytes(inf, 23)),
            "apiTradeAvailableFlag": _get_bool(inf, 24, True),
            "uid": _get_str(inf, 25),
            "positionUid": _get_str(inf, 27),
            "assetUid": _get_str(inf, 28),
            "forIisFlag": _get_bool(inf, 36, False),
            "forQualInvestorFlag": _get_bool(inf, 37, False),
            "weekendFlag": _get_bool(inf, 38, False),
            "blockedTcaFlag": _get_bool(inf, 39, False),
            "dlongClient": decode_quotation(_get_bytes(inf, 490)),
            "dshortClient": decode_quotation(_get_bytes(inf, 491)),
        }
    }


def decode_future_resp(buf: bytes) -> Dict[str, Any]:
    """Декодирует FutureResponse (InstrumentsService.FutureBy) из T-Invest API v1 (instruments.proto)."""
    f = _parse_proto_fields(buf)
    inst_buf = _get_bytes(f, 1)
    if not inst_buf:
        return {}
    inf = _parse_proto_fields(inst_buf)
    ts_enum = _get_int32(inf, 25, 0)
    return {
        "instrument": {
            "figi": _get_str(inf, 1),
            "ticker": _get_str(inf, 2),
            "classCode": _get_str(inf, 3),
            "lot": _get_int32(inf, 4, 1) or 1,
            "currency": _get_str(inf, 5, "rub"),
            "dlong": decode_quotation(_get_bytes(inf, 8)),
            "dshort": decode_quotation(_get_bytes(inf, 9)),
            "dlongMin": decode_quotation(_get_bytes(inf, 10)),
            "dshortMin": decode_quotation(_get_bytes(inf, 11)),
            "shortEnabledFlag": _get_bool(inf, 12, True),
            "name": _get_str(inf, 13),
            "exchange": _get_str(inf, 14),
            "futuresType": _get_str(inf, 17),
            "assetType": _get_str(inf, 18),
            "basicAsset": _get_str(inf, 19),
            "basicAssetSize": decode_quotation(_get_bytes(inf, 20)),
            "expirationDate": decode_timestamp_iso(_get_bytes(inf, 24)),
            "tradingStatus": SECURITY_TRADING_STATUS_MAP.get(ts_enum, "SECURITY_TRADING_STATUS_UNSPECIFIED"),
            "buyAvailableFlag": _get_bool(inf, 27, True),
            "sellAvailableFlag": _get_bool(inf, 28, True),
            "minPriceIncrement": decode_quotation(_get_bytes(inf, 29)),
            "apiTradeAvailableFlag": _get_bool(inf, 30, True),
            "uid": _get_str(inf, 31),
            "positionUid": _get_str(inf, 33),
            "forIisFlag": _get_bool(inf, 41, False),
            "forQualInvestorFlag": _get_bool(inf, 42, False),
            "weekendFlag": _get_bool(inf, 43, False),
            "blockedTcaFlag": _get_bool(inf, 44, False),
            "initialMarginOnBuy": decode_money_value(_get_bytes(inf, 61)),
            "initialMarginOnSell": decode_money_value(_get_bytes(inf, 62)),
            "minPriceIncrementAmount": decode_quotation(_get_bytes(inf, 63)),
            "dlongClient": decode_quotation(_get_bytes(inf, 90)),
            "dshortClient": decode_quotation(_get_bytes(inf, 91)),
            "instrumentType": "futures",
        }
    }


def encode_get_futures_margin_req(instrument_id: str) -> bytes:
    """Кодирует GetFuturesMarginRequest: instrument_id = 4 (figi или instrument_uid)."""
    return _encode_string_field(4, str(instrument_id or "").strip())


def decode_get_futures_margin_resp(buf: bytes) -> Dict[str, Any]:
    """Декодирует GetFuturesMarginResponse (InstrumentsService.GetFuturesMargin)."""
    f = _parse_proto_fields(buf)
    return {
        "initialMarginOnBuy": decode_money_value(_get_bytes(f, 1)),
        "initialMarginOnSell": decode_money_value(_get_bytes(f, 2)),
        "minPriceIncrement": decode_quotation(_get_bytes(f, 3)),
        "minPriceIncrementAmount": decode_quotation(_get_bytes(f, 4)),
    }


def encode_get_risk_rates_req(instrument_ids: List[str]) -> bytes:
    """Кодирует RiskRatesRequest: repeated string instrument_id = 1."""
    out = b""
    for iid in instrument_ids:
        clean = str(iid or "").strip()
        if clean:
            out += _encode_string_field(1, clean)
    return out


def _decode_risk_rate_msg(buf: bytes) -> Optional[Dict[str, Any]]:
    if not buf:
        return None
    rf = _parse_proto_fields(buf)
    return {
        "riskLevelCode": _get_str(rf, 2),
        "value": decode_quotation(_get_bytes(rf, 5)),
    }


def decode_get_risk_rates_resp(buf: bytes) -> Dict[str, Any]:
    """Декодирует RiskRatesResponse (InstrumentsService.GetRiskRates)."""
    f = _parse_proto_fields(buf)
    results = []
    for item_buf in _get_bytes_list(f, 1):
        rf = _parse_proto_fields(item_buf)
        short_rates = [r for r in (_decode_risk_rate_msg(b) for b in _get_bytes_list(rf, 5)) if r is not None]
        long_rates = [r for r in (_decode_risk_rate_msg(b) for b in _get_bytes_list(rf, 6)) if r is not None]
        results.append({
            "instrumentUid": _get_str(rf, 1),
            "shortRiskRate": _decode_risk_rate_msg(_get_bytes(rf, 2)),
            "longRiskRate": _decode_risk_rate_msg(_get_bytes(rf, 3)),
            "shortRiskRates": short_rates,
            "longRiskRates": long_rates,
            "error": _get_str(rf, 9),
        })
    return {"instrumentRiskRates": results}


def encode_get_asset_fundamentals_req(asset_uids: List[str]) -> bytes:
    """Кодирует GetAssetFundamentalsRequest: repeated string assets = 1 (до 100 asset_uid)."""
    out = b""
    for aid in asset_uids[:100]:
        clean = str(aid or "").strip()
        if clean:
            out += _encode_string_field(1, clean)
    return out


def decode_get_asset_fundamentals_resp(buf: bytes) -> Dict[str, Any]:
    """Декодирует GetAssetFundamentalsResponse (InstrumentsService.GetAssetFundamentals)."""
    f = _parse_proto_fields(buf)
    fundamentals = []
    for item_buf in _get_bytes_list(f, 1):
        sf = _parse_proto_fields(item_buf)
        fundamentals.append({
            "assetUid": _get_str(sf, 1),
            "currency": _get_str(sf, 2),
            "marketCapitalization": _get_double(sf, 3),
            "highPriceLast52Weeks": _get_double(sf, 4),
            "lowPriceLast52Weeks": _get_double(sf, 5),
            "beta": _get_double(sf, 8),
            "freeFloat": _get_double(sf, 9),
            "forwardAnnualDividendYield": _get_double(sf, 10),
            "revenueTtm": _get_double(sf, 12),
            "ebitdaTtm": _get_double(sf, 13),
            "netIncomeTtm": _get_double(sf, 14),
            "epsTtm": _get_double(sf, 15),
            "peRatioTtm": _get_double(sf, 20),
            "priceToSalesTtm": _get_double(sf, 21),
            "priceToBookTtm": _get_double(sf, 22),
            "evToEbitdaMrq": _get_double(sf, 25),
            "roe": _get_double(sf, 28),
            "roa": _get_double(sf, 29),
            "roic": _get_double(sf, 30),
            "netDebtToEbitda": _get_double(sf, 35),
            "dividendYieldDailyTtm": _get_double(sf, 38),
            "exDividendDate": decode_timestamp_iso(_get_bytes(sf, 49)),
        })
    return {"fundamentals": fundamentals}


def encode_trading_schedules_req(exchange: str = "MOEX", from_dt: Any = None, to_dt: Any = None) -> bytes:
    out = _encode_string_field(1, exchange)
    if from_dt:
        out += _encode_bytes_field(2, encode_timestamp(from_dt))
    if to_dt:
        out += _encode_bytes_field(3, encode_timestamp(to_dt))
    return out


def decode_trading_schedules_resp(buf: bytes) -> Dict[str, Any]:
    f = _parse_proto_fields(buf)
    exchanges = []
    for ex_buf in _get_bytes_list(f, 1):
        ef = _parse_proto_fields(ex_buf)
        days = []
        for d_buf in _get_bytes_list(ef, 2):
            df = _parse_proto_fields(d_buf)
            days.append({
                "date": decode_timestamp_iso(_get_bytes(df, 1)),
                "isTradingDay": _get_bool(df, 2, False),
                "startTime": decode_timestamp_iso(_get_bytes(df, 3)),
                "endTime": decode_timestamp_iso(_get_bytes(df, 4)),
                "openingAuctionStartTime": decode_timestamp_iso(_get_bytes(df, 7)),
                "closingAuctionEndTime": decode_timestamp_iso(_get_bytes(df, 8)),
                "eveningOpeningAuctionStartTime": decode_timestamp_iso(_get_bytes(df, 9)),
                "eveningStartTime": decode_timestamp_iso(_get_bytes(df, 10)),
                "eveningEndTime": decode_timestamp_iso(_get_bytes(df, 11)),
                "clearingStartTime": decode_timestamp_iso(_get_bytes(df, 12)),
                "clearingEndTime": decode_timestamp_iso(_get_bytes(df, 13)),
            })
        exchanges.append({
            "exchange": _get_str(ef, 1),
            "days": days,
        })
    return {"exchanges": exchanges}


# --- OperationsService ---
def encode_positions_req(account_id: str) -> bytes:
    return _encode_string_field(1, account_id)


def decode_positions_resp(buf: bytes) -> Dict[str, Any]:
    f = _parse_proto_fields(buf)
    money = [decode_money_value(b) for b in _get_bytes_list(f, 1)]
    blocked = [decode_money_value(b) for b in _get_bytes_list(f, 2)]
    securities = []
    for s_buf in _get_bytes_list(f, 3):
        sf = _parse_proto_fields(s_buf)
        securities.append({
            "figi": _get_str(sf, 1),
            "blocked": _get_int64(sf, 2, 0),
            "balance": _get_int64(sf, 3, 0),
            "positionUid": _get_str(sf, 4),
            "instrumentUid": _get_str(sf, 5),
            "ticker": _get_str(sf, 6),
            "classCode": _get_str(sf, 7),
        })
    futures = []
    for fut_buf in _get_bytes_list(f, 5):
        ff = _parse_proto_fields(fut_buf)
        futures.append({
            "figi": _get_str(ff, 1),
            "blocked": _get_int64(ff, 2, 0),
            "balance": _get_int64(ff, 3, 0),
            "positionUid": _get_str(ff, 4),
            "instrumentUid": _get_str(ff, 5),
            "ticker": _get_str(ff, 6),
            "classCode": _get_str(ff, 7) or "SPBFUT",
        })
    return {
        "money": money,
        "blocked": blocked,
        "securities": securities,
        "limitsLoadingInProgress": _get_bool(f, 4, False),
        "futures": futures,
        "accountId": _get_str(f, 15),
    }


def encode_portfolio_req(account_id: str, currency: int = 0) -> bytes:
    return _encode_string_field(1, account_id) + _encode_varint_field(2, currency)


def decode_portfolio_resp(buf: bytes) -> Dict[str, Any]:
    f = _parse_proto_fields(buf)
    positions = []
    for p_buf in _get_bytes_list(f, 7):
        pf = _parse_proto_fields(p_buf)
        positions.append({
            "figi": _get_str(pf, 1),
            "instrumentType": _get_str(pf, 2),
            "quantity": decode_quotation(_get_bytes(pf, 3)),
            "averagePositionPrice": decode_money_value(_get_bytes(pf, 4)),
            "expectedYield": decode_quotation(_get_bytes(pf, 5)),
            "currentNkd": decode_money_value(_get_bytes(pf, 6)),
            "averagePositionPricePt": decode_quotation(_get_bytes(pf, 7)),
            "currentPrice": decode_money_value(_get_bytes(pf, 8)),
            "averagePositionPriceFifo": decode_money_value(_get_bytes(pf, 9)),
            "blocked": _get_bool(pf, 21, False),
            "blockedLots": decode_quotation(_get_bytes(pf, 22)),
            "positionUid": _get_str(pf, 24),
            "instrumentUid": _get_str(pf, 25),
            "varMargin": decode_money_value(_get_bytes(pf, 26)),
            "ticker": _get_str(pf, 32),
            "classCode": _get_str(pf, 33),
        })
    return {
        "totalAmountShares": decode_money_value(_get_bytes(f, 1)),
        "totalAmountCurrencies": decode_money_value(_get_bytes(f, 4)),
        "expectedYield": decode_quotation(_get_bytes(f, 6)),
        "positions": positions,
        "accountId": _get_str(f, 8),
        "totalAmountFutures": decode_money_value(_get_bytes(f, 10)),
        "totalAmountPortfolio": decode_money_value(_get_bytes(f, 11)),
    }


# --- MarketDataService ---
def encode_get_last_prices_req(instrument_ids: List[str]) -> bytes:
    out = bytearray()
    for iid in instrument_ids:
        # Передаем и в instrument_id (поле 2), и в figi (поле 1) для полной обратной совместимости
        out.extend(_encode_string_field(2, iid))
    return bytes(out)


def decode_get_last_prices_resp(buf: bytes) -> Dict[str, Any]:
    f = _parse_proto_fields(buf)
    last_prices = []
    for lp_buf in _get_bytes_list(f, 1):
        lf = _parse_proto_fields(lp_buf)
        last_prices.append({
            "figi": _get_str(lf, 1),
            "price": decode_quotation(_get_bytes(lf, 2)),
            "time": decode_timestamp_iso(_get_bytes(lf, 3)),
            "ticker": _get_str(lf, 9),
            "classCode": _get_str(lf, 10),
            "instrumentUid": _get_str(lf, 11),
        })
    return {"lastPrices": last_prices}


def encode_get_candles_req(
    instrument_id: str,
    from_dt: Any,
    to_dt: Any,
    interval: Any,
    candle_source_type: int = 0,  # 0 = CANDLE_SOURCE_UNSPECIFIED (все свечи графика Т-Банка, включая выходные)
) -> bytes:
    if isinstance(interval, str):
        interval_val = CANDLE_INTERVAL_ENUM_MAP.get(interval, 2)
    else:
        interval_val = int(interval)
    out = (
        _encode_string_field(1, instrument_id)
        + _encode_bytes_field(2, encode_timestamp(from_dt))
        + _encode_bytes_field(3, encode_timestamp(to_dt))
        + _encode_varint_field(4, interval_val)
        + _encode_string_field(5, instrument_id)
    )
    if candle_source_type > 0:
        out += _encode_varint_field(7, int(candle_source_type))
    return out


def decode_get_candles_resp(buf: bytes) -> Dict[str, Any]:
    f = _parse_proto_fields(buf)
    candles = []
    for c_buf in _get_bytes_list(f, 1):
        cf = _parse_proto_fields(c_buf)
        src_type = _get_int32(cf, 9, 0)
        candles.append({
            "open": decode_quotation(_get_bytes(cf, 1)),
            "high": decode_quotation(_get_bytes(cf, 2)),
            "low": decode_quotation(_get_bytes(cf, 3)),
            "close": decode_quotation(_get_bytes(cf, 4)),
            "volume": _get_int64(cf, 5, 0),
            "time": decode_timestamp_iso(_get_bytes(cf, 6)),
            "isComplete": _get_bool(cf, 7, True),
            "candleSourceType": src_type,
        })
    return {"candles": candles}


def encode_get_trading_status_req(instrument_id: str) -> bytes:
    return _encode_string_field(1, instrument_id) + _encode_string_field(2, instrument_id)


def decode_get_trading_status_resp(buf: bytes) -> Dict[str, Any]:
    f = _parse_proto_fields(buf)
    st_enum = _get_int32(f, 2, 0)
    return {
        "figi": _get_str(f, 1),
        "tradingStatus": SECURITY_TRADING_STATUS_MAP.get(st_enum, "SECURITY_TRADING_STATUS_UNSPECIFIED"),
        "limitOrderAvailableFlag": _get_bool(f, 3, True),
        "marketOrderAvailableFlag": _get_bool(f, 4, True),
        "apiTradeAvailableFlag": _get_bool(f, 5, True),
        "instrumentUid": _get_str(f, 6),
        "bestpriceOrderAvailableFlag": _get_bool(f, 8, True),
        "onlyBestPrice": _get_bool(f, 9, False),
        "ticker": _get_str(f, 10),
        "classCode": _get_str(f, 11),
    }


def encode_get_order_book_req(instrument_id: str, depth: int = 20) -> bytes:
    return (
        _encode_string_field(1, instrument_id)
        + _encode_varint_field(2, depth)
        + _encode_string_field(3, instrument_id)
    )


def decode_order_book_msg(buf: bytes) -> Dict[str, Any]:
    f = _parse_proto_fields(buf)
    bids = []
    for b_buf in _get_bytes_list(f, 4):
        bf = _parse_proto_fields(b_buf)
        bids.append({
            "price": decode_quotation(_get_bytes(bf, 1)),
            "quantity": _get_int64(bf, 2, 0),
        })
    asks = []
    for a_buf in _get_bytes_list(f, 5):
        af = _parse_proto_fields(a_buf)
        asks.append({
            "price": decode_quotation(_get_bytes(af, 1)),
            "quantity": _get_int64(af, 2, 0),
        })
    return {
        "figi": _get_str(f, 1),
        "depth": _get_int32(f, 2, 20),
        "isConsistent": _get_bool(f, 3, True),
        "bids": bids,
        "asks": asks,
        "time": decode_timestamp_iso(_get_bytes(f, 6)),
        "limitUp": decode_quotation(_get_bytes(f, 7)),
        "limitDown": decode_quotation(_get_bytes(f, 8)),
        "instrumentUid": _get_str(f, 9),
        "ticker": _get_str(f, 11),
        "classCode": _get_str(f, 12),
    }


# --- OrdersService ---
def encode_post_order_req(
    instrument_id: str,
    quantity: int,
    direction: Any,
    account_id: str,
    order_type: Any,
    order_id: str,
    price: Optional[float] = None,
    confirm_margin_trade: bool = True,
) -> bytes:
    """
    PostOrderRequest (orders.proto):
    1: string figi (deprecated, fallback)
    2: int64 quantity
    3: optional Quotation price
    4: OrderDirection direction
    5: string account_id
    6: OrderType order_type
    7: string order_id
    8: string instrument_id
    11: bool confirm_margin_trade
    """
    dir_val = ORDER_DIRECTION_MAP.get(direction, 1) if isinstance(direction, str) else int(direction)
    type_val = ORDER_TYPE_MAP.get(order_type, 2) if isinstance(order_type, str) else int(order_type)
    out = (
        _encode_string_field(1, instrument_id)
        + _encode_varint_field(2, int(quantity))
    )
    if price is not None and type_val == ORDER_TYPE_LIMIT:
        out += _encode_bytes_field(3, encode_quotation_from_float(price))
    out += (
        _encode_varint_field(4, dir_val)
        + _encode_string_field(5, account_id)
        + _encode_varint_field(6, type_val)
        + _encode_string_field(7, order_id)
        + _encode_string_field(8, instrument_id)
        + _encode_bool_field(11, bool(confirm_margin_trade))
    )
    return out


def decode_post_order_resp(buf: bytes) -> Dict[str, Any]:
    f = _parse_proto_fields(buf)
    st_enum = _get_int32(f, 2, 0)
    dir_enum = _get_int32(f, 12, 0)
    type_enum = _get_int32(f, 14, 0)
    return {
        "orderId": _get_str(f, 1),
        "executionReportStatus": EXECUTION_REPORT_STATUS_MAP.get(st_enum, "EXECUTION_REPORT_STATUS_UNSPECIFIED"),
        "lotsRequested": _get_int64(f, 3, 0),
        "lotsExecuted": _get_int64(f, 4, 0),
        "initialOrderPrice": decode_money_value(_get_bytes(f, 5)),
        "executedOrderPrice": decode_money_value(_get_bytes(f, 6)),
        "totalOrderAmount": decode_money_value(_get_bytes(f, 7)),
        "initialCommission": decode_money_value(_get_bytes(f, 8)),
        "executedCommission": decode_money_value(_get_bytes(f, 9)),
        "figi": _get_str(f, 11),
        "direction": ORDER_DIRECTION_MAP.get(dir_enum, "ORDER_DIRECTION_UNSPECIFIED"),
        "initialSecurityPrice": decode_money_value(_get_bytes(f, 13)),
        "orderType": ORDER_TYPE_MAP.get(type_enum, "ORDER_TYPE_UNSPECIFIED"),
        "message": _get_str(f, 15),
        "instrumentUid": _get_str(f, 17),
        "ticker": _get_str(f, 18),
        "classCode": _get_str(f, 19),
        "orderRequestId": _get_str(f, 20),
    }


def encode_cancel_order_req(
    account_id: str,
    order_id: str,
    order_id_type: Optional[Any] = None,
) -> bytes:
    """
    CancelOrderRequest (orders.proto):
    1: string account_id
    2: string order_id
    3: optional OrderIdType order_id_type (1 = EXCHANGE, 2 = REQUEST)
    """
    id_type_val = detect_order_id_type(order_id, order_id_type)
    return (
        _encode_string_field(1, account_id)
        + _encode_string_field(2, order_id)
        + _encode_varint_field(3, id_type_val)
    )


def decode_cancel_order_resp(buf: bytes) -> Dict[str, Any]:
    f = _parse_proto_fields(buf)
    return {"time": decode_timestamp_iso(_get_bytes(f, 1))}


def encode_get_order_state_req(
    account_id: str,
    order_id: str,
    price_type: int = 0,
    order_id_type: Optional[Any] = None,
) -> bytes:
    """
    GetOrderStateRequest (orders.proto):
    1: string account_id
    2: string order_id
    3: PriceType price_type
    4: optional OrderIdType order_id_type (1 = EXCHANGE, 2 = REQUEST)
    """
    id_type_val = detect_order_id_type(order_id, order_id_type)
    return (
        _encode_string_field(1, account_id)
        + _encode_string_field(2, order_id)
        + _encode_varint_field(3, int(price_type or 0))
        + _encode_varint_field(4, id_type_val)
    )


def decode_order_trade(buf: bytes) -> Dict[str, Any]:
    """
    OrderTrade (orders.proto):
    1: google.protobuf.Timestamp date_time
    2: Quotation price (цена за 1 инструмент)
    3: int64 quantity (количество в штуках)
    4: string trade_id
    """
    tf = _parse_proto_fields(buf)
    return {
        "dateTime": decode_timestamp_iso(_get_bytes(tf, 1)),
        "price": decode_quotation(_get_bytes(tf, 2)),
        "quantity": _get_int64(tf, 3, 0),
        "tradeId": _get_str(tf, 4),
    }


def decode_order_stage(buf: bytes) -> Dict[str, Any]:
    """
    OrderStage (orders.proto — поле 14 в OrderState):
    1: MoneyValue price (цена за 1 инструмент в валюте или пунктах согласно price_type)
    2: int64 quantity (количество лотов)
    3: string trade_id
    5: google.protobuf.Timestamp execution_time
    """
    sf = _parse_proto_fields(buf)
    return {
        "price": decode_money_value(_get_bytes(sf, 1)),
        "quantity": _get_int64(sf, 2, 0),
        "tradeId": _get_str(sf, 3),
        "executionTime": decode_timestamp_iso(_get_bytes(sf, 5)),
    }


def decode_order_state(buf: bytes) -> Dict[str, Any]:
    f = _parse_proto_fields(buf)
    st_enum = _get_int32(f, 2, 0)
    dir_enum = _get_int32(f, 12, 0)
    type_enum = _get_int32(f, 17, 0)
    stages = [decode_order_stage(b) for b in _get_bytes_list(f, 14)]
    return {
        "orderId": _get_str(f, 1),
        "executionReportStatus": EXECUTION_REPORT_STATUS_MAP.get(st_enum, "EXECUTION_REPORT_STATUS_UNSPECIFIED"),
        "lotsRequested": _get_int64(f, 3, 0),
        "lotsExecuted": _get_int64(f, 4, 0),
        "initialOrderPrice": decode_money_value(_get_bytes(f, 5)),
        "executedOrderPrice": decode_money_value(_get_bytes(f, 6)),
        "totalOrderAmount": decode_money_value(_get_bytes(f, 7)),
        "averagePositionPrice": decode_money_value(_get_bytes(f, 8)),
        "initialCommission": decode_money_value(_get_bytes(f, 9)),
        "executedCommission": decode_money_value(_get_bytes(f, 10)),
        "figi": _get_str(f, 11),
        "direction": ORDER_DIRECTION_MAP.get(dir_enum, "ORDER_DIRECTION_UNSPECIFIED"),
        "initialSecurityPrice": decode_money_value(_get_bytes(f, 13)),
        "stages": stages,
        "serviceCommission": decode_money_value(_get_bytes(f, 15)),
        "currency": _get_str(f, 16),
        "orderType": ORDER_TYPE_MAP.get(type_enum, "ORDER_TYPE_UNSPECIFIED"),
        "orderDate": decode_timestamp_iso(_get_bytes(f, 18)),
        "instrumentUid": _get_str(f, 19),
        "orderRequestId": _get_str(f, 20),
        "ticker": _get_str(f, 21),
        "classCode": _get_str(f, 22),
    }


def encode_get_orders_req(account_id: str) -> bytes:
    return _encode_string_field(1, account_id)


def decode_get_orders_resp(buf: bytes) -> Dict[str, Any]:
    f = _parse_proto_fields(buf)
    orders = [decode_order_state(b) for b in _get_bytes_list(f, 1)]
    return {"orders": orders}


def encode_replace_order_req(
    account_id: str,
    order_id: str,
    idempotency_key: str,
    quantity: int,
    price: Optional[float] = None,
    price_type: int = PRICE_TYPE_CURRENCY,
) -> bytes:
    """
    ReplaceOrderRequest (orders.proto):
    1: string account_id
    6: string order_id (биржевой номер заявки)
    7: string idempotency_key (новый уникальный идентификатор запроса до 36 символов)
    11: int64 quantity (количество лотов)
    12: optional Quotation price (цена за 1 инструмент)
    13: optional PriceType price_type (PRICE_TYPE_CURRENCY = 2)
    """
    out = (
        _encode_string_field(1, account_id)
        + _encode_string_field(6, order_id)
        + _encode_string_field(7, idempotency_key)
        + _encode_varint_field(11, int(quantity))
    )
    if price is not None:
        out += _encode_bytes_field(12, encode_quotation_from_float(price))
    if price_type:
        out += _encode_varint_field(13, int(price_type))
    return out


# --- OrdersStreamService (OrderStateStream & TradesStream) ---
def encode_order_state_stream_req(accounts: List[str], ping_delay_millis: int = 60000) -> bytes:
    """
    OrderStateStreamRequest (orders.proto):
    1: repeated string accounts
    15: optional int32 ping_delay_millis (1000..120000)
    """
    out = bytearray()
    for acc in accounts:
        if acc:
            out.extend(_encode_string_field(1, str(acc)))
    if ping_delay_millis:
        out.extend(_encode_varint_field(15, int(ping_delay_millis)))
    return bytes(out)


def decode_order_state_stream_resp(buf: bytes) -> Dict[str, Any]:
    """
    OrderStateStreamResponse (orders.proto):
    oneof payload:
      1: OrderState order_state
      2: Ping ping
      3: SubscriptionResponse subscription
    Внимание: теги полей внутри OrderStateStreamResponse.OrderState отличаются от унарного OrderState!
    """
    f = _parse_proto_fields(buf)
    out: Dict[str, Any] = {}

    os_buf = _get_bytes(f, 1)
    if os_buf is not None:
        osf = _parse_proto_fields(os_buf)
        st_enum = _get_int32(osf, 5, 0)
        dir_enum = _get_int32(osf, 10, 0)
        type_enum = _get_int32(osf, 12, 0)
        trades = [decode_order_trade(b) for b in _get_bytes_list(osf, 33)]
        out["orderState"] = {
            "orderId": _get_str(osf, 1),
            "orderRequestId": _get_str(osf, 2),
            "clientCode": _get_str(osf, 3),
            "createdAt": decode_timestamp_iso(_get_bytes(osf, 4)),
            "executionReportStatus": EXECUTION_REPORT_STATUS_MAP.get(st_enum, "EXECUTION_REPORT_STATUS_UNSPECIFIED"),
            "statusInfo": _get_int32(osf, 6, 0),
            "ticker": _get_str(osf, 7),
            "classCode": _get_str(osf, 8),
            "lotSize": _get_int32(osf, 9, 1) or 1,
            "direction": ORDER_DIRECTION_MAP.get(dir_enum, "ORDER_DIRECTION_UNSPECIFIED"),
            "timeInForce": _get_int32(osf, 11, 0),
            "orderType": ORDER_TYPE_MAP.get(type_enum, "ORDER_TYPE_UNSPECIFIED"),
            "accountId": _get_str(osf, 13),
            "initialOrderPrice": decode_money_value(_get_bytes(osf, 22)),
            "orderPrice": decode_money_value(_get_bytes(osf, 23)),
            "amount": decode_money_value(_get_bytes(osf, 24)),
            "executedOrderPrice": decode_money_value(_get_bytes(osf, 25)),
            "currency": _get_str(osf, 26),
            "lotsRequested": _get_int64(osf, 27, 0),
            "lotsExecuted": _get_int64(osf, 28, 0),
            "lotsLeft": _get_int64(osf, 29, 0),
            "lotsCancelled": _get_int64(osf, 30, 0),
            "marker": _get_int32(osf, 31, 0),
            "trades": trades,
            "completionTime": decode_timestamp_iso(_get_bytes(osf, 35)),
            "exchange": _get_str(osf, 36),
            "instrumentUid": _get_str(osf, 41),
        }

    ping_buf = _get_bytes(f, 2)
    if ping_buf is not None:
        pf = _parse_proto_fields(ping_buf)
        out["ping"] = {
            "time": decode_timestamp_iso(_get_bytes(pf, 1)),
            "streamId": _get_str(pf, 2),
        }

    sub_buf = _get_bytes(f, 3)
    if sub_buf is not None:
        sf = _parse_proto_fields(sub_buf)
        out["subscription"] = {
            "trackingId": _get_str(sf, 1),
            "status": _get_int32(sf, 2, 0),
            "streamId": _get_str(sf, 4),
            "accounts": _get_str_list(sf, 5),
        }

    return out


def encode_trades_stream_req(accounts: List[str], ping_delay_ms: int = 60000) -> bytes:
    """
    TradesStreamRequest (orders.proto):
    1: repeated string accounts
    15: optional int32 ping_delay_ms (5000..180000)
    """
    out = bytearray()
    for acc in accounts:
        if acc:
            out.extend(_encode_string_field(1, str(acc)))
    if ping_delay_ms:
        out.extend(_encode_varint_field(15, int(ping_delay_ms)))
    return bytes(out)


def decode_trades_stream_resp(buf: bytes) -> Dict[str, Any]:
    """
    TradesStreamResponse (orders.proto):
    oneof payload:
      1: OrderTrades order_trades
      2: Ping ping
      3: SubscriptionResponse subscription
    """
    f = _parse_proto_fields(buf)
    out: Dict[str, Any] = {}

    ot_buf = _get_bytes(f, 1)
    if ot_buf is not None:
        otf = _parse_proto_fields(ot_buf)
        dir_enum = _get_int32(otf, 3, 0)
        trades = [decode_order_trade(b) for b in _get_bytes_list(otf, 5)]
        out["orderTrades"] = {
            "orderId": _get_str(otf, 1),
            "createdAt": decode_timestamp_iso(_get_bytes(otf, 2)),
            "direction": ORDER_DIRECTION_MAP.get(dir_enum, "ORDER_DIRECTION_UNSPECIFIED"),
            "figi": _get_str(otf, 4),
            "trades": trades,
            "accountId": _get_str(otf, 6),
            "instrumentUid": _get_str(otf, 7),
        }

    ping_buf = _get_bytes(f, 2)
    if ping_buf is not None:
        pf = _parse_proto_fields(ping_buf)
        out["ping"] = {
            "time": decode_timestamp_iso(_get_bytes(pf, 1)),
            "streamId": _get_str(pf, 2),
        }

    sub_buf = _get_bytes(f, 3)
    if sub_buf is not None:
        sf = _parse_proto_fields(sub_buf)
        out["subscription"] = {
            "trackingId": _get_str(sf, 1),
            "status": _get_int32(sf, 2, 0),
            "streamId": _get_str(sf, 4),
            "accounts": _get_str_list(sf, 5),
        }

    return out



# --- MarketDataStreamService ---
def encode_market_data_stream_req(req_dict: Dict[str, Any]) -> bytes:
    """
    Кодирует JSON-подобный словарь подписки MarketDataRequest в бинарный Protobuf:
    - subscribeCandlesRequest (field 1)
    - subscribeOrderBookRequest (field 2)
    - subscribeLastPriceRequest (field 5)
    """
    if "subscribeCandlesRequest" in req_dict:
        sub = req_dict["subscribeCandlesRequest"]
        action = SUBSCRIPTION_ACTION_SUBSCRIBE if "SUBSCRIBE" in str(sub.get("subscriptionAction", "SUBSCRIBE")).upper() and "UNSUBSCRIBE" not in str(sub.get("subscriptionAction", "")).upper() else SUBSCRIPTION_ACTION_UNSUBSCRIBE
        inner = _encode_varint_field(1, action)
        for inst in sub.get("instruments", []):
            iid = inst.get("instrumentId") or inst.get("figi") or ""
            iv_raw = inst.get("interval", "SUBSCRIPTION_INTERVAL_FIVE_MINUTES")
            iv_val = SUBSCRIPTION_INTERVAL_ENUM_MAP.get(iv_raw, 2) if isinstance(iv_raw, str) else int(iv_raw)
            c_inst = (
                _encode_string_field(1, iid)
                + _encode_varint_field(2, iv_val)
                + _encode_string_field(3, iid)
            )
            inner += _encode_bytes_field(2, c_inst)
        if sub.get("waitingClose"):
            inner += _encode_bool_field(3, True)
        # Поле 4: candle_source_type (0 = UNSPECIFIED — все свечи графика Т-Банка, включая выходные)
        src_raw = sub.get("candleSourceType")
        if src_raw in (1, "CANDLE_SOURCE_EXCHANGE", "1"):
            inner += _encode_varint_field(4, 1)
        return _encode_bytes_field(1, inner)

    if "subscribeOrderBookRequest" in req_dict:
        sub = req_dict["subscribeOrderBookRequest"]
        action = SUBSCRIPTION_ACTION_SUBSCRIBE if "UNSUBSCRIBE" not in str(sub.get("subscriptionAction", "SUBSCRIBE")).upper() else SUBSCRIPTION_ACTION_UNSUBSCRIBE
        inner = _encode_varint_field(1, action)
        for inst in sub.get("instruments", []):
            iid = inst.get("instrumentId") or inst.get("figi") or ""
            depth = int(inst.get("depth", 20))
            ob_inst = (
                _encode_string_field(1, iid)
                + _encode_varint_field(2, depth)
                + _encode_string_field(3, iid)
            )
            inner += _encode_bytes_field(2, ob_inst)
        return _encode_bytes_field(2, inner)

    if "subscribeLastPriceRequest" in req_dict:
        sub = req_dict["subscribeLastPriceRequest"]
        action = SUBSCRIPTION_ACTION_SUBSCRIBE if "UNSUBSCRIBE" not in str(sub.get("subscriptionAction", "SUBSCRIBE")).upper() else SUBSCRIPTION_ACTION_UNSUBSCRIBE
        inner = _encode_varint_field(1, action)
        for inst in sub.get("instruments", []):
            iid = inst.get("instrumentId") or inst.get("figi") or ""
            lp_inst = _encode_string_field(1, iid) + _encode_string_field(2, iid)
            inner += _encode_bytes_field(2, lp_inst)
        return _encode_bytes_field(5, inner)

    return b""


def decode_market_data_stream_resp(buf: bytes) -> Dict[str, Any]:
    """Декодирует бинарное сообщение MarketDataResponse из gRPC стрима в единый словарь."""
    f = _parse_proto_fields(buf)
    out: Dict[str, Any] = {}

    def _sub_status(sf_item: Dict[int, List[Tuple[int, Any]]], field_num: int) -> str:
        code = _get_int32(sf_item, field_num, 0)
        return SUBSCRIPTION_STATUS_ENUM_MAP.get(code, f"SUBSCRIPTION_STATUS_{code}")

    # 1: SubscribeCandlesResponse
    sc_buf = _get_bytes(f, 1)
    if sc_buf is not None:
        sf = _parse_proto_fields(sc_buf)
        subs = []
        for sub_buf in _get_bytes_list(sf, 2):
            x = _parse_proto_fields(sub_buf)
            subs.append({
                "figi": _get_str(x, 1),
                "interval": _get_int32(x, 2, 0),
                "subscriptionStatus": _sub_status(x, 3),
                "instrumentUid": _get_str(x, 4),
                "streamId": _get_str(x, 6),
                "subscriptionId": _get_str(x, 7),
                "ticker": _get_str(x, 10),
                "classCode": _get_str(x, 11),
            })
        out["subscribeCandlesResponse"] = {
            "trackingId": _get_str(sf, 1),
            "candlesSubscriptions": subs,
        }

    # 2: SubscribeOrderBookResponse
    sob_buf = _get_bytes(f, 2)
    if sob_buf is not None:
        sf = _parse_proto_fields(sob_buf)
        subs = []
        for sub_buf in _get_bytes_list(sf, 2):
            x = _parse_proto_fields(sub_buf)
            subs.append({
                "figi": _get_str(x, 1),
                "depth": _get_int32(x, 2, 0),
                "subscriptionStatus": _sub_status(x, 3),
                "instrumentUid": _get_str(x, 4),
                "streamId": _get_str(x, 5),
                "subscriptionId": _get_str(x, 6),
                "ticker": _get_str(x, 9),
                "classCode": _get_str(x, 10),
            })
        out["subscribeOrderBookResponse"] = {
            "trackingId": _get_str(sf, 1),
            "orderBookSubscriptions": subs,
        }

    # 5: Candle
    c_buf = _get_bytes(f, 5)
    if c_buf is not None:
        cf = _parse_proto_fields(c_buf)
        src_type = _get_int32(cf, 19, 0)
        out["candle"] = {
            "figi": _get_str(cf, 1),
            "interval": _get_int32(cf, 2, 0),
            "open": decode_quotation(_get_bytes(cf, 3)),
            "high": decode_quotation(_get_bytes(cf, 4)),
            "low": decode_quotation(_get_bytes(cf, 5)),
            "close": decode_quotation(_get_bytes(cf, 6)),
            "volume": _get_int64(cf, 7, 0),
            "time": decode_timestamp_iso(_get_bytes(cf, 8)),
            "lastTradeTs": decode_timestamp_iso(_get_bytes(cf, 9)),
            "instrumentUid": _get_str(cf, 10),
            "ticker": _get_str(cf, 11),
            "classCode": _get_str(cf, 12),
            "candleSourceType": src_type,
        }

    # 7: OrderBook
    ob_buf = _get_bytes(f, 7)
    if ob_buf is not None:
        out["orderbook"] = decode_order_book_msg(ob_buf)

    # 9: Ping
    ping_buf = _get_bytes(f, 9)
    if ping_buf is not None:
        pf = _parse_proto_fields(ping_buf)
        out["ping"] = {"time": decode_timestamp_iso(_get_bytes(pf, 1))}

    # 10: SubscribeLastPriceResponse
    slp_buf = _get_bytes(f, 10)
    if slp_buf is not None:
        sf = _parse_proto_fields(slp_buf)
        subs = []
        for sub_buf in _get_bytes_list(sf, 2):
            x = _parse_proto_fields(sub_buf)
            subs.append({
                "figi": _get_str(x, 1),
                "subscriptionStatus": _sub_status(x, 2),
                "instrumentUid": _get_str(x, 3),
                "streamId": _get_str(x, 4),
                "subscriptionId": _get_str(x, 5),
                "ticker": _get_str(x, 7),
                "classCode": _get_str(x, 8),
            })
        out["subscribeLastPriceResponse"] = {
            "trackingId": _get_str(sf, 1),
            "lastPriceSubscriptions": subs,
        }

    # 11: LastPrice
    lp_buf = _get_bytes(f, 11)
    if lp_buf is not None:
        lf = _parse_proto_fields(lp_buf)
        out["lastPrice"] = {
            "figi": _get_str(lf, 1),
            "price": decode_quotation(_get_bytes(lf, 2)),
            "time": decode_timestamp_iso(_get_bytes(lf, 3)),
            "ticker": _get_str(lf, 9),
            "classCode": _get_str(lf, 10),
            "instrumentUid": _get_str(lf, 11),
        }

    return out


# Флаг нативной поддержки декодирования статусов подписок (поля 1, 2, 10)
_host_sub_status = True


# =====================================================================
# 5. ВЫСОКОУРОВНЕВЫЙ НАТИВНЫЙ КЛИЕНТ TINKOFF GRPC (HTTP/2)
# =====================================================================

_SHARED_SSL_CREDS: Optional[Any] = None
_SHARED_SSL_CREDS_LOCK = threading.Lock()


def _get_shared_grpc_ssl_credentials() -> Any:
    """
    Возвращает единый (Singleton) объект grpc.ssl_channel_credentials на весь процесс.
    Исключает повторное чтение ca-certificates.crt (~220 КБ) и дублирование дерева
    сертификатов X509_STORE в C-куче BoringSSL при создании/переподключении каждого канала.
    Поддерживает дополнительные корневые сертификаты (НУЦ Минцифры) из BROKER_CA_BUNDLE / certs/.
    """
    global _SHARED_SSL_CREDS
    if _SHARED_SSL_CREDS is not None:
        return _SHARED_SSL_CREDS
    with _SHARED_SSL_CREDS_LOCK:
        if _SHARED_SSL_CREDS is None:
            root_certs: Optional[bytes] = None
            ca_path: Optional[str] = None
            try:
                try:
                    from .tls_utils import resolve_ca_bundle_path
                except ImportError:
                    from tls_utils import resolve_ca_bundle_path
                ca_path = resolve_ca_bundle_path()
            except Exception:
                ca_path = None
            if not ca_path:
                ca_path = os.environ.get("GRPC_DEFAULT_SSL_ROOTS_FILE_PATH") or _SYSTEM_CA_BUNDLE
            if ca_path and os.path.exists(ca_path):
                try:
                    with open(ca_path, "rb") as f:
                        root_certs = f.read()
                except Exception:
                    root_certs = None
            _SHARED_SSL_CREDS = grpc.ssl_channel_credentials(root_certificates=root_certs)
            del root_certs
    return _SHARED_SSL_CREDS


class TinkoffGrpcClient:
    """
    Нативный клиент gRPC (HTTP/2 + Protobuf) для T-Invest API (invest-public-api.tbank.ru:443).
    Управляет защищенным TLS-каналом, метаданными авторизации, отслеживанием лимитов
    (x-ratelimit-remaining / x-ratelimit-reset) и идентификаторов запросов (x-tracking-id).
    """

    def __init__(
        self,
        api_token: str,
        app_name: str = APP_NAME_DEFAULT,
        sandbox: bool = False,
        target: Optional[str] = None,
    ):
        self.api_token = (api_token or "").strip()
        self.app_name = app_name or APP_NAME_DEFAULT
        self.sandbox = sandbox
        self._targets = [target] if target else ([SANDBOX_GRPC_TARGET] if sandbox else list(PROD_GRPC_TARGETS))
        self._target_idx = 0
        self._channel: Optional[Any] = None
        # Изолированные HTTP/2 каналы для стримов (market_data и orders_stream),
        # чтобы сбой или переподключение одного потока никогда не вызывало 'Channel closed!' у других
        self._stream_channels: Dict[str, Any] = {}
        self._lock = threading.RLock()

        # Диагностика последнего вызова gRPC
        self.last_tracking_id: Optional[str] = None
        self.ratelimit_remaining: Optional[int] = None
        self.ratelimit_reset: Optional[int] = None
        self.last_grpc_error: Optional[str] = None

    @property
    def is_available(self) -> bool:
        return bool(GRPC_AVAILABLE and self.api_token)

    @property
    def current_target(self) -> str:
        return self._targets[self._target_idx % len(self._targets)]

    def _metadata(self) -> List[Tuple[str, str]]:
        return [
            ("authorization", f"Bearer {self.api_token}"),
            ("x-app-name", self.app_name),
        ]

    def _create_new_channel(self) -> Any:
        if not GRPC_AVAILABLE:
            raise RuntimeError("Пакет grpcio не установлен")
        creds = _get_shared_grpc_ssl_credentials()
        options = [
            ("grpc.keepalive_time_ms", 30000),
            ("grpc.keepalive_timeout_ms", 10000),
            ("grpc.keepalive_permit_without_calls", 1),
            ("grpc.http2.max_pings_without_data", 0),
            ("grpc.max_receive_message_length", 2 * 1024 * 1024),
            ("grpc.max_send_message_length", 512 * 1024),
            ("grpc.http2.lookahead_bytes", 65536),
            ("grpc.enable_retries", 0),
        ]
        return grpc.secure_channel(self.current_target, creds, options=options)

    def _get_channel(self) -> Any:
        with self._lock:
            if self._channel is None:
                self._channel = self._create_new_channel()
            return self._channel

    @staticmethod
    def _normalize_stream_key(stream_key: str) -> str:
        # Мультиплексируем легковесные потоки OrdersStreamService (order_state и trades)
        # в один общий HTTP/2 канал, сохраняя изоляцию от высокочастотного market_data
        if stream_key in ("order_state", "trades", "orders_stream"):
            return "orders_stream"
        return stream_key

    def _get_stream_channel(self, stream_key: str) -> Any:
        norm_key = self._normalize_stream_key(stream_key)
        with self._lock:
            ch = self._stream_channels.get(norm_key)
            if ch is None:
                ch = self._create_new_channel()
                self._stream_channels[norm_key] = ch
            return ch

    def reset_stream_channel(self, stream_key: str, switch_target: bool = False):
        """Сбрасывает только изолированный канал конкретного стрима, не затрагивая соседние потоки."""
        norm_key = self._normalize_stream_key(stream_key)
        with self._lock:
            ch = self._stream_channels.pop(norm_key, None)
            if ch is not None:
                try:
                    ch.close()
                except Exception:
                    pass
            if switch_target and len(self._targets) > 1:
                self._target_idx = (self._target_idx + 1) % len(self._targets)

    def reset_channel(self, switch_target: bool = False, close_streams: bool = False):
        """Сбрасывает унарный канал. Каналы активных стримов не закрываются, если не передан close_streams=True."""
        with self._lock:
            if self._channel is not None:
                try:
                    self._channel.close()
                except Exception:
                    pass
                self._channel = None
            if close_streams:
                for k, ch in list(self._stream_channels.items()):
                    try:
                        ch.close()
                    except Exception:
                        pass
                self._stream_channels.clear()
            if switch_target and len(self._targets) > 1:
                self._target_idx = (self._target_idx + 1) % len(self._targets)

    def _extract_call_metadata(self, call_obj: Any):
        """Извлекает x-tracking-id и x-ratelimit-* из trailing/initial метаданных gRPC."""
        try:
            meta_items = []
            if hasattr(call_obj, "initial_metadata"):
                meta_items.extend(call_obj.initial_metadata() or [])
            if hasattr(call_obj, "trailing_metadata"):
                meta_items.extend(call_obj.trailing_metadata() or [])
            for k, v in meta_items:
                key = str(k).lower()
                if key == "x-tracking-id":
                    self.last_tracking_id = str(v)
                elif key == "x-ratelimit-remaining":
                    try:
                        self.ratelimit_remaining = int(v)
                    except ValueError:
                        pass
                elif key == "x-ratelimit-reset":
                    try:
                        self.ratelimit_reset = int(v)
                    except ValueError:
                        pass
        except Exception:
            pass

    def _unary_call(
        self,
        service: str,
        method: str,
        req_bytes: bytes,
        resp_decoder: Callable[[bytes], Dict[str, Any]],
        timeout: float = 10.0,
    ) -> Dict[str, Any]:
        full_method = f"/{PACKAGE}.{service}/{method}"
        ch = self._get_channel()
        callable_rpc = ch.unary_unary(
            full_method,
            request_serializer=lambda x: x,
            response_deserializer=resp_decoder,
        )
        try:
            response, call = callable_rpc.with_call(
                req_bytes,
                metadata=self._metadata(),
                timeout=timeout,
            )
            self._extract_call_metadata(call)
            self.last_grpc_error = None
            return response
        except grpc.RpcError as rpc_err:
            self._extract_call_metadata(rpc_err)
            code = rpc_err.code() if hasattr(rpc_err, "code") else None
            details = rpc_err.details() if hasattr(rpc_err, "details") else str(rpc_err)
            # Пытаемся достать текстовое сообщение бизнес-ошибки из метаданных Т-Банка
            meta_msg = ""
            try:
                for k, v in (rpc_err.trailing_metadata() or []):
                    if str(k).lower() == "message" and v:
                        meta_msg = str(v).strip()
                        break
            except Exception:
                pass
            details_str = str(details or "").strip()
            if meta_msg and details_str and details_str not in meta_msg:
                combined_msg = f"[{details_str}] {meta_msg}"
            else:
                combined_msg = meta_msg or details_str
            err_text = f"gRPC {code.name if code else 'ERROR'}: {combined_msg}"
            if self.last_tracking_id:
                err_text += f" [tracking_id={self.last_tracking_id}]"
            self.last_grpc_error = err_text

            if code in (grpc.StatusCode.UNAVAILABLE, grpc.StatusCode.DEADLINE_EXCEEDED):
                self.reset_channel(switch_target=True)
            raise RuntimeError(err_text) from rpc_err

    # --- Методы сервисов ---

    def get_accounts(self, timeout: float = 10.0) -> Dict[str, Any]:
        service = "SandboxService" if self.sandbox else "UsersService"
        return self._unary_call(service, "GetAccounts", encode_get_accounts_req(), decode_get_accounts_resp, timeout=timeout)

    def find_instrument(self, query: str, timeout: float = 10.0) -> Dict[str, Any]:
        return self._unary_call(
            "InstrumentsService",
            "FindInstrument",
            encode_find_instrument_req(query),
            decode_find_instrument_resp,
            timeout=timeout,
        )

    def get_instrument_by(self, id_type: int, class_code: str, instrument_id: str, timeout: float = 10.0) -> Dict[str, Any]:
        return self._unary_call(
            "InstrumentsService",
            "GetInstrumentBy",
            encode_instrument_req(id_type, class_code, instrument_id),
            decode_instrument_resp,
            timeout=timeout,
        )

    def get_future_by(self, id_type: int, class_code: str, instrument_id: str, timeout: float = 10.0) -> Dict[str, Any]:
        return self._unary_call(
            "InstrumentsService",
            "FutureBy",
            encode_instrument_req(id_type, class_code, instrument_id),
            decode_future_resp,
            timeout=timeout,
        )

    def get_futures_margin(self, instrument_id: str, timeout: float = 6.0) -> Dict[str, Any]:
        return self._unary_call(
            "InstrumentsService",
            "GetFuturesMargin",
            encode_get_futures_margin_req(instrument_id),
            decode_get_futures_margin_resp,
            timeout=timeout,
        )

    def get_risk_rates(self, instrument_ids: List[str], timeout: float = 6.0) -> Dict[str, Any]:
        return self._unary_call(
            "InstrumentsService",
            "GetRiskRates",
            encode_get_risk_rates_req(instrument_ids),
            decode_get_risk_rates_resp,
            timeout=timeout,
        )

    def get_asset_fundamentals(self, asset_uids: List[str], timeout: float = 8.0) -> Dict[str, Any]:
        return self._unary_call(
            "InstrumentsService",
            "GetAssetFundamentals",
            encode_get_asset_fundamentals_req(asset_uids),
            decode_get_asset_fundamentals_resp,
            timeout=timeout,
        )

    def get_trading_schedules(
        self,
        exchange: str = "MOEX",
        from_dt: Any = None,
        to_dt: Any = None,
        timeout: float = 6.0,
    ) -> Dict[str, Any]:
        return self._unary_call(
            "InstrumentsService",
            "TradingSchedules",
            encode_trading_schedules_req(exchange=exchange, from_dt=from_dt, to_dt=to_dt),
            decode_trading_schedules_resp,
            timeout=timeout,
        )

    def get_positions(self, account_id: str, timeout: float = 10.0) -> Dict[str, Any]:
        service = "SandboxService" if self.sandbox else "OperationsService"
        method = "GetSandboxPositions" if self.sandbox else "GetPositions"
        return self._unary_call(
            service,
            method,
            encode_positions_req(account_id),
            decode_positions_resp,
            timeout=timeout,
        )

    def get_portfolio(self, account_id: str, timeout: float = 10.0) -> Dict[str, Any]:
        service = "SandboxService" if self.sandbox else "OperationsService"
        method = "GetSandboxPortfolio" if self.sandbox else "GetPortfolio"
        return self._unary_call(
            service,
            method,
            encode_portfolio_req(account_id),
            decode_portfolio_resp,
            timeout=timeout,
        )

    def get_last_prices(self, instrument_ids: List[str], timeout: float = 5.0) -> Dict[str, Any]:
        return self._unary_call(
            "MarketDataService",
            "GetLastPrices",
            encode_get_last_prices_req(instrument_ids),
            decode_get_last_prices_resp,
            timeout=timeout,
        )

    def get_candles(
        self,
        instrument_id: str,
        from_dt: Any,
        to_dt: Any,
        interval: Any,
        timeout: float = 10.0,
    ) -> Dict[str, Any]:
        return self._unary_call(
            "MarketDataService",
            "GetCandles",
            encode_get_candles_req(instrument_id, from_dt, to_dt, interval),
            decode_get_candles_resp,
            timeout=timeout,
        )

    def get_trading_status(self, instrument_id: str, timeout: float = 5.0) -> Dict[str, Any]:
        return self._unary_call(
            "MarketDataService",
            "GetTradingStatus",
            encode_get_trading_status_req(instrument_id),
            decode_get_trading_status_resp,
            timeout=timeout,
        )

    def get_order_book(self, instrument_id: str, depth: int = 20, timeout: float = 5.0) -> Dict[str, Any]:
        return self._unary_call(
            "MarketDataService",
            "GetOrderBook",
            encode_get_order_book_req(instrument_id, depth),
            decode_order_book_msg,
            timeout=timeout,
        )

    def post_order(
        self,
        instrument_id: str,
        quantity: int,
        direction: Any,
        account_id: str,
        order_type: Any,
        order_id: str,
        price: Optional[float] = None,
        confirm_margin_trade: bool = True,
        timeout: float = 10.0,
    ) -> Dict[str, Any]:
        service = "SandboxService" if self.sandbox else "OrdersService"
        method = "PostSandboxOrder" if self.sandbox else "PostOrder"
        req = encode_post_order_req(
            instrument_id=instrument_id,
            quantity=quantity,
            direction=direction,
            account_id=account_id,
            order_type=order_type,
            order_id=order_id,
            price=price,
            confirm_margin_trade=confirm_margin_trade,
        )
        return self._unary_call(service, method, req, decode_post_order_resp, timeout=timeout)

    def cancel_order(
        self,
        account_id: str,
        order_id: str,
        order_id_type: Optional[Any] = None,
        timeout: float = 10.0,
    ) -> Dict[str, Any]:
        service = "SandboxService" if self.sandbox else "OrdersService"
        method = "CancelSandboxOrder" if self.sandbox else "CancelOrder"
        return self._unary_call(
            service,
            method,
            encode_cancel_order_req(account_id, order_id, order_id_type=order_id_type),
            decode_cancel_order_resp,
            timeout=timeout,
        )

    def get_order_state(
        self,
        account_id: str,
        order_id: str,
        price_type: int = 0,
        order_id_type: Optional[Any] = None,
        timeout: float = 5.0,
    ) -> Dict[str, Any]:
        service = "SandboxService" if self.sandbox else "OrdersService"
        method = "GetSandboxOrderState" if self.sandbox else "GetOrderState"
        return self._unary_call(
            service,
            method,
            encode_get_order_state_req(account_id, order_id, price_type=price_type, order_id_type=order_id_type),
            decode_order_state,
            timeout=timeout,
        )

    def get_orders(self, account_id: str, timeout: float = 10.0) -> Dict[str, Any]:
        service = "SandboxService" if self.sandbox else "OrdersService"
        method = "GetSandboxOrders" if self.sandbox else "GetOrders"
        return self._unary_call(
            service,
            method,
            encode_get_orders_req(account_id),
            decode_get_orders_resp,
            timeout=timeout,
        )

    def replace_order(
        self,
        account_id: str,
        order_id: str,
        idempotency_key: str,
        quantity: int,
        price: Optional[float] = None,
        price_type: int = PRICE_TYPE_CURRENCY,
        timeout: float = 10.0,
    ) -> Dict[str, Any]:
        service = "SandboxService" if self.sandbox else "OrdersService"
        method = "ReplaceSandboxOrder" if self.sandbox else "ReplaceOrder"
        req = encode_replace_order_req(
            account_id=account_id,
            order_id=order_id,
            idempotency_key=idempotency_key,
            quantity=quantity,
            price=price,
            price_type=price_type,
        )
        return self._unary_call(service, method, req, decode_post_order_resp, timeout=timeout)

    def order_state_stream(self, accounts: List[str], ping_delay_millis: int = 60000) -> Iterator[Dict[str, Any]]:
        """
        Серверный gRPC-поток OrdersStreamService/OrderStateStream на собственном изолированном HTTP/2 канале.
        Возвращает итератор декодированных событий OrderStateStreamResponse в реальном времени.
        """
        full_method = f"/{PACKAGE}.OrdersStreamService/OrderStateStream"
        ch = self._get_stream_channel("order_state")
        stream_rpc = ch.unary_stream(
            full_method,
            request_serializer=lambda x: x,
            response_deserializer=decode_order_state_stream_resp,
        )
        req_bytes = encode_order_state_stream_req(accounts=accounts, ping_delay_millis=ping_delay_millis)
        return stream_rpc(req_bytes, metadata=self._metadata())

    def trades_stream(self, accounts: List[str], ping_delay_ms: int = 60000) -> Iterator[Dict[str, Any]]:
        """
        Серверный gRPC-поток OrdersStreamService/TradesStream на собственном изолированном HTTP/2 канале.
        Возвращает итератор декодированных сделок пользователя (TradesStreamResponse) в реальном времени.
        """
        full_method = f"/{PACKAGE}.OrdersStreamService/TradesStream"
        ch = self._get_stream_channel("trades")
        stream_rpc = ch.unary_stream(
            full_method,
            request_serializer=lambda x: x,
            response_deserializer=decode_trades_stream_resp,
        )
        req_bytes = encode_trades_stream_req(accounts=accounts, ping_delay_ms=ping_delay_ms)
        return stream_rpc(req_bytes, metadata=self._metadata())

    def market_data_stream(self, request_iterator: Iterator[Dict[str, Any]]) -> Iterator[Dict[str, Any]]:
        """
        Двунаправленный gRPC-поток MarketDataStreamService/MarketDataStream на собственном изолированном HTTP/2 канале.
        Принимает итератор словарей подписок, возвращает итератор декодированных событий MarketDataResponse.
        """
        full_method = f"/{PACKAGE}.MarketDataStreamService/MarketDataStream"
        ch = self._get_stream_channel("market_data")
        stream_rpc = ch.stream_stream(
            full_method,
            request_serializer=encode_market_data_stream_req,
            response_deserializer=decode_market_data_stream_resp,
        )
        return stream_rpc(request_iterator, metadata=self._metadata())

