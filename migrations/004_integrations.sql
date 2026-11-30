-- ═══════════════════════════════════════════════════════════════════════
-- 004 — Entegrasyonlar (bağlayıcılar), iş kayıtları
-- ═══════════════════════════════════════════════════════════════════════

-- Bağlayıcı = bir veri kaynağı. İki çeşit:
--   pull (sistem kendisi gider okur): bvt-polymeter, modbus-tcp, http-pull, mqtt
--   push (cihaz/ağ sunucusu bize yollar): http-push (NB-IoT, M-Bus konsantratör, her türlü),
--        chirpstack (LoRaWAN webhook), mbus-http, udp
-- config: bağlayıcıya özel ayarlar (URL, register haritası ...)
-- secrets: şifre/token — uygulama anahtarıyla (APP_SECRET) AES-256-GCM şifreli saklanır
-- ingest_token_hash: push bağlayıcılarının adresindeki gizli anahtarın özeti
CREATE TABLE connectors (
    id                 SERIAL PRIMARY KEY,
    org_id             INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    type               TEXT NOT NULL,
    name               TEXT NOT NULL,
    enabled            BOOLEAN NOT NULL DEFAULT TRUE,
    config             JSONB NOT NULL DEFAULT '{}',
    secrets            TEXT,
    ingest_token_hash  TEXT UNIQUE,
    ingest_token_hint  TEXT,             -- tokenin ilk 6 karakteri (ekranda tanımak için)
    schedule           TEXT,             -- cron ifadesi (pull bağlayıcılar), ör. "*/10 * * * *"
    default_device_type_id INT REFERENCES device_types(id) ON DELETE SET NULL,
    auto_register      BOOLEAN NOT NULL DEFAULT FALSE,  -- bilinmeyen cihazı otomatik kaydet
    last_run_at        TIMESTAMPTZ,
    last_status        TEXT,             -- ok | error | running
    last_message       TEXT,
    last_data_at       TIMESTAMPTZ,      -- en son veri geldiği an
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_connectors_org ON connectors(org_id);

ALTER TABLE devices
    ADD CONSTRAINT fk_devices_connector FOREIGN KEY (connector_id) REFERENCES connectors(id) ON DELETE SET NULL;
ALTER TABLE raw_messages
    ADD CONSTRAINT fk_raw_messages_connector FOREIGN KEY (connector_id) REFERENCES connectors(id) ON DELETE SET NULL;

-- Zamanlanmış işlerin ve bağlayıcı çalıştırmalarının geçmişi + kilit.
-- Aynı iş iki işçide aynı anda çalışmasın diye 'running' satırı kilit görevi görür.
CREATE TABLE job_runs (
    id            BIGSERIAL PRIMARY KEY,
    org_id        INT REFERENCES organizations(id) ON DELETE CASCADE,
    job           TEXT NOT NULL,          -- connector:12 | consumption.daily | status.refresh ...
    status        TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'error')),
    started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at   TIMESTAMPTZ,
    stats         JSONB NOT NULL DEFAULT '{}',
    error         TEXT
);
CREATE INDEX idx_job_runs_job ON job_runs(job, started_at DESC);
CREATE UNIQUE INDEX uq_job_runs_running ON job_runs(job) WHERE status = 'running';
