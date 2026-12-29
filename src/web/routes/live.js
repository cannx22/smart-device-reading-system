// ═══════════════════════════════════════════════════════════════════════
// CANLI VERİ — sisteme gelen her paketi (MQTT, UDP, TCP, HTTP, zamanlanmış okuma)
// kaynağına göre canlı izleme sayfası.
//
//   GET /live             sayfa
//   GET /live/feed.json   ?source=all|mqtt|udp|tcp|http|pull &connector= &status= &after=<son id>
//
// Kaynak: raw_messages (her paket ham haliyle burada; çözülemeyenler "error").
// Sayfa 2 sn'de bir son görülen id'den sonrakileri ister.
// ═══════════════════════════════════════════════════════════════════════
import { sql } from '../../db.js';
import { config } from '../../config.js';
import { requireRole } from '../auth.js';
import { CONNECTOR_TYPES } from '../../connectors/index.js';
import { reprocessRaw } from '../../core/reprocess.js';

/** Kaynak sekmeleri → bağlayıcı tipleri */
export const LIVE_SOURCES = {
    mqtt: { label: 'MQTT', icon: 'bi-hdd-network', types: ['mqtt'] },
    udp:  { label: 'UDP', icon: 'bi-reception-3', types: ['udp'] },
    tcp:  { label: 'TCP', icon: 'bi-plug', types: ['tcp'] },
    http: { label: 'HTTP', icon: 'bi-broadcast', types: Object.values(CONNECTOR_TYPES).filter((d) => d.kind === 'push').map((d) => d.type) },
    pull: { label: 'Zamanlanmış okuma', icon: 'bi-arrow-repeat', types: Object.values(CONNECTOR_TYPES).filter((d) => d.kind === 'pull').map((d) => d.type) },
};
const STATUSES = ['processed', 'unmatched', 'error', 'ignored'];
const PAYLOAD_MAX = 6000;

export function sourceOfType(type) {
    for (const [k, s] of Object.entries(LIVE_SOURCES)) if (s.types.includes(type)) return k;
    return 'other';
}

const fmtVal = (v) => (typeof v === 'number' ? String(Math.round(v * 1000) / 1000) : String(v));

/** Bir ham mesajın tek satırlık özeti (listede gösterilir). */
export function summarize(payload, error) {
    if (!payload || typeof payload !== 'object') return error || '';
    const p = payload;
    const vals = p.values && typeof p.values === 'object' ? p.values : p.data && typeof p.data === 'object' ? p.data : null;
    if (vals && Object.keys(vals).length) {
        return Object.entries(vals).slice(0, 8).map(([k, v]) => `${k}=${v !== null && typeof v === 'object' ? JSON.stringify(v) : fmtVal(v)}`).join('  ');
    }
    if (Array.isArray(p.series)) return `${p.series.length} örnek (series)`;
    if (typeof p.line === 'string') return p.line;
    if (typeof p.frame === 'string') return `çerçeve ${p.frame.slice(0, 60)}…`;
    if (typeof p.text === 'string') return p.text.slice(0, 160);
    if (typeof p.hex === 'string') return `HEX ${p.hex.slice(0, 80)}${p.hex.length > 80 ? '…' : ''}`;
    if (p.object && typeof p.object === 'object') return summarize({ values: p.object });
    const s = JSON.stringify(p);
    return s.length > 160 ? s.slice(0, 160) + '…' : s;
}

function payloadText(payload) {
    const s = JSON.stringify(payload, null, 2) ?? '';
    return s.length > PAYLOAD_MAX ? s.slice(0, PAYLOAD_MAX) + `\n… (${s.length - PAYLOAD_MAX} karakter daha)` : s;
}

export default async function liveRoutes(app) {
    app.get('/live', { preHandler: requireRole('operator') }, async (req, reply) => {
        const connectors = await sql`SELECT id, name, type, enabled FROM connectors WHERE org_id = ${req.org.id} ORDER BY name`;
        const list = connectors.map((c) => ({ ...c, source: sourceOfType(c.type) }));
        const pre = parseInt(req.query.connector, 10) || null;
        const preConn = pre ? list.find((c) => c.id === pre) : null;
        const source = preConn ? preConn.source : (LIVE_SOURCES[req.query.source] ? req.query.source : 'all');
        return reply.render('live', {
            title: 'Canlı veri', connectors: list, sources: LIVE_SOURCES, source,
            connectorId: preConn?.id ?? null, scripts: ['/public/live.js'], retentionDays: config.rawRetentionDays,
        });
    });

    // Tek bir hatalı / eşleşmeyen paketi yeniden işle (detay panelindeki düğme)
    app.post('/live/reprocess', { preHandler: requireRole('operator') }, async (req) => {
        const id = parseInt(req.body?.id, 10);
        if (!id) return { error: 'id gerekli' };
        const r = await reprocessRaw({ orgId: req.org.id, ids: [id] });
        const [row] = await sql`
            SELECT r.status, r.error, r.device_id, r.payload, d.serial_no, d.name AS device_name
            FROM raw_messages r LEFT JOIN devices d ON d.id = r.device_id WHERE r.id = ${id} AND r.org_id = ${req.org.id}`;
        return {
            ok: r.processed > 0, result: r,
            item: row ? {
                status: row.status, error: row.error, summary: summarize(row.payload, row.error), payload: payloadText(row.payload),
                device: row.device_id ? { id: row.device_id, label: row.serial_no || row.device_name || `#${row.device_id}` } : null,
            } : null,
        };
    });

    app.get('/live/feed.json', { preHandler: requireRole('operator') }, async (req) => {
        const q = req.query;
        const src = LIVE_SOURCES[q.source] ? q.source : 'all';
        const types = src === 'all' ? null : LIVE_SOURCES[src].types;
        const connectorId = parseInt(q.connector, 10) || null;
        const status = STATUSES.includes(q.status) ? q.status : null;
        const after = Math.max(0, parseInt(q.after, 10) || 0);
        const limit = after ? 300 : 100;

        const rows = await sql`
            SELECT r.id, r.received_at, r.status, r.error, r.device_id, r.device_ref, r.connector_id,
                   r.payload, r.source, c.name AS connector_name, c.type AS connector_type,
                   d.serial_no, d.name AS device_name
            FROM raw_messages r
            LEFT JOIN connectors c ON c.id = r.connector_id
            LEFT JOIN devices d ON d.id = r.device_id
            WHERE r.org_id = ${req.org.id} AND r.id > ${after}
              ${types ? sql`AND c.type = ANY(${types}::text[])` : sql``}
              ${connectorId ? sql`AND r.connector_id = ${connectorId}` : sql``}
              ${status ? sql`AND r.status = ${status}` : sql``}
            ORDER BY r.id DESC
            LIMIT ${limit}`;

        // Son 1 saatte kaynak başına paket sayısı (sekmelerdeki sayaçlar) — her 5. istekte yeterli
        let counts = null;
        if (q.counts === '1') {
            const cr = await sql`
                SELECT c.type, count(*)::int AS n, max(r.received_at) AS last_at
                FROM raw_messages r JOIN connectors c ON c.id = r.connector_id
                WHERE r.org_id = ${req.org.id} AND r.received_at > now() - interval '1 hour'
                GROUP BY c.type`;
            counts = { all: { n: 0, last_at: null } };
            for (const r of cr) {
                const k = sourceOfType(r.type);
                counts[k] ??= { n: 0, last_at: null };
                for (const key of [k, 'all']) {
                    counts[key].n += r.n;
                    if (!counts[key].last_at || r.last_at > counts[key].last_at) counts[key].last_at = r.last_at;
                }
            }
        }

        return {
            now: new Date().toISOString(),
            truncated: rows.length === limit && after > 0,
            counts,
            items: rows.map((r) => ({
                id: r.id,
                at: r.received_at,
                status: r.status,
                error: r.error,
                source: sourceOfType(r.connector_type),
                transport: r.source?.transport ?? null,
                from: r.source ? (r.source.topic ?? (r.source.ip ? `${r.source.ip}${r.source.port ? ':' + r.source.port : ''}` : null)) : null,
                bytes: r.source?.bytes ?? null,
                connector: r.connector_id ? { id: r.connector_id, name: r.connector_name, type: r.connector_type } : null,
                device: r.device_id ? { id: r.device_id, label: r.serial_no || r.device_name || `#${r.device_id}` } : null,
                ref: r.device_ref,
                summary: summarize(r.payload, r.error),
                payload: payloadText(r.payload),
                meta: r.source,
            })),
        };
    });
}
