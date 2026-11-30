-- ═══════════════════════════════════════════════════════════════════════
-- 005 — Operasyon: alarm kuralları, alarmlar, iş emirleri
-- ═══════════════════════════════════════════════════════════════════════

-- Alarm kuralı. Kapsam: tüm kurum / bir cihaz tipi / tek cihaz.
--   condition:
--     above / below   → ölçüm eşiğin üstünde/altında (threshold)
--     no_data         → cihazdan threshold saattir veri yok
--     flag            → ölçüm (ör. alarm_leak) 1 oldu
--     night_flow      → gece 02-05 arası en düşük debi/tüketim threshold'u aşıyor (kaçak şüphesi)
--     reverse_flow    → sayaç endeksi geriledi
CREATE TABLE alarm_rules (
    id              SERIAL PRIMARY KEY,
    org_id          INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    device_type_id  INT REFERENCES device_types(id) ON DELETE CASCADE,
    device_id       INT REFERENCES devices(id) ON DELETE CASCADE,
    metric_code     TEXT,
    condition       TEXT NOT NULL CHECK (condition IN ('above', 'below', 'no_data', 'flag', 'night_flow', 'reverse_flow')),
    threshold       DOUBLE PRECISION,
    severity        TEXT NOT NULL DEFAULT 'warning' CHECK (severity IN ('info', 'warning', 'critical')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_alarm_rules_org ON alarm_rules(org_id) WHERE enabled;

-- Alarm. Aynı cihaz + kural için açık alarm varken yenisi açılmaz, sayaç artar.
--   status: open → ack (görüldü) → closed (kapandı / koşul düzeldi)
CREATE TABLE alarms (
    id            BIGSERIAL PRIMARY KEY,
    org_id        INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    device_id     INT REFERENCES devices(id) ON DELETE CASCADE,
    rule_id       INT REFERENCES alarm_rules(id) ON DELETE SET NULL,
    code          TEXT NOT NULL,          -- rule:5 | device_flag:alarm_leak ...
    severity      TEXT NOT NULL DEFAULT 'warning',
    message       TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'ack', 'closed')),
    last_value    DOUBLE PRECISION,
    occurrences   INT NOT NULL DEFAULT 1,
    opened_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    ack_by        INT REFERENCES users(id) ON DELETE SET NULL,
    ack_at        TIMESTAMPTZ,
    closed_at     TIMESTAMPTZ,
    closed_by     INT REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX idx_alarms_org_status ON alarms(org_id, status, opened_at DESC);
CREATE UNIQUE INDEX uq_alarms_open ON alarms(device_id, code) WHERE status <> 'closed';

-- Saha iş emirleri (montaj, değişim, kontrol, arıza)
CREATE TABLE work_orders (
    id            SERIAL PRIMARY KEY,
    org_id        INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    kind          TEXT NOT NULL CHECK (kind IN ('install', 'replace', 'inspect', 'repair', 'other')),
    status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'done', 'cancelled')),
    title         TEXT NOT NULL,
    notes         TEXT,
    location_id   INT REFERENCES locations(id) ON DELETE SET NULL,
    device_id     INT REFERENCES devices(id) ON DELETE SET NULL,
    alarm_id      BIGINT REFERENCES alarms(id) ON DELETE SET NULL,
    assigned_to   INT REFERENCES users(id) ON DELETE SET NULL,
    due_date      DATE,
    created_by    INT REFERENCES users(id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at  TIMESTAMPTZ
);
CREATE INDEX idx_work_orders_org ON work_orders(org_id, status);
