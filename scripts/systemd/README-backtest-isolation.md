# Изоляция бэктестов на Linux VPS (PM2 + systemd slice)

Этот набор конфигураций ограничивает суммарные ресурсы (CPU / RAM / I/O) всех одновременно запущенных бэктестов на Linux VPS, где приложение работает под PM2 (`botik-test`).

Даже **без** настройки `systemd` бэктесты уже защищены встроенными механизмами Linux:
- `nice=10` (пониженный CPU-приоритет относительно боевых шардов и PostgreSQL);
- `prctl(PR_SET_PDEATHSIG, SIGTERM)` + проверка `BACKTEST_PARENT_PID` (защита от «сирот» при `SIGKILL` Node.js);
- `/proc/self/oom_score_adj = 1000` (OOM Killer всегда сначала выберет бэктест, не трогая БД и `robot_host.py`);
- `RLIMIT_CPU` (страховочный лимит процессорного времени) и graceful shutdown при `pm2 restart botik-test`.

Подключение `botik-backtest.slice` добавляет жёсткие **cgroup v2**-квоты на группу бэктестов целиком.

---

## Вариант A: PM2 работает от обычного пользователя (рекомендуется)

> Пример для пользователя `botik` (замените на вашего пользователя Linux).

### 1. Включить user lingering и проверить делегирование cgroup v2

Выполните один раз от `root` (или через `sudo`):

```bash
sudo loginctl enable-linger "$USER"
```

Проверьте, что `systemd --user` видит контроллеры `cpu`, `memory`, `io`:

```bash
cat "/sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/cgroup.controllers"
```

Если в выводе нет `cpu` или `io`, включите делегирование для user-сессий:

```bash
sudo mkdir -p /etc/systemd/system/user@.service.d
sudo tee /etc/systemd/system/user@.service.d/delegate.conf <<'EOF'
[Service]
Delegate=cpu cpuset io memory pids
EOF
sudo systemctl daemon-reload
```

### 2. Установить `botik-backtest.slice`

```bash
mkdir -p ~/.config/systemd/user
cp scripts/systemd/botik-backtest.slice ~/.config/systemd/user/botik-backtest.slice
# Отредактируйте CPUQuota / MemoryMax под ваши vCPU и RAM:
nano ~/.config/systemd/user/botik-backtest.slice

systemctl --user daemon-reload
```

### 3. Проверить работу `systemd-run --user`

```bash
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
systemd-run --user --scope --quiet --slice=botik-backtest.slice -- /bin/true && echo "OK"
```

### 4. Прописать переменные в `.env` (или в `ecosystem.config.js` для PM2)

```dotenv
BACKTEST_SYSTEMD_SLICE="botik-backtest.slice"
BACKTEST_SYSTEMD_USER="true"
# При необходимости укажите XDG_RUNTIME_DIR явно (сервер также умеет определять /run/user/<uid> автоматически):
# XDG_RUNTIME_DIR="/run/user/1000"
# Опционально — закрепить бэктесты за отдельными ядрами:
# BACKTEST_CPU_AFFINITY="2-3"
```

Перезапустите PM2 с обновлением env:

```bash
pm2 restart botik-test --update-env
```

---

## Вариант B: PM2 работает от `root`

```bash
cp scripts/systemd/botik-backtest.slice /etc/systemd/system/botik-backtest.slice
systemctl daemon-reload
systemd-run --scope --quiet --slice=botik-backtest.slice -- /bin/true && echo "OK"
```

В `.env`:

```dotenv
BACKTEST_SYSTEMD_SLICE="botik-backtest.slice"
BACKTEST_SYSTEMD_USER="false"
```

Затем:

```bash
pm2 restart botik-test --update-env
```

---

## Проверка в работе

Во время запущенного бэктеста выполните:

```bash
# Для non-root:
systemctl --user status botik-backtest.slice
# Для root:
systemctl status botik-backtest.slice
```

Если по какой-то причине `systemd-run` недоступен (например, не включён linger), сервер запишет одно предупреждение в лог и автоматически переключится на fallback-изоляцию (`nice + prctl + oom_score_adj + affinity`) без прерывания работы пользователей.

---

## Этап 6: Тёплый пул Python-воркеров (ускорение частых быстрых бэктестов)

По умолчанию бэктесты запускаются в классическом одноразовом режиме (`one-shot` процесс на каждый запуск). При высокой нагрузке от десятков пользователей можно включить **тёплый пул переиспользуемых Python-воркеров**, который убирает ~0.2–0.5 сек накладных расходов на старт интерпретатора и импорт модулей при каждом запросе.

Добавьте в `.env`:

```dotenv
BACKTEST_WORKER_POOL_ENABLED="true"
BACKTEST_WORKER_POOL_MAX_IDLE="2"
BACKTEST_WORKER_MAX_JOBS="50"
BACKTEST_WORKER_IDLE_TTL_MS="120000"
BACKTEST_WORKER_MAX_RSS_MB="768"
```

Особенности безопасности и изоляции пула:
- Каждый воркер запускается с теми же ограничениями (`systemd-run --slice=botik-backtest.slice`, `nice`, `oom_score_adj=1000`, `PR_SET_PDEATHSIG`, allowlist переменных окружения).
- Воркер автоматически пересоздаётся после `BACKTEST_WORKER_MAX_JOBS` расчётов, при превышении `BACKTEST_WORKER_MAX_RSS_MB` или после простоя `BACKTEST_WORKER_IDLE_TTL_MS`.
- При таймауте, отмене запроса пользователем или переполнении вывода воркер **немедленно уничтожается** (`SIGTERM` → `SIGKILL`) и никогда не возвращается в пул.

---

## Этап 6: Ночной предзагрузчик свечей популярных тикеров MOEX

Чтобы утренние и дневные бэктесты по популярным бумагам (`SBER`, `GAZP`, `LKOH`, `ROSN`, `YDEX` и др.) с первого раза читались прямо из PostgreSQL без ожидания ответов MOEX ISS, установите systemd timer `botik-moex-preloader.timer` (запуск ежедневно в 06:30 МСК, внутри `botik-backtest.slice` с `Nice=15` и `IOSchedulingClass=idle`).

### Установка (для non-root пользователя)

```bash
cp scripts/systemd/botik-moex-preloader.service ~/.config/systemd/user/
cp scripts/systemd/botik-moex-preloader.timer ~/.config/systemd/user/
# Поправьте WorkingDirectory и путь к .env в botik-moex-preloader.service:
nano ~/.config/systemd/user/botik-moex-preloader.service

systemctl --user daemon-reload
systemctl --user enable --now botik-moex-preloader.timer
systemctl --user list-timers botik-moex-preloader.timer
```

### Пробный ручной запуск

```bash
python3 -m trading_bot.moex_preloader --tickers SBER,GAZP --timeframes H1,D --days 90
```

Параметры предзагрузчика также можно задавать в `.env` через `BACKTEST_PRELOAD_TICKERS`, `BACKTEST_PRELOAD_TIMEFRAMES`, `BACKTEST_PRELOAD_DAYS` и `BACKTEST_PRELOAD_PAUSE_MS`.

