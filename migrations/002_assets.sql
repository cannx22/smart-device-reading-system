-- ═══════════════════════════════════════════════════════════════════════
-- 002 — Varlıklar: ölçüm kataloğu, cihaz tipleri, konum ağacı, bölgeler (DMA),
--       cihazlar, cihaz kimlikleri, ağ geçitleri, cihaz geçmişi
-- ═══════════════════════════════════════════════════════════════════════

-- Ölçüm türleri kataloğu (global). Yeni bir ölçüm türü = bir satır.
--   kind: counter → sürekli artan sayaç (endeks, enerji) — tüketim farktan hesaplanır
--         gauge   → anlık değer (debi, basınç, seviye, sıcaklık)
--         state   → durum (0/1, vana açık/kapalı, pompa çalışıyor)
CREATE TABLE metrics (
    id        SMALLSERIAL PRIMARY KEY,
    code      TEXT NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9_]{2,40}$'),
    name      TEXT NOT NULL,
    unit      TEXT NOT NULL DEFAULT '',
    kind      TEXT NOT NULL CHECK (kind IN ('counter', 'gauge', 'state')),
    decimals  SMALLINT NOT NULL DEFAULT 2
);

-- Cihaz tipleri kataloğu. org_id NULL olanlar herkesin kullanabildiği
-- hazır tiplerdir; kurum kendi tipini de tanımlayabilir.
--   category: ölçüm/izleme amacına göre sınıf (raporlar ve harita ikonları bunu kullanır)
--   decoder : ham veriyi ölçüme çeviren çözücünün adı (src/decoders)
--   metrics : bu tipin ürettiği ölçüm kodları — ["volume", "battery_pct", ...]
CREATE TABLE device_types (
    id            SERIAL PRIMARY KEY,
    org_id        INT REFERENCES organizations(id) ON DELETE CASCADE,
    code          TEXT NOT NULL CHECK (code ~ '^[a-z0-9_-]{2,60}$'),
    name          TEXT NOT NULL,
    category      TEXT NOT NULL CHECK (category IN (
                     'water_meter',      -- abone su sayacı (soğuk/sıcak)
                     'bulk_meter',       -- ana hat / bölge giriş sayacı, debimetre
                     'pressure',         -- basınç sensörü
                     'level',            -- depo / kuyu seviye
                     'quality',          -- klor, bulanıklık, pH, iletkenlik
                     'pump',             -- pompa / motor kontrol
                     'energy',           -- enerji analizörü / elektrik sayacı
                     'valve',            -- motorlu vana / aktüatör
                     'weather',          -- yağış / meteoroloji
                     'gateway',          -- haberleşme cihazı (ölçüm üretmeyebilir)
                     'other')),
    medium        TEXT,                -- cold_water | hot_water | electricity | ... (isteğe bağlı)
    manufacturer  TEXT,
    model         TEXT,
    protocol      TEXT NOT NULL DEFAULT 'other'
                     CHECK (protocol IN ('lorawan', 'nbiot', 'mbus', 'wmbus', 'modbus', 'mqtt', 'http', 'manual', 'other')),
    decoder       TEXT NOT NULL DEFAULT 'generic-json',
    metrics       TEXT[] NOT NULL DEFAULT '{}',
    settings      JSONB NOT NULL DEFAULT '{}',   -- tipe özel varsayılanlar (ör. stale_hours)
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Kod, global tiplerde ve her kurum içinde benzersiz
CREATE UNIQUE INDEX uq_device_types_code ON device_types (COALESCE(org_id, 0), code);

-- Konum ağacı: bölge → mahalle → bina → daire; ayrıca tesisler
-- (pompa istasyonu, depo, kuyu, arıtma, vana odası). Tek tablo, parent_id ile.
--   path: kök→kendisi id zinciri ("/12/340/5521/") — alt ağaç sorguları için
--   status: planned (yapılacak) | in_progress | done (montaj tamamlandı) | inactive
CREATE TABLE locations (
    id          SERIAL PRIMARY KEY,
    org_id      INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    parent_id   INT REFERENCES locations(id) ON DELETE CASCADE,
    path        TEXT NOT NULL DEFAULT '/',
    kind        TEXT NOT NULL CHECK (kind IN (
                   'region', 'district', 'neighborhood', 'street', 'building', 'unit',
                   'pump_station', 'reservoir', 'well', 'treatment_plant', 'valve_chamber',
                   'facility', 'point')),
    name        TEXT NOT NULL,
    code        TEXT,                    -- dış sistem kodu (abone no, numarataj, KML id)
    address     TEXT,
    floor       SMALLINT,                -- daireler için kat
    latitude    DOUBLE PRECISION,
    longitude   DOUBLE PRECISION,
    geometry    JSONB,                   -- GeoJSON (bina dış hattı vb.)
    status      TEXT NOT NULL DEFAULT 'planned'
                   CHECK (status IN ('planned', 'in_progress', 'done', 'inactive')),
    status_at   TIMESTAMPTZ,
    status_by   INT REFERENCES users(id) ON DELETE SET NULL,
    meta        JSONB NOT NULL DEFAULT '{}',
    sort_order  INT NOT NULL DEFAULT 0,
    legacy_id   TEXT,                    -- eski sistemden aktarılan kaydın kimliği
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_locations_org_parent ON locations(org_id, parent_id);
CREATE INDEX idx_locations_path ON locations(org_id, path text_pattern_ops);
CREATE INDEX idx_locations_kind ON locations(org_id, kind);
CREATE UNIQUE INDEX uq_locations_legacy ON locations(org_id, legacy_id) WHERE legacy_id IS NOT NULL;

-- Ölçüm bölgeleri (DMA / basınç bölgesi). Konum ağacından bağımsızdır,
-- haritada çizilen bir alandır. Kayıp-kaçak (su dengesi) bu bölgelerle hesaplanır:
--   giriş sayaçları (inlet) − çıkış sayaçları (outlet) = bölgeye verilen su
--   bölgedeki abone sayaçlarının tüketimi (member) ile karşılaştırılır.
CREATE TABLE zones (
    id          SERIAL PRIMARY KEY,
    org_id      INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    parent_id   INT REFERENCES zones(id) ON DELETE SET NULL,
    kind        TEXT NOT NULL DEFAULT 'dma' CHECK (kind IN ('dma', 'pressure_zone', 'supply_area', 'other')),
    name        TEXT NOT NULL,
    geometry    JSONB,                   -- GeoJSON Polygon
    meta        JSONB NOT NULL DEFAULT '{}',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_zones_org ON zones(org_id);

-- Cihazlar. Her fiziksel cihaz bir satır; nerede takılı olduğu location_id.
--   status     : yaşam döngüsü (depoda → takılı → arızalı → söküldü)
--   comm_status: haberleşme durumu — sistem otomatik hesaplar
--                ok (zamanında veri var) | stale (gecikmiş) | never (hiç gelmedi) | error
CREATE TABLE devices (
    id              SERIAL PRIMARY KEY,
    org_id          INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    device_type_id  INT NOT NULL REFERENCES device_types(id),
    location_id     INT REFERENCES locations(id) ON DELETE SET NULL,
    connector_id    INT,                 -- veriyi getiren entegrasyon (FK 004'te)
    name            TEXT,
    serial_no       TEXT,                -- üzerinde yazan numara (sayaç no)
    status          TEXT NOT NULL DEFAULT 'installed'
                       CHECK (status IN ('in_stock', 'installed', 'faulty', 'removed')),
    comm_status     TEXT NOT NULL DEFAULT 'never'
                       CHECK (comm_status IN ('ok', 'stale', 'never', 'error')),
    comm_message    TEXT,                -- kaynaktan gelen açıklama (ör. "Join oldu, veri yok")
    first_seen_at   TIMESTAMPTZ,         -- ilk kez veri geldiği an ("yeni aktif" analizleri)
    last_seen_at    TIMESTAMPTZ,
    installed_at    TIMESTAMPTZ,
    removed_at      TIMESTAMPTZ,
    flags           JSONB NOT NULL DEFAULT '{}',  -- saha işaretleri (ör. water_taken: true)
    meta            JSONB NOT NULL DEFAULT '{}',
    notes           TEXT,
    legacy_id       TEXT,
    created_by      INT REFERENCES users(id) ON DELETE SET NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_devices_org_type ON devices(org_id, device_type_id);
CREATE INDEX idx_devices_location ON devices(location_id);
CREATE INDEX idx_devices_org_comm ON devices(org_id, comm_status);
CREATE INDEX idx_devices_serial ON devices(org_id, serial_no);
CREATE UNIQUE INDEX uq_devices_legacy ON devices(org_id, legacy_id) WHERE legacy_id IS NOT NULL;

-- Bir cihazın dış dünyadaki kimlikleri. Gelen veri bu tabloyla cihaza eşlenir.
--   dev_eui (LoRaWAN), imei/iccid (NB-IoT), mbus_secondary (8 hane ID + üretici),
--   mbus_primary (adres), meter_number (sayaç no), modbus (host:unit), external (dış sistem id)
CREATE TABLE device_identifiers (
    device_id   INT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    org_id      INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL CHECK (kind IN ('dev_eui', 'imei', 'iccid', 'mbus_secondary', 'mbus_primary',
                                               'meter_number', 'serial', 'modbus', 'external')),
    value       TEXT NOT NULL,           -- normalize edilmiş (küçük harf, boşluksuz)
    PRIMARY KEY (org_id, kind, value)
);
CREATE INDEX idx_device_identifiers_device ON device_identifiers(device_id);

ALTER TABLE devices ADD COLUMN zone_id INT REFERENCES zones(id) ON DELETE SET NULL;

-- Cihazın bölgedeki rolü (su dengesi için)
CREATE TABLE zone_devices (
    zone_id    INT NOT NULL REFERENCES zones(id) ON DELETE CASCADE,
    device_id  INT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    role       TEXT NOT NULL CHECK (role IN ('inlet', 'outlet')),
    PRIMARY KEY (zone_id, device_id)
);

-- Haberleşme altyapısı: LoRaWAN gateway, M-Bus konsantratörü, vb.
CREATE TABLE gateways (
    id            SERIAL PRIMARY KEY,
    org_id        INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    kind          TEXT NOT NULL DEFAULT 'lorawan' CHECK (kind IN ('lorawan', 'mbus_concentrator', 'nbiot_cell', 'other')),
    identifier    TEXT NOT NULL,         -- LoRaWAN gateway EUI (küçük harf hex) vb.
    name          TEXT NOT NULL DEFAULT '',
    latitude      DOUBLE PRECISION,
    longitude     DOUBLE PRECISION,
    location_source TEXT NOT NULL DEFAULT 'manual' CHECK (location_source IN ('manual', 'estimated', 'network')),
    notes         TEXT,
    last_seen_at  TIMESTAMPTZ,
    created_by    INT REFERENCES users(id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, kind, identifier)
);

-- Cihaz yaşam döngüsü olayları (montaj, sökme, değişim, taşıma, durum)
CREATE TABLE device_events (
    id          BIGSERIAL PRIMARY KEY,
    org_id      INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    device_id   INT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    event       TEXT NOT NULL,           -- installed | removed | replaced | moved | status | note | flag
    location_id INT REFERENCES locations(id) ON DELETE SET NULL,
    user_id     INT REFERENCES users(id) ON DELETE SET NULL,
    details     JSONB NOT NULL DEFAULT '{}',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_device_events_device ON device_events(device_id, created_at DESC);
