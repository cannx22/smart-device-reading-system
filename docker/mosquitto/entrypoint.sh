#!/bin/sh
set -e
if [ -z "$MQTT_USERNAME" ] || [ -z "$MQTT_PASSWORD" ]; then
  echo "MQTT_USERNAME ve MQTT_PASSWORD verilmeli" >&2
  exit 1
fi
mkdir -p /mosquitto/data
rm -f /mosquitto/data/passwd
# Sistemin kendi kullanıcısı (işçi bununla bağlanır)
mosquitto_passwd -b -c /mosquitto/data/passwd "$MQTT_USERNAME" "$MQTT_PASSWORD"

# Sahadaki cihazların kullandığı ek kullanıcılar (cihaz ayarına dokunmadan geçiş için)
#   MQTT_EXTRA_USERS="kullanici1:sifre1,kullanici2:sifre2"
if [ -n "$MQTT_EXTRA_USERS" ]; then
  echo "$MQTT_EXTRA_USERS" | tr ',' '\n' | while IFS= read -r pair; do
    [ -z "$pair" ] && continue
    u="${pair%%:*}"
    p="${pair#*:}"
    if [ -n "$u" ] && [ -n "$p" ] && [ "$u" != "$pair" ]; then
      mosquitto_passwd -b /mosquitto/data/passwd "$u" "$p"
      echo "MQTT ek kullanıcı eklendi: $u"
    fi
  done
fi

chown -R mosquitto:mosquitto /mosquitto/data 2>/dev/null || true
chmod 0700 /mosquitto/data/passwd 2>/dev/null || true
exec /usr/sbin/mosquitto -c /mosquitto/config/mosquitto.conf
