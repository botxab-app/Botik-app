# Используем легковесный образ Node.js с поддержкой Python 3 для исполнения торговых скриптов
FROM node:20-bullseye-slim

# Установка Python 3 и базовых утилит
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    python3-grpcio \
    python3-protobuf \
    python3-requests \
    python3-websocket \
    python3-websockets \
    python3-aiohttp \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Устанавливаем Python-зависимости (включая gRPC finam-sdk)
COPY requirements.txt ./
RUN pip3 install --no-cache-dir -r requirements.txt

# Создаем рабочую директорию
WORKDIR /app

# Копируем package.json и lock-файлы для кэширования слоев
COPY package*.json ./

# Устанавливаем зависимости Node.js (поддерживаем сборку как с package-lock.json, так и с bun.lock)
RUN if [ -f package-lock.json ]; then \
      npm ci --include=dev --no-audit --no-fund; \
    else \
      npm install --include=dev --no-audit --no-fund; \
    fi

# Копируем все исходники проекта
COPY . .

# Создаем директории для логов, состояния и данных роботов с правами non-root пользователя node
RUN mkdir -p logs state bot_data certs && chown -R node:node /app

# Собираем клиентский бандл (Vite) только если образ используется в монолитном режиме (для trading-core BUILD_FRONTEND=false)
ARG BUILD_FRONTEND=true
RUN if [ "$BUILD_FRONTEND" = "true" ]; then \
      npm run build && chown -R node:node /app/dist; \
    fi && npm cache clean --force

# Переключаемся на непривилегированного пользователя (FinTech container hardening)
USER node

# Порт приложения
EXPOSE 3000

ENV NODE_ENV=production
ENV PORT=3000
ENV BIND_HOST=0.0.0.0

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT:-3000}/api/health" >/dev/null || exit 1

# Запуск сервера
CMD ["npm", "run", "start"]
