# Coolify'a kurulum rehberi

Bu rehber SDRS'yi Coolify (v4) yüklü bir sunucuya kurmayı adım adım anlatır. Başlangıçta sistem
**Coolify'ın otomatik verdiği alan adında** (`...sslip.io`) çalışır; sonra kendi alan adınızı tanımlarsınız.

Depo: **https://github.com/cannx22/smart-device-reading-system** (dal: `main`)

## Kurulumda neler çalışır?

`docker-compose.yml` dört servis başlatır:

| Servis | Görev | Dışarı açık |
|---|---|---|
| `app` | Web arayüzü + REST API + veri alma uçları (`/ingest`) | Coolify proxy'si üzerinden https (port 3000) |
| `worker` | Zamanlanmış işler, BVT/Modbus okumaları, MQTT abonelikleri, NB-IoT UDP ve TCP dinleyicisi | UDP **5683**, TCP **5050** |
| `db` | PostgreSQL 16 + TimescaleDB | hayır |
| `mqtt` | Eclipse Mosquitto (kullanıcı adı/şifreli) | TCP **1883** |

Şifreler (veritabanı, MQTT, yönetici, uygulama anahtarı) Coolify tarafından ilk kurulumda **rastgele üretilir**.

---

## Adım 1 — Projeyi oluştur

1. Coolify paneline girin → sol menü **Projects** → **+ Add**.
2. Ad: `SDRS` → **Continue**. Proje, içinde `production` ortamıyla açılır.
3. `production` ortamına tıklayın → **+ New** (Add a new resource).

## Adım 2 — Depoyu bağla

4. **Git Based** bölümünden:
   - Depo **herkese açıksa**: **Public Repository**
   - Depo **gizliyse**: **Private Repository (with GitHub App)** (GitHub hesabınızı Coolify'a bağlamanızı ister)
     ya da **Private Repository (with Deploy Key)**.
5. Sunucu ve hedef sorulursa: kurulumu yapacağınız sunucuyu ve **Standalone Docker** hedefini seçin.
6. **Repository URL:** `https://github.com/cannx22/smart-device-reading-system` → **Check repository**.
7. Ayarlar:
   - **Branch:** `main`
   - **Build Pack:** `Nixpacks` yerine **Docker Compose** seçin
   - **Base Directory:** `/`
   - **Docker Compose Location:** `/docker-compose.yml`
8. **Continue**. Coolify `docker-compose.yml`'i okuyup servisleri listeler.

## Adım 3 — Alan adını kontrol et

9. Kaynak sayfasındaki **Configuration → General** bölümünde servisler görünür (`app`, `worker`, `db`, `mqtt`).
10. **app** servisinin **Domains** alanında `http://xxxxxxxx.SUNUCU-IP.sslip.io` gibi bir adres olmalı.
    Boşsa yanındaki **Generate Domain** düğmesine basın. Diğer servislere alan adı **vermeyin**.
11. **Save**.

## Adım 4 — Ortam değişkenleri (isteğe bağlı)

12. **Environment Variables** sekmesi. `SERVICE_...` ile başlayanlar otomatik üretilmiştir, dokunmayın.
    İsterseniz şunları ekleyin / değiştirin:

| Değişken | Varsayılan | Açıklama |
|---|---|---|
| `ADMIN_USERNAME` | `admin` | İlk yönetici kullanıcı adı |
| `ADMIN_ORG_SLUG` | `malatya` | İlk kurumun kısa adı (küçük harf, tire) |
| `ADMIN_ORG_NAME` | `Malatya Su İdaresi` | İlk kurumun adı |
| `UDP_PORT` | `5683` | NB-IoT UDP portu |
| `TCP_PORT` | `5050` | SIM kartlı cihazların ham TCP portu |
| `MQTT_PORT` | `1883` | MQTT'nin sunucuda açılacağı port |
| `RAW_RETENTION_DAYS` | `30` | Ham mesajların saklanma süresi |

## Adım 5 — Kur

13. Sağ üstte **Deploy**. İlk kurulum 2–5 dakika sürer (imajlar indirilir, uygulama derlenir).
14. **Logs** / **Deployments** ekranında `app` servisi için şu satırları görmelisiniz:
    ```
    migration uygulandı: 001_core.sql ... 006_catalog_seed.sql
    [ilk kurulum] Yönetici "admin" ve kurum "Malatya Su İdaresi" oluşturuldu.
    SDRS çalışıyor → http://xxxxxxxx.sslip.io
    ```
    `worker` servisinde: `işçi çalışıyor — 4 sistem işi ...`

## Adım 6 — İlk giriş

15. **Environment Variables** → `SERVICE_PASSWORD_ADMIN` değerini görüntüleyin (göz simgesi) ve kopyalayın.
16. **app** servisinin alan adını açın → kullanıcı adı `admin` (ya da `ADMIN_USERNAME`), şifre: kopyaladığınız değer.
17. Sağ üst menü → **Şifre değiştir** ile kendi şifrenizi belirleyin.

## Adım 7 — Eski verileri aktar ve BVT'yi bağla

18. **Yönetim → Eski sistemden aktar** → `loramalatya.sql` (ya da `.sql.gz`) → **Yükle ve aktar**.
    Ayrıntı: [VERI-AKTARIMI.md](VERI-AKTARIMI.md)
19. **Entegrasyonlar → BVT Polymeter (eski sistemden)** → **Düzenle** → BVT token'ını girin → **Kaydet** → **Aç**.
    **Şimdi çalıştır** ile ilk senkronu hemen başlatabilirsiniz (~1 dk). Sonra her 10 dakikada bir kendiliğinden çalışır.
20. İsterseniz tanıtım verisi: **app** servisi → **Terminal** → `node src/cli/seed-demo.js`
    (ayrı bir "Demo Su İdaresi" kurumu; pompa, depo, basınç, klor, DMA örnekleri).

## Adım 8 — Güvenlik duvarı (yalnızca kullanacaksanız)

- NB-IoT UDP: sunucuda **UDP 5683** açık olmalı.
- SIM kartlı cihaz TCP: sunucuda **TCP 5050** açık olmalı.
- MQTT: sahadaki cihazlar bağlanacaksa **TCP 1883** açık olmalı. Kullanmayacaksanız `docker-compose.yml`'deki
  `mqtt` servisinin `ports` satırlarını silebilirsiniz (işçi broker'a iç ağdan bağlanmaya devam eder).
- Bulut sağlayıcınızın (Hetzner, AWS, vb.) güvenlik grubunda ve sunucudaki `ufw`'de bu portları açın.

---

## Kendi alan adınızı tanımlamak (sistem hazır olunca)

1. DNS sağlayıcınızda bir **A kaydı**: `sdrs.belediyeniz.gov.tr` → sunucu IP adresi.
2. Coolify → kaynak → **General** → **app** servisinin **Domains** alanını `https://sdrs.belediyeniz.gov.tr` yapın → **Save**.
3. **Redeploy**. Coolify Let's Encrypt sertifikasını otomatik alır; `PUBLIC_URL` yeni adrese göre güncellenir,
   giriş çerezi otomatik olarak güvenli (https) moda geçer.
4. Cihazlara/ChirpStack'e verdiğiniz veri gönderme adreslerini yeni alan adıyla güncelleyin
   (eski sslip.io adresi kaldırılırsa çalışmaz — geçiş süresince iki alan adını virgülle birlikte yazabilirsiniz).

## Güncelleme

- Depoya yeni kod gönderildiğinde Coolify'da **Redeploy**. GitHub App ile bağladıysanız **Auto Deploy**
  açılarak her `main` güncellemesinde otomatik kurulum yapılabilir.
- Veritabanı değişiklikleri (migration) uygulama açılırken otomatik uygulanır; veriler korunur.

## Yedekleme

Veriler `pgdata` biriminde durur. Elle yedek (**db** servisi → **Terminal**):

```bash
pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc -f /var/lib/postgresql/data/yedek-$(date +%F).dump
```

Düzenli yedek için Coolify'ın **Scheduled Tasks** özelliğine (db servisi, günlük) aynı komutu ekleyin ve
yedek dosyalarını sunucu dışına (S3 vb.) kopyalayın.

## Sorun giderme

| Belirti | Çözüm |
|---|---|
| Giriş yapınca tekrar giriş sayfasına dönüyor | `COOKIE_SECURE` değişkenini boş bırakın (adres http ise güvenli çerez kapalı olmalı) |
| "Kullanıcı yok. ADMIN_USERNAME ve ADMIN_PASSWORD..." logu | `SERVICE_PASSWORD_ADMIN` değişkeni boş — Environment Variables'tan bir değer verip Redeploy |
| BVT bağlayıcısı hata veriyor | Entegrasyonlar → bağlayıcı → **Bağlantıyı test et**; token ve adres doğru mu |
| Cihazdan veri geliyor ama "eşleşmedi" | Entegrasyonlar → bağlayıcı → Ham mesajlar → **Bu kimlikle cihaz oluştur**, ya da cihaza doğru kimliği ekleyin |
| `APP_SECRET` değişti | Oturumlar kapanır, bağlayıcı sırları (token/şifre) yeniden girilmelidir |
| Worker log'unda MQTT hatası | `mqtt` servisi çalışıyor mu; `SERVICE_USER_MQTT` / `SERVICE_PASSWORD_MQTT` dolu mu |
