// ═══════════════════════════════════════════════════════════════════════
// REST API v1 — dış sistemler (abone/fatura sistemi, SCADA, BI araçları) için.
//
// Kimlik:  Authorization: Bearer sdrs_xxx   (Yönetim → API anahtarları)
//          veya tarayıcı oturumu (çerez). Çerezle YAZMA yapılacaksa
//          X-CSRF-Token başlığı gerekir (window.SDRS.csrf).
// Kapsam:  read → okuma, write → cihaz/konum yazma, ingest → ölçüm gönderme
// Cihaza kısıtlı anahtar: yalnızca kendi cihazlarını görür (cihaz, ölçüm, tüketim, alarm);
//          konumlar kapalıdır. Kısıt req.apiKey.deviceIds'tedir.
// Hata:    { "error": "açıklama" }  · Sayfalama: ?limit=100&offset=0 (en fazla 1000)
// Belge:   GET /api/v1/openapi.json
// ═══════════════════════════════════════════════════════════════════════
import { sql } from '../../db.js';
import { config } from '../../config.js';
import { requireRole, requireScope, audit, hasRole } from '../auth.js';
import { normalizeIdentifier, IDENTIFIER_KINDS } from '../../lib/identifiers.js';
import { decodeGenericBody } from '../../decoders/generic-json.js';
import { ingest } from '../../core/pipeline.js';
import { metricsCatalog } from '../../core/catalog.js';

const read = { preHandler: [requireRole('viewer'), requireScope('read')] };
const write = { preHandler: [requireRole('operator'), requireScope('write')] };

class ApiError extends Error {
    constructor(statusCode, message) { super(message); this.statusCode = statusCode; }
}
const bad = (m) => new ApiError(400, m);
const notFound = (m = 'Bulunamadı') => new ApiError(404, m);

/** Cihaza kısıtlı anahtarın izinli cihazları (kısıt yoksa null) */
const allowedDevices = (req) => req.apiKey?.deviceIds ?? null;
function assertDeviceAllowed(req, id) {
    const ids = allowedDevices(req);
    if (ids && !ids.includes(id)) throw notFound('Cihaz bulunamadı');
}
function denyRestricted(req) {
    if (allowedDevices(req)) throw new ApiError(403, 'Bu anahtar yalnızca belirli cihazlara erişebilir');
}

function paging(q) {
    const limit = Math.min(1000, Math.max(1, parseInt(q.limit, 10) || 100));
    const offset = Math.max(0, parseInt(q.offset, 10) || 0);
    return { limit, offset };
}
const intOrNull = (v) => {
    if (v === undefined || v === null || v === '') return null;
    const n = parseInt(v, 10);
    if (!Number.isFinite(n)) throw bad(`Sayı bekleniyordu: ${v}`);
    return n;
};
function dateOrNull(v, name) {
    if (v === undefined || v === null || v === '') return null;
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw bad(`Geçersiz tarih (${name}): ${v}`);
    return d;
}

/** Cihaz listesine kimlikleri ve son değerleri ekler (tek sorguda) */
async function decorateDevices(rows) {
    if (!rows.length) return rows;
    const ids = rows.map((r) => r.id);
    const idents = await sql`SELECT device_id, kind, value FROM device_identifiers WHERE device_id = ANY(${ids}::int[])`;
    const latest = await sql`
        SELECT dl.device_id, m.code, m.unit, dl.value, dl.ts
        FROM device_latest dl JOIN metrics m ON m.id = dl.metric_id
        WHERE dl.device_id = ANY(${ids}::int[])`;
    const byId = new Map(rows.map((r) => [r.id, { ...r, identifiers: [], latest: {} }]));
    for (const i of idents) byId.get(i.device_id)?.identifiers.push({ kind: i.kind, value: i.value });
    for (const l of latest) {
        const d = byId.get(l.device_id);
        if (d) d.latest[l.code] = { value: l.value, unit: l.unit, ts: l.ts };
    }
    return [...byId.values()];
}

const DEVICE_COLUMNS = (s) => s`
    d.id, d.name, d.serial_no, d.status, d.comm_status, d.comm_message, d.first_seen_at, d.last_seen_at,
    d.installed_at, d.removed_at, d.location_id, d.zone_id, d.connector_id, d.flags, d.meta, d.notes,
    d.created_at, d.updated_at,
    dt.code AS device_type, dt.name AS device_type_name, dt.category, dt.protocol`;

async function getDevice(orgId, id) {
    const rows = await sql`
        SELECT ${DEVICE_COLUMNS(sql)}
        FROM devices d JOIN device_types dt ON dt.id = d.device_type_id
        WHERE d.org_id = ${orgId} AND d.id = ${id}`;
    if (!rows.length) throw notFound('Cihaz bulunamadı');
    return (await decorateDevices(rows))[0];
}

async function resolveType(orgId, code) {
    const [t] = await sql`
        SELECT id FROM device_types WHERE code = ${String(code)} AND (org_id IS NULL OR org_id = ${orgId})
        ORDER BY org_id NULLS LAST LIMIT 1`;
    if (!t) throw bad(`Bilinmeyen cihaz tipi: ${code}`);
    return t.id;
}
async function checkLocation(orgId, id) {
    if (id === null) return null;
    const [l] = await sql`SELECT id FROM locations WHERE id = ${id} AND org_id = ${orgId}`;
    if (!l) throw bad('Konum bulunamadı');
    return id;
}
function normalizeIdentifiers(list) {
    if (list === undefined) return undefined;
    if (!Array.isArray(list)) throw bad('identifiers bir dizi olmalı: [{kind, value}]');
    return list.map((i) => {
        if (!IDENTIFIER_KINDS[i?.kind]) throw bad(`Geçersiz kimlik türü: ${i?.kind}`);
        const v = normalizeIdentifier(i.kind, i.value);
        if (!v) throw bad(`Geçersiz ${i.kind} değeri: ${i.value}`);
        return { kind: i.kind, value: v };
    });
}

export default async function apiRoutes(app) {
    app.setErrorHandler((err, req, reply) => {
        if (err.code === '23505') return reply.code(409).send({ error: 'Bu kimlik başka bir cihazda kayıtlı (çakışma)' });
        if (err.validation) return reply.code(400).send({ error: err.message });
        const code = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
        if (code >= 500) req.log.error(err);
        return reply.code(code).send({ error: code < 500 ? err.message : 'Sunucu hatası' });
    });

    // ── Katalog ──────────────────────────────────────────────────
    app.get('/metrics', read, async () => ({ items: (await metricsCatalog()).list }));

    app.get('/device-types', read, async (req) => ({
        items: await sql`
            SELECT id, code, name, category, medium, manufacturer, model, protocol, decoder, metrics, settings, (org_id IS NULL) AS global
            FROM device_types WHERE org_id IS NULL OR org_id = ${req.org.id} ORDER BY category, name`,
    }));

    // ── Cihazlar ─────────────────────────────────────────────────
    app.get('/devices', read, async (req) => {
        const q = req.query;
        const { limit, offset } = paging(q);
        const location = intOrNull(q.location);
        const since = dateOrNull(q.updated_since, 'updated_since');
        const term = q.q ? `%${String(q.q).toLowerCase()}%` : null;
        const only = allowedDevices(req);
        const where = sql`
            d.org_id = ${req.org.id}
            ${only ? sql`AND d.id = ANY(${only}::int[])` : sql``}
            ${q.category ? sql`AND dt.category = ${q.category}` : sql``}
            ${q.type ? sql`AND dt.code = ${q.type}` : sql``}
            ${q.comm ? sql`AND d.comm_status = ${q.comm}` : sql``}
            ${q.status ? sql`AND d.status = ${q.status}` : sql``}
            ${since ? sql`AND d.updated_at >= ${since}` : sql``}
            ${location ? sql`AND d.location_id IN (
                SELECT c.id FROM locations c, locations p
                WHERE p.id = ${location} AND p.org_id = ${req.org.id} AND c.org_id = ${req.org.id} AND c.path LIKE p.path || '%')` : sql``}
            ${term ? sql`AND (lower(COALESCE(d.serial_no, '')) LIKE ${term} OR lower(COALESCE(d.name, '')) LIKE ${term}
                         OR EXISTS (SELECT 1 FROM device_identifiers i WHERE i.device_id = d.id AND i.value LIKE ${term}))` : sql``}`;
        const [{ total }] = await sql`SELECT count(*)::int AS total FROM devices d JOIN device_types dt ON dt.id = d.device_type_id WHERE ${where}`;
        const rows = await sql`
            SELECT ${DEVICE_COLUMNS(sql)}
            FROM devices d JOIN device_types dt ON dt.id = d.device_type_id
            WHERE ${where} ORDER BY d.id LIMIT ${limit} OFFSET ${offset}`;
        return { total, limit, offset, items: await decorateDevices(rows) };
    });

    app.get('/devices/:id', read, async (req) => {
        const id = intOrNull(req.params.id);
        assertDeviceAllowed(req, id);
        return getDevice(req.org.id, id);
    });

    app.post('/devices', write, async (req, reply) => {
        const b = req.body || {};
        if (!b.device_type) throw bad('device_type (cihaz tipi kodu) gerekli');
        const typeId = await resolveType(req.org.id, b.device_type);
        const locationId = await checkLocation(req.org.id, intOrNull(b.location_id));
        const identifiers = normalizeIdentifiers(b.identifiers ?? []);
        if (!identifiers.length && !b.serial_no) throw bad('En az bir kimlik (identifiers) veya serial_no gerekli');
        const status = b.status ?? (locationId ? 'installed' : 'in_stock');
        if (!['in_stock', 'installed', 'faulty', 'removed'].includes(status)) throw bad('Geçersiz status');
        const id = await sql.begin(async (t) => {
            const [d] = await t`
                INSERT INTO devices (org_id, device_type_id, location_id, connector_id, name, serial_no, status, installed_at, notes, meta, created_by)
                VALUES (${req.org.id}, ${typeId}, ${locationId}, ${intOrNull(b.connector_id)}, ${b.name ?? null}, ${b.serial_no ?? null},
                        ${status}, ${status === 'installed' ? new Date() : null}, ${b.notes ?? null}, ${t.json(b.meta ?? {})}, ${req.user?.id ?? null})
                RETURNING id`;
            if (identifiers.length) {
                await t`INSERT INTO device_identifiers ${t(identifiers.map((i) => ({ device_id: d.id, org_id: req.org.id, ...i })))}`;
            }
            await t`INSERT INTO device_events (org_id, device_id, event, location_id, user_id, details)
                    VALUES (${req.org.id}, ${d.id}, 'registered', ${locationId}, ${req.user?.id ?? null}, ${t.json({ via: 'api' })})`;
            return d.id;
        });
        await audit(req, 'device.create', 'device', id, { via: 'api' });
        return reply.code(201).send(await getDevice(req.org.id, id));
    });

    app.patch('/devices/:id', write, async (req) => {
        const id = intOrNull(req.params.id);
        const cur = await getDevice(req.org.id, id);
        const b = req.body || {};
        const typeId = b.device_type !== undefined ? await resolveType(req.org.id, b.device_type) : null;
        const locationId = b.location_id !== undefined ? await checkLocation(req.org.id, intOrNull(b.location_id)) : undefined;
        const identifiers = normalizeIdentifiers(b.identifiers);
        if (b.status !== undefined && !['in_stock', 'installed', 'faulty', 'removed'].includes(b.status)) throw bad('Geçersiz status');
        await sql.begin(async (t) => {
            await t`
                UPDATE devices SET
                    device_type_id = COALESCE(${typeId}, device_type_id),
                    location_id = ${locationId === undefined ? t`location_id` : locationId},
                    name = ${b.name === undefined ? t`name` : b.name},
                    serial_no = ${b.serial_no === undefined ? t`serial_no` : b.serial_no},
                    status = COALESCE(${b.status ?? null}, status),
                    notes = ${b.notes === undefined ? t`notes` : b.notes},
                    meta = CASE WHEN ${b.meta === undefined} THEN meta ELSE meta || ${t.json(b.meta ?? {})} END,
                    updated_at = now()
                WHERE id = ${id} AND org_id = ${req.org.id}`;
            if (identifiers) {
                await t`DELETE FROM device_identifiers WHERE device_id = ${id}`;
                if (identifiers.length) await t`INSERT INTO device_identifiers ${t(identifiers.map((i) => ({ device_id: id, org_id: req.org.id, ...i })))}`;
            }
            if (locationId !== undefined && locationId !== cur.location_id) {
                await t`INSERT INTO device_events (org_id, device_id, event, location_id, user_id, details)
                        VALUES (${req.org.id}, ${id}, 'moved', ${locationId}, ${req.user?.id ?? null}, ${t.json({ from: cur.location_id, via: 'api' })})`;
            }
        });
        await audit(req, 'device.update', 'device', id, { via: 'api', fields: Object.keys(b) });
        return getDevice(req.org.id, id);
    });

    app.get('/devices/:id/measurements', read, async (req) => {
        const id = intOrNull(req.params.id);
        assertDeviceAllowed(req, id);
        await getDevice(req.org.id, id);
        const catalog = await metricsCatalog();
        const metric = catalog.byCode.get(String(req.query.metric || 'volume'));
        if (!metric) throw bad(`Bilinmeyen ölçüm: ${req.query.metric}`);
        const to = dateOrNull(req.query.to, 'to') ?? new Date();
        const from = dateOrNull(req.query.from, 'from') ?? new Date(to.getTime() - 7 * 86400_000);
        const interval = String(req.query.interval || 'raw');
        let items;
        if (interval === 'raw') {
            items = await sql`
                SELECT ts, value FROM measurements
                WHERE device_id = ${id} AND metric_id = ${metric.id} AND ts BETWEEN ${from} AND ${to}
                ORDER BY ts LIMIT 20000`;
        } else if (interval === 'hour' || interval === 'day') {
            items = await sql`
                SELECT date_trunc(${interval}, ts AT TIME ZONE 'Europe/Istanbul') AT TIME ZONE 'Europe/Istanbul' AS ts,
                       round(avg(value)::numeric, 6)::float8 AS avg, min(value) AS min, max(value) AS max,
                       (array_agg(value ORDER BY ts DESC))[1] AS last, count(*)::int AS samples
                FROM measurements
                WHERE device_id = ${id} AND metric_id = ${metric.id} AND ts BETWEEN ${from} AND ${to}
                GROUP BY 1 ORDER BY 1`;
        } else {
            throw bad('interval: raw | hour | day');
        }
        return { device_id: id, metric: metric.code, unit: metric.unit, interval, from, to, items };
    });

    app.get('/devices/:id/consumption', read, async (req) => {
        const id = intOrNull(req.params.id);
        assertDeviceAllowed(req, id);
        await getDevice(req.org.id, id);
        const to = req.query.to || new Date().toISOString().slice(0, 10);
        const from = req.query.from || new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) throw bad('from/to biçimi YYYY-MM-DD olmalı');
        // Kayan nokta artığı (0.0059999999999999915) dış sistemlere gitmesin: 6 ondalık
        const items = await sql`
            SELECT dc.day::text AS day, m.code AS metric, m.unit,
                   round(dc.start_value::numeric, 6)::float8 AS start_value, round(dc.end_value::numeric, 6)::float8 AS end_value,
                   round(dc.consumption::numeric, 6)::float8 AS consumption, dc.samples, dc.anomaly
            FROM daily_consumption dc JOIN metrics m ON m.id = dc.metric_id
            WHERE dc.device_id = ${id} AND dc.day BETWEEN ${from}::date AND ${to}::date
            ORDER BY dc.day, m.code`;
        return { device_id: id, from, to, items };
    });

    // ── Konumlar ─────────────────────────────────────────────────
    app.get('/locations', read, async (req) => {
        denyRestricted(req);
        const q = req.query;
        const { limit, offset } = paging(q);
        const parent = q.parent_id === 'root' ? 'root' : intOrNull(q.parent_id);
        const term = q.q ? `%${String(q.q).toLowerCase()}%` : null;
        const where = sql`
            org_id = ${req.org.id}
            ${parent === 'root' ? sql`AND parent_id IS NULL` : parent ? sql`AND parent_id = ${parent}` : sql``}
            ${q.kind ? sql`AND kind = ${q.kind}` : sql``}
            ${term ? sql`AND (lower(name) LIKE ${term} OR lower(COALESCE(code, '')) LIKE ${term})` : sql``}`;
        const [{ total }] = await sql`SELECT count(*)::int AS total FROM locations WHERE ${where}`;
        const items = await sql`
            SELECT id, parent_id, kind, name, code, address, floor, latitude, longitude, status, path, meta, created_at
            FROM locations WHERE ${where} ORDER BY sort_order, name LIMIT ${limit} OFFSET ${offset}`;
        return { total, limit, offset, items };
    });

    app.get('/locations/:id', read, async (req) => {
        denyRestricted(req);
        const id = intOrNull(req.params.id);
        const [loc] = await sql`
            SELECT id, parent_id, kind, name, code, address, floor, latitude, longitude, geometry, status, status_at, path, meta, created_at
            FROM locations WHERE id = ${id} AND org_id = ${req.org.id}`;
        if (!loc) throw notFound('Konum bulunamadı');
        const children = await sql`
            SELECT kind, count(*)::int AS count FROM locations WHERE parent_id = ${id} AND org_id = ${req.org.id} GROUP BY kind`;
        const [devices] = await sql`
            SELECT count(*)::int AS total, count(*) FILTER (WHERE d.comm_status = 'ok')::int AS ok
            FROM devices d JOIN locations l ON l.id = d.location_id
            WHERE d.org_id = ${req.org.id} AND d.status = 'installed' AND l.path LIKE ${loc.path} || '%'`;
        return { ...loc, children, devices };
    });

    app.post('/locations', write, async (req, reply) => {
        const b = req.body || {};
        const KINDS = ['region', 'district', 'neighborhood', 'street', 'building', 'unit', 'pump_station', 'reservoir', 'well',
            'treatment_plant', 'valve_chamber', 'facility', 'point'];
        if (!b.name || !KINDS.includes(b.kind)) throw bad(`name ve kind gerekli (kind: ${KINDS.join(', ')})`);
        const parentId = intOrNull(b.parent_id);
        let parentPath = '/';
        if (parentId) {
            const [p] = await sql`SELECT path FROM locations WHERE id = ${parentId} AND org_id = ${req.org.id}`;
            if (!p) throw bad('Üst konum bulunamadı');
            parentPath = p.path;
        }
        const lat = b.latitude === undefined || b.latitude === null ? null : Number(b.latitude);
        const lng = b.longitude === undefined || b.longitude === null ? null : Number(b.longitude);
        if ((lat !== null && (!Number.isFinite(lat) || Math.abs(lat) > 90)) || (lng !== null && (!Number.isFinite(lng) || Math.abs(lng) > 180))) {
            throw bad('Geçersiz koordinat');
        }
        const loc = await sql.begin(async (t) => {
            const [l] = await t`
                INSERT INTO locations (org_id, parent_id, kind, name, code, address, floor, latitude, longitude, geometry, meta)
                VALUES (${req.org.id}, ${parentId}, ${b.kind}, ${String(b.name)}, ${b.code ?? null}, ${b.address ?? null},
                        ${intOrNull(b.floor)}, ${lat}, ${lng}, ${b.geometry ? t.json(b.geometry) : null}, ${t.json(b.meta ?? {})})
                RETURNING id`;
            const [r] = await t`UPDATE locations SET path = ${(parentPath.endsWith('/') ? parentPath : parentPath + '/') + l.id + '/'}
                                WHERE id = ${l.id} RETURNING *`;
            return r;
        });
        await audit(req, 'location.create', 'location', loc.id, { via: 'api' });
        return reply.code(201).send(loc);
    });

    // ── Alarmlar ─────────────────────────────────────────────────
    app.get('/alarms', read, async (req) => {
        const q = req.query;
        const { limit, offset } = paging(q);
        const status = q.status ?? 'active';
        const only = allowedDevices(req);
        const where = sql`
            a.org_id = ${req.org.id}
            ${only ? sql`AND a.device_id = ANY(${only}::int[])` : sql``}
            ${status === 'active' ? sql`AND a.status <> 'closed'` : status === 'all' ? sql`` : sql`AND a.status = ${status}`}
            ${q.severity ? sql`AND a.severity = ${q.severity}` : sql``}
            ${q.device_id ? sql`AND a.device_id = ${intOrNull(q.device_id)}` : sql``}`;
        const [{ total }] = await sql`SELECT count(*)::int AS total FROM alarms a WHERE ${where}`;
        const items = await sql`
            SELECT a.id, a.device_id, a.rule_id, a.code, a.severity, a.message, a.status, a.last_value, a.occurrences,
                   a.opened_at, a.last_seen_at, a.ack_at, a.closed_at, d.serial_no, d.location_id
            FROM alarms a LEFT JOIN devices d ON d.id = a.device_id
            WHERE ${where} ORDER BY a.opened_at DESC LIMIT ${limit} OFFSET ${offset}`;
        return { total, limit, offset, items };
    });

    app.post('/alarms/:id/ack', write, async (req) => {
        const id = intOrNull(req.params.id);
        const [a] = await sql`
            UPDATE alarms SET status = 'ack', ack_at = now(), ack_by = ${req.user?.id ?? null}
            WHERE id = ${id} AND org_id = ${req.org.id} AND status = 'open' RETURNING id, status, ack_at`;
        if (!a) {
            const [x] = await sql`SELECT id, status FROM alarms WHERE id = ${id} AND org_id = ${req.org.id}`;
            if (!x) throw notFound('Alarm bulunamadı');
            return x;
        }
        await audit(req, 'alarm.ack', 'alarm', id, { via: 'api' });
        return a;
    });

    // ── Ölçüm gönderme ───────────────────────────────────────────
    app.post('/measurements', { preHandler: [requireRole('viewer')] }, async (req, reply) => {
        const allowed = req.apiKey
            ? req.apiKey.scopes.includes('ingest') || req.apiKey.scopes.includes('write')
            : hasRole(req, 'operator');
        if (!allowed) return reply.code(403).send({ error: 'Ölçüm göndermek için "ingest"/"write" yetkisi (veya operatör rolü) gerekli' });
        if (!req.body || typeof req.body !== 'object') throw bad('Gövde JSON olmalı (genel biçim)');
        const catalog = await metricsCatalog();
        let messages;
        try {
            messages = decodeGenericBody(req.body, { known: new Set(catalog.byCode.keys()) });
        } catch (e) {
            throw bad(e.message);
        }
        const s = await ingest({ orgId: req.org.id, connector: null, messages });
        return { ok: true, ...s };
    });

    // ── OpenAPI ──────────────────────────────────────────────────
    app.get('/openapi.json', async () => openapi());
}

function openapi() {
    const ref = (n) => ({ $ref: `#/components/schemas/${n}` });
    const p = (name, where, desc, schema = { type: 'string' }, required = false) => ({ name, in: where, description: desc, required, schema });
    const paging = [p('limit', 'query', 'Sayfa boyutu (en fazla 1000)', { type: 'integer', default: 100 }), p('offset', 'query', 'Atlanacak kayıt', { type: 'integer', default: 0 })];
    const idParam = p('id', 'path', 'Kimlik', { type: 'integer' }, true);
    const ok = (schema, d = 'Başarılı') => ({ 200: { description: d, content: { 'application/json': { schema } } }, ...errors });
    const errors = {
        400: { description: 'Geçersiz istek', content: { 'application/json': { schema: ref('Error') } } },
        401: { description: 'Kimlik doğrulama gerekli', content: { 'application/json': { schema: ref('Error') } } },
        403: { description: 'Yetki yok', content: { 'application/json': { schema: ref('Error') } } },
        404: { description: 'Bulunamadı', content: { 'application/json': { schema: ref('Error') } } },
    };
    const list = (item) => ({ type: 'object', properties: { total: { type: 'integer' }, limit: { type: 'integer' }, offset: { type: 'integer' }, items: { type: 'array', items: item } } });
    const body = (schema) => ({ required: true, content: { 'application/json': { schema } } });
    return {
        openapi: '3.0.3',
        info: {
            title: 'SDRS — Akıllı Cihaz Okuma Sistemi API',
            version: '1.0.0',
            description: 'Kimlik: "Authorization: Bearer sdrs_..." (Yönetim → API anahtarları) veya tarayıcı oturumu. '
                + 'Çerezle yazma yapılırken X-CSRF-Token başlığı gerekir. Tüm veriler anahtarın ait olduğu kuruma göre süzülür. '
                + 'Hatalar {"error": "..."} biçimindedir.',
        },
        servers: [{ url: `${config.publicUrl}/api/v1` }],
        security: [{ bearer: [] }],
        components: {
            securitySchemes: { bearer: { type: 'http', scheme: 'bearer', description: 'API anahtarı (sdrs_...)' } },
            schemas: {
                Error: { type: 'object', properties: { error: { type: 'string' } } },
                Identifier: { type: 'object', required: ['kind', 'value'], properties: { kind: { type: 'string', enum: Object.keys(IDENTIFIER_KINDS) }, value: { type: 'string' } } },
                Device: {
                    type: 'object', properties: {
                        id: { type: 'integer' }, name: { type: 'string', nullable: true }, serial_no: { type: 'string', nullable: true },
                        device_type: { type: 'string' }, category: { type: 'string' }, protocol: { type: 'string' },
                        status: { type: 'string', enum: ['in_stock', 'installed', 'faulty', 'removed'] },
                        comm_status: { type: 'string', enum: ['ok', 'stale', 'never', 'error'] }, comm_message: { type: 'string', nullable: true },
                        first_seen_at: { type: 'string', format: 'date-time', nullable: true }, last_seen_at: { type: 'string', format: 'date-time', nullable: true },
                        location_id: { type: 'integer', nullable: true }, zone_id: { type: 'integer', nullable: true },
                        identifiers: { type: 'array', items: ref('Identifier') },
                        latest: { type: 'object', additionalProperties: { type: 'object', properties: { value: { type: 'number' }, unit: { type: 'string' }, ts: { type: 'string', format: 'date-time' } } } },
                    },
                },
                DeviceInput: {
                    type: 'object', properties: {
                        device_type: { type: 'string', description: 'Cihaz tipi kodu (GET /device-types)' }, serial_no: { type: 'string' }, name: { type: 'string' },
                        location_id: { type: 'integer' }, connector_id: { type: 'integer' }, status: { type: 'string' }, notes: { type: 'string' },
                        identifiers: { type: 'array', items: ref('Identifier') }, meta: { type: 'object' },
                    },
                },
                Location: {
                    type: 'object', properties: {
                        id: { type: 'integer' }, parent_id: { type: 'integer', nullable: true }, kind: { type: 'string' }, name: { type: 'string' },
                        code: { type: 'string', nullable: true }, latitude: { type: 'number', nullable: true }, longitude: { type: 'number', nullable: true },
                        status: { type: 'string' }, path: { type: 'string' },
                    },
                },
                Alarm: {
                    type: 'object', properties: {
                        id: { type: 'integer' }, device_id: { type: 'integer' }, code: { type: 'string' }, severity: { type: 'string', enum: ['info', 'warning', 'critical'] },
                        message: { type: 'string' }, status: { type: 'string', enum: ['open', 'ack', 'closed'] }, opened_at: { type: 'string', format: 'date-time' },
                    },
                },
                GenericMessage: {
                    type: 'object',
                    description: 'Genel ölçüm mesajı. device: {"imei": "..."} | "dev_eui:..." ; values: ölçüm kodu → sayı. Toplu gönderim için {"messages": [...]} veya dizi.',
                    properties: {
                        device: { oneOf: [{ type: 'string' }, { type: 'object' }] }, ts: { type: 'string', format: 'date-time' },
                        values: { type: 'object', additionalProperties: { type: 'number' } },
                        series: { type: 'array', items: { type: 'object', properties: { ts: { type: 'string' }, values: { type: 'object' } } } },
                    },
                    example: { device: { imei: '861234567890123' }, ts: '2026-11-30T10:00:00+03:00', values: { volume: 123.456, battery_pct: 87 } },
                },
                IngestResult: { type: 'object', properties: { ok: { type: 'boolean' }, received: { type: 'integer' }, matched: { type: 'integer' }, unmatched: { type: 'integer' }, registered: { type: 'integer' }, measurements: { type: 'integer' } } },
            },
        },
        paths: {
            '/metrics': { get: { summary: 'Ölçüm türleri kataloğu', tags: ['Katalog'], responses: ok({ type: 'object' }) } },
            '/device-types': { get: { summary: 'Cihaz tipleri', tags: ['Katalog'], responses: ok({ type: 'object' }) } },
            '/devices': {
                get: {
                    summary: 'Cihaz listesi (kimlikler ve son değerlerle)', tags: ['Cihazlar'],
                    parameters: [p('category', 'query', 'water_meter, bulk_meter, pressure, ...'), p('type', 'query', 'Cihaz tipi kodu'),
                        p('comm', 'query', 'ok | stale | never | error'), p('status', 'query', 'in_stock | installed | faulty | removed'),
                        p('location', 'query', 'Konum kimliği (alt ağaç dahil)', { type: 'integer' }), p('q', 'query', 'Seri no / ad / kimlik arama'),
                        p('updated_since', 'query', 'Bu tarihten sonra değişenler', { type: 'string', format: 'date-time' }), ...paging],
                    responses: ok(list(ref('Device'))),
                },
                post: { summary: 'Cihaz oluştur (write)', tags: ['Cihazlar'], requestBody: body(ref('DeviceInput')), responses: { 201: { description: 'Oluşturuldu', content: { 'application/json': { schema: ref('Device') } } }, 409: { description: 'Kimlik çakışması' }, ...errors } },
            },
            '/devices/{id}': {
                get: { summary: 'Cihaz ayrıntısı', tags: ['Cihazlar'], parameters: [idParam], responses: ok(ref('Device')) },
                patch: { summary: 'Cihaz güncelle (write). identifiers verilirse tamamı değiştirilir.', tags: ['Cihazlar'], parameters: [idParam], requestBody: body(ref('DeviceInput')), responses: ok(ref('Device')) },
            },
            '/devices/{id}/measurements': {
                get: {
                    summary: 'Ölçüm zaman serisi', tags: ['Cihazlar'],
                    parameters: [idParam, p('metric', 'query', 'Ölçüm kodu (varsayılan volume)'), p('from', 'query', 'Başlangıç', { type: 'string', format: 'date-time' }),
                        p('to', 'query', 'Bitiş', { type: 'string', format: 'date-time' }), p('interval', 'query', 'raw | hour | day', { type: 'string', enum: ['raw', 'hour', 'day'] })],
                    responses: ok({ type: 'object' }),
                },
            },
            '/devices/{id}/consumption': {
                get: { summary: 'Günlük tüketim', tags: ['Cihazlar'], parameters: [idParam, p('from', 'query', 'YYYY-MM-DD'), p('to', 'query', 'YYYY-MM-DD')], responses: ok({ type: 'object' }) },
            },
            '/locations': {
                get: { summary: 'Konum listesi', tags: ['Konumlar'], parameters: [p('parent_id', 'query', 'Üst konum kimliği veya "root"'), p('kind', 'query', 'region, building, unit, pump_station, ...'), p('q', 'query', 'Ad / kod arama'), ...paging], responses: ok(list(ref('Location'))) },
                post: { summary: 'Konum oluştur (write)', tags: ['Konumlar'], requestBody: body({ type: 'object', required: ['name', 'kind'], properties: { name: { type: 'string' }, kind: { type: 'string' }, parent_id: { type: 'integer' }, code: { type: 'string' }, latitude: { type: 'number' }, longitude: { type: 'number' }, floor: { type: 'integer' } } }), responses: { 201: { description: 'Oluşturuldu' }, ...errors } },
            },
            '/locations/{id}': { get: { summary: 'Konum ayrıntısı (alt sayılar ve cihaz özeti)', tags: ['Konumlar'], parameters: [idParam], responses: ok(ref('Location')) } },
            '/alarms': { get: { summary: 'Alarmlar', tags: ['Alarmlar'], parameters: [p('status', 'query', 'active (varsayılan) | open | ack | closed | all'), p('severity', 'query', 'info | warning | critical'), p('device_id', 'query', 'Cihaz', { type: 'integer' }), ...paging], responses: ok(list(ref('Alarm'))) } },
            '/alarms/{id}/ack': { post: { summary: 'Alarmı görüldü işaretle (write)', tags: ['Alarmlar'], parameters: [idParam], responses: ok({ type: 'object' }) } },
            '/measurements': { post: { summary: 'Ölçüm gönder (ingest veya write yetkisi)', tags: ['Veri gönderme'], requestBody: body(ref('GenericMessage')), responses: ok(ref('IngestResult')) } },
        },
    };
}
