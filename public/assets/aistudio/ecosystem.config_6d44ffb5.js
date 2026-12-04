// pm2: N шардов robot_host. Каждый шард берёт свою часть клиентов по хэшу id.
// Файл лежит в robot_host\, корень проекта (clients.json, venv, trading_bot) — на уровень выше.
// Запуск:    pm2 start robot_host\ecosystem.config.js
// Раскладка: python robot_host\host.py --config clients.json --plan 4
const path = require('path');

const SHARDS = 4;
const ROOT = path.resolve(__dirname, '..');
const PY = process.platform === 'win32'
  ? path.join(ROOT, 'venv', 'Scripts', 'python.exe')
  : path.join(ROOT, 'venv', 'bin', 'python');

module.exports = {
  apps: Array.from({ length: SHARDS }, (_, i) => ({
    name: `robots-${i}`,
    script: path.join(__dirname, 'host.py'),
    interpreter: PY,
    args: `--config clients.json --shard ${i} --shards ${SHARDS}`,
    cwd: ROOT,
    autorestart: true,
    restart_delay: 10000,
    max_memory_restart: '6G',
    // роботам нужно до ~75 с, чтобы выйти из своих циклов и сохранить состояние
    kill_timeout: 80000,
    env: {
      PYTHONUNBUFFERED: '1',
      PYTHONIOENCODING: 'utf-8',
    },
  })),
};
