-- ═══════════════════════════════════════════════════════════════════════
-- 003 — Telemetri: ölçümler (zaman serisi), son değerler, günlük tüketim,
--       ham mesaj arşivi, sinyal kalitesi (cihaz ↔ gateway)
-- ═══════════════════════════════════════════════════════════════════════

-- Tüm cihazların tüm ölçümleri tek tabloda (dar format).
-- TimescaleDB kuruluysa hypertable'a çevrilir (aşağıdaki DO bloğu) —
-- otomatik zaman bölümleme + sıkıştırma; kurulu değilse düz tablo olarak çalışır.
CREATE TABLE measurements (
    device_id  INT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    metric_id  SMALLINT NOT NULL REFERENCES metrics(id),
    ts         TIMESTAMPTZ NOT NULL,
    value      DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (device_id, metric_id, ts)
);
CREATE INDEX idx_measurements_ts ON measurements(ts DESC);

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'timescaledb') THEN
        BEGIN
            CREATE EXTENSION IF NOT EXISTS timescaledb;
            PERFORM create_hypertable('measurements', 'ts', chunk_time_interval => INTERVAL '7 days', migrate_data => TRUE);
            -- 30 günden eski parçaları sıkıştır (disk ~%90 azalır)
            ALTER TABLE measurements SET (timescaledb.compress, timescaledb.compress_segmentby = 'device_id, metric_id');
            PERFORM add_compression_policy('measurements', INTERVAL '30 days');
            RAISE NOTICE 'TimescaleDB etkin: measurements hypertable oldu.';
        EXCEPTION WHEN OTHERS THEN
            -- Herhangi bir sorunda sistem düz tabloyla çalışmaya devam eder
            RAISE WARNING 'TimescaleDB etkinleştirilemedi (%), düz tablo kullanılıyor.', SQLERRM;
        END;
    ELSE
        RAISE NOTICE 'TimescaleDB yok: measurements düz PostgreSQL tablosu olarak kaldı.';
    END IF;
END $$;

-- Her cihaz + ölçüm için en son değer (panolar ve listeler buradan okur; hızlı)
CREATE TABLE device_latest (
    device_id  INT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    metric_id  SMALLINT NOT NULL REFERENCES metrics(id),
    ts         TIMESTAMPTZ NOT NULL,
    value      DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (device_id, metric_id)
);

-- Sayaç tipi (counter) ölçümlerden günlük tüketim. Gece işi hesaplar.
--   start_value/end_value: günün ilk/son okuması; consumption = fark (negatifse NULL + anomaly)
CREATE TABLE daily_consumption (
    device_id    INT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    metric_id    SMALLINT NOT NULL REFERENCES metrics(id),
    day          DATE NOT NULL,
    start_value  DOUBLE PRECISION,
    end_value    DOUBLE PRECISION,
    consumption  DOUBLE PRECISION,
    samples      INT NOT NULL DEFAULT 0,
    anomaly      TEXT,                   -- reverse (endeks geriledi) | gap (veri yok) | spike
    PRIMARY KEY (device_id, metric_id, day)
);
CREATE INDEX idx_daily_consumption_day ON daily_consumption(day);

-- Gelen her mesajın ham hali (denetim, hata ayıklama, yeniden işleme).
-- Saklama süresi ayarlanabilir (varsayılan 30 gün, retention işi temizler).
--   status: processed | unmatched (cihaz bulunamadı) | error | ignored
CREATE TABLE raw_messages (
    id            BIGSERIAL PRIMARY KEY,
    org_id        INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    connector_id  INT,
    device_id     INT REFERENCES devices(id) ON DELETE SET NULL,
    device_ref    TEXT,                  -- mesajdaki kimlik ("dev_eui:000019c6...")
    received_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    payload       JSONB NOT NULL,
    status        TEXT NOT NULL DEFAULT 'processed',
    error         TEXT
);
CREATE INDEX idx_raw_messages_org_time ON raw_messages(org_id, received_at DESC);
CREATE INDEX idx_raw_messages_device ON raw_messages(device_id, received_at DESC);
CREATE INDEX idx_raw_messages_unmatched ON raw_messages(org_id, device_ref) WHERE status = 'unmatched';

-- Cihazın son paketini hangi gateway hangi sinyalle duydu (ısı haritası, kapsama analizi).
-- gateway_ref ham kimliktir (gateway tablosunda kayıtlı olmasa da tutulur).
CREATE TABLE link_quality (
    device_id         INT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    gateway_ref       TEXT NOT NULL,
    rssi              SMALLINT,
    snr               REAL,
    spreading_factor  SMALLINT,
    ts                TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (device_id, gateway_ref)
);
CREATE INDEX idx_link_quality_gw ON link_quality(gateway_ref);
