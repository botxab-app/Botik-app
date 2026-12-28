import aiohttp
import asyncio
import json
import logging
from typing import Optional, Dict, Any, List

import websockets

# --- НАСТРОЙКА ЛОГГИРОВАНИЯ ---
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(levelname)s - %(message)s',
    datefmt='%Y-%m-%d %H:%M:%S'
)
logger = logging.getLogger(__name__)

# --- КОНФИГУРАЦИЯ ---
REFRESH_TOKEN = "токен"

# HTTP URL
AUTH_URL = "https://be.broker.ru/trade-api-keycloak/realms/tradeapi/protocol/openid-connect/token"
INSTRUMENTS_URL = "https://be.broker.ru/trade-api-information-service/api/v1/instruments/by-tickers"
LIMITS_URL = "https://be.broker.ru/trade-api-bff-limit/api/v1/limits"

# WebSocket URL
WS_QUOTES_URL = "wss://ws.broker.ru/trade-api-market-data-connector/api/v1/market-data/ws"
WS_MARGINAL_URL = "wss://ws.broker.ru/trade-api-bff-marginal-indicators/api/v1/marginal-indicators/ws"


# --- КЛАСС ДЛЯ УПРАВЛЕНИЯ ТОКЕНАМИ ---
class TokenManager:
    """Управление access и refresh токенами"""

    def __init__(self, refresh_token: str):
        self.refresh_token = refresh_token
        self.access_token: Optional[str] = None

    async def get_access_token(self) -> Optional[str]:
        logger.info("Запрашиваем access-токен...")

        data = {
            "client_id": "trade-api-write",
            "refresh_token": self.refresh_token,
            "grant_type": "refresh_token"
        }
        headers = {
            "Accept": "application/json",
            "Content-Type": "application/x-www-form-urlencoded"
        }

        async with aiohttp.ClientSession() as session:
            try:
                async with session.post(AUTH_URL, data=data, headers=headers) as response:
                    if response.status != 200:
                        error_text = await response.text()
                        logger.error(f"Ошибка получения токена: {response.status} - {error_text}")
                        return None
                    token_data = await response.json()
                    self.access_token = token_data.get("access_token")
                    if self.access_token:
                        logger.info("Access-токен получен успешно")
                        return self.access_token
                    logger.error("Access-токен не получен")
                    return None
            except Exception as e:
                logger.error(f"Ошибка при получении токена: {e}")
                return None


# --- КЛАСС ДЛЯ РАБОТЫ С API ---
class BCSInstrumentAPI:
    """Клиент для получения информации об инструментах, лимитах и ГО"""

    def __init__(self, token_manager: TokenManager):
        self.token_manager = token_manager

    # ---------- HTTP методы ----------
    async def _request_with_retry(
        self, method: str, url: str, max_retries: int = 3, **kwargs
    ) -> Optional[Dict[str, Any]]:
        access_token = await self.token_manager.get_access_token()
        if not access_token:
            return None

        headers = kwargs.pop("headers", {})
        headers["Authorization"] = f"Bearer {access_token}"
        headers.setdefault("Accept", "application/json")

        async with aiohttp.ClientSession() as session:
            for attempt in range(1, max_retries + 1):
                try:
                    logger.info(f"Запрос [{method}] {url} (попытка {attempt}/{max_retries})")
                    async with session.request(method, url, headers=headers, **kwargs) as response:
                        if response.status == 401 and attempt < max_retries:
                            logger.warning("Токен истек, обновляем...")
                            access_token = await self.token_manager.get_access_token()
                            if not access_token:
                                return None
                            headers["Authorization"] = f"Bearer {access_token}"
                            continue
                        if response.status == 429:
                            if attempt < max_retries:
                                delay = 2 ** attempt
                                logger.warning(f"429 Too Many Requests, ждём {delay} сек...")
                                await asyncio.sleep(delay)
                                continue
                            return None
                        if response.status == 200:
                            return await response.json()
                        error_text = await response.text()
                        logger.error(f"Ошибка API: {response.status} - {error_text}")
                        return None
                except aiohttp.ClientError as e:
                    logger.error(f"Сетевая ошибка: {e}")
                    if attempt < max_retries:
                        await asyncio.sleep(2 ** attempt)
                        continue
                    return None
        return None

    async def get_instruments_by_tickers(self, tickers: List[str]) -> Optional[List[Dict[str, Any]]]:
        payload = {"tickers": tickers}
        data = await self._request_with_retry(
            "POST", INSTRUMENTS_URL, json=payload,
            headers={"Content-Type": "application/json"}
        )
        if data is None:
            return None
        return self._parse_instruments_response(data)

    async def get_limits(self) -> Optional[Dict[str, Any]]:
        return await self._request_with_retry("GET", LIMITS_URL)

    def _parse_instruments_response(self, data: Any) -> Optional[List[Dict[str, Any]]]:
        if isinstance(data, list):
            return data
        if isinstance(data, dict):
            return data.get("instruments", [])
        return None

    # ---------- WebSocket: ГО через котировки ----------
    async def get_margin_from_quotes(
        self, ticker: str, class_code: str, timeout: float = 15.0
    ) -> Optional[Dict[str, Any]]:
        """
        Подключиться к WebSocket котировок, подписаться на инструмент,
        вернуть buyDepo / sellDepo из первого сообщения, где они присутствуют.
        """
        access_token = await self.token_manager.get_access_token()
        if not access_token:
            logger.error("Нет access-токена для WebSocket")
            return None

        async def _fetch():
            headers = {"Authorization": f"Bearer {access_token}"}
            async with websockets.connect(WS_QUOTES_URL, additional_headers=headers) as ws:
                # Подписка на котировки (dataType=3)
                subscribe_msg = {
                    "subscribeType": 0,
                    "dataType": 3,
                    "instruments": [{"ticker": ticker, "classCode": class_code}]
                }
                await ws.send(json.dumps(subscribe_msg))
                logger.info(f"WS подписка на котировки: {ticker} ({class_code})")

                async for message in ws:
                    data = json.loads(message)
                    # Ищем поля ГО
                    if "buyDepo" in data or "sellDepo" in data:
                        return {
                            "ticker": ticker,
                            "classCode": class_code,
                            "buyDepo": data.get("buyDepo"),
                            "sellDepo": data.get("sellDepo"),
                        }
                    # Если пришла ошибка
                    if data.get("responseType") == "Quotes" and "errors" in data:
                        logger.warning(f"WS ошибка котировок: {data['errors']}")
                        return None
                return None

        try:
            return await asyncio.wait_for(_fetch(), timeout=timeout)
        except asyncio.TimeoutError:
            logger.warning(f"Таймаут ожидания ГО для {ticker} ({class_code})")
            return None
        except Exception as e:
            logger.error(f"Ошибка WebSocket котировок: {e}")
            return None

    # ---------- WebSocket: ГО через маржинальные показатели ----------
    async def get_margin_from_marginal(
        self, ticker: str, timeout: float = 10.0
    ) -> Optional[Dict[str, Any]]:
        """
        Подключиться к WebSocket маржинальных показателей,
        найти futuresPortfolio[] с нужным тикером и вернуть futuresCollateral.
        """
        access_token = await self.token_manager.get_access_token()
        if not access_token:
            return None

        async def _fetch():
            headers = {"Authorization": f"Bearer {access_token}"}
            async with websockets.connect(WS_MARGINAL_URL, additional_headers=headers) as ws:
                logger.info("WS подключение к маржинальным показателям...")
                async for message in ws:
                    data = json.loads(message)
                    # Ищем futuresParameters -> futuresPortfolio
                    fp = data.get("futuresParameters", {})
                    portfolio = fp.get("futuresPortfolio", [])
                    for item in portfolio:
                        if item.get("ticker") == ticker:
                            return {
                                "ticker": ticker,
                                "futuresCollateral": item.get("futuresCollateral"),
                                "currentValue": item.get("currentValue"),
                                "balanceValue": item.get("balanceValue"),
                            }
                return None

        try:
            return await asyncio.wait_for(_fetch(), timeout=timeout)
        except asyncio.TimeoutError:
            logger.warning(f"Таймаут ожидания маржинальных данных для {ticker}")
            return None
        except Exception as e:
            logger.error(f"Ошибка WebSocket маржинальных показателей: {e}")
            return None

    # ---------- Вывод ----------
    def print_instrument_details(self, instrument: Dict[str, Any]) -> None:
        print("\n" + "=" * 70)
        print("📊 ИНФОРМАЦИЯ ОБ ИНСТРУМЕНТЕ")
        print("=" * 70)
        print(f"🔹 Тикер: {instrument.get('ticker', 'N/A')}")
        print(f"🔹 Название: {instrument.get('displayName', instrument.get('shortName', 'N/A'))}")
        print(f"🔹 ISIN: {instrument.get('isin', 'N/A')}")
        print(f"🔹 Тип: {instrument.get('instrumentType', instrument.get('type', 'N/A'))}")
        print(f"🔹 Валюта торгов: {instrument.get('tradingCurrency', 'N/A')}")
        print(f"🔹 Размер лота: {instrument.get('lotSize', 'N/A')}")
        print(f"🔹 Минимальный шаг: {instrument.get('minimumStep', 'N/A')}")
        print(f"🔹 Стоимость шага: {instrument.get('stepPrice', 'N/A')}")
        print("=" * 70)

    def print_limits(self, limits: Dict[str, Any]) -> None:
        print("\n" + "=" * 70)
        print("💰 ИНФОРМАЦИЯ О ЛИМИТАХ ПОРТФЕЛЯ")
        print("=" * 70)

        money_limits = limits.get("moneyLimits", [])
        if money_limits:
            print("\n💵 Денежные средства:")
            for m in money_limits:
                currency = m.get("currencyCode", "N/A")
                qty = m.get("quantity", {})
                qty_val = qty.get("value", "N/A") if isinstance(qty, dict) else qty
                print(f"   • {currency}: доступно {qty_val}, заблокировано {m.get('locked', 0)}")

        depo_limits = limits.get("depoLimit", [])
        if depo_limits:
            print("\n📦 Позиции:")
            for d in depo_limits:
                ticker = d.get("ticker", "N/A")
                qty = d.get("quantity", {})
                qty_val = qty.get("value", "N/A") if isinstance(qty, dict) else qty
                print(f"   • {ticker}: {qty_val} шт., средняя цена {d.get('averagePrice', 'N/A')}")

        futures_limits = limits.get("futuresLimits", [])
        if futures_limits:
            print("\n📈 Фьючерсные лимиты:")
            for f in futures_limits:
                print(f"   • {f.get('currencyCode', 'N/A')}: лимит ГО {f.get('cbpLimit', 'N/A')}, "
                      f"использовано под заявки {f.get('cbplUsedForOrders', 0)}")

        print("=" * 70)

    def print_margin_info(self, margin_data: Dict[str, Any], source: str) -> None:
        print("\n" + "=" * 70)
        print(f"🛡️ ГАРАНТИЙНОЕ ОБЕСПЕЧЕНИЕ (источник: {source})")
        print("=" * 70)
        for key, value in margin_data.items():
            print(f"   • {key}: {value}")
        print("=" * 70)


# --- ГЛАВНАЯ ФУНКЦИЯ ---
async def main():
    if REFRESH_TOKEN == "ваш_refresh_токен_здесь":
        print("❌ Укажите refresh-токен!")
        return

    token_manager = TokenManager(REFRESH_TOKEN)
    api_client = BCSInstrumentAPI(token_manager)

    ticker_to_find = "IMOEXF"
    class_code = "RFUD"  # класс фьючерсов FORTS; при необходимости замените

    # 1. Информация об инструменте (HTTP)
    print(f"\n🔍 Поиск информации по тикеру: {ticker_to_find}")
    instruments = await api_client.get_instruments_by_tickers([ticker_to_find])

    if instruments:
        print(f"✅ Найдено инструментов: {len(instruments)}")
        for inst in instruments:
            api_client.print_instrument_details(inst)
            # Пытаемся определить classCode из boards
            boards = inst.get("boards", [])
            if boards:
                class_code = boards[0].get("classCode", class_code)
                print(f"   classCode для WS: {class_code}")
    else:
        print("❌ Инструмент не найден или ошибка HTTP")

    # 2. Лимиты (HTTP)
    print("\n💰 Запрос лимитов...")
    limits = await api_client.get_limits()
    if limits:
        api_client.print_limits(limits)
    else:
        print("❌ Не удалось получить лимиты")

    # 3. ГО через WebSocket котировок (buyDepo / sellDepo)
    print(f"\n🛡️ Запрос ГО через WebSocket котировок для {ticker_to_find} ({class_code})...")
    margin_quotes = await api_client.get_margin_from_quotes(ticker_to_find, class_code)
    if margin_quotes:
        api_client.print_margin_info(margin_quotes, "WebSocket котировки (buyDepo/sellDepo)")
    else:
        print("⚠️ ГО через котировки не получено (поле может отсутствовать для данного инструмента)")

    # 4. ГО через WebSocket маржинальных показателей (futuresCollateral)
    print(f"\n🛡️ Запрос ГО через WebSocket маржинальных показателей для {ticker_to_find}...")
    margin_marginal = await api_client.get_margin_from_marginal(ticker_to_find)
    if margin_marginal:
        api_client.print_margin_info(margin_marginal, "WebSocket маржинальные показатели (futuresCollateral)")
    else:
        print("⚠️ ГО через маржинальные показатели не получено (возможно, позиция отсутствует)")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\n👋 Программа завершена")
    except Exception as e:
        logger.error(f"Фатальная ошибка: {e}")