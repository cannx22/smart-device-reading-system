# Eski Malatya panelinden veri aktarımı

Eski PHP panelinin (calmet.com.tr/malatyateknikservis) MariaDB dökümü (`loramalatya.sql`) yeni sisteme
aktarılabilir. Aktarım **tekrar çalıştırılabilir**: aynı döküm tekrar yüklenirse kayıtlar güncellenir,
çoğaltılmaz. Bu sayede geçiş döneminde eski panel kullanılmaya devam ederken güncel döküm tekrar aktarılabilir.

## Yöntem 1 — Arayüzden (önerilen)

1. Eski panelin phpMyAdmin'inden dökümü alın (Dışa aktar → SQL). İsteğe bağlı sıkıştırın:
   7-Zip ile **gzip** biçimi ya da `gzip -k loramalatya.sql` → `loramalatya.sql.gz` (~6 kat küçük).
2. Yeni sistemde hedef kurumu seçin → **Yönetim → Eski sistemden aktar**.
3. Dosyayı seçin, "Bu tarihten eski son veriler geçersiz" tarihini kontrol edin (varsayılan 2026-11-04),
   **Yükle ve aktar**. Aktarım arka planda çalışır; sayfa yenilenerek izlenir (yaklaşık 1 dakika).
4. **Entegrasyonlar → BVT Polymeter (eski sistemden)** → BVT token'ını girin → *Aç*.
   İlk çalıştırmada tüm sayaçların güncel durumu BVT'den gelir.

## Yöntem 2 — Komut satırı

```bash
npm run import:legacy -- --file /yol/loramalatya.sql --org malatya --read-since 2026-11-04
#   --no-readings     eski okuma geçmişini aktarma
#   --read-since none başlangıç tarihi kuralını kapat
npm run job -- consumption.backfill 400     # geçmiş için günlük tüketimi hesapla
```

Coolify'da: *app* servisi → **Terminal** → dosyayı `/app/imports/` altına koyup aynı komut.

## KML (MAKS bina / numarataj)

**Konumlar → KML yükle.** Bina KML'i (çokgenli) binaları oluşturur ya da günceller; numarataj KML'i (noktalı)
binalara dış kapı numaralarını ve UAVT kodlarını ekler. Eşleştirme KML'deki `id` ile binanın koduna göre yapılır;
eski panelden aktarılan binalar aynı kodu taşıdığı için tekrar eklenmez, yalnızca dış hatları güncellenir.
Sıra: önce eski sistem dökümü (varsa), sonra bina KML'leri, en son numarataj KML'i.

## Eşleme

| Eski tablo / alan | Yeni karşılığı |
|---|---|
| `regions` | `locations` (tür: bölge) |
| `blocks` | `locations` (tür: bina) — dış hat `[[enlem,boylam],...]` → GeoJSON; `is_done` → durum "tamamlandı"; sayacı olan ama tamamlanmamış → "devam ediyor" |
| `blocks.external_id` | konum kodu |
| `apartments` | `locations` (tür: daire), kat |
| `meters` | `devices` (tip: Polymeter LoRaWAN soğuk su sayacı), seri no = DevEUI'nin son 8 hanesi |
| `meters.dev_eui` | kimlik `dev_eui` + `meter_number` |
| `meters.water_taken` | cihaz işareti "su almış" |
| `meters.notes` | cihaz notu |
| `meters.bvt_status / bvt_read / bvt_last_seen` | haberleşme durumu: okundu → *veri geliyor*; DATA_RECEIVED ama 10 günden eski → *gecikmiş*; NO_COMMUNICATION / JOINED_NO_DATA → *hiç veri yok*; NOT_REGISTERED / DATA_NOT_PROCESSED → *hata* |
| `meters.bvt_first_read_at` | ilk veri zamanı ("yeni aktif" analizi). Bilinmiyorsa (eski okunmuşlar) başlangıç tarihi |
| `meters.bvt_consumption` | son endeks ölçümü (m³) |
| `meter_readings.index_liters` | `measurements` (endeks, litre/1000 = m³). Endekssiz kayıtlar (join/durum olayları) atlanır |
| `gateways` | `gateways` (LoRaWAN) |
| `users` | `users` + kurum üyeliği (admin → yönetici, technician → teknisyen). **Şifreler korunur**; ilk girişte güvenli biçime yükseltilir |
| `activity_log` | aktarılmaz (eski panelde kalır) |

## 30 Kasım 2026 dökümüyle yapılan deneme

| | Adet |
|---|---|
| Bölge / bina / daire | 1 / 3.605 / 23.484 |
| Sayaç | 10.731 (kimlik çakışması yok) |
| Güncel BVT endeksi olan sayaç | 2.999 |
| Eski okuma satırı | 4.148.718 → 254.965 endeksli okuma aktarıldı; 3.889.174 endekssiz olay ve silinmiş 31 test sayacına ait 4.579 satır atlandı |
| Kullanıcı / gateway | 8 / 2 |
| Süre | ~15 sn (yerel) |

Ardından canlı BVT senkronu: 10.731 sayacın tamamı eşleşti (~54 sn).
