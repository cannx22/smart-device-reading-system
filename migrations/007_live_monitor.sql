-- ═══════════════════════════════════════════════════════════════════════
-- 007 — Canlı veri izleme: ham mesajın nereden/nasıl geldiği bilgisi
--   source: { transport: 'udp'|'mqtt'|'http', ip, port, topic, bytes, content_type }
-- Canlı izleme sayfası raw_messages'ı id sırasıyla okur (son id'den sonrakiler).
-- ═══════════════════════════════════════════════════════════════════════
ALTER TABLE raw_messages ADD COLUMN IF NOT EXISTS source JSONB;
CREATE INDEX IF NOT EXISTS idx_raw_messages_org_id ON raw_messages(org_id, id DESC);
