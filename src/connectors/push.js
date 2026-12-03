// ═══════════════════════════════════════════════════════════════════════
// PUSH bağlayıcıları — cihaz, ağ sunucusu ya da konsantratör veriyi BİZE yollar.
// Her bağlayıcının kendine ait gizli bir adresi olur:
//     POST {PUBLIC_URL}/ingest/{token}
// (token yerine "Authorization: Bearer {token}" başlığı ile /ingest de kullanılabilir.)
// MQTT, UDP ve TCP aynı token ile çalışır (bkz. worker).
// ═══════════════════════════════════════════════════════════════════════
const common = [
    { key: 'aliases', label: 'Alan eşleme (JSON)', type: 'json', help: 'Cihazın alan adlarını ölçüm kodlarına eşler: {"sayac_endeks": "volume"}' },
    { key: 'scale', label: 'Çarpanlar (JSON)', type: 'json', help: 'Birim dönüşümü: {"volume": 0.001} (litre → m³)' },
];

export const httpPush = {
    type: 'http-push',
    kind: 'push',
    format: 'generic-json',
    label: 'NB-IoT / Genel HTTP (JSON)',
    description: 'NB-IoT sayaçlar, data logger\'lar, operatör IoT platformları ve diğer sistemler genel JSON biçimiyle HTTPS üzerinden veri yollar.',
    configFields: common,
    secretFields: [],
};

export const httpFlex = {
    type: 'http-raw',
    kind: 'push',
    format: 'flex',
    label: 'HTTP GET / POST (esnek — her biçim)',
    description: 'Cihaz HTTP GET (adres parametreleriyle: ?imei=...&volume=...) ya da POST (JSON, form, düz metin) ile yollar. '
        + 'Alan adları serbesttir: imei / id / meter_number kimliktir, diğerleri ölçüm olarak eşlenir. '
        + 'Çözülemeyen paketler de ham haliyle saklanır ve Canlı veri sayfasında görünür — formatı bilinmeyen cihazlar için idealdir.',
    configFields: [
        { key: 'text_format', label: 'Düz metin biçimi', type: 'select', options: ['auto', 'delimited'], default: 'auto',
          help: 'auto = JSON ya da anahtar=değer (imei=...&volume=...) · delimited = ayraçlı satır (ör. IMEI|07|sayaç no|endeks)' },
        { key: 'columns', label: 'Sütunlar (yalnız "delimited")', type: 'text', default: 'imei|medium|meter_number|volume',
          help: 'Her sıradaki alanın anlamı. Kimlik: imei, meter_number, serial; ölçüm: volume, battery_pct...; medium = sayaç türü; - = kullanılmaz' },
        { key: 'delimiter', label: 'Ayraç (yalnız "delimited")', type: 'text', default: '|' },
        { key: 'medium_filter', label: 'Yalnız bu sayaç türleri (yalnız "delimited")', type: 'text', default: '', help: '07 = su. Boş = hepsi.' },
        { key: 'reply', label: 'Cihaza dönülecek cevap', type: 'select', options: ['json', 'text'], default: 'json',
          help: 'json = {"ok":true,...} · text = yalnızca "OK" ya da "ERR <neden>" (kısa cevap bekleyen cihazlar için)' },
        ...common,
    ],
    secretFields: [],
};

export const chirpstackPush = {
    type: 'chirpstack',
    kind: 'push',
    format: 'chirpstack',
    label: 'ChirpStack (LoRaWAN) HTTP entegrasyonu',
    description: 'ChirpStack uygulamasına HTTP entegrasyonu eklenir; "up" olayları bu adrese gelir. Değerler cihaz profilindeki codec çıktısından alınır.',
    configFields: common,
    secretFields: [],
};

export const mbusPush = {
    type: 'mbus-http',
    kind: 'push',
    format: 'mbus-hex',
    label: 'M-Bus konsantratörü (HTTP, HEX çerçeve)',
    description: 'Kablolu M-Bus master / data logger okuduğu ham çerçeveleri HEX olarak yollar; sistem EN 13757-3 çözücüsüyle değerleri çıkarır.',
    configFields: [
        { key: 'wireless', label: 'Kablosuz M-Bus (wM-Bus) çerçevesi', type: 'checkbox', help: 'Şifresiz wM-Bus çerçeveleri için işaretleyin.' },
    ],
    secretFields: [],
};

export const mqttStream = {
    type: 'mqtt',
    kind: 'stream',
    label: 'MQTT abonesi',
    description: 'İşçi (worker) MQTT broker\'ına bağlanıp konuya abone olur. Yerleşik broker veya dış broker kullanılabilir (ChirpStack MQTT, operatör platformu, gateway\'ler).',
    configFields: [
        { key: 'url', label: 'Broker adresi', type: 'text', help: 'Boş = sistemin kendi broker\'ı (MQTT_URL). ör. mqtts://broker.ornek.com:8883' },
        { key: 'topic', label: 'Konu (topic)', type: 'text', required: true, default: 'sdrs/{org}/+/up',
          help: 'Joker karakterler: + (tek seviye), # (çok seviye). Yerleşik broker\'da önerilen: sdrs/<kurum>/<cihaz>/up' },
        { key: 'format', label: 'Mesaj biçimi', type: 'select', options: ['generic-json', 'delimited', 'chirpstack', 'mbus-hex', 'wmbus-hex'], default: 'generic-json',
          help: 'delimited = ayraçlı düz metin (ör. NB-IoT M-Bus okuyucu: IMEI|07|sayaç no|endeks|...)' },
        { key: 'columns', label: 'Sütunlar (yalnız "delimited" biçiminde)', type: 'text', default: 'imei|medium|meter_number|volume',
          help: 'Her sıradaki alanın anlamı. Kimlik: imei, meter_number, serial; ölçüm: volume, pressure, battery_pct...; medium = sayaç türü; - = kullanılmaz' },
        { key: 'delimiter', label: 'Ayraç (yalnız "delimited")', type: 'text', default: '|' },
        { key: 'medium_filter', label: 'Yalnız bu sayaç türleri (yalnız "delimited")', type: 'text', default: '07',
          help: 'M-Bus ortam kodu: 07 = su (06/15 sıcak su, 16 soğuk su, 04 ısı). Boş = hepsi.' },
        { key: 'device_from_topic', label: 'Cihaz kimliği konudan alınsın (seviye no)', type: 'number',
          help: 'ör. sdrs/malatya/imei:8612.../up için 3. seviye → 3. Boş = mesajın içinden.' },
        ...common,
    ],
    secretFields: [
        { key: 'username', label: 'Kullanıcı adı' },
        { key: 'password', label: 'Şifre' },
    ],
};

export const udpStream = {
    type: 'udp',
    kind: 'stream',
    label: 'UDP (NB-IoT, düşük güç)',
    description: 'NB-IoT cihazlar UDP ile tek paket yollar (JSON ya da ayraçlı metin). JSON pakette "key" alanı bu bağlayıcının tokenıdır; '
        + 'cihaz key ekleyemiyorsa "anahtarsız paketleri kabul et" açılır. İşçide UDP_PORT açık olmalı (varsayılan 5683).',
    configFields: [
        { key: 'accept_keyless', label: 'Anahtarsız paketleri kabul et', type: 'checkbox',
          help: 'Key içermeyen (ya da JSON olmayan, HEX/ikili) paketler bu entegrasyona alınır ve Canlı veri sayfasında görünür. '
              + 'Yeni bir cihazın formatını görmek için idealdir. Açıkken porta paket atan herkesin paketi kaydedilir; yalnızca bir UDP entegrasyonunda açın.' },
        { key: 'format', label: 'Paket biçimi', type: 'select', options: ['generic-json', 'delimited'], default: 'generic-json',
          help: 'generic-json = {"device":{"imei":...},"values":{...}} · delimited = ayraçlı metin (ör. IMEI|07|sayaç no|endeks)' },
        { key: 'columns', label: 'Sütunlar (yalnız "delimited")', type: 'text', default: 'imei|medium|meter_number|volume',
          help: 'Her sıradaki alanın anlamı. Kimlik: imei, meter_number, serial; ölçüm: volume, battery_pct...; medium = sayaç türü; - = kullanılmaz' },
        { key: 'delimiter', label: 'Ayraç (yalnız "delimited")', type: 'text', default: '|' },
        { key: 'medium_filter', label: 'Yalnız bu sayaç türleri (yalnız "delimited")', type: 'text', default: '',
          help: 'M-Bus ortam kodu: 07 = su. Boş = hepsi.' },
        ...common,
    ],
    secretFields: [],
};

export const tcpStream = {
    type: 'tcp',
    kind: 'stream',
    label: 'TCP (SIM kartlı cihaz, ham soket)',
    description: 'GPRS / 4G / NB-IoT modemli cihazlar sunucunun TCP portuna bağlanıp veri basar (JSON, ayraçlı metin ya da ikili/HEX). '
        + 'Format henüz bilinmiyorsa "anahtarsız paketleri kabul et" açılır; gelen her paket Canlı veri sayfasında ham haliyle görünür. '
        + 'İşçide TCP_PORT açık olmalı (varsayılan 5050).',
    configFields: [
        { key: 'accept_keyless', label: 'Anahtarsız paketleri kabul et', type: 'checkbox',
          help: 'Key içermeyen (ya da JSON olmayan, HEX/ikili) paketler bu entegrasyona alınır ve Canlı veri sayfasında görünür. '
              + 'Yeni bir cihazın formatını görmek için idealdir. Açıkken porta veri basan herkesin paketi kaydedilir; yalnızca bir TCP entegrasyonunda açın.' },
        { key: 'reply', label: 'Cihaza cevap gönder (OK / ERR)', type: 'checkbox',
          help: 'Her paketten sonra cihaza "OK" ya da "ERR <neden>" satırı yazılır. Cihaz cevap beklemiyorsa (ya da cevabı komut sanabilirse) kapalı bırakın.' },
        { key: 'format', label: 'Paket biçimi', type: 'select', options: ['generic-json', 'delimited'], default: 'generic-json',
          help: 'generic-json = {"device":{"imei":...},"values":{...}} · delimited = ayraçlı metin (ör. IMEI|07|sayaç no|endeks)' },
        { key: 'columns', label: 'Sütunlar (yalnız "delimited")', type: 'text', default: 'imei|medium|meter_number|volume',
          help: 'Her sıradaki alanın anlamı. Kimlik: imei, meter_number, serial; ölçüm: volume, battery_pct...; medium = sayaç türü; - = kullanılmaz' },
        { key: 'delimiter', label: 'Ayraç (yalnız "delimited")', type: 'text', default: '|' },
        { key: 'medium_filter', label: 'Yalnız bu sayaç türleri (yalnız "delimited")', type: 'text', default: '',
          help: 'M-Bus ortam kodu: 07 = su. Boş = hepsi.' },
        ...common,
    ],
    secretFields: [],
};
