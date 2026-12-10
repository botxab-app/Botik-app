#!/usr/bin/env python3
"""
Entrypoint для запуска фьючерсного робота "Futures" (FORTS / SPBFUT: MA / MACD / RSI / Elliott Wave)
из Node.js BotProcessManager или командной строки.
"""
import sys
import multik_runner


def main():
    if "--bot-type" not in sys.argv:
        sys.argv.extend(["--bot-type", "futures"])
    if "--class-code" not in sys.argv:
        sys.argv.extend(["--class-code", "SPBFUT"])
    multik_runner.main()


if __name__ == "__main__":
    main()
