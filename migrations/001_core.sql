-- ═══════════════════════════════════════════════════════════════════════
-- 001 — Çekirdek: kurumlar (belediye / su idaresi), kullanıcılar, yetki,
--       oturumlar, API anahtarları, denetim günlüğü
-- ═══════════════════════════════════════════════════════════════════════

-- Kurum = sistemi kullanan belediye / su idaresi (tenant). Diğer tüm
-- veriler org_id ile bir kuruma bağlıdır; kurumlar birbirinin verisini görmez.
CREATE TABLE organizations (
    id          SERIAL PRIMARY KEY,
    slug        TEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9-]{2,40}$'),
    name        TEXT NOT NULL,
    timezone    TEXT NOT NULL DEFAULT 'Europe/Istanbul',
    settings    JSONB NOT NULL DEFAULT '{}',   -- eşikler vb. kuruma özel ayarlar
    active      BOOLEAN NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Kullanıcılar kurumdan bağımsızdır; hangi kurumda hangi rolde olduğu
-- memberships tablosundadır (bir kişi birden çok belediyede çalışabilir).
CREATE TABLE users (
    id             SERIAL PRIMARY KEY,
    username       TEXT NOT NULL UNIQUE CHECK (username ~ '^[a-zA-Z0-9._@-]{3,60}$'),
    email          TEXT UNIQUE,
    full_name      TEXT NOT NULL DEFAULT '',
    password_hash  TEXT NOT NULL,
    is_superadmin  BOOLEAN NOT NULL DEFAULT FALSE,  -- platform yöneticisi (tüm kurumlar)
    active         BOOLEAN NOT NULL DEFAULT TRUE,
    last_login_at  TIMESTAMPTZ,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Roller (yetki sırası büyükten küçüğe):
--   admin      : kurumun her şeyi + kullanıcı/entegrasyon yönetimi
--   operator   : cihaz, konum, alarm, rapor yönetimi
--   technician : saha — cihaz montajı/değişimi, not, durum işaretleme
--   viewer     : yalnızca görüntüleme
CREATE TYPE org_role AS ENUM ('admin', 'operator', 'technician', 'viewer');

CREATE TABLE memberships (
    user_id     INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    org_id      INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    role        org_role NOT NULL DEFAULT 'viewer',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, org_id)
);

-- Oturum: tarayıcıdaki çerezde rastgele bir anahtar tutulur, burada yalnızca
-- SHA-256 özeti saklanır (veritabanı sızsa bile oturum çalınamaz).
CREATE TABLE sessions (
    id          TEXT PRIMARY KEY,
    user_id     INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    org_id      INT REFERENCES organizations(id) ON DELETE SET NULL,  -- seçili kurum
    csrf_token  TEXT NOT NULL,
    ip          TEXT,
    user_agent  TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions(user_id);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);

-- Dış sistemlerin REST API'ye erişimi için kurum bazlı anahtarlar.
-- Anahtarın kendisi yalnızca oluşturulduğu an gösterilir; burada özeti tutulur.
CREATE TABLE api_keys (
    id            SERIAL PRIMARY KEY,
    org_id        INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name          TEXT NOT NULL,
    prefix        TEXT NOT NULL,             -- listede tanımak için ilk karakterler
    key_hash      TEXT NOT NULL UNIQUE,
    scopes        TEXT[] NOT NULL DEFAULT '{read}',  -- read | write | ingest
    created_by    INT REFERENCES users(id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at  TIMESTAMPTZ,
    revoked_at    TIMESTAMPTZ
);

-- Kim, ne zaman, neyi değiştirdi.
CREATE TABLE audit_log (
    id          BIGSERIAL PRIMARY KEY,
    org_id      INT REFERENCES organizations(id) ON DELETE CASCADE,
    user_id     INT REFERENCES users(id) ON DELETE SET NULL,
    action      TEXT NOT NULL,          -- örn. device.install, connector.update
    entity      TEXT,                   -- device | location | connector ...
    entity_id   TEXT,
    details     JSONB NOT NULL DEFAULT '{}',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_org_time ON audit_log(org_id, created_at DESC);
CREATE INDEX idx_audit_entity ON audit_log(entity, entity_id);
