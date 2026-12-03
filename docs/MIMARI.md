# Mimari

## 1. Temel kavramlar

```
Kurum (belediye / su idaresi)
 ├── Kullanıcılar (rolleriyle: yönetici · operatör · teknisyen · izleyici)
 ├── Konum ağacı          Bölge → Mahalle → Bina → Daire
 │                        Pompa istasyonu · Depo · Kuyu · Arıtma · Vana odası · Ölçüm noktası
 ├── Bölgeler (DMA)       haritada çizilen alanlar — su dengesi / kayıp-kaçak
 ├── Cihazlar             her biri bir "cihaz tipi"nde, bir konumda, bir/çok kimlikle
 ├── Gateway'ler          LoRaWAN gateway, M-Bus konsantratörü
 ├── Bağlayıcılar         veri kaynakları (BVT, ChirpStack, NB-IoT HTTP, M-Bus, MQTT, Modbus...)
 └── Alarm kuralları      eşik, veri yok, gece tüketimi
```

- **Kurum izolasyonu:** her tabloda `org_id` vardır; her sorgu oturumdaki kurumla sınırlanır. Bir kullanıcı
  birden çok kurumda farklı rollerle bulunabilir, üst menüden kurum değiştirir. Platform yöneticisi
  (`is_superadmin`) tüm kurumları görür, yeni kurum açar.
- **Cihaz tipi + ölçüm kataloğu:** sistem "su sayacı" ya da "pompa" diye özel kod içermez. Her cihaz tipi
  hangi ölçümleri ürettiğini (`metrics`) ve hangi çözücüyle okunacağını (`decoder`) söyler. Yeni bir cihaz
  türü eklemek için kod yazılmaz: *Yönetim → Cihaz tipleri*'nden tanımlanır. Ölçüm türleri (endeks, debi,
  basınç, seviye, klor, enerji, pompa durumu, alarm bitleri...) `metrics` tablosundadır.
- **Kimlikler:** bir cihazın birden çok dış kimliği olabilir (DevEUI, IMEI, M-Bus adresi, sayaç no...).
  Gelen veri bu kimliklerden biriyle cihaza eşlenir.

## 2. Veri hattı (pipeline)

Sisteme giren **her** ölçüm `src/core/pipeline.js` içindeki `ingest()` fonksiyonundan geçer:

```
 Kaynak                    Çözücü (decoders/)             Veri hattı (core/pipeline.js)
 ──────────────────        ─────────────────────          ───────────────────────────────────────
 BVT GraphQL      ─┐       polymeter.js        ─┐         1. kimlik → cihaz eşleştirme (toplu)
 ChirpStack HTTP  ─┤       chirpstack.js       ─┤            bulunamazsa: otomatik kayıt / "eşleşmedi"
 NB-IoT HTTP/UDP  ─┼──►    generic-json.js     ─┼──►      2. ham mesaj arşivi (raw_messages)
 M-Bus HEX        ─┤       mbus.js (EN13757)   ─┤         3. ölçümler (measurements) + son değerler
 MQTT             ─┤       (biçime göre)       ─┤         4. haberleşme durumu (ok / stale / never)
 Modbus TCP       ─┘       modbus haritası     ─┘         5. sinyal kalitesi (link_quality)
                                                          6. anlık alarmlar (alarm bitleri, eşikler)
```

**Ortak mesaj** biçimi (tüm çözücülerin çıktısı):

```js
{
  refs:   [{ kind: 'dev_eui', value: '000019c640002381' }],   // kimliklerden biri yeterli
  ts:     '2026-11-30T10:06:51+03:00',                         // ölçüm zamanı
  values: { volume: 21.29, battery_pct: 90, alarm_leak: 0 },   // ölçüm kodu → sayı
  series: [{ ts, values }],                                    // (ops.) logger'lar için çoklu örnek
  comm:   { status: 'never', message: 'Join oldu, veri yok' }, // (ops.) yalnız durum bilgisi
  radio:  { gateways: [{ id, rssi, snr }], sf: 12 },           // (ops.) sinyal
  raw:    { ... }                                              // (ops.) arşivlenecek ham veri
}
```

Özellikler: toplu (500'lük) işlem, aynı ölçüm iki kez gelirse çoğaltmaz, eski tarihli veri son değeri
ezmez, gelecekten gelen veriyi yok sayar.

## 3. Arka plan işleri (worker)

`src/worker.js` sürekli çalışır:

| İş | Zaman | Ne yapar |
|---|---|---|
| `status.refresh` | 15 dk | Süresi içinde veri göndermeyen cihazları "gecikmiş" yapar (eşik: cihaz tipindeki `stale_hours`) |
| `consumption.daily` | saatlik | Sayaç tipi ölçümlerden günlük tüketim (önceki günün son değerine göre) |
| `alarms.periodic` | saatlik | "Veri gelmiyor", gece 02–05 tüketimi (kaçak şüphesi) kuralları |
| `retention` | gece 03:30 | Eski ham mesaj / oturum / iş kayıtlarını temizler, yarıda kalan işleri serbest bırakır |
| Pull bağlayıcılar | kendi cron'u | BVT, Modbus TCP, HTTP çekme |
| MQTT abonelikleri | sürekli | mqtt tipi bağlayıcılar |
| UDP dinleyici | sürekli | `UDP_PORT` verilmişse |
| TCP dinleyici | sürekli | `TCP_PORT` verilmişse (SIM kartlı cihaz, ham soket) |

Bağlayıcı ayarı değişince işçi 60 sn içinde kendini günceller. Aynı iş iki kopyada çalışmaz (`job_runs` kilidi).

## 4. Veri modeli (özet)

| Tablo | Açıklama |
|---|---|
| `organizations`, `users`, `memberships`, `sessions`, `api_keys`, `audit_log` | kurum, kişi, yetki, oturum, denetim |
| `metrics` | ölçüm türleri kataloğu (kod, ad, birim, counter/gauge/state) |
| `device_types` | cihaz tipleri (global + kuruma özel) |
| `locations` | konum ağacı (`path` = "/1/12/345/" — alt ağaç sorguları için) |
| `zones`, `zone_devices` | DMA / basınç bölgeleri, giriş-çıkış sayaçları |
| `devices`, `device_identifiers`, `device_events` | cihazlar, kimlikleri, yaşam döngüsü olayları |
| `measurements` | tüm ölçümler (TimescaleDB varsa hypertable + 30 gün sonra sıkıştırma) |
| `device_latest` | her cihaz+ölçüm için son değer (hızlı listeler) |
| `daily_consumption` | günlük tüketim (+ anomali: ters endeks) |
| `raw_messages` | ham mesaj arşivi (varsayılan 30 gün) |
| `link_quality` | cihazın son paketini duyan gateway'ler ve RSSI/SNR |
| `gateways` | gateway'ler (konum: elle / tahmini / ağdan) |
| `connectors`, `job_runs` | veri kaynakları (sırlar AES-256-GCM şifreli), iş geçmişi |
| `alarm_rules`, `alarms`, `work_orders` | alarm kuralları, alarmlar, iş emirleri |

## 5. Güvenlik

- Şifreler bcrypt; oturum anahtarı ve API anahtarları veritabanında yalnızca SHA-256 özetiyle saklanır.
- Formlar CSRF anahtarıyla korunur; çerez `HttpOnly`, `SameSite=Lax`, https adreste `Secure`.
- Bağlayıcı sırları (token, şifre) `APP_SECRET`'tan türetilen anahtarla şifrelenir — `APP_SECRET`
  değişirse sırlar yeniden girilmelidir.
- Giriş denemesi sınırı (IP başına 15 dk'da 10 hatalı deneme), ingest uçlarında bağlayıcı başına hız sınırı.
- Her değişiklik `audit_log`'a yazılır.

## 6. Genişletme

**Yeni bir cihaz modeli** (ör. yeni bir NB-IoT basınç sensörü): *Yönetim → Cihaz tipleri* → kategori,
protokol, ölçümler. Cihaz alan adları farklıysa bağlayıcıdaki "alan eşleme" ile çevrilir — kod gerekmez.

**Yeni bir ikili (binary) payload biçimi:** `src/decoders/` altına bir çözücü yazılır (girdi: ham veri,
çıktı: ortak mesaj), `decoders/index.js`'teki `decodeBody`'ye biçim adı eklenir.

**Yeni bir veri kaynağı / protokol:** `src/connectors/` altına modül yazılır:

```js
export const benimKaynak = {
  type: 'benim-kaynak', kind: 'pull',            // pull | push | stream
  label: 'Görünen ad', description: '...',
  defaultSchedule: '*/15 * * * *',
  configFields: [{ key: 'url', label: 'Adres', type: 'text', required: true }],   // form otomatik oluşur
  secretFields: [{ key: 'token', label: 'Token' }],                               // şifreli saklanır
  async run({ sql, connector, config, secrets, log }) {
    const messages = [/* ortak mesajlar */];
    return ingest({ sql, orgId: connector.org_id, connector, messages });
  },
  async test({ config, secrets }) { return 'Bağlantı başarılı'; },
};
```

ve `connectors/index.js`'teki listeye eklenir. Arayüz formu ve zamanlama otomatik gelir.

**Planlanan / kapı açık bırakılanlar:** CoAP dinleyicisi (NB-IoT), şifreli wM-Bus (AES anahtar yönetimi),
DLMS/COSEM, OPC UA, SCADA entegrasyonu, abone/faturalama sistemi aktarımı, e-posta/SMS alarm bildirimi.
