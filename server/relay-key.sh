#!/usr/bin/env bash
# Передаёт ключ Марты на зарубежный сервер (спросит его пароль один раз).
set -e
. /etc/marta.relay
LINE="restrict,port-forwarding,permitopen=\"api.telegram.org:443\" $(cat /root/.ssh/marta_relay.pub)"
echo "Передаю ключ на $RELAY. Если спросит yes/no — напишите yes. Потом введите пароль от $RELAY (символы не видны)."
echo "$LINE" | ssh -p "${RELAY_PORT:-22}" -o StrictHostKeyChecking=accept-new "$RELAY" 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys'
systemctl restart marta-relay
sleep 8
if systemctl is-active -q marta-relay; then echo "Готово: туннель работает. Через 15 секунд проверьте /api/health"; else echo "Туннель не поднялся:"; journalctl -u marta-relay -n 10 --no-pager; fi
