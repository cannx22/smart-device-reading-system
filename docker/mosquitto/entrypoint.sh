#!/bin/sh
set -e
if [ -z "$MQTT_USERNAME" ] || [ -z "$MQTT_PASSWORD" ]; then
  echo "MQTT_USERNAME ve MQTT_PASSWORD verilmeli" >&2
  exit 1
fi
mkdir -p /mosquitto/data
rm -f /mosquitto/data/passwd
mosquitto_passwd -b -c /mosquitto/data/passwd "$MQTT_USERNAME" "$MQTT_PASSWORD"
chown -R mosquitto:mosquitto /mosquitto/data 2>/dev/null || true
chmod 0700 /mosquitto/data/passwd 2>/dev/null || true
exec /usr/sbin/mosquitto -c /mosquitto/config/mosquitto.conf
