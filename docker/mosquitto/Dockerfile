# Yerleşik MQTT broker'ı (Eclipse Mosquitto) — kullanıcı adı/şifre ile.
# Şifre dosyası her açılışta ortam değişkenlerinden yeniden üretilir.
FROM eclipse-mosquitto:2

COPY mosquitto.conf /mosquitto/config/mosquitto.conf
COPY entrypoint.sh /entrypoint-sdrs.sh
RUN chmod +x /entrypoint-sdrs.sh

ENTRYPOINT ["/entrypoint-sdrs.sh"]
