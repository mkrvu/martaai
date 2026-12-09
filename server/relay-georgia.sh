#!/usr/bin/env bash
# Запускается на ЗАРУБЕЖНОМ сервере. Он сам подключается к серверу Марты и даёт ему доступ к api.telegram.org.
# Telegram: curl -fsSL https://raw.githubusercontent.com/mkrvu/martaai/main/server/relay-georgia.sh | bash
# OpenAI:   curl -fsSL https://raw.githubusercontent.com/mkrvu/martaai/main/server/relay-georgia.sh | SERVICE=openai bash
# Карта (Photon, поиск улиц, ЖК, ТЦ в подборе): curl -L <домен Марты>/p | bash — Марта перезапустится и сама подхватит туннель
# Запасной поиск по карте (Nominatim, когда Photon не отвечает): curl -L <домен Марты>/n | bash
set -e
MARTA=${MARTA:-root@31.130.133.72}
case "${SERVICE:-telegram}" in
  openai) HOST=api.openai.com; LPORT=8444; NAME=marta-tunnel-openai ;;
  photon) HOST=photon.komoot.io; LPORT=8445; NAME=marta-tunnel-photon ;;
  nominatim) HOST=nominatim.openstreetmap.org; LPORT=8446; NAME=marta-tunnel-nominatim ;;
  *)      HOST=api.telegram.org; LPORT=8443; NAME=marta-tunnel ;;
esac
KEY=/root/.ssh/$NAME
command -v ssh >/dev/null || { apt-get update -qq && apt-get install -y -qq openssh-client >/dev/null; }
mkdir -p /root/.ssh && chmod 700 /root/.ssh
[ -f "$KEY" ] || ssh-keygen -q -t ed25519 -N '' -C marta-tunnel -f "$KEY"
echo "Сейчас нужен пароль root от сервера Марты (${MARTA#*@}) — из панели Timeweb. Символы при вводе не видны."
echo "restrict,port-forwarding,permitlisten=\"127.0.0.1:$LPORT\" $(cat $KEY.pub)" | ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 "$MARTA" '
  mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys
  grep -q " '$HOST'\$" /etc/hosts || echo "127.0.0.1 '$HOST'" >> /etc/hosts
  if [ '$HOST' = api.telegram.org ]; then systemctl disable --now marta-relay 2>/dev/null; grep -q "^MODE=" /etc/marta.relay 2>/dev/null || echo MODE=reverse >> /etc/marta.relay; fi
  if [ '$HOST' = photon.komoot.io ] || [ '$HOST' = nominatim.openstreetmap.org ]; then systemctl restart marta 2>/dev/null; fi; true'
cat > /etc/systemd/system/$NAME.service <<UNIT
[Unit]
Description=$HOST tunnel for Marta ($MARTA)
After=network-online.target
[Service]
ExecStart=/usr/bin/ssh -N -i $KEY -o BatchMode=yes -o ServerAliveInterval=20 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=accept-new -R 127.0.0.1:$LPORT:$HOST:443 $MARTA
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable -q $NAME
systemctl restart $NAME
sleep 8
if systemctl is-active -q $NAME; then echo "Готово: туннель к $HOST для Марты работает. Через 20 секунд проверьте https://$(echo ${MARTA#*@} | tr . -).sslip.io/api/health"
else echo "Туннель не поднялся:"; journalctl -u $NAME -n 10 --no-pager; fi
