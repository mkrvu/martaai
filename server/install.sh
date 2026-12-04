#!/usr/bin/env bash
# Установка и обновление сервера Марты на чистом Ubuntu 22.04/24.04.
# Первый запуск:   curl -fsSL https://raw.githubusercontent.com/mkrvu/martaai/main/server/install.sh | BOT_TOKEN='токен из BotFather' ADMIN='@ваш_ник' bash
# Обновление кода: curl -fsSL https://raw.githubusercontent.com/mkrvu/martaai/main/server/install.sh | bash
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Запустите от root"; exit 1; }
export DEBIAN_FRONTEND=noninteractive
APP=/opt/marta
DATA=/var/lib/marta

echo "== Пакеты"
apt-get update -qq
apt-get install -y -qq curl git ca-certificates >/dev/null
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
if ! command -v caddy >/dev/null; then
  curl -fsSL "https://caddyserver.com/api/download?os=linux&arch=$(dpkg --print-architecture)" -o /usr/local/bin/caddy
  chmod +x /usr/local/bin/caddy
fi

echo "== Код"
if [ -d "$APP/.git" ]; then git -C "$APP" fetch -q origin main && git -C "$APP" reset -q --hard origin/main
else git clone -q https://github.com/mkrvu/martaai "$APP"; fi

id marta >/dev/null 2>&1 || useradd --system --home "$DATA" --shell /usr/sbin/nologin marta
mkdir -p "$DATA" && chown marta:marta "$DATA" && chmod 700 "$DATA"

IP=$(curl -fsS4 https://api.ipify.org || hostname -I | awk '{print $1}')
DOMAIN=${DOMAIN:-$(echo "$IP" | tr . -).sslip.io}

# токен бота и ник админа нужны только при первом запуске — дальше они хранятся в базе
ENVF=/etc/marta.env
umask 077; : > "$ENVF"
if [ ! -f "$DATA/db.json" ]; then
  [ -n "${BOT_TOKEN:-}" ] || { echo "Укажите BOT_TOKEN='токен из BotFather'"; exit 1; }
  [ -n "${ADMIN:-}" ] || { echo "Укажите ADMIN='@ваш_ник_в_Telegram'"; exit 1; }
  printf 'BOT_TOKEN=%s\nADMIN=%s\n' "$BOT_TOKEN" "$ADMIN" > "$ENVF"
fi

cat > /etc/systemd/system/marta.service <<EOF
[Unit]
Description=Marta server
After=network-online.target
[Service]
User=marta
Environment=DATA_DIR=$DATA STATIC_DIR=$APP PORT=3000 ALLOWED_ORIGINS=https://mkrvu.github.io
EnvironmentFile=-$ENVF
ExecStart=/usr/bin/node $APP/server/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=$DATA
[Install]
WantedBy=multi-user.target
EOF

mkdir -p /etc/caddy
cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
  encode gzip
  reverse_proxy 127.0.0.1:3000
}
EOF
cat > /etc/systemd/system/caddy.service <<'EOF'
[Unit]
Description=Caddy
After=network-online.target
[Service]
ExecStart=/usr/local/bin/caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
ExecReload=/usr/local/bin/caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
Environment=XDG_DATA_HOME=/var/lib/caddy XDG_CONFIG_HOME=/etc/caddy
Restart=always
[Install]
WantedBy=multi-user.target
EOF

# автообновление: раз в 5 минут забирает код из GitHub и перезапускает сервер, если что-то изменилось
cat > /usr/local/bin/marta-update <<'EOF'
#!/bin/sh
cd /opt/marta || exit 0
OLD=$(git rev-parse HEAD)
git fetch -q origin main && git reset -q --hard origin/main
[ "$OLD" != "$(git rev-parse HEAD)" ] && systemctl restart marta
exit 0
EOF
chmod +x /usr/local/bin/marta-update
cat > /etc/systemd/system/marta-update.service <<'EOF'
[Unit]
Description=Marta auto-update
[Service]
Type=oneshot
ExecStart=/usr/local/bin/marta-update
EOF
cat > /etc/systemd/system/marta-update.timer <<'EOF'
[Unit]
Description=Marta auto-update every 5 minutes
[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
EOF

if command -v ufw >/dev/null && ufw status | grep -q active; then ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; fi

systemctl daemon-reload
systemctl enable -q marta caddy
systemctl enable -q --now marta-update.timer
systemctl restart marta caddy
sleep 3
# токен и ник уже в базе — убираем их из файла
if [ -f "$DATA/db.json" ]; then : > "$ENVF"; fi

echo
echo "Готово: https://$DOMAIN"
curl -fsS --max-time 30 "https://$DOMAIN/api/health" >/dev/null && echo "HTTPS работает" || echo "Сертификат ещё выпускается — проверьте адрес через минуту"
