#!/usr/bin/env bash
# Передаёт ключ Марты на зарубежный сервер (спросит его пароль один раз).
set -e
. /etc/marta.relay
[ -n "${OVR_PORT:-}" ] && RELAY_PORT=$OVR_PORT
H=${RELAY#*@}; P=${RELAY_PORT:-22}
if ! timeout 8 bash -c "</dev/tcp/$H/$P" 2>/dev/null; then
  echo "Не могу подключиться к $H на порт $P: сервер не отвечает."
  echo "Если SSH там на другом порту:  OVR_PORT=номер bash /opt/marta/server/relay-key.sh"
  echo "Если на $H фаервол — разрешите вход с IP $(curl -fsS4 --max-time 5 https://api.ipify.org || echo 'этого сервера')"
  exit 1
fi
LINE="restrict,port-forwarding,permitopen=\"api.telegram.org:443\" $(cat /root/.ssh/marta_relay.pub)"
echo "Передаю ключ на $RELAY. Если спросит yes/no — напишите yes. Потом введите пароль от $RELAY (символы не видны)."
echo "$LINE" | ssh -p "$P" -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new "$RELAY" 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys'
sed -i "s/^RELAY_PORT=.*/RELAY_PORT=$P/" /etc/marta.relay
sed -i "s/ -p [0-9]* / -p $P /" /etc/systemd/system/marta-relay.service
systemctl daemon-reload
systemctl restart marta-relay
sleep 8
if systemctl is-active -q marta-relay; then echo "Готово: туннель работает. Через 15 секунд проверьте /api/health"; else echo "Туннель не поднялся:"; journalctl -u marta-relay -n 10 --no-pager; fi
