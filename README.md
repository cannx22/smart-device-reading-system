# SDRS — Akıllı Cihaz Okuma Sistemi

Su idareleri için **çok kurumlu** (birden fazla belediye / su idaresi) cihaz, okuma ve analiz platformu.
Abone su sayaçlarından pompa istasyonlarına, depo seviyesinden su kalitesine kadar idarenin yönettiği
**tüm cihazları** tek ekranda toplar; veriyi hangi teknolojiyle gelirse gelsin aynı şekilde işler.

| Ne yapar | Nasıl |
|---|---|
| Dışarıdan veri **alır** | HTTP (NB-IoT, data logger, operatör platformu), ChirpStack (LoRaWAN), M-Bus konsantratörü (HEX çerçeve), MQTT, UDP |
| Kendisi gidip **okur** | BVT Polymeter servisi, Modbus TCP (PLC, debimetre, analizör), herhangi bir HTTP API |
| Analiz eder | Günlük tüketim, haberleşme durumu, gece tüketimi (kaçak şüphesi), DMA su dengesi (kayıp-kaçak), sinyal/kapsama ısı haritası, anomali listeleri |
| Uyarır | Cihaz alarm bitleri (kaçak, ters akış, müdahale, pil), eşik kuralları (basınç, klor, pil), "veri gelmiyor" |
| Saha işleri | Bina/daire bazında sayaç montajı, değişim, "su almış", bina tamamlandı işaretleri |

## Hızlı başlangıç

**Sunucuya kurulum (Coolify):** [docs/KURULUM-COOLIFY.md](docs/KURULUM-COOLIFY.md)

**Yerel geliştirme:**

```bash
cp .env.example .env          # DATABASE_URL'i kendi PostgreSQL'inize göre düzenleyin
npm install
npm run dev                   # http://localhost:3000  (ilk açılışta ADMIN_USERNAME / ADMIN_PASSWORD ile yönetici oluşur)
npm run worker                # ayrı terminalde: zamanlanmış işler, bağlayıcılar, MQTT, UDP
npm test                      # testler (TEST_DATABASE_URL ile ayrı bir test veritabanı)
```

**Eski Malatya panelinden veri aktarma:** arayüzde *Yönetim → Eski sistemden aktar* ya da
`npm run import:legacy -- --file loramalatya.sql` — ayrıntılar: [docs/VERI-AKTARIMI.md](docs/VERI-AKTARIMI.md)

**Tanıtım verisi** (pompa, depo, basınç, klor, DMA ve simülasyon ölçümleriyle ayrı "demo" kurumu): `npm run seed:demo`

## Belgeler

| Belge | İçerik |
|---|---|
| [docs/MIMARI.md](docs/MIMARI.md) | Sistemin mantığı, veri modeli, veri hattı, klasör yapısı, yeni cihaz/protokol ekleme |
| [docs/ENTEGRASYON.md](docs/ENTEGRASYON.md) | NB-IoT, M-Bus, LoRaWAN, MQTT, UDP, Modbus, HTTP — cihazlar veriyi nasıl gönderir |
| [docs/KURULUM-COOLIFY.md](docs/KURULUM-COOLIFY.md) | Coolify'a adım adım kurulum, alan adı, güncelleme, yedek |
| [docs/VERI-AKTARIMI.md](docs/VERI-AKTARIMI.md) | Eski PHP panelinden aktarım, eşleme tablosu |
| Uygulama içi `/docs` | Kullanım ve entegrasyon rehberi (kurumunuza özel adreslerle) |
| `/api/v1/openapi.json` | REST API tanımı |

## Teknoloji

Node.js 22 · Fastify · PostgreSQL 16 (+ TimescaleDB, isteğe bağlı) · EJS + Bootstrap 5 · Leaflet · Chart.js ·
Eclipse Mosquitto (MQTT) · Docker Compose. Derleme adımı yoktur; kod düz JavaScript (ESM).

## Proje yapısı

```
migrations/          veritabanı şeması (sırayla otomatik uygulanır)
src/
  server.js          web + API sunucusu
  worker.js          arka plan işçisi (zamanlayıcı, bağlayıcılar, MQTT, UDP)
  core/              veri hattı (pipeline), alarmlar, tüketim, katalog, kurumlar
  decoders/          ham veri → ortak mesaj (M-Bus, ChirpStack, Polymeter, genel JSON)
  connectors/        veri kaynakları (BVT, Modbus TCP, HTTP çekme, push türleri)
  protocols/         düşük seviye protokol istemcileri (Modbus TCP)
  legacy/            eski panelden aktarım
  web/               rotalar, görünümler (EJS), statik dosyalar
  cli/               komut satırı araçları
test/                birim + entegrasyon testleri
docker/              Mosquitto imajı
```
