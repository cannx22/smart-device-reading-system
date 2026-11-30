// ═══════════════════════════════════════════════════════════════════════
// CİHAZLAR — liste/filtre, CSV dışa/içe aktarma, cihaz detayı, grafikler,
// montaj/sökme/değiştirme, kimlikler, bayraklar, elle okuma, canlı sorgu.
// ═══════════════════════════════════════════════════════════════════════
import { sql } from '../../db.js';
import { requireRole, audit, hasRole } from '../auth.js';
import { metricsCatalog, CATEGORY_LABELS, COMM_LABELS } from '../../core/catalog.js';
import { IDENTIFIER_KINDS } from '../../lib/identifiers.js';
import { decryptJson } from '../../lib/crypto.js';
import { ingest } from '../../core/pipeline.js';
import { fromLastPacket } from '../../decoders/polymeter.js';
import { makeClient } from '../../connectors/bvt-polymeter.js';
import {
    DeviceError, getDevice, removeDevice, deleteDevice, replaceDevice, moveDevice, changeMeterNumber,
    addIdentifier, removeIdentifier, setFlag, setNotes, manualReading, toCsv, importDevicesCsv,
} from '../../core/devices.js';

// Kategoriye göre listede gösterilecek ana ölçüm(ler)
export const PRIMARY_METRICS = {
    water_meter: ['volume'],
    bulk_meter: ['volume', 'flow'],
    pressure: ['pressure'],
    level: ['level', 'level_pct'],
    quality: ['chlorine', 'turbidity', 'ph'],
    pump: ['pump_running', 'power'],
    energy: ['energy', 'power'],
    valve: ['valve_open'],
    weather: ['rain'],
    gateway: [],
    other: ['volume', 'pressure', 'level', 'flow'],
};

const DEVICE_STATUSES = ['in_stock', 'installed', 'faulty', 'removed'];
const RANGES = {
    '24h': { interval: '24 hours', bucket: null },
    '7d': { interval: '7 days', bucket: 'hour' },
    '30d': { interval: '30 days', bucket: 'hour' },
    '1y': { interval: '365 days', bucket: 'day' },
};

const wantsJson = (req) => String(req.headers.accept || '').includes('application/json')
    || String(req.headers['content-type'] || '').includes('application/json');

async function act(req, reply, fn, { ok, back }) {
    try {
        const r = (await fn()) || {};
        if (wantsJson(req)) return reply.send({ ok: true, ...r });
        return reply.flash('success', typeof ok === 'function' ? ok(r) : ok).redirect(r.redirect || back);
    } catch (e) {
        if (!(e instanceof DeviceError) && !(e.statusCode && e.statusCode < 500)) throw e;
        if (wantsJson(req)) return reply.code(e.statusCode || 400).send({ error: e.message });
        return reply.flash('error', e.message).redirect(back);
    }
}
const b = (req) => req.body || {};
const idParam = (req) => parseInt(req.params.id, 10) || 0;

/** Liste filtreleri → SQL koşul parçası */
async function buildFilter(req) {
    const org = req.org.id;
    const f = {
        q: String(req.query.q || '').trim(),
        category: String(req.query.category || ''),
        type: parseInt(req.query.type, 10) || null,
        comm: String(req.query.comm || ''),
        status: String(req.query.status || ''),
        location: parseInt(req.query.location, 10) || null,
    };
    let locPath = null, locName = null;
    if (f.location) {
        const [l] = await sql`SELECT path, name FROM locations WHERE id = ${f.location} AND org_id = ${org}`;
        if (l) { locPath = l.path; locName = l.name; }
    }
    const like = f.q ? `%${f.q.toLowerCase()}%` : null;
    const where = sql`
        d.org_id = ${org}
        ${f.category ? sql`AND dt.category = ${f.category}` : sql``}
        ${f.type ? sql`AND d.device_type_id = ${f.type}` : sql``}
        ${COMM_LABELS[f.comm] ? sql`AND d.comm_status = ${f.comm}` : sql``}
        ${DEVICE_STATUSES.includes(f.status) ? sql`AND d.status = ${f.status}` : sql`AND d.status <> 'removed'`}
        ${locPath ? sql`AND l.path LIKE ${locPath + '%'}` : sql``}
        ${like ? sql`AND (lower(d.serial_no) LIKE ${like} OR lower(COALESCE(d.name, '')) LIKE ${like} OR lower(COALESCE(l.name, '')) LIKE ${like}
                         OR EXISTS (SELECT 1 FROM device_identifiers i WHERE i.device_id = d.id AND i.value LIKE ${like}))` : sql``}`;
    return { f, where, locName };
}

/** Konum yolu (Bölge › Bina › Daire) — sayfadaki satırlar için tek sorgu */
async function attachTrails(orgId, rows) {
    const ids = new Set();
    for (const r of rows) for (const x of String(r.path || '').split('/').filter(Boolean)) ids.add(Number(x));
    if (!ids.size) return;
    const locs = await sql`SELECT id, name FROM locations WHERE org_id = ${orgId} AND id = ANY(${[...ids]}::int[])`;
    const by = new Map(locs.map((l) => [l.id, l.name]));
    for (const r of rows) {
        r.trail = String(r.path || '').split('/').filter(Boolean).map((x) => by.get(Number(x))).filter(Boolean);
    }
}

/** Satırlara ana ölçüm değerini ekler */
async function attachPrimary(rows) {
    if (!rows.length) return;
    const catalog = await metricsCatalog();
    const latest = await sql`
        SELECT dl.device_id, dl.metric_id, dl.value, dl.ts FROM device_latest dl
        WHERE dl.device_id = ANY(${rows.map((r) => r.id)}::int[])`;
    const by = new Map();
    for (const l of latest) {
        const code = catalog.byId.get(l.metric_id)?.code;
        if (!by.has(l.device_id)) by.set(l.device_id, {});
        by.get(l.device_id)[code] = l.value;
    }
    for (const r of rows) {
        const vals = by.get(r.id) || {};
        r.primary = (PRIMARY_METRICS[r.category] || []).filter((c) => vals[c] !== undefined)
            .map((c) => ({ metric: catalog.byCode.get(c), value: vals[c] }));
    }
}

export default async function deviceRoutes(app) {
    // ── Liste ─────────────────────────────────────────────────────────
    app.get('/devices', { preHandler: requireRole('viewer') }, async (req, reply) => {
        const { f, where, locName } = await buildFilter(req);
        const [{ total }] = await sql`
            SELECT count(*)::int AS total FROM devices d
            JOIN device_types dt ON dt.id = d.device_type_id
            LEFT JOIN locations l ON l.id = d.location_id
            WHERE ${where}`;
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const perPage = 50;
        const pages = Math.max(1, Math.ceil(total / perPage));
        const rows = await sql`
            SELECT d.id, d.name, d.serial_no, d.status, d.comm_status, d.comm_message, d.last_seen_at, d.flags,
                   dt.name AS type_name, dt.category, l.id AS location_id, l.name AS location_name, l.path
            FROM devices d
            JOIN device_types dt ON dt.id = d.device_type_id
            LEFT JOIN locations l ON l.id = d.location_id
            WHERE ${where}
            ORDER BY d.last_seen_at DESC NULLS LAST, d.id DESC
            LIMIT ${perPage} OFFSET ${(page - 1) * perPage}`;
        await attachTrails(req.org.id, rows);
        await attachPrimary(rows);
        const types = await sql`SELECT id, name, category FROM device_types WHERE org_id IS NULL OR org_id = ${req.org.id} ORDER BY category, name`;
        return reply.render('devices', {
            title: 'Cihazlar', rows, f, total, page, pages, types, locName,
            categories: CATEGORY_LABELS, commLabels: COMM_LABELS,
        });
    });

    // ── CSV dışa aktarma ─────────────────────────────────────────────
    app.get('/devices/export.csv', { preHandler: requireRole('viewer') }, async (req, reply) => {
        const { where } = await buildFilter(req);
        const rows = await sql`
            SELECT d.id, d.name, d.serial_no, d.status, d.comm_status, d.comm_message, d.last_seen_at, d.first_seen_at,
                   d.installed_at, d.flags, d.notes, dt.code AS type_code, dt.name AS type_name, dt.category,
                   l.id AS location_id, l.name AS location_name, l.code AS location_code, l.path,
                   (SELECT string_agg(i.kind || ':' || i.value, ' ') FROM device_identifiers i WHERE i.device_id = d.id) AS identifiers
            FROM devices d
            JOIN device_types dt ON dt.id = d.device_type_id
            LEFT JOIN locations l ON l.id = d.location_id
            WHERE ${where}
            ORDER BY d.id
            LIMIT 200000`;
        await attachTrails(req.org.id, rows);
        await attachPrimary(rows);
        const fmt = (d) => (d ? new Date(d).toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul' }) : '');
        const csv = toCsv([
            { label: 'id', key: 'id' },
            { label: 'seri_no', key: 'serial_no' },
            { label: 'ad', key: 'name' },
            { label: 'tip_kodu', key: 'type_code' },
            { label: 'tip', key: 'type_name' },
            { label: 'kategori', value: (r) => CATEGORY_LABELS[r.category] ?? r.category },
            { label: 'konum_id', key: 'location_id' },
            { label: 'konum_kodu', key: 'location_code' },
            { label: 'konum', value: (r) => (r.trail || []).join(' > ') },
            { label: 'durum', key: 'status' },
            { label: 'haberleşme', value: (r) => COMM_LABELS[r.comm_status] ?? r.comm_status },
            { label: 'mesaj', key: 'comm_message' },
            { label: 'son_veri', value: (r) => fmt(r.last_seen_at) },
            { label: 'ilk_veri', value: (r) => fmt(r.first_seen_at) },
            { label: 'montaj', value: (r) => fmt(r.installed_at) },
            { label: 'ana_değer', value: (r) => (r.primary || []).map((p) => `${p.metric.name}=${String(Math.round(p.value * 1000) / 1000).replace('.', ',')}${p.metric.unit ? ' ' + p.metric.unit : ''}`).join(' | ') },
            { label: 'su_almış', value: (r) => (r.flags?.water_taken ? 'evet' : '') },
            { label: 'kimlikler', key: 'identifiers' },
            { label: 'not', key: 'notes' },
        ], rows);
        const stamp = new Date().toISOString().slice(0, 10);
        return reply.header('Content-Type', 'text/csv; charset=utf-8')
            .header('Content-Disposition', `attachment; filename="cihazlar-${stamp}.csv"`).send(csv);
    });

    // ── CSV içe aktarma ──────────────────────────────────────────────
    app.get('/devices/import', { preHandler: requireRole('operator') }, async (req, reply) => {
        const types = await sql`SELECT id, code, name, category FROM device_types WHERE org_id IS NULL OR org_id = ${req.org.id} ORDER BY category, name`;
        return reply.render('devices-import', { title: 'Cihaz içe aktar', types, report: null, kinds: IDENTIFIER_KINDS });
    });

    app.post('/devices/import', { preHandler: requireRole('operator') }, async (req, reply) => {
        const types = await sql`SELECT id, code, name, category FROM device_types WHERE org_id IS NULL OR org_id = ${req.org.id} ORDER BY category, name`;
        let report;
        try {
            report = await importDevicesCsv(sql, {
                orgId: req.org.id, userId: req.user?.id ?? null, text: String(b(req).csv || ''),
                defaultTypeId: parseInt(b(req).default_type_id, 10) || null,
            });
            await audit(req, 'device.import', 'device', null, { created: report.created, reused: report.reused, errors: report.errors.length });
        } catch (e) {
            if (!(e instanceof DeviceError)) throw e;
            report = { created: 0, reused: 0, errors: [{ line: 0, message: e.message }] };
        }
        return reply.render('devices-import', { title: 'Cihaz içe aktar', types, report, kinds: IDENTIFIER_KINDS });
    });

    // ── Cihaz detayı ─────────────────────────────────────────────────
    app.get('/devices/:id', { preHandler: requireRole('viewer') }, async (req, reply) => {
        const org = req.org.id;
        const id = idParam(req);
        const [d] = await sql`
            SELECT d.*, dt.code AS type_code, dt.name AS type_name, dt.category, dt.manufacturer, dt.model, dt.protocol,
                   dt.decoder, dt.metrics AS type_metrics, dt.settings AS type_settings,
                   c.name AS connector_name, c.type AS connector_type,
                   l.name AS location_name, l.path AS location_path, l.kind AS location_kind,
                   u.full_name AS created_by_name
            FROM devices d
            JOIN device_types dt ON dt.id = d.device_type_id
            LEFT JOIN connectors c ON c.id = d.connector_id
            LEFT JOIN locations l ON l.id = d.location_id
            LEFT JOIN users u ON u.id = d.created_by
            WHERE d.id = ${id} AND d.org_id = ${org}`;
        if (!d) return reply.code(404).render('error', { title: 'Bulunamadı', message: 'Cihaz bulunamadı.' });

        const [identifiers, latest, links, alarms, events, raws, types, connectors] = await Promise.all([
            sql`SELECT kind, value FROM device_identifiers WHERE device_id = ${id} ORDER BY kind, value`,
            sql`SELECT m.id AS metric_id, m.code, m.name, m.unit, m.kind, m.decimals, dl.value, dl.ts
                FROM device_latest dl JOIN metrics m ON m.id = dl.metric_id WHERE dl.device_id = ${id} ORDER BY m.id`,
            sql`SELECT lq.gateway_ref, lq.rssi, lq.snr, lq.spreading_factor, lq.ts, g.id AS gateway_id, g.name AS gateway_name
                FROM link_quality lq
                LEFT JOIN gateways g ON g.org_id = ${org} AND g.identifier = lq.gateway_ref
                WHERE lq.device_id = ${id} ORDER BY lq.rssi DESC NULLS LAST`,
            sql`SELECT id, code, severity, message, status, opened_at, last_seen_at, closed_at, occurrences
                FROM alarms WHERE device_id = ${id} ORDER BY (status = 'closed'), opened_at DESC LIMIT 20`,
            sql`SELECT e.event, e.details, e.created_at, u.full_name, u.username, l.name AS location_name
                FROM device_events e LEFT JOIN users u ON u.id = e.user_id LEFT JOIN locations l ON l.id = e.location_id
                WHERE e.device_id = ${id} ORDER BY e.created_at DESC LIMIT 50`,
            sql`SELECT id, received_at, status, error, payload FROM raw_messages WHERE device_id = ${id} ORDER BY received_at DESC LIMIT 20`,
            sql`SELECT id, name, category FROM device_types WHERE org_id IS NULL OR org_id = ${org} ORDER BY category, name`,
            sql`SELECT id, name, type FROM connectors WHERE org_id = ${org} ORDER BY name`,
        ]);
        const crumbs = d.location_path
            ? await sql`SELECT id, name FROM locations WHERE org_id = ${org}
                        AND id = ANY(${String(d.location_path).split('/').filter(Boolean).map(Number)}::int[])`
            : [];
        const order = String(d.location_path || '').split('/').filter(Boolean).map(Number);
        crumbs.sort((a, b2) => order.indexOf(a.id) - order.indexOf(b2.id));

        const catalog = await metricsCatalog();
        // Grafik seçicide: tipin ölçümleri + verisi olan ölçümler (alarm bitleri hariç)
        const chartCodes = [...new Set([...(d.type_metrics || []), ...latest.map((l) => l.code)])]
            .filter((c) => catalog.byCode.has(c) && !c.startsWith('alarm_'));
        const chartMetrics = chartCodes.map((c) => catalog.byCode.get(c));
        const hasCounter = chartMetrics.some((m) => m.kind === 'counter');
        const manualMetrics = chartMetrics.length ? chartMetrics : catalog.list.filter((m) => !m.code.startsWith('alarm_'));

        return reply.render('device', {
            title: d.serial_no || d.name || `Cihaz #${d.id}`, d, identifiers, latest, links, alarms, events, raws,
            types, connectors, crumbs, chartMetrics, hasCounter, manualMetrics, idKinds: IDENTIFIER_KINDS,
            statuses: DEVICE_STATUSES, canLive: d.connector_type === 'bvt-polymeter',
            scripts: ['/vendor/chartjs/chart.umd.js', '/public/device.js'],
        });
    });

    // ── Zaman serisi (grafik) ────────────────────────────────────────
    app.get('/devices/:id/series.json', { preHandler: requireRole('viewer') }, async (req, reply) => {
        const id = idParam(req);
        const [d] = await sql`SELECT id FROM devices WHERE id = ${id} AND org_id = ${req.org.id}`;
        if (!d) return reply.code(404).send({ error: 'Cihaz bulunamadı' });
        const catalog = await metricsCatalog();
        const metric = catalog.byCode.get(String(req.query.metric || 'volume'));
        if (!metric) return reply.code(400).send({ error: 'Bilinmeyen ölçüm' });
        const range = RANGES[req.query.range] ? String(req.query.range) : '7d';
        const { interval, bucket } = RANGES[range];
        const agg = metric.kind === 'counter' ? sql`max(value)` : metric.kind === 'state' ? sql`max(value)` : sql`avg(value)`;
        let points;
        const [{ n }] = await sql`SELECT count(*)::int AS n FROM measurements
                                  WHERE device_id = ${id} AND metric_id = ${metric.id} AND ts >= now() - ${interval}::interval`;
        if (!bucket || n <= 2000) {
            points = await sql`SELECT ts, value FROM measurements
                               WHERE device_id = ${id} AND metric_id = ${metric.id} AND ts >= now() - ${interval}::interval
                               ORDER BY ts LIMIT 5000`;
        } else {
            points = await sql`SELECT date_trunc(${bucket}, ts) AS ts, ${agg} AS value FROM measurements
                               WHERE device_id = ${id} AND metric_id = ${metric.id} AND ts >= now() - ${interval}::interval
                               GROUP BY 1 ORDER BY 1`;
        }
        return {
            metric: { code: metric.code, name: metric.name, unit: metric.unit, kind: metric.kind, decimals: metric.decimals },
            range, aggregated: Boolean(bucket && n > 2000), count: n,
            points: points.map((p) => [new Date(p.ts).toISOString(), Number(p.value)]),
        };
    });

    // ── Günlük tüketim (counter) ─────────────────────────────────────
    app.get('/devices/:id/daily.json', { preHandler: requireRole('viewer') }, async (req, reply) => {
        const id = idParam(req);
        const [d] = await sql`SELECT id FROM devices WHERE id = ${id} AND org_id = ${req.org.id}`;
        if (!d) return reply.code(404).send({ error: 'Cihaz bulunamadı' });
        const days = Math.min(400, Math.max(7, parseInt(req.query.days, 10) || 30));
        const metricCode = String(req.query.metric || 'volume');
        const rows = await sql`
            SELECT dc.day, dc.consumption, dc.anomaly, dc.samples
            FROM daily_consumption dc JOIN metrics m ON m.id = dc.metric_id AND m.code = ${metricCode}
            WHERE dc.device_id = ${id} AND dc.day >= current_date - ${days}::int
            ORDER BY dc.day`;
        return { days, rows: rows.map((r) => ({ day: r.day instanceof Date ? r.day.toISOString().slice(0, 10) : r.day, consumption: r.consumption, anomaly: r.anomaly })) };
    });

    // ── Düzenle ──────────────────────────────────────────────────────
    app.post('/devices/:id', { preHandler: requireRole('operator') }, async (req, reply) => {
        const id = idParam(req);
        return act(req, reply, async () => {
            const d = await getDevice(sql, req.org.id, id);
            const body = b(req);
            const status = DEVICE_STATUSES.includes(body.status) ? body.status : d.status;
            let typeId = d.device_type_id;
            if (body.device_type_id) {
                const [t] = await sql`SELECT id FROM device_types WHERE id = ${parseInt(body.device_type_id, 10) || 0}
                                      AND (org_id IS NULL OR org_id = ${req.org.id})`;
                if (!t) throw new DeviceError('Cihaz tipi bulunamadı');
                typeId = t.id;
            }
            let connectorId = d.connector_id;
            if (body.connector_id !== undefined) {
                connectorId = parseInt(body.connector_id, 10) || null;
                if (connectorId) {
                    const [c] = await sql`SELECT id FROM connectors WHERE id = ${connectorId} AND org_id = ${req.org.id}`;
                    if (!c) throw new DeviceError('Bağlayıcı bulunamadı');
                }
            }
            await sql`
                UPDATE devices SET name = ${String(body.name ?? '').trim() || null},
                       serial_no = ${String(body.serial_no ?? d.serial_no ?? '').trim() || null},
                       device_type_id = ${typeId}, connector_id = ${connectorId}, status = ${status},
                       notes = ${String(body.notes ?? '').trim() || null},
                       removed_at = CASE WHEN ${status} = 'removed' AND status <> 'removed' THEN now() ELSE removed_at END,
                       updated_at = now()
                WHERE id = ${d.id}`;
            if (status !== d.status) {
                await sql`INSERT INTO device_events (org_id, device_id, event, location_id, user_id, details)
                          VALUES (${req.org.id}, ${d.id}, 'status', ${d.location_id}, ${req.user?.id ?? null}, ${sql.json({ from: d.status, to: status })})`;
            }
            const loc = parseInt(body.location_id, 10);
            if (body.location_id !== undefined && String(body.location_id).trim() !== '' && loc !== d.location_id) {
                await moveDevice(sql, { orgId: req.org.id, userId: req.user?.id ?? null, deviceId: d.id, locationId: loc || null });
            }
            await audit(req, 'device.update', 'device', d.id, { status, type: typeId });
        }, { ok: 'Cihaz güncellendi.', back: `/devices/${id}` });
    });

    app.post('/devices/:id/delete', { preHandler: requireRole('operator') }, async (req, reply) => {
        const id = idParam(req);
        return act(req, reply, async () => {
            const d = await deleteDevice(sql, { orgId: req.org.id, deviceId: id });
            await audit(req, 'device.delete', 'device', id, { serial: d.serial_no });
            return { redirect: d.location_id ? `/locations/${d.location_id}` : '/devices' };
        }, { ok: 'Cihaz kalıcı olarak silindi.', back: `/devices/${id}` });
    });

    // ── Saha işlemleri (technician+) ─────────────────────────────────
    app.post('/devices/:id/remove', { preHandler: requireRole('technician') }, async (req, reply) => {
        const id = idParam(req);
        return act(req, reply, async () => {
            const d = await removeDevice(sql, { orgId: req.org.id, userId: req.user?.id ?? null, deviceId: id, reason: String(b(req).reason || '') || null });
            await audit(req, 'device.remove', 'device', id, { location_id: d.location_id });
            return { redirect: d.location_id ? `/locations/${d.location_id}` : `/devices/${id}` };
        }, { ok: 'Cihaz söküldü.', back: `/devices/${id}` });
    });

    app.post('/devices/:id/replace', { preHandler: requireRole('technician') }, async (req, reply) => {
        const id = idParam(req);
        return act(req, reply, async () => {
            const body = b(req);
            const identifiers = body.id_kind && body.id_value ? [{ kind: String(body.id_kind), value: String(body.id_value) }] : [];
            const meterNumber = String(body.meter_number || '').trim() || null;
            if (!meterNumber && !identifiers.length) throw new DeviceError('Yeni cihazın sayaç no ya da kimliğini girin');
            const nd = await replaceDevice(sql, {
                orgId: req.org.id, userId: req.user?.id ?? null, deviceId: id,
                typeId: parseInt(body.type_id, 10) || null, meterNumber, identifiers, notes: String(body.notes || '').trim() || null,
            });
            await audit(req, 'device.replace', 'device', id, { new_device_id: nd.id });
            return { device_id: nd.id, redirect: `/devices/${nd.id}` };
        }, { ok: 'Cihaz değiştirildi.', back: `/devices/${id}` });
    });

    app.post('/devices/:id/meter-number', { preHandler: requireRole('technician') }, async (req, reply) => {
        const id = idParam(req);
        return act(req, reply, async () => {
            await changeMeterNumber(sql, { orgId: req.org.id, userId: req.user?.id ?? null, deviceId: id, meterNumber: String(b(req).meter_number || '').trim() });
            await audit(req, 'device.meter_number', 'device', id, { meter_number: b(req).meter_number });
        }, { ok: 'Sayaç no güncellendi.', back: `/devices/${id}` });
    });

    app.post('/devices/:id/flag', { preHandler: requireRole('technician') }, async (req, reply) => {
        const id = idParam(req);
        return act(req, reply, async () => {
            const body = b(req);
            const value = body.value === true || body.value === '1' || body.value === 'on' || body.value === 'true';
            await setFlag(sql, { orgId: req.org.id, userId: req.user?.id ?? null, deviceId: id, flag: String(body.flag || 'water_taken'), value });
            return { value };
        }, { ok: 'Kaydedildi.', back: `/devices/${id}` });
    });

    app.post('/devices/:id/notes', { preHandler: requireRole('technician') }, async (req, reply) => {
        const id = idParam(req);
        return act(req, reply, async () => {
            await setNotes(sql, { orgId: req.org.id, userId: req.user?.id ?? null, deviceId: id, notes: String(b(req).notes || '').trim() });
        }, { ok: 'Not kaydedildi.', back: `/devices/${id}` });
    });

    app.post('/devices/:id/move', { preHandler: requireRole('technician') }, async (req, reply) => {
        const id = idParam(req);
        return act(req, reply, async () => {
            await moveDevice(sql, { orgId: req.org.id, userId: req.user?.id ?? null, deviceId: id, locationId: parseInt(b(req).location_id, 10) || null });
            await audit(req, 'device.move', 'device', id, { location_id: b(req).location_id });
        }, { ok: 'Cihaz taşındı.', back: `/devices/${id}` });
    });

    app.post('/devices/:id/reading', { preHandler: requireRole('technician') }, async (req, reply) => {
        const id = idParam(req);
        return act(req, reply, async () => {
            const body = b(req);
            // datetime-local değeri Türkiye saatidir
            const ts = body.ts ? `${String(body.ts).slice(0, 16)}:00+03:00` : null;
            const s = await manualReading(sql, { orgId: req.org.id, userId: req.user?.id ?? null, deviceId: id, metric: String(body.metric || 'volume'), value: body.value, ts });
            if (!s.measurements) throw new DeviceError('Okuma kaydedilmedi (aynı zamanda bir okuma zaten var olabilir)');
            return { measurements: s.measurements };
        }, { ok: 'Okuma kaydedildi.', back: `/devices/${id}` });
    });

    // ── Kimlikler (operator+) ────────────────────────────────────────
    app.post('/devices/:id/identifiers', { preHandler: requireRole('operator') }, async (req, reply) => {
        const id = idParam(req);
        return act(req, reply, async () => {
            await addIdentifier(sql, { orgId: req.org.id, userId: req.user?.id ?? null, deviceId: id, kind: String(b(req).kind || ''), value: String(b(req).value || '') });
        }, { ok: 'Kimlik eklendi.', back: `/devices/${id}` });
    });

    app.post('/devices/:id/identifiers/delete', { preHandler: requireRole('operator') }, async (req, reply) => {
        const id = idParam(req);
        return act(req, reply, async () => {
            await removeIdentifier(sql, { orgId: req.org.id, userId: req.user?.id ?? null, deviceId: id, kind: String(b(req).kind || ''), value: String(b(req).value || '') });
        }, { ok: 'Kimlik silindi.', back: `/devices/${id}` });
    });

    // ── Canlı sorgu (BVT meterLastPacket) ────────────────────────────
    app.post('/devices/:id/live', { preHandler: requireRole('technician') }, async (req, reply) => {
        const id = idParam(req);
        const [d] = await sql`
            SELECT d.id, d.connector_id, c.type, c.config, c.secrets, c.org_id,
                   (SELECT value FROM device_identifiers i WHERE i.device_id = d.id AND i.kind = 'meter_number' LIMIT 1) AS meter_number,
                   (SELECT value FROM device_identifiers i WHERE i.device_id = d.id AND i.kind = 'dev_eui' LIMIT 1) AS dev_eui
            FROM devices d LEFT JOIN connectors c ON c.id = d.connector_id
            WHERE d.id = ${id} AND d.org_id = ${req.org.id}`;
        if (!d) return reply.code(404).send({ error: 'Cihaz bulunamadı' });
        if (d.type !== 'bvt-polymeter') return reply.code(400).send({ error: 'Bu cihaz için canlı sorgu yok (bağlayıcısı BVT değil)' });
        const ref = (d.meter_number || d.dev_eui || '').toUpperCase();
        if (!ref) return reply.code(400).send({ error: 'Cihazın sayaç no / DevEUI kimliği yok' });
        try {
            const client = makeClient(d.config?.url, decryptJson(d.secrets).token);
            const data = await client(
                `query($m:String!){ meterLastPacket(meter:$m){ meter status message deviceName devEUI meterNumber lastSeen consumption
                   fCnt fPort spreadingFactor frequency rawPayload gateways { gatewayID rssi snr channel time } decoded } }`,
                { m: ref });
            const p = data.meterLastPacket;
            const msg = fromLastPacket(p, { ignoreBefore: d.config?.ignore_before || null });
            const [conn] = await sql`SELECT * FROM connectors WHERE id = ${d.connector_id}`;
            const stats = await ingest({ sql, orgId: req.org.id, connector: conn, messages: [msg], storeRaw: 'all' });
            await sql`UPDATE devices SET meta = meta || jsonb_build_object('signal_checked_at', now()) WHERE id = ${id}`;
            return {
                ok: true, stats,
                packet: { status: p.status, message: p.message, lastSeen: p.lastSeen, consumption: p.consumption,
                          spreadingFactor: p.spreadingFactor, frequency: p.frequency, gateways: p.gateways || [], values: msg.values || {} },
            };
        } catch (e) {
            return reply.code(502).send({ error: e.message });
        }
    });
}

export { hasRole };
