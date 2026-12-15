#!/usr/bin/env bash
# Марта B2C: установка и обновление на сервере Марты (Timeweb, Ubuntu 22.04/24.04).
# Первый запуск (от root):
#   curl -fsSL https://raw.githubusercontent.com/mkrvu/martaai/b2c-bot/b2c/deploy/install.sh | BOT_TOKEN='…' ADS_USER='…' ADS_TOKEN='…' ADMIN_IDS='ваш_telegram_id' bash
# Повторный запуск без переменных — просто обновит код и перезапустит бота; переменные, переданные снова, заменят старые.
# Туннели на ho.ge (Telegram, OpenAI, карта) скрипт находит сам по /etc/hosts — их уже настроил сервер Марты (relay-georgia.sh).
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Запустите от root"; exit 1; }
export DEBIAN_FRONTEND=noninteractive
BRANCH=${BRANCH:-b2c-bot}
SRC=/opt/marta-b2c
APP=$SRC/b2c
DATA=/var/lib/marta-b2c
ENVF=/etc/marta-b2c.env
DOCS=https://github.com/mkrvu/martaai/blob/$BRANCH/b2c/docs

echo "== Пакеты"
command -v git >/dev/null && command -v curl >/dev/null || { apt-get update -qq; apt-get install -y -qq git curl ca-certificates >/dev/null; }
# нужен Node.js 22.13+ (встроенный SQLite)
if ! command -v node >/dev/null || ! node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)"; then
  echo "== Node.js 22 (обновление)"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
echo "Node.js $(node -v)"

echo "== Код (ветка $BRANCH)"
if [ -d "$SRC/.git" ]; then git -C "$SRC" fetch -q origin "$BRANCH" && git -C "$SRC" reset -q --hard "origin/$BRANCH"
else git clone -q -b "$BRANCH" https://github.com/mkrvu/martaai "$SRC"; fi

id marta-b2c >/dev/null 2>&1 || useradd --system --home "$DATA" --shell /usr/sbin/nologin marta-b2c
mkdir -p "$DATA" && chown marta-b2c:marta-b2c "$DATA" && chmod 700 "$DATA"

echo "== Настройки ($ENVF)"
umask 077; touch "$ENVF"
setv() { # setv КЛЮЧ ЗНАЧЕНИЕ — записать (заменить) строку в файле настроек
  local k=$1 v=$2; grep -v "^$k=" "$ENVF" > "$ENVF.tmp" || true; printf '%s=%s\n' "$k" "$v" >> "$ENVF.tmp"; mv "$ENVF.tmp" "$ENVF"; }
has() { grep -q "^$1=." "$ENVF"; }
for k in BOT_TOKEN ADS_USER ADS_TOKEN ADMIN_IDS OPENAI_KEY OPENAI_BASE TG_API SUPPORT STARS_3 STARS_7 STARS_14 OFFER_URL POLICY_URL CONSENT_URL; do
  if [ -n "${!k:-}" ]; then setv "$k" "${!k}"; fi
done
has BOT_TOKEN || { echo "Укажите BOT_TOKEN='токен из BotFather'"; exit 1; }
# туннели, поднятые с ho.ge для сервера Марты: имя сервиса → 127.0.0.1 в /etc/hosts, порт 8443…8446
hosted() { grep -Eq "^\s*127\.0\.0\.1\s+$1(\s|$)" /etc/hosts; }
if ! has TG_API; then if hosted api.telegram.org; then setv TG_API https://api.telegram.org:8443; else setv TG_API https://api.telegram.org; fi; fi
if ! has OPENAI_BASE; then if hosted api.openai.com; then setv OPENAI_BASE https://api.openai.com:8444/v1; else setv OPENAI_BASE https://92-118-150-108.sslip.io/v1; fi; fi
if hosted photon.komoot.io; then setv GEO_API https://photon.komoot.io:8445/api/; fi
if hosted nominatim.openstreetmap.org; then setv NOM_API https://nominatim.openstreetmap.org:8446/; fi
# ключ OpenAI — тот же, что у Марты для риелторов, если не передан отдельно
if ! has OPENAI_KEY && [ -f /var/lib/marta/db.json ]; then
  K=$(node -e "try{const d=require('/var/lib/marta/db.json');process.stdout.write(((d.settings||{}).marta||{}).openaiKey||'')}catch(e){}")
  if [ -n "$K" ]; then setv OPENAI_KEY "$K"; echo "Ключ OpenAI взят у Марты для риелторов"; fi
fi
if ! has OFFER_URL; then setv OFFER_URL "$DOCS/offer.md"; fi
if ! has POLICY_URL; then setv POLICY_URL "$DOCS/privacy.md"; fi
if ! has CONSENT_URL; then setv CONSENT_URL "$DOCS/consent.md"; fi
setv DB_PATH "$DATA/marta.db"
if ! has ADS_TOKEN; then echo "Внимание: нет ADS_USER / ADS_TOKEN — объявления не будут собираться. Добавьте: ... | ADS_USER='…' ADS_TOKEN='…' bash"; fi
if ! has OPENAI_KEY; then echo "Внимание: нет OPENAI_KEY — подбор не будет работать. Добавьте: ... | OPENAI_KEY='sk-…' bash"; fi

echo "== Проверки"
(cd "$APP" && node --disable-warning=ExperimentalWarning test/run.js | tail -1 && node podbor/test/run.js | tail -1)

[ -n "${NO_SERVICE:-}" ] && { echo "NO_SERVICE: сервис не ставлю"; exit 0; }
echo "== Сервис"
cat > /etc/systemd/system/marta-b2c.service <<UNIT
[Unit]
Description=Marta B2C bot
After=network-online.target
Wants=network-online.target
[Service]
User=marta-b2c
WorkingDirectory=$APP
EnvironmentFile=$ENVF
ExecStart=$(command -v node) --disable-warning=ExperimentalWarning main.js
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
PrivateTmp=true
ReadWritePaths=$DATA
[Install]
WantedBy=multi-user.target
UNIT
# автообновление: раз в 5 минут забирает ветку из GitHub и перезапускает бота, если код изменился
cat > /usr/local/bin/marta-b2c-update <<UPD
#!/bin/sh
cd $SRC || exit 0
OLD=\$(git rev-parse HEAD)
git fetch -q origin $BRANCH && git reset -q --hard origin/$BRANCH
[ "\$OLD" != "\$(git rev-parse HEAD)" ] && systemctl restart marta-b2c
exit 0
UPD
chmod +x /usr/local/bin/marta-b2c-update
cat > /etc/systemd/system/marta-b2c-update.service <<'UNIT'
[Unit]
Description=Marta B2C auto-update
[Service]
Type=oneshot
ExecStart=/usr/local/bin/marta-b2c-update
UNIT
cat > /etc/systemd/system/marta-b2c-update.timer <<'UNIT'
[Unit]
Description=Marta B2C auto-update every 5 minutes
[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable -q marta-b2c
systemctl enable -q --now marta-b2c-update.timer
systemctl restart marta-b2c
sleep 10
echo "== Журнал"
journalctl -u marta-b2c -n 15 --no-pager -o cat || true
if systemctl is-active -q marta-b2c; then echo "Готово: бот работает. Логи: journalctl -u marta-b2c -f"; else echo "Бот не запустился, смотрите журнал выше"; fi
