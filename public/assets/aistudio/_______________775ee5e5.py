import aiohttp
import asyncio
import json
import logging
from typing import Optional, Dict, Any, List

# --- НАСТРОЙКА ЛОГГИРОВАНИЯ ---
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(levelname)s - %(message)s',
    datefmt='%Y-%m-%d %H:%M:%S'
)
logger = logging.getLogger(__name__)

# --- КОНФИГУРАЦИЯ ---
# !!! ЗАМЕНИТЕ НА ВАШ РЕАЛЬНЫЙ REFRESH-ТОКЕН !!!
REFRESH_TOKEN = "токен"

# ПРАВИЛЬНЫЕ URL из документации
AUTH_URL = "https://be.broker.ru/trade-api-keycloak/realms/tradeapi/protocol/openid-connect/token"
INSTRUMENTS_URL = "https://be.broker.ru/trade-api-information-service/api/v1/instruments/by-tickers"

# --- КЛАСС ДЛЯ УПРАВЛЕНИЯ ТОКЕНАМИ ---
class TokenManager:
    """Управление access и refresh токенами"""
    
    def __init__(self, refresh_token: str):
        self.refresh_token = refresh_token
        self.access_token: Optional[str] = None
    
    async def get_access_token(self) -> Optional[str]:
        """Получить access токен"""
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
                    else:
                        logger.error("Access-токен не получен")
                        return None
                    
            except aiohttp.ClientError as e:
                logger.error(f"Сетевая ошибка при получении токена: {e}")
                return None
            except Exception as e:
                logger.error(f"Непредвиденная ошибка при получении токена: {e}")
                return None

# --- КЛАСС ДЛЯ РАБОТЫ С API ---
class BCSInstrumentAPI:
    """Клиент для получения информации об инструментах"""
    
    def __init__(self, token_manager: TokenManager):
        self.token_manager = token_manager
    
    async def get_instruments_by_tickers(
        self, 
        tickers: List[str]
    ) -> Optional[List[Dict[str, Any]]]:
        """
        Получить информацию по инструментам на основе тикеров
        POST https://be.broker.ru/trade-api-information-service/api/v1/instruments/by-tickers
        Возвращает список инструментов
        """
        access_token = await self.token_manager.get_access_token()
        if not access_token:
            logger.error("Не удалось получить access-токен")
            return None
        
        headers = {
            "Authorization": f"Bearer {access_token}",
            "Content-Type": "application/json",
            "Accept": "application/json"
        }
        
        payload = {
            "tickers": tickers
        }
        
        async with aiohttp.ClientSession() as session:
            try:
                logger.info(f"Запрос к {INSTRUMENTS_URL} с тикерами: {tickers}")
                async with session.post(INSTRUMENTS_URL, json=payload, headers=headers) as response:
                    if response.status == 401:
                        logger.warning("Токен истек, пробуем обновить...")
                        access_token = await self.token_manager.get_access_token()
                        if not access_token:
                            return None
                        headers["Authorization"] = f"Bearer {access_token}"
                        async with session.post(INSTRUMENTS_URL, json=payload, headers=headers) as retry_response:
                            if retry_response.status != 200:
                                error_text = await retry_response.text()
                                logger.error(f"Ошибка API: {retry_response.status} - {error_text}")
                                return None
                            data = await retry_response.json()
                            # Может вернуть список или словарь
                            return self._parse_response(data)
                    
                    elif response.status != 200:
                        error_text = await response.text()
                        logger.error(f"Ошибка API: {response.status} - {error_text}")
                        return None
                    
                    data = await response.json()
                    # Может вернуть список или словарь
                    return self._parse_response(data)
                    
            except aiohttp.ClientError as e:
                logger.error(f"Сетевая ошибка при запросе к API: {e}")
                return None
            except Exception as e:
                logger.error(f"Непредвиденная ошибка: {e}")
                import traceback
                logger.error(traceback.format_exc())
                return None
    
    def _parse_response(self, data: Any) -> Optional[List[Dict[str, Any]]]:
        """Парсит ответ API, который может быть списком или словарем"""
        if isinstance(data, list):
            # Если вернулся список инструментов
            logger.info(f"Получен список из {len(data)} инструментов")
            return data
        elif isinstance(data, dict):
            # Если вернулся словарь с ключом 'instruments'
            instruments = data.get('instruments', [])
            logger.info(f"Получен словарь с {len(instruments)} инструментами")
            return instruments
        else:
            logger.error(f"Неожиданный формат ответа: {type(data)}")
            return None
    
    def print_instrument_details(self, instrument: Dict[str, Any]) -> None:
        """Красиво выводит детальную информацию об инструменте"""
        print("\n" + "="*70)
        print("📊 ИНФОРМАЦИЯ ОБ ИНСТРУМЕНТЕ")
        print("="*70)
        
        # Основная информация
        print(f"🔹 Тикер: {instrument.get('ticker', 'N/A')}")
        print(f"🔹 Название: {instrument.get('displayName', instrument.get('shortName', 'N/A'))}")
        print(f"🔹 ISIN: {instrument.get('isin', 'N/A')}")
        print(f"🔹 Тип: {instrument.get('instrumentType', instrument.get('type', 'N/A'))}")
        print(f"🔹 Валюта торгов: {instrument.get('tradingCurrency', 'N/A')}")
        print(f"🔹 Валюта номинала: {instrument.get('currencyNominal', 'N/A')}")
        
        # Торговые параметры
        print(f"\n💹 Торговые параметры:")
        print(f"   • Размер лота: {instrument.get('lotSize', 'N/A')}")
        print(f"   • Минимальный шаг цены: {instrument.get('minimumStep', 'N/A')}")
        print(f"   • Стоимость шага цены: {instrument.get('stepPrice', 'N/A')}")
        print(f"   • Валюта шага цены: {instrument.get('currencyStepPrice', 'N/A')}")
        print(f"   • Точность (scale): {instrument.get('scale', 'N/A')}")
        
        # Информация об эмитенте
        print(f"\n🏢 Об эмитенте:")
        print(f"   • Эмитент: {instrument.get('issuerName', 'N/A')}")
        print(f"   • Код регистрации: {instrument.get('registrationCode', 'N/A')}")
        print(f"   • Сектор бизнеса: {instrument.get('businessSector', 'N/A')}")
        
        # Дополнительные параметры
        print(f"\n📋 Дополнительно:")
        print(f"   • Код CFI: {instrument.get('cfi', 'N/A')}")
        print(f"   • Номинал: {instrument.get('faceValue', 'N/A')}")
        print(f"   • Код расчетов: {instrument.get('settleCode', 'N/A')}")
        print(f"   • Доступен для шорта: {'Да' if instrument.get('isCanShort') else 'Нет'}")
        print(f"   • Доступен для лонга: {'Да' if instrument.get('isCanMargin') else 'Нет'}")
        print(f"   • Для квалов: {'Да' if instrument.get('isQualifiedOnly') else 'Нет'}")
        print(f"   • Доступен неквалифицированным: {'Да' if instrument.get('availableForUnqualified') else 'Нет'}")
        
        # Борды (площадки)
        boards = instrument.get('boards', [])
        if boards:
            print(f"\n🏛️ Торговые площадки:")
            for board in boards:
                print(f"   • {board.get('classCode', 'N/A')} ({board.get('exchange', 'N/A')})")
        
        # Дата погашения для облигаций
        maturity_date = instrument.get('maturityDate')
        if maturity_date:
            print(f"\n📅 Дата погашения: {maturity_date}")
        
        # Купонная информация для облигаций
        coupon_rate = instrument.get('couponRate')
        if coupon_rate:
            print(f"   • Ставка купона: {coupon_rate}%")
        next_coupon = instrument.get('nextCoupon')
        if next_coupon:
            print(f"   • Следующий купон: {next_coupon}")
        
        # Остальные поля
        ignored_keys = {'ticker', 'displayName', 'shortName', 'isin', 'instrumentType', 'type', 
                       'tradingCurrency', 'currencyNominal', 'lotSize', 'minimumStep', 'stepPrice',
                       'currencyStepPrice', 'scale', 'issuerName', 'registrationCode', 'businessSector',
                       'cfi', 'faceValue', 'settleCode', 'isCanShort', 'isCanMargin', 'isQualifiedOnly',
                       'availableForUnqualified', 'boards', 'maturityDate', 'couponRate', 'nextCoupon'}
        other_keys = [k for k in instrument.keys() if k not in ignored_keys]
        if other_keys:
            print(f"\n🔄 Другие данные:")
            for key in other_keys:
                print(f"   • {key}: {instrument.get(key, 'N/A')}")
        
        print("="*70)

# --- ГЛАВНАЯ ФУНКЦИЯ ---
async def main():
    # Проверяем токен
    if REFRESH_TOKEN == "ваш_refresh_токен_здесь":
        print("❌ Ошибка: Необходимо указать refresh-токен!")
        print("\n📌 Инструкция по получению refresh-токена:")
        print("1. Зайдите в веб-версию БКС Мир инвестиций")
        print("2. Откройте инструменты разработчика (F12)")
        print("3. Перейдите на вкладку Network (Сеть)")
        print("4. Найдите любой запрос к API")
        print("5. Скопируйте refresh_token из запроса")
        print("6. Вставьте его в переменную REFRESH_TOKEN")
        return
    
    # Создаем менеджер токенов
    token_manager = TokenManager(REFRESH_TOKEN)
    
    # Создаем клиент API
    api_client = BCSInstrumentAPI(token_manager)
    
    # Тикер для поиска
    ticker_to_find = "SBER"
    
    print(f"\n🔍 Поиск информации по тикеру: {ticker_to_find}")
    print("-"*70)
    
    # Получаем информацию
    instruments = await api_client.get_instruments_by_tickers([ticker_to_find])
    
    if instruments is None:
        print(f"❌ Не удалось получить информацию по тикеру '{ticker_to_find}'")
        return
    
    if not instruments:
        print(f"❌ Инструмент с тикером '{ticker_to_find}' не найден")
        print("\n💡 Возможные причины:")
        print("1. Тикер SPBE может быть не активен на бирже")
        print("2. Возможно, нужно использовать другой тикер (например, 'SBER')")
        print("3. Проверьте права доступа вашего токена")
        return
    
    print(f"\n✅ Найдено инструментов: {len(instruments)}")
    
    # Выводим детальную информацию
    for idx, instrument in enumerate(instruments, 1):
        print(f"\n📌 Инструмент #{idx}")
        api_client.print_instrument_details(instrument)
    
    # Сохраняем результат
    try:
        filename = f"{ticker_to_find}_details.json"
        with open(filename, 'w', encoding='utf-8') as f:
            json.dump(instruments, f, ensure_ascii=False, indent=2)
        print(f"\n💾 Данные сохранены в файл: {filename}")
    except Exception as e:
        print(f"⚠️ Не удалось сохранить файл: {e}")

# --- ТОЧКА ВХОДА ---
if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\n👋 Программа завершена")
    except Exception as e:
        logger.error(f"Фатальная ошибка: {e}")