#!/usr/bin/env bash
# Запускается на ЗАРУБЕЖНОМ сервере. Он сам подключается к серверу Марты и даёт ему доступ к api.telegram.org.
# curl -fsSL https://raw.githubusercontent.com/mkrvu/martaai/main/server/relay-georgia.sh | bash
set -e
MARTA=${MARTA:-root@31.130.133.72}
KEY=/root/.ssh/marta_tunnel
command -v ssh >/dev/null || { apt-get update -qq && apt-get install -y -qq openssh-client >/dev/null; }
mkdir -p /root/.ssh && chmod 700 /root/.ssh
[ -f "$KEY" ] || ssh-keygen -q -t ed25519 -N '' -C marta-tunnel -f "$KEY"
echo "Сейчас нужен пароль root от сервера Марты (${MARTA#*@}) — из панели Timeweb. Символы при вводе не видны."
echo "restrict,port-forwarding,permitlisten=\"127.0.0.1:8443\" $(cat $KEY.pub)" | ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 "$MARTA" '
  mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys
  systemctl disable --now marta-relay 2>/dev/null; grep -q "^MODE=" /etc/marta.relay 2>/dev/null || echo MODE=reverse >> /etc/marta.relay; true'
cat > /etc/systemd/system/marta-tunnel.service <<UNIT
[Unit]
Description=Telegram tunnel for Marta ($MARTA)
After=network-online.target
[Service]
ExecStart=/usr/bin/ssh -N -i $KEY -o BatchMode=yes -o ServerAliveInterval=20 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=accept-new -R 127.0.0.1:8443:api.telegram.org:443 $MARTA
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable -q marta-tunnel
systemctl restart marta-tunnel
sleep 8
if systemctl is-active -q marta-tunnel; then echo "Готово: туннель к Марте работает. Через 20 секунд проверьте https://$(echo ${MARTA#*@} | tr . -).sslip.io/api/health"
else echo "Туннель не поднялся:"; journalctl -u marta-tunnel -n 10 --no-pager; fi
