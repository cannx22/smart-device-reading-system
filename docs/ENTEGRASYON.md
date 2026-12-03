# Entegrasyon rehberi — cihazlar veriyi nasıl gönderir?

Her veri kaynağı için arayüzde **Entegrasyonlar → Yeni entegrasyon** ile bir bağlayıcı oluşturulur.
Push türlerinde (cihaz/ağ bize yollar) sistem gizli bir **token** üretir ve **yalnızca bir kez** gösterir.

| Tür | Kim kullanır | Yön |
|---|---|---|
| NB-IoT / Genel HTTP (JSON) | NB-IoT sayaçlar, data logger'lar, operatör IoT platformları, wM-Bus ağ geçitleri, dış sistemler | cihaz → bize |
| ChirpStack | LoRaWAN ağ sunucusu (HTTP entegrasyonu) | ağ → bize |
| M-Bus konsantratörü | Kablolu M-Bus master/logger (ham HEX çerçeve) | konsantratör → bize |
| MQTT abonesi | Yerleşik broker'a ya da dış broker'a bağlanan cihaz/gateway'ler | broker ↔ işçi |
| UDP | Çok düşük güçlü NB-IoT cihazlar | cihaz → bize |
| TCP | SIM kartlı (GPRS/4G/NB-IoT) cihazlar, ham soket | cihaz → bize |
| BVT Polymeter | Malatya Polymeter LoRaWAN sayaçları | biz → BVT |
| Modbus TCP | Pompa istasyonu PLC, debimetre, seviye/klor/enerji analizörü | biz → cihaz |
| HTTP API'den çekme | Üretici bulutu, başka sistemler | biz → API |

Aşağıda `https://SISTEM` sizin adresinizdir (ör. Coolify'ın verdiği alan adı), `TOKEN` bağlayıcının tokenıdır.

---

## 1. Genel JSON biçimi (NB-IoT, data logger, her türlü sistem)

```
POST https://SISTEM/ingest/TOKEN
Content-Type: application/json
```

(Alternatif: `POST https://SISTEM/ingest` + `Authorization: Bearer TOKEN`)

**Tek ölçüm:**
```json
{
  "device": { "imei": "861234567890123" },
  "ts": "2026-11-30T10:00:00+03:00",
  "values": { "volume": 123.456, "battery_pct": 87, "pressure": 3.2, "alarm_leak": 0 },
  "rssi": -95
}
```

**Toplu:** `{ "messages": [ {...}, {...} ] }` ya da doğrudan dizi `[ {...}, {...} ]`

**Logger (zaman damgalı çoklu örnek):**
```json
{
  "device": "imei:861234567890123",
  "series": [
    { "ts": "2026-11-30T09:00:00+03:00", "values": { "volume": 120.10, "pressure": 3.4 } },
    { "ts": "2026-11-30T09:15:00+03:00", "values": { "volume": 120.35, "pressure": 3.1 } }
  ]
}
```

**Cihaz kimliği** şu biçimlerden biriyle verilir:
`"device": {"imei": "..."}` · `"device": "imei:..."` · üst seviyede `"imei": "..."` / `"dev_eui": "..."`

| Kimlik türü | Açıklama | Örnek |
|---|---|---|
| `dev_eui` | LoRaWAN DevEUI (16 hane hex) | `000019c640002381` |
| `imei` | NB-IoT modem IMEI | `861234567890123` |
| `iccid` | SIM kart | `8990011234567890123` |
| `mbus_secondary` | M-Bus ikincil adres (8 hane + üretici) | `12345678abc` |
| `mbus_primary` | M-Bus birincil adres | `5` |
| `meter_number` | Sayaç üzerindeki numara | `40002381` |
| `serial` | Seri no | `SN-001` |
| `modbus` | Modbus cihaz adı | `istasyon1` |
| `external` | Dış sistemdeki kimlik | `ABONE-55821` |

**Ölçüm kodları** (`values` anahtarları) — tam liste uygulamadaki `/docs` sayfasında ve `GET /api/v1/metrics`'te:

`volume` (m³, endeks) · `volume_reverse` · `flow` (m³/h) · `pressure` (bar) · `level` (m) · `level_pct` ·
`chlorine` (mg/L) · `turbidity` (NTU) · `ph` · `conductivity` · `water_temperature` · `temperature` ·
`energy` (kWh) · `power` (kW) · `voltage` · `current` · `power_factor` · `frequency` · `operating_hours` ·
`pump_running` (0/1) · `valve_open` (0/1) · `rain` · `battery_pct` · `battery_v` · `rssi` · `snr` ·
`alarm_leak` · `alarm_burst` · `alarm_reverse_flow` · `alarm_tamper` · `alarm_battery` · `alarm_dry` · `alarm_fault`

**Farklı alan adları:** yaygın adlar otomatik eşlenir (`index`, `meter_reading` → `volume`; `bat` →
`battery_pct`; `leak` → `alarm_leak`; `litres`/`index_litre` → litreden m³'e). Cihazınız başka adlar
kullanıyorsa bağlayıcı ayarındaki **Alan eşleme** ile çevirin: `{"sayac_endeks": "volume", "basinc": "pressure"}`.
Birim farklıysa **Çarpanlar**: `{"volume": 0.001}` (litre → m³).

**Cevap:** `{"ok": true, "received": 1, "matched": 1, "unmatched": 0, "measurements": 4}`
`unmatched` > 0 ise o kimlikte cihaz kayıtlı değildir — bağlayıcının *Ham mesajlar* bölümünden tek tıkla
cihaz oluşturulabilir ya da bağlayıcıda "bilinmeyen cihazı otomatik kaydet" açılabilir.

**curl ile deneme:**
```bash
curl -X POST https://SISTEM/ingest/TOKEN -H "Content-Type: application/json" \
  -d '{"device":{"imei":"861234567890123"},"values":{"volume":12.5,"battery_pct":90}}'
```

## 2. NB-IoT cihazlar

NB-IoT cihazların çoğu üç yoldan biriyle veri yollar:

1. **HTTPS POST** (en kolay): cihaz/operatör platformu yukarıdaki genel JSON'u `/ingest/TOKEN`'a yollar.
   Operatör IoT platformları (ör. Turkcell, Türk Telekom IoT) genelde "HTTP push / webhook" hedefi olarak bu adresi alır.
2. **MQTT**: cihaz yerleşik broker'a bağlanır (bkz. 5. bölüm).
3. **UDP** (en düşük enerji): tek JSON paketi, `key` alanında token:
   ```json
   {"key": "TOKEN", "device": {"imei": "861234567890123"}, "values": {"volume": 12.5, "battery_pct": 88}}
   ```
   Hedef: `SUNUCU_IP:5683/udp` (Coolify'da işçi servisinin UDP portu). Cevap: `OK` veya `ERR <neden>`.
   UDP'de adres yolu (`/...`) yoktur; cihaza yalnızca IP + port girilir.

   **Anahtarsız paket:** cihaz pakete `key` ekleyemiyorsa ya da JSON yollamıyorsa (ayraçlı metin, HEX/ikili),
   UDP entegrasyonunda *Anahtarsız paketleri kabul et* açılır. Bu durumda her paket o entegrasyona alınır:
   - *Paket biçimi* `generic-json` ise JSON paketler çözülür; JSON olmayanlar "Hata" olarak ham haliyle
     (metin ya da HEX) saklanır — yeni bir cihazın formatını görmek için idealdir.
   - *Paket biçimi* `delimited` ise `IMEI|07|sayaç no|endeks` gibi satırlar *Sütunlar* ayarına göre çözülür.

   Açıkken porta paket atan herkesin paketi kaydedilir; yalnızca bir UDP entegrasyonunda açın.

4. **TCP** (SIM kartlı cihaz, ham soket): *Entegrasyonlar → Yeni → "TCP (SIM kartlı cihaz, ham soket)"*.
   Cihaza girilecek: **sunucu** = sistemin alan adı (ör. `xxxx.SUNUCU-IP.sslip.io` ya da kendi alan adınız)
   veya doğrudan sunucu IP'si, **port** = `5050` (işçinin `TCP_PORT`'u), protokol TCP. Adres yolu yoktur.
   Alan adı Coolify proxy'sinden geçmez; yalnızca sunucu IP'sine çözülür, port doğrudan işçiye gider.
   - Paketleme: metinde her satır bir paket; satır sonu olmayan metin ya da ikili veri 0,5 sn sessizlikten
     sonra tek paket. Bağlantı açık kalabilir (30 dk sessizlikte kapatılır).
   - Anahtarsız kabul, biçim (`generic-json` / `delimited`) ve ham/HEX arşiv UDP ile aynıdır.
   - *Cihaza cevap gönder* açıksa her paketten sonra `OK` / `ERR <neden>` satırı yazılır (varsayılan kapalı).
   - Test: `echo 'merhaba' | nc -q1 ALAN_ADI 5050` → *Canlı veri → TCP* sekmesinde görünür.

## HTTP GET / POST (esnek)

Biçimi sabit olmayan ya da GET ile yollayan cihazlar için *Entegrasyonlar → Yeni → "HTTP GET / POST (esnek — her biçim)"*.
Cihaza girilecek adres: `http(s)://ALAN_ADI/ingest/TOKEN` (token adreste olamıyorsa `/ingest?key=TOKEN`).

- **GET:** `/ingest/TOKEN?imei=861234567890123&volume=123.456&bat=87`
- **POST:** düz JSON (`{"imei":"...","volume":1.2}`), genel JSON biçimi, form (`imei=...&volume=...`),
  düz metin (anahtar=değer ya da *Düz metin biçimi* = delimited ise `IMEI|07|no|endeks`). İçerik türü ne olursa olsun kabul edilir.
- `imei` / `id` / `meter_number` / `serial` cihazı bulur; diğer alanlar ölçüm olarak eşlenir (farklı adlar için *Alan eşleme*).
- Çözülemeyen paketler (ikili veri dahil, HEX olarak) "Hata" durumuyla saklanır ve *Canlı veri* sayfasında görünür.
- *Cihaza dönülecek cevap* = text seçilirse cihaz yalnızca `OK` / `ERR <neden>` alır.
- **Alan adı kullanamayan modemler** (ör. Quectel `+QHTTPPOST` 711/714 URL/DNS hatası): app servisi ayrıca
  doğrudan `http://SUNUCU_IP:5080/ingest/TOKEN` adresinden de dinler (Coolify proxy'si atlanır, `DIRECT_HTTP_PORT`).
  Sunucuda TCP 5080 açık olmalı (8080 Coolify sunucularında sık dolu olur).

## Canlı veri izleme

*Sistem → Canlı veri* (`/live`, operatör ve üstü): sisteme gelen her paket geldiği anda listelenir.
Sekmeler: **Tümü · MQTT · UDP · TCP · HTTP · Zamanlanmış okuma**; ayrıca entegrasyon ve durum (işlendi /
eşleşmedi / hata) filtresi, ekranda arama ve duraklatma vardır. Satıra tıklayınca ham içerik ve geliş
bilgisi (UDP/TCP/HTTP: gönderen IP:port, MQTT: konu, bayt) açılır. Her entegrasyon sayfasında *Canlı izle*
düğmesi o entegrasyonu filtreli açar. Kaynak `raw_messages` tablosudur (`RAW_RETENTION_DAYS`, varsayılan 30 gün).

Not: key'i geçersiz olan ya da hiçbir entegrasyona bağlanamayan UDP/TCP paketleri kuruma ait olmadığı için
listede görünmez; yalnızca işçi loguna (`UDP reddedildi ...` / `TCP reddedildi ...`) yazılır.

Cihaz ikili (binary/hex) payload yolluyorsa iki seçenek vardır: (a) operatör platformunda/ara katmanda
JSON'a çevirip yollamak, (b) `src/decoders/` altına o modele özel bir çözücü eklemek (bkz. MIMARI.md §6).

## 3. M-Bus (kablolu) ve wM-Bus

Kablolu M-Bus master / data logger'lar sayaçlardan okuduğu **ham uzun çerçeveleri** HEX olarak yollar.
Sistem EN 13757-3'e göre çözer: kimlik, üretici, ortam (su/sıcak su/enerji...), endeks, debi, sıcaklık,
basınç, enerji, güç, çalışma süresi, tarih-saat, hata/düşük pil bayrakları.

Bağlayıcı türü: **M-Bus konsantratörü (HTTP)**.

```
POST https://SISTEM/ingest/TOKEN
Content-Type: text/plain

68 1F 1F 68 08 01 72 78 56 34 12 24 40 01 07 55 00 00 00 04 13 40 E2 01 00 ... 16
68 ...ikinci sayaç... 16
```

ya da JSON: `{"frames": ["681F1F68...16", "..."], "ts": "2026-11-30T10:00:00+03:00"}`

Cihaz eşleştirme: çerçevedeki 8 haneli kimlik `mbus_secondary` (kimlik+üretici, ör. `12345678abc`
ya da yalnız `12345678`) veya `meter_number` olarak aranır. Sayacı sisteme bu kimlikle kaydedin.

**wM-Bus (kablosuz):** bağlayıcıda "Kablosuz M-Bus" işaretlenir. Şifresiz çerçeveler çözülür; şifreli
(AES, mod 5) çerçeveler için ağ geçidinin kendisinin çözüp genel JSON yollaması gerekir (sistemde AES anahtar
yönetimi ilerleyen sürüm için ayrılmıştır).

## 4. LoRaWAN — ChirpStack

ChirpStack'te: *Applications → (uygulama) → Integrations → HTTP → Add*

- **Event endpoint URL:** `https://SISTEM/ingest/TOKEN`
- **Payload encoding:** JSON

Değerler, cihaz profilindeki **codec**'in ürettiği `object` alanından alınır (codec yoksa ham veri arşivlenir).
Sinyal (RSSI/SNR, gateway'ler) otomatik kaydedilir → ısı haritası ve kapsama raporu. Yalnızca `up`
olayları işlenir; `join`, `status` vb. yok sayılır.

## 5. MQTT

Sistemin kendi broker'ı Coolify'da `mqtt` servisi olarak çalışır (port 1883).
Kullanıcı adı/şifre: Coolify ortam değişkenlerindeki `SERVICE_USER_MQTT` / `SERVICE_PASSWORD_MQTT`.

Bağlayıcı türü: **MQTT abonesi**. Önerilen konu yapısı:

```
sdrs/<kurum>/<cihaz-kimliği>/up        ör. sdrs/malatya/imei:861234567890123/up
```

Bağlayıcı ayarı: konu `sdrs/malatya/+/up`, "cihaz kimliği konudan" = `3`, biçim `generic-json`.
Mesaj gövdesi genel JSON (cihaz kimliği konudan geldiği için `device` alanı gerekmez):
`{"values": {"volume": 12.5, "battery_pct": 90}}`

Dış broker (ör. ChirpStack'in MQTT'si, operatör platformu) için bağlayıcıda broker adresi
(`mqtts://...`), kullanıcı/şifre ve uygun biçim (`chirpstack`, `mbus-hex`) seçilir.

### Ayraçlı metin yollayan cihazlar (ör. NB-IoT M-Bus okuyucu)

Bazı cihazlar JSON yerine alanları `|` ile ayrılmış düz metin yollar:

```
866207050760812|07|70030910|00007764|00000000|00|0|0|0|0|0
IMEI            tür sayaç no endeks
```

MQTT bağlayıcısında **biçim: delimited**, **sütunlar:** `imei|medium|meter_number|volume`,
**yalnız bu sayaç türleri:** `07` (su). Kalorimetre (04) vb. paketler yok sayılır. Cihaz sayaç numarasıyla
eşleşir (bir modem birden çok sayaç okuyabildiği için IMEI eşleştirmede kullanılmaz, arşivde saklanır).
"Bilinmeyen cihazı otomatik kaydet" açıksa yeni sayaçlar ilk paketle kendiliğinden eklenir.
Endeks birimi farklıysa (ör. litre) **Çarpanlar**: `{"volume": 0.001}`.

Sahadaki cihazların ayarını değiştirmeden geçiş için cihazların mevcut MQTT kullanıcı adı/şifresi
Coolify'da `MQTT_EXTRA_USERS=kullanici:sifre` olarak verilir; cihazlarda yalnızca sunucu adresi değişir.

## 6. Modbus TCP — sistemin kendisinin okuduğu cihazlar

Pompa istasyonu PLC'leri, elektromanyetik debimetreler, seviye/klor/enerji analizörleri (ya da RS485 → TCP
çeviricinin arkasındaki cihazlar). Bağlayıcı türü: **Modbus TCP**; IP, port, birim no ve okuma haritası:

```json
[
  { "device": "modbus:istasyon1", "metric": "pressure",     "fc": 3, "address": 100, "type": "f32" },
  { "device": "modbus:istasyon1", "metric": "flow",         "fc": 3, "address": 102, "type": "f32" },
  { "device": "modbus:istasyon1", "metric": "energy",       "fc": 4, "address": 30,  "type": "u32", "scale": 0.1 },
  { "device": "modbus:istasyon1", "metric": "pump_running", "fc": 1, "address": 0 },
  { "device": "modbus:depo1",     "metric": "level",        "fc": 3, "address": 0,   "type": "u16", "scale": 0.01, "unit": 2 }
]
```

`fc`: 1 coil · 2 discrete input · 3 holding register · 4 input register.
`type`: `u16` `i16` `u32` `i32` `f32` `f64`; word sırası ters ise `u32le` `i32le` `f32le`.
Cihaz kaydına `modbus` türünde kimlik ekleyin (yukarıdaki örnekte `istasyon1`).
Zamanlama varsayılan 5 dakikadır.

## 7. HTTP API'den çekme

Üreticinin bulut API'si gibi kaynaklar için. Adres, yöntem, (ops.) Bearer token, cevaptaki dizinin yolu
(`data.items`) ve alan eşleme verilir; cevap genel JSON biçimine göre işlenir.

## 8. BVT Polymeter

Token ve servis adresi girilir. Her çalıştırmada (varsayılan 10 dk):
1. Bağlayıcıya bağlı tüm sayaçların durumu ve endeksi 1000'lik parçalarla sorgulanır (~11.000 sayaç ≈ 1 dk).
2. Sıradaki N sayacın (varsayılan 200) son paketi alınır → RSSI/SNR, gateway'ler, kaçak/ters akış/müdahale/pil
   alarm bitleri, vana durumu.

"Bu tarihten eski okumalar geçersiz" ayarı montaj kampanyası başlangıcıdır (eski paneldeki BVT_READ_SINCE).

## 9. REST API

`Authorization: Bearer sdrs_...` (Yönetim → API anahtarları). Uçlar ve şema: `GET /api/v1/openapi.json`.
Kısaca: `GET /api/v1/devices`, `GET /api/v1/devices/{id}/measurements?metric=volume&from=...&to=...`,
`GET /api/v1/devices/{id}/consumption`, `GET /api/v1/locations`, `GET /api/v1/alarms`,
`POST /api/v1/measurements` (genel JSON biçimi; `ingest` ya da `write` yetkisi).
