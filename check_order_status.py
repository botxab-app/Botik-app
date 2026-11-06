#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
check_order_status.py — утилита быстрой проверки статуса заявки BCS с подробной расшифровкой причины отказа.
Использование:
    python3 check_order_status.py <client_order_id> [--refresh-token ТОКЕН] [--watch СЕК]
"""

import argparse
import os
import sys
import time
from typing import Any, Dict, Optional, Tuple

import requests
from requests.adapters import HTTPAdapter

BASE_URL = "https://be.broker.ru"
AUTH_PATH = "/trade-api-keycloak/realms/tradeapi/protocol/openid-connect/token"
ORDER_PATH = "/trade-api-bff-operations/api/v1/orders"

STATUS_MAP = {
    0: "NEW", 1: "PARTIALLY_FILLED", 2: "FILLED",
    4: "CANCELLED", 5: "REPLACED", 6: "CANCEL_PENDING",
    8: "REJECTED", 9: "REPLACE_PENDING", 10: "PENDING_NEW",
}

# ====================== РАСШИФРОВКА ПРИЧИН ОТКАЗА ======================
# Числовые коды OrdRejReason (стандарт FIX 4.4)
REJECT_REASON_CODES: Dict[int, str] = {
    1: "Неизвестный инструмент (тикер не найден)",
    2: "Торговая сессия закрыта (биржа не принимает заявки)",
    3: "Заявка превышает лимит (слишком большой объём)",
    4: "Слишком поздно для ввода заявки",
    5: "Неизвестная заявка (OrderID не найден)",
    6: "Дубликат заявки (clientOrderId уже использовался)",
    7: "Цена вне допустимого диапазона",
    8: "Инструмент приостановлен / торги остановлены",
    9: "Торги по инструменту запрещены",
    10: "Неверный идентификатор пользователя / нет прав",
    11: "Неподдерживаемая характеристика заявки (тип, TIF и т.п.)",
    12: "Недостаточно средств / превышен лимит позиции",
    13: "Некорректное количество (не кратно лоту, 0 или отрицательное)",
    14: "Некорректная цена (не кратна шагу, отрицательная)",
    15: "Неизвестный счёт / счёт заблокирован",
    16: "Цена не соответствует текущей рыночной",
    17: "Кросс-сделка запрещена",
    18: "Заявка отклонена по правилам риск-менеджмента",
    99: "Другая причина (подробности в текстовом поле)",
}

# Текстовые причины (на случай, если API вернёт строку)
TEXT_REASON_HINTS: Dict[str, str] = {
    "insufficient funds": "Недостаточно средств на счёте",
    "insufficient position": "Недостаточно бумаг в позиции (продажа больше, чем есть)",
    "invalid price": "Некорректная цена (не кратна шагу или вне диапазона)",
    "invalid quantity": "Некорректное количество (не кратно лоту)",
    "market closed": "Рынок закрыт / торговая сессия не активна",
    "trading session closed": "Торговая сессия закрыта",
    "transaction not available": "Биржа закрыта (вне торговой сессии MOEX TQBR)",
    "unknown instrument": "Неизвестный инструмент",
    "unknown ticker": "Тикер не найден на бирже",
    "duplicate": "Дубликат заявки (clientOrderId уже использовался)",
    "not authorized": "Нет прав на торговлю этим инструментом",
    "risk": "Отклонено риск-менеджментом",
    "limit exceeded": "Превышен лимит (объём или позиция)",
    "запрещен данный тип заявки": "Рыночные заявки запрещены биржей в текущей фазе торгов/аукциона MOEX",
    "запрещен тип заявки": "Рыночные заявки запрещены биржей в текущей фазе торгов/аукциона MOEX",
    "auction": "Период биржевого аукциона MOEX: данный тип заявки запрещен",
    "аукцион": "Период биржевого аукциона MOEX: данный тип заявки запрещен",
    "trading session phase": "Текущая фаза сессии MOEX не поддерживает данный тип ордера",
    "order type not supported": "Тип заявки не поддерживается биржей в текущем режиме торгов",
    "market order not allowed": "Рыночные заявки запрещены в текущей фазе аукциона MOEX",
    "unsupported order type": "Тип заявки не поддерживается биржей в данной фазе торгов",
}


def explain_reject_reason(reason_raw: Any, order_data: Optional[Dict[str, Any]] = None) -> str:
    """
    Превращает сырое значение rejectReason в понятное объяснение на русском.
    Пробует:
      1. Числовой код → словарь REJECT_REASON_CODES
      2. Текст → поиск подстроки в TEXT_REASON_HINTS
      3. Fallback → показывает исходное значение как есть
    """
    if reason_raw is None or reason_raw == "" or reason_raw == 0:
        return "Причина не указана брокером (поле rejectReason пустое)"

    # --- Попытка 1: число или строка-число ---
    if isinstance(reason_raw, (int, float)):
        code = int(reason_raw)
        if code in REJECT_REASON_CODES:
            return f"{REJECT_REASON_CODES[code]} (код {code})"
        return f"Неизвестный числовой код причины: {code}"

    if isinstance(reason_raw, str):
        stripped = reason_raw.strip()

        # Если это число в строке
        if stripped.isdigit():
            code = int(stripped)
            if code in REJECT_REASON_CODES:
                return f"{REJECT_REASON_CODES[code]} (код {code})"
            return f"Неизвестный числовой код причины: {code}"

        # --- Попытка 2: поиск по текстовым шаблонам ---
        lower = stripped.lower()
        for pattern, explanation in TEXT_REASON_HINTS.items():
            if pattern in lower:
                return f"{explanation} (исходный текст: «{stripped}»)"

        # --- Попытка 3: вернуть как есть ---
        return f"Причина от брокера: «{stripped}»"

    # На случай неожиданного типа
    return f"Причина от брокера (raw): {reason_raw!r}"


def build_session() -> requests.Session:
    session = requests.Session()
    session.mount("https://", HTTPAdapter(max_retries=3))
    return session


def extract_error(response: requests.Response) -> str:
    try:
        data = response.json()
        if isinstance(data, dict):
            for key in ("message", "error_description", "error", "description", "reason"):
                value = data.get(key)
                if value:
                    return str(value)
            raw_nested = data.get("data")
            nested = raw_nested[-1] if (isinstance(raw_nested, list) and raw_nested and isinstance(raw_nested[-1], dict)) else (raw_nested if isinstance(raw_nested, dict) else None)
            if isinstance(nested, dict):
                for key in ("message", "error_description", "reason", "rejectReason", "rejectMessage"):
                    value = nested.get(key)
                    if value:
                        return explain_reject_reason(value, nested)
        text = response.text.strip()
    except ValueError:
        text = response.text.strip()
    return text[:1000] or "неизвестная ошибка"


def get_access_token(session: requests.Session, refresh_token: str) -> Tuple[Optional[str], Optional[int]]:
    url = BASE_URL + AUTH_PATH
    payload = {
        "client_id": "trade-api-write",
        "refresh_token": refresh_token,
        "grant_type": "refresh_token",
    }
    last_status = None
    for attempt in range(1, 4):
        try:
            response = session.post(url, data=payload, timeout=10)
        except requests.RequestException as exc:
            print(f"[AUTH] Ошибка соединения (попытка {attempt}/3): {exc}")
            if attempt < 3:
                time.sleep(2 ** (attempt - 1))
            continue
        last_status = response.status_code
        if response.status_code == 200:
            data = response.json()
            token = data.get("access_token")
            if not token:
                print("[AUTH] В ответе отсутствует access_token")
                return None, response.status_code
            print("[AUTH] OK | access_token получен")
            return token, response.status_code
        print(f"[AUTH] HTTP {response.status_code} (попытка {attempt}/3): {extract_error(response)}")
        if response.status_code in (400, 401, 403):
            break
        if attempt < 3:
            time.sleep(2 ** (attempt - 1))
    return None, last_status


def get_order_status(session, access_token: str, client_order_id: str) -> Optional[Dict[str, Any]]:
    url = BASE_URL + ORDER_PATH
    cid_str = str(client_order_id).strip()
    id_type = "1" if (len(cid_str) == 36 and cid_str.count("-") == 4) else "2"
    headers = {"Authorization": f"Bearer {access_token}", "Accept": "application/json"}
    try:
        response = session.get(url, params={"orderId": cid_str, "orderIdType": id_type}, headers=headers, timeout=10)
    except requests.RequestException as exc:
        print(f"[ORDER] Ошибка запроса: {exc}")
        return None
    if response.status_code != 200:
        print(f"[ORDER] HTTP {response.status_code}: {extract_error(response)}")
        return None
    try:
        data = response.json()
    except ValueError:
        print("[ORDER] Сервер вернул некорректный JSON")
        return None
    raw_data = data.get("data") if isinstance(data, dict) else None
    if isinstance(raw_data, list):
        dict_items = [x for x in raw_data if isinstance(x, dict)]
        order_data = dict_items[-1] if dict_items else None
        for item in reversed(dict_items):
            if str(item.get("orderStatus", "")).strip() in ("2", "4", "5", "8"):
                order_data = item
                break
    elif isinstance(raw_data, dict):
        order_data = raw_data
    else:
        order_data = None
    if not isinstance(order_data, dict):
        print("[ORDER] В ответе отсутствует корректное поле data")
        print(f"[ORDER] Ответ: {data}")
        return None
    try:
        status_code = int(order_data.get("orderStatus", -1))
    except (TypeError, ValueError):
        status_code = -1
    status_text = STATUS_MAP.get(status_code, f"UNKNOWN({status_code})")

    def as_float(key: str) -> float:
        try:
            return float(order_data.get(key, 0) or 0)
        except (TypeError, ValueError):
            return 0.0

    # Собираем все возможные поля с причиной
    reason_candidates = {
        "rejectReason": order_data.get("rejectReason"),
        "reject_reason": order_data.get("reject_reason"),
        "rejectMessage": order_data.get("rejectMessage"),
        "message": order_data.get("message"),
        "text": order_data.get("text"),
    }
    reason_raw = next((v for v in reason_candidates.values() if v not in (None, "", 0)), None)

    return {
        "status_code": status_code,
        "status_text": status_text,
        "clientOrderId": order_data.get("clientOrderId") or client_order_id,
        "orderId": order_data.get("orderId"),
        "ticker": order_data.get("ticker"),
        "classCode": order_data.get("classCode"),
        "side": order_data.get("side"),
        "orderType": order_data.get("orderType"),
        "price": order_data.get("price"),
        "averagePrice": order_data.get("averagePrice"),
        "orderQuantity": as_float("orderQuantity"),
        "executedQuantity": as_float("executedQuantity"),
        "remainedQuantity": order_data.get("remainedQuantity"),
        "executionId": order_data.get("executionId"),
        "executionValue": order_data.get("executionValue"),
        "commission": order_data.get("commission"),
        "transactionTime": order_data.get("transactionTime"),
        "tradeDate": order_data.get("tradeDate"),
        "rejectReasonRaw": reason_raw,
        "rejectReasonHuman": explain_reject_reason(reason_raw, order_data),
        "raw": order_data,
    }


def print_status(status: Dict[str, Any]) -> None:
    code = status["status_code"]
    text = status["status_text"]
    executed = status["executedQuantity"]
    total = status["orderQuantity"]

    print("\n" + "=" * 72)
    print(" СТАТУС ЗАЯВКИ")
    print("=" * 72)
    print(f"ClientOrderId : {status['clientOrderId']}")
    print(f"OrderId       : {status.get('orderId') or '-'}")
    print(f"Ticker        : {status.get('ticker') or '-'}")
    print(f"Side          : {status.get('side') or '-'}")
    print(f"Status        : {text} (code={code})")
    print(f"Quantity      : {executed:g}/{total:g}")
    print(f"Price         : {status.get('price') or '-'}")
    print(f"AveragePrice  : {status.get('averagePrice') or '-'}")
    print(f"Time          : {status.get('transactionTime') or '-'}")

    # ===== БЛОК ПРИЧИНЫ ОТКАЗА =====
    if code == 8:
        print("\n" + "-" * 72)
        print(" ❌ ПРИЧИНА ОТКАЗА (REJECTED)")
        print("-" * 72)
        print(f"Сырое значение: {status['rejectReasonRaw']!r}")
        print(f"Объяснение:    {status['rejectReasonHuman']}")
        print("-" * 72)
    elif code in (4, 5):
        reason = status.get("rejectReasonHuman")
        if reason and "не указана" not in reason:
            print(f"\nПричина отмены/замены: {reason}")

    # ===== ИТОГ =====
    if code == 2:
        print("\nRESULT : ✅ ЗАЯВКА ПОЛНОСТЬЮ ИСПОЛНЕНА")
    elif code == 1:
        print("\nRESULT : ⏳ ЗАЯВКА ЧАСТИЧНО ИСПОЛНЕНА")
    elif code == 8:
        print("\nRESULT : ❌ ЗАЯВКА ОТКЛОНЕНА БРОКЕРОМ/БИРЖЕЙ")
    elif code in (4, 5):
        print("\nRESULT : ❌ ЗАЯВКА ОТМЕНЕНА / ЗАМЕНЕНА")
    else:
        print("\nRESULT : 🔄 ЗАЯВКА ЕЩЁ В РАБОТЕ")
    print("=" * 72)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Проверка статуса заявки BCS с расшифровкой причины отказа.")
    parser.add_argument("client_order_id", nargs="?", help="clientOrderId заявки")
    parser.add_argument("--refresh-token", default=os.getenv("BCS_REFRESH_TOKEN"))
    parser.add_argument("--watch", type=float, metavar="SEC", default=0)
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    refresh_token = args.refresh_token or input("Введите BCS refresh token: ").strip()
    if not refresh_token:
        print("Ошибка: refresh token не указан")
        return 2
    client_order_id = args.client_order_id or input("Введите clientOrderId заявки: ").strip()
    if not client_order_id:
        print("Ошибка: clientOrderId не указан")
        return 2

    session = build_session()
    access_token, _ = get_access_token(session, refresh_token)
    if not access_token:
        print("Не удалось получить access token")
        return 1

    while True:
        status = get_order_status(session, access_token, client_order_id)
        if status is None:
            new_token, _ = get_access_token(session, refresh_token)
            if new_token and new_token != access_token:
                access_token = new_token
                status = get_order_status(session, access_token, client_order_id)
        if status is not None:
            print_status(status)
            if args.watch > 0 and status["status_code"] in (2, 4, 5, 8):
                break
        if args.watch <= 0:
            break
        time.sleep(max(0.2, args.watch))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
