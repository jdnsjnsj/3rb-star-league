#!/bin/bash
# تركيب / تحديث موقع 3RB STARS على سيرفر Ubuntu
# التشغيل: bash setup.sh   (نفس الأمر للتحديث بعدين)
set -e
APP=/opt/3rb-star
DATA=/var/lib/3rb-star
OLD=https://3rb-star-league-production.up.railway.app
IP=$(curl -fsS4 https://api.ipify.org || hostname -I | awk '{print $1}')
DOMAIN=${DOMAIN:-3rbstars.duckdns.org}
IPHOST=$(echo "$IP" | tr . -).sslip.io
export DEBIAN_FRONTEND=noninteractive

echo "== 1) تثبيت البرامج =="
apt-get update -q
apt-get install -y -q nodejs git caddy ufw >/dev/null
id star >/dev/null 2>&1 || useradd -r -s /usr/sbin/nologin star

echo "== 2) تنزيل الكود =="
if [ -d $APP/.git ]; then git -C $APP pull -q; else git clone -q https://github.com/jdnsjnsj/3rb-star-league $APP; fi
mkdir -p $DATA/matches

if [ ! -f /etc/3rb-star.env ]; then
  echo "== 3) الإعدادات السرية =="
  read -rp  "الصق مفتاح الـ API الجديد واضغط Enter: " T
  read -rsp "اكتب كلمة سر لوحة الإدارة (نفس حق Railway) واضغط Enter: " P; echo
  ( umask 077; printf 'PORT=3000\nDATA_DIR=%s\nAPI_BASE=https://api.brawlstars.com/v1\nBS_TOKEN=%s\nADMIN_PASSWORD=%s\n' "$DATA" "$T" "$P" > /etc/3rb-star.env )
fi

if [ ! -f $DATA/league.json ]; then
  echo "== 4) نقل البيانات من Railway =="
  node $APP/deploy/migrate.js "$OLD" $DATA || echo "!! ما قدرت أنقل البيانات (يبدأ الدوري فاضي)"
fi
chown -R star:star $DATA

echo "== 5) تشغيل الموقع =="
cat > /etc/systemd/system/3rb-star.service <<UNIT
[Unit]
Description=3RB STARS league
After=network-online.target
[Service]
User=star
WorkingDirectory=$APP
EnvironmentFile=/etc/3rb-star.env
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
UNIT
printf '%s {\n  reverse_proxy 127.0.0.1:3000\n}\n3rbstar.duckdns.org, %s {\n  redir https://%s{uri}\n}\n' "$DOMAIN" "$IPHOST" "$DOMAIN" > /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable -q 3rb-star caddy
systemctl restart 3rb-star caddy
ufw allow OpenSSH >/dev/null; ufw allow 80 >/dev/null; ufw allow 443 >/dev/null; ufw --force enable >/dev/null

sleep 4
echo
node $APP/deploy/check.js || true
echo "================================================"
echo "  ✅ الموقع: https://$DOMAIN"
echo "================================================"
