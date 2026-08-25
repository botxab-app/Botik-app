import { BotConfig } from '../types/bot';

/**
 * Generates long_bot_config.json content compatible with the original Python script
 */
export function generateBotConfigJson(config: BotConfig, allConfigs?: BotConfig[]): string {
  const configsToExport = allConfigs && allConfigs.length > 0 ? allConfigs : [config];
  
  const payload = {
    refresh_token: config.refreshToken || "ВСТАВЬТЕ_ВАШ_REFRESH_TOKEN_ИЗ_БКС",
    last_update: new Date().toISOString(),
    primary_bot: {
      ticker: config.ticker,
      E: config.E,
      C: config.C,
      P: config.P,
      Z: config.Z,
      order_type: config.orderType
    },
    instances: configsToExport.map(b => ({
      id: b.id,
      name: b.name,
      ticker: b.ticker,
      E: b.E,
      C: b.C,
      P: b.P,
      Z: b.Z,
      order_type: b.orderType
    }))
  };

  return JSON.stringify(payload, null, 2);
}

/**
 * Generates a ready-to-run standalone Python launcher for this specific bot configuration
 */
export function generateSingleBotPythonScript(config: BotConfig): string {
  return `#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Запуск робота Мартингейла для ${config.ticker} (${config.name})
Сгенерировано в приложении Botik
"""
import sys
import os
import json

# Импортируем оригинальный класс робота
try:
    from martingale_v3 import LongBot
except ImportError:
    print("❌ Файл martingale_v3.py не найден в текущей папке!")
    print("   Пожалуйста, положите данный скрипт рядом с martingale_v3.py")
    sys.exit(1)

# Параметры конфигурации
CONFIG = {
    "name": "${config.name.replace(/"/g, '\\"')}",
    "ticker": "${config.ticker}",
    "E": ${config.E},
    "C": ${config.C},
    "P": ${config.P},
    "Z": ${config.Z},
    "order_type": "${config.orderType}",
    "refresh_token": "${config.refreshToken || ''}"
}

def main():
    print("=" * 65)
    print(f"🤖 Запуск робота: {CONFIG['name']} [{CONFIG['ticker']}]")
    print(f"💰 Кошелек E: {CONFIG['E']:.2f} RUB | Мартингейл C: {CONFIG['C']} | Падение P: {CONFIG['P']}% | Тейк Z: {CONFIG['Z']}%")
    print(f"⚡ Тип заявок: {CONFIG['order_type'].upper()}")
    print("=" * 65)

    token = CONFIG["refresh_token"].strip() or None
    
    try:
        bot = LongBot(
            refresh_token=token,
            order_type=CONFIG["order_type"],
            auto_connect_ws=True
        )
        
        # Запуск торговой логики Мартингейла без изменений
        bot.run_martingale(
            ticker=CONFIG["ticker"],
            E=CONFIG["E"],
            C=CONFIG["C"],
            P=CONFIG["P"],
            Z=CONFIG["Z"]
        )
    except KeyboardInterrupt:
        print("\\n🛑 Бот остановлен комбинацией Ctrl+C")
    except Exception as e:
        print(f"\\n❌ Ошибка запуска бота: {e}")

if __name__ == "__main__":
    main()
`;
}

/**
 * Generates a Multi-instance runner script in Python that executes multiple bots in parallel
 */
export function generateMultiBotRunnerScript(configs: BotConfig[]): string {
  const configsJson = JSON.stringify(
    configs.map(c => ({
      name: c.name,
      ticker: c.ticker,
      E: c.E,
      C: c.C,
      P: c.P,
      Z: c.Z,
      order_type: c.orderType,
      refresh_token: c.refreshToken || null
    })),
    null,
    4
  );

  return `#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Менеджер параллельного запуска экземпляров робота Мартингейла
Сгенерировано в приложении Botik
"""
import sys
import time
import threading
from typing import List, Dict

try:
    from martingale_v3 import LongBot
except ImportError:
    print("❌ Файл martingale_v3.py не найден в текущей папке!")
    sys.exit(1)

BOTS_CONFIG: List[Dict] = ${configsJson}

def run_single_instance(cfg: Dict):
    print(f"🚀 Запуск экземпляра {cfg['name']} ({cfg['ticker']})...")
    try:
        bot = LongBot(
            refresh_token=cfg.get("refresh_token") or None,
            order_type=cfg.get("order_type", "market"),
            auto_connect_ws=True
        )
        bot.run_martingale(
            ticker=cfg["ticker"],
            E=float(cfg["E"]),
            C=float(cfg["C"]),
            P=float(cfg["P"]),
            Z=float(cfg["Z"])
        )
    except Exception as e:
        print(f"❌ Ошибка в роботе {cfg['ticker']}: {e}")

def main():
    print("=" * 70)
    print(f"🤖 Botik Multi-Runner: Запуск {len(BOTS_CONFIG)} роботов параллельно")
    print("=" * 70)

    threads = []
    for cfg in BOTS_CONFIG:
        t = threading.Thread(target=run_single_instance, args=(cfg,), daemon=True)
        t.start()
        threads.append(t)
        time.sleep(2) # Небольшая пауза между авторизациями

    print("✅ Все экземпляры запущены. Нажмите Ctrl+C для выхода.")
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        print("\\n🛑 Остановка всех роботов...")

if __name__ == "__main__":
    main()
`;
}
