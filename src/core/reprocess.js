// ═══════════════════════════════════════════════════════════════════════
// HAM MESAJLARI YENİDEN İŞLEME
// Cihaz sisteme kaydedilmeden ya da biçimi için çözücü yazılmadan önce gelen
// paketler raw_messages'ta "error" / "unmatched" olarak durur. Bunlar bugünkü
// çözücülerle tekrar çözülür ve ölçüm olarak yazılır:
//   • ölçüm zamanı = paketin kendi zamanı, yoksa paketin GELDİĞİ an (received_at)
//   • ham kayıt yerinde güncellenir (yeni satır açılmaz; canlı veri sırası bozulmaz)
//   • measurements tekrarları yok sayar → aynı paketi iki kez işlemek zararsızdır
//   • işlenen günlerin günlük tüketimi yeniden hesaplanır
// ═══════════════════════════════════════════════════════════════════════
import { sql as defaultSql } from '../db.js';
import { CONNECTOR_TYPES } from '../connectors/index.js';
import { decodeBody } from '../decoders/index.js';
import { findTrmeterLine, decodeTrmeterLine } from '../decoders/trmeter.js';
import { ingest } from './pipeline.js';
import { metricsCatalog } from './catalog.js';
import { computeDailyConsumption } from './jobs.js';

const parseJson = (v) => {
    if (!v) return {};
    if (typeof v === 'object') return v;
    try { return JSON.parse(v); } catch { return {}; }
};

/** Bağlayıcının gövde biçimi (yalnızca cihazın veri yolladığı türler; zamanlanmış okuma yeniden işlenmez) */
function formatOf(c) {
    const def = CONNECTOR_TYPES[c.type];
    if (!def || def.kind === 'pull') return null;
    if (c.type === 'mbus-http') return c.config?.wireless ? 'wmbus-hex' : 'mbus-hex';
    return def.format ?? c.config?.format ?? 'generic-json';
}

/** Arşivdeki payload → çözücüye verilecek gövde */
function bodyOf(payload) {
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        if (typeof payload.hex === 'string' && Object.keys(payload).length === 1) return Buffer.from(payload.hex, 'hex');
        if (typeof payload.text === 'string' && Object.keys(payload).length === 1) return payload.text;
    }
    return payload;
}

function decode(c, payload, catalog) {
    const line = findTrmeterLine(payload);
    if (line) return [decodeTrmeterLine(line)];
    const format = formatOf(c);
    if (!format) throw new Error('Bu entegrasyon türünün paketleri yeniden işlenemez');
    const cfg = c.config || {};
    return decodeBody(format, bodyOf(payload), {
        aliases: parseJson(cfg.aliases), scale: parseJson(cfg.scale), known: new Set(catalog.byCode.keys()),
        textFormat: cfg.text_format, columns: cfg.columns, delimiter: cfg.delimiter, mediumFilter: cfg.medium_filter,
    });
}

/**
 * @param {object} opts
 * @param {number} opts.orgId
 * @param {number[]} [opts.ids]          belirli ham mesajlar
 * @param {number} [opts.connectorId]    ya da bir entegrasyonun tüm hatalı/eşleşmeyen mesajları
 * @param {number} [opts.limit=5000]
 * @returns {Promise<{checked:number, processed:number, still_failed:number, measurements:number, first:string|null, last:string|null, errors:string[]}>}
 */
export async function reprocessRaw({ orgId, ids = null, connectorId = null, limit = 5000, sql = defaultSql }) {
    if (!ids?.length && !connectorId) throw new Error('ids ya da connectorId gerekli');
    const rows = await sql`
        SELECT r.id, r.received_at, r.payload, r.source, c.id AS cid, c.org_id, c.type, c.config, c.auto_register, c.default_device_type_id
        FROM raw_messages r JOIN connectors c ON c.id = r.connector_id
        WHERE r.org_id = ${orgId} AND r.status IN ('error', 'unmatched')
          ${ids?.length ? sql`AND r.id = ANY(${ids}::bigint[])` : sql``}
          ${connectorId ? sql`AND r.connector_id = ${connectorId}` : sql``}
        ORDER BY r.id
        LIMIT ${limit}`;

    const out = { checked: rows.length, processed: 0, still_failed: 0, measurements: 0, first: null, last: null, errors: [] };
    if (!rows.length) return out;
    const catalog = await metricsCatalog();
    let oldest = null;

    for (const r of rows) {
        const connector = { id: r.cid, org_id: r.org_id, type: r.type, config: r.config, auto_register: r.auto_register, default_device_type_id: r.default_device_type_id };
        let messages;
        try {
            messages = decode(connector, r.payload, catalog);
            if (!messages.length) throw new Error('Pakette mesaj bulunamadı');
        } catch (e) {
            await sql`UPDATE raw_messages SET error = ${String(e.message).slice(0, 500)} WHERE id = ${r.id}`;
            out.still_failed++;
            if (out.errors.length < 5) out.errors.push(`#${r.id}: ${e.message}`);
            continue;
        }
        for (const m of messages) if (!m.ts) m.ts = r.received_at;

        const s = await ingest({ sql, orgId, connector, messages, storeRaw: 'none', source: r.source, collect: true });
        out.measurements += s.measurements;
        const hit = s.items.find((i) => i.status === 'processed') ?? s.items[0];
        await sql`
            UPDATE raw_messages SET
                status = ${hit?.status ?? 'error'}, device_id = ${hit?.deviceId ?? null}, device_ref = ${hit?.deviceRef ?? null},
                error = ${hit?.error ?? null},
                payload = ${sql.json(hit?.payload ?? r.payload)}
            WHERE id = ${r.id}`;
        if (hit?.status === 'processed') {
            out.processed++;
            const at = new Date(r.received_at);
            if (!oldest || at < oldest) oldest = at;
            if (!out.first || at.toISOString() < out.first) out.first = at.toISOString();
            if (!out.last || at.toISOString() > out.last) out.last = at.toISOString();
        } else {
            out.still_failed++;
            if (out.errors.length < 5) out.errors.push(`#${r.id}: ${hit?.error ?? (hit?.status === 'unmatched' ? 'cihaz sistemde kayıtlı değil (' + (hit.deviceRef ?? '?') + ')' : 'işlenemedi')}`);
        }
    }

    // Geçmiş günlerin tüketimini yeniden hesapla (en fazla 90 gün geriye)
    if (oldest) {
        const days = Math.min(90, Math.ceil((Date.now() - oldest.getTime()) / 86400_000) + 1);
        await computeDailyConsumption(sql, { days });
    }
    return out;
}
