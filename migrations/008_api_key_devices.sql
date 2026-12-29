-- ═══════════════════════════════════════════════════════════════════════
-- 008 — Cihaza kısıtlı API anahtarı: bir sayacın verisini dış bir kişiye/sisteme
-- vermek için. device_ids doluysa anahtar yalnızca bu cihazları görür
-- (yalnızca okuma, yalnızca /api/v1). NULL = kurumun tüm cihazları (eski davranış).
-- ═══════════════════════════════════════════════════════════════════════
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS device_ids INT[];
