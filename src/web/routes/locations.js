// ═══════════════════════════════════════════════════════════════════════
// KONUMLAR — bölge / mahalle / bina / daire ağacı ve tesisler.
// Bina sayfası sahadaki montaj ekranıdır: daire kartları, tıkla → cihaz tak/sök.
// ═══════════════════════════════════════════════════════════════════════
import { sql } from '../../db.js';
import { requireRole, audit } from '../auth.js';
import { LOCATION_KIND_LABELS } from '../../core/catalog.js';
import { createDevice, DeviceError } from '../../core/devices.js';

export const AREA_KINDS = ['region', 'district', 'neighborhood', 'street', 'building', 'unit'];
export const FACILITY_KINDS = ['pump_station', 'reservoir', 'well', 'treatment_plant', 'valve_chamber', 'facility', 'point'];
const ALL_KINDS = [...AREA_KINDS, ...FACILITY_KINDS];
const STATUSES = ['planned', 'in_progress', 'done', 'inactive'];

// Bir üst konum türünün altına varsayılan olarak ne eklenir
export const CHILD_DEFAULT = { region: 'building', district: 'neighborhood', neighborhood: 'building', street: 'building', building: 'unit' };

const wantsJson = (req) => String(req.headers.accept || '').includes('application/json')
    || String(req.headers['content-type'] || '').includes('application/json');

/** İşlemi çalıştırır; JSON istemcilere JSON, formlara bildirim + yönlendirme döner. */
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
const bad = (m, code = 400) => new DeviceError(m, code);

function parseCoord(v, min, max, label) {
    if (v === undefined || v === null || String(v).trim() === '') return null;
    const n = Number(String(v).replace(',', '.'));
    if (!Number.isFinite(n) || n < min || n > max) throw bad(`${label} geçersiz`);
    return n;
}

async function loadLocation(orgId, id) {
    const n = parseInt(id, 10);
    if (!Number.isInteger(n)) return null;
    const [l] = await sql`SELECT * FROM locations WHERE id = ${n} AND org_id = ${orgId}`;
    return l ?? null;
}

/** path ("/1/5/9/") → kökten kendisine kadar {id, name, kind} listesi */
async function breadcrumbOf(orgId, path) {
    const ids = String(path).split('/').filter(Boolean).map(Number);
    if (!ids.length) return [];
    const rows = await sql`SELECT id, name, kind FROM locations WHERE org_id = ${orgId} AND id = ANY(${ids}::int[])`;
    const by = new Map(rows.map((r) => [r.id, r]));
    return ids.map((id) => by.get(id)).filter(Boolean);
}

/**
 * Alt konumlar + alt ağaçtaki cihaz istatistikleri.
 * Renk kuralı (eski panelden): cihaz yok → gri; hepsi veri gönderiyor → yeşil;
 * veri göndermeyen oranı %13'ün altında → turuncu; %13 ve üzeri → kırmızı.
 */
async function childrenWithStats(orgId, parentId, { q = '', kinds = null, limit = 300, offset = 0 } = {}) {
    const like = q ? `%${q}%` : null;
    // Performans: alt konum başına ayrı tarama yerine tek geçiş. Bir konumun yolu "/1/12/345/" ise,
    // üst konumun yolundan hemen sonraki parça o konumun hangi alt öğeye ait olduğunu söyler.
    let parentPath = '/';
    if (parentId !== null) {
        const [p] = await sql`SELECT path FROM locations WHERE id = ${parentId} AND org_id = ${orgId}`;
        if (!p) return [];
        parentPath = p.path;
    }
    const plen = parentPath.length;
    const rows = await sql`
        WITH ch AS (
            SELECT * FROM locations
            WHERE org_id = ${orgId}
              AND ${parentId === null ? sql`parent_id IS NULL` : sql`parent_id = ${parentId}`}
              AND (${kinds}::text[] IS NULL OR kind = ANY(${kinds}::text[]))
              AND (${like}::text IS NULL OR name ILIKE ${like} OR code ILIKE ${like})
            ORDER BY sort_order, name
            LIMIT ${limit} OFFSET ${offset}
        ),
        sub AS (   -- alt ağaçtaki her konum → ait olduğu doğrudan alt öğe
            SELECT l.id, l.kind, NULLIF(split_part(substr(l.path, ${plen + 1}), '/', 1), '')::int AS child_id
            FROM locations l
            WHERE l.org_id = ${orgId} AND l.path LIKE ${parentPath + '%'} AND l.path <> ${parentPath}
        ),
        units AS (
            SELECT child_id, count(*)::int AS units FROM sub WHERE kind = 'unit' GROUP BY child_id
        ),
        dev AS (
            SELECT sub.child_id,
                   count(*)::int AS devices,
                   count(*) FILTER (WHERE d.comm_status = 'ok')::int AS ok,
                   count(*) FILTER (WHERE d.comm_status = 'stale')::int AS stale,
                   count(*) FILTER (WHERE d.comm_status IN ('never', 'error'))::int AS never,
                   count(DISTINCT d.location_id) FILTER (WHERE sub.kind = 'unit')::int AS units_with_device,
                   count(*) FILTER (WHERE (d.flags->>'water_taken')::boolean)::int AS water
            FROM devices d JOIN sub ON sub.id = d.location_id
            WHERE d.org_id = ${orgId} AND d.status = 'installed'
            GROUP BY sub.child_id
        ),
        kids AS (
            SELECT parent_id, count(*)::int AS n FROM locations WHERE parent_id IN (SELECT id FROM ch) GROUP BY parent_id
        )
        SELECT ch.id, ch.name, ch.kind, ch.code, ch.status, ch.path, ch.latitude, ch.longitude, ch.address,
               COALESCE(kids.n, 0) AS children,
               COALESCE(units.units, 0) AS units,
               COALESCE(dev.devices, 0) AS devices, COALESCE(dev.ok, 0) AS ok, COALESCE(dev.stale, 0) AS stale,
               COALESCE(dev.never, 0) AS never, COALESCE(dev.units_with_device, 0) AS units_with_device,
               COALESCE(dev.water, 0) AS water
        FROM ch
        LEFT JOIN units ON units.child_id = ch.id
        LEFT JOIN dev   ON dev.child_id = ch.id
        LEFT JOIN kids  ON kids.parent_id = ch.id
        ORDER BY ch.sort_order, ch.name`;
    for (const r of rows) r.color = statusColor(r);
    return rows;
}

export function statusColor(r) {
    if (!r.devices) return 'secondary';
    const unread = r.devices - r.ok;
    if (unread === 0) return 'success';
    return unread / r.devices < 0.13 ? 'orange' : 'danger';
}

async function deviceTypesFor(orgId) {
    return sql`SELECT id, code, name, category, decoder, protocol, metrics FROM device_types
               WHERE org_id IS NULL OR org_id = ${orgId} ORDER BY category, name`;
}

/** Kurumun varsayılan sayaç tipi: BVT bağlayıcısı varsa Polymeter, yoksa ilk su sayacı tipi */
async function defaultTypeId(orgId, types) {
    const [bvt] = await sql`SELECT id FROM connectors WHERE org_id = ${orgId} AND type = 'bvt-polymeter' AND enabled LIMIT 1`;
    if (bvt) return types.find((t) => t.code === 'polymeter-lora')?.id ?? null;
    return types.find((t) => t.category === 'water_meter')?.id ?? types[0]?.id ?? null;
}

/** Konumdaki cihazlar + son değerleri (tesis / nokta / bina sayfası) */
async function devicesAt(orgId, locationId) {
    const devices = await sql`
        SELECT d.id, d.name, d.serial_no, d.status, d.comm_status, d.comm_message, d.last_seen_at, d.flags,
               dt.name AS type_name, dt.category
        FROM devices d JOIN device_types dt ON dt.id = d.device_type_id
        WHERE d.org_id = ${orgId} AND d.location_id = ${locationId} AND d.status <> 'removed'
        ORDER BY dt.category, d.id`;
    if (!devices.length) return devices;
    const latest = await sql`
        SELECT dl.device_id, dl.value, dl.ts, m.code, m.name, m.unit, m.kind, m.decimals
        FROM device_latest dl JOIN metrics m ON m.id = dl.metric_id
        WHERE dl.device_id = ANY(${devices.map((d) => d.id)}::int[]) AND m.code NOT LIKE 'alarm_%'
        ORDER BY m.id`;
    for (const d of devices) d.latest = latest.filter((l) => l.device_id === d.id);
    return devices;
}

export default async function locationRoutes(app) {
    // ── Kök: bölgeler + tesisler, arama ───────────────────────────────
    app.get('/locations', { preHandler: requireRole('viewer') }, async (req, reply) => {
        const org = req.org.id;
        const q = String(req.query.q || '').trim();
        let results = null;
        if (q) {
            results = await sql`
                SELECT l.id, l.name, l.kind, l.code, l.path, l.status,
                       (SELECT string_agg(p.name, ' › ' ORDER BY array_position(string_to_array(trim(both '/' from l.path), '/')::int[], p.id))
                          FROM locations p
                         WHERE p.org_id = ${org} AND p.id = ANY(string_to_array(trim(both '/' from l.path), '/')::int[]) AND p.id <> l.id) AS trail
                FROM locations l
                WHERE l.org_id = ${org} AND (l.name ILIKE ${'%' + q + '%'} OR l.code ILIKE ${'%' + q + '%'})
                ORDER BY CASE l.kind WHEN 'region' THEN 0 WHEN 'building' THEN 1 ELSE 2 END, l.name
                LIMIT 100`;
        }
        const areas = await childrenWithStats(org, null, { kinds: AREA_KINDS });
        const facilities = await childrenWithStats(org, null, { kinds: FACILITY_KINDS });
        const [totals] = await sql`
            SELECT count(*) FILTER (WHERE kind = 'building')::int AS buildings,
                   count(*) FILTER (WHERE kind = 'building' AND status = 'done')::int AS done,
                   count(*) FILTER (WHERE kind = 'unit')::int AS units
            FROM locations WHERE org_id = ${org}`;
        const parents = await sql`SELECT id, name, kind FROM locations WHERE org_id = ${org} AND kind <> 'unit'
                                  ORDER BY path LIMIT 1000`;
        return reply.render('locations', {
            title: 'Konumlar', q, results, areas, facilities, totals, parents,
            kinds: ALL_KINDS, kindLabels: LOCATION_KIND_LABELS,
        });
    });

    // ── Yeni konum ────────────────────────────────────────────────────
    app.post('/locations', { preHandler: requireRole('operator') }, async (req, reply) => {
        const b = req.body || {};
        const back = b.parent_id ? `/locations/${parseInt(b.parent_id, 10)}` : '/locations';
        return act(req, reply, async () => {
            const kind = String(b.kind || '');
            if (!ALL_KINDS.includes(kind)) throw bad('Konum türü seçin');
            const name = String(b.name || '').trim();
            if (!name) throw bad('Ad gerekli');
            let parent = null;
            if (b.parent_id) {
                parent = await loadLocation(req.org.id, b.parent_id);
                if (!parent) throw bad('Üst konum bulunamadı');
            }
            const lat = parseCoord(b.latitude, -90, 90, 'Enlem');
            const lng = parseCoord(b.longitude, -180, 180, 'Boylam');
            const floor = b.floor !== undefined && String(b.floor).trim() !== '' ? parseInt(b.floor, 10) : null;
            const loc = await sql.begin(async (t) => {
                const [l] = await t`
                    INSERT INTO locations (org_id, parent_id, kind, name, code, address, floor, latitude, longitude)
                    VALUES (${req.org.id}, ${parent?.id ?? null}, ${kind}, ${name}, ${String(b.code || '').trim() || null},
                            ${String(b.address || '').trim() || null}, ${Number.isInteger(floor) ? floor : null}, ${lat}, ${lng})
                    RETURNING id`;
                const path = `${parent ? parent.path : '/'}${l.id}/`;
                await t`UPDATE locations SET path = ${path} WHERE id = ${l.id}`;
                return l;
            });
            await audit(req, 'location.create', 'location', loc.id, { kind, name });
            return { id: loc.id, redirect: `/locations/${loc.id}` };
        }, { ok: 'Konum eklendi.', back });
    });

    // ── Konum sayfası ─────────────────────────────────────────────────
    app.get('/locations/:id', { preHandler: requireRole('viewer') }, async (req, reply) => {
        const org = req.org.id;
        const loc = await loadLocation(org, req.params.id);
        if (!loc) return reply.code(404).render('error', { title: 'Bulunamadı', message: 'Konum bulunamadı.' });

        const crumbs = await breadcrumbOf(org, loc.path);
        const q = String(req.query.q || '').trim();
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const perPage = 300;
        const [{ n: childCount }] = await sql`SELECT count(*)::int AS n FROM locations WHERE parent_id = ${loc.id} AND kind <> 'unit'`;
        const children = await childrenWithStats(org, loc.id, {
            q, kinds: ALL_KINDS.filter((k) => k !== 'unit'), limit: perPage, offset: (page - 1) * perPage,
        });

        let units = [];
        if (loc.kind === 'building' || (await sql`SELECT 1 FROM locations WHERE parent_id = ${loc.id} AND kind = 'unit' LIMIT 1`).length) {
            units = await sql`
                SELECT u.id, u.name, u.floor, u.code, u.status,
                       d.id AS device_id, d.serial_no, d.comm_status, d.comm_message, d.last_seen_at, d.flags, d.notes,
                       d.device_type_id, dt.name AS type_name, dt.decoder,
                       (SELECT value FROM device_identifiers i WHERE i.device_id = d.id AND i.kind = 'meter_number' LIMIT 1) AS meter_number,
                       (SELECT value FROM device_latest dl JOIN metrics m ON m.id = dl.metric_id
                         WHERE dl.device_id = d.id AND m.code = 'volume') AS volume
                FROM locations u
                LEFT JOIN LATERAL (
                    SELECT * FROM devices x WHERE x.location_id = u.id AND x.status = 'installed' ORDER BY x.id DESC LIMIT 1
                ) d ON TRUE
                LEFT JOIN device_types dt ON dt.id = d.device_type_id
                WHERE u.org_id = ${org} AND u.parent_id = ${loc.id} AND u.kind = 'unit'
                ORDER BY u.floor NULLS FIRST, u.sort_order, length(u.name), u.name`;
        }
        const devices = await devicesAt(org, loc.id);
        const types = await deviceTypesFor(org);
        const defType = await defaultTypeId(org, types);

        const uStats = {
            total: units.length,
            withDevice: units.filter((u) => u.device_id).length,
            ok: units.filter((u) => u.comm_status === 'ok').length,
            water: units.filter((u) => u.flags?.water_taken).length,
        };
        const parents = await sql`SELECT id, name, kind FROM locations WHERE org_id = ${org} AND kind <> 'unit'
                                    AND path NOT LIKE ${loc.path + '%'} ORDER BY path LIMIT 1000`;
        return reply.render('location', {
            title: loc.name, loc, crumbs, children, childCount, page, perPage, q, units, uStats, devices, types, defType,
            kinds: ALL_KINDS, kindLabels: LOCATION_KIND_LABELS, childDefault: CHILD_DEFAULT[loc.kind] ?? 'building', parents,
            scripts: ['/public/locations.js'],
        });
    });

    // ── Düzenle (taşıma dahil) ────────────────────────────────────────
    app.post('/locations/:id', { preHandler: requireRole('operator') }, async (req, reply) => {
        const back = `/locations/${parseInt(req.params.id, 10)}`;
        return act(req, reply, async () => {
            const loc = await loadLocation(req.org.id, req.params.id);
            if (!loc) throw bad('Konum bulunamadı', 404);
            const b = req.body || {};
            const name = String(b.name ?? loc.name).trim();
            if (!name) throw bad('Ad gerekli');
            const kind = ALL_KINDS.includes(b.kind) ? b.kind : loc.kind;
            const lat = b.latitude !== undefined ? parseCoord(b.latitude, -90, 90, 'Enlem') : loc.latitude;
            const lng = b.longitude !== undefined ? parseCoord(b.longitude, -180, 180, 'Boylam') : loc.longitude;
            const floor = b.floor !== undefined && String(b.floor).trim() !== '' ? parseInt(b.floor, 10) : (b.floor !== undefined ? null : loc.floor);

            await sql.begin(async (t) => {
                await t`UPDATE locations SET name = ${name}, kind = ${kind}, code = ${String(b.code ?? loc.code ?? '').trim() || null},
                               address = ${String(b.address ?? loc.address ?? '').trim() || null}, floor = ${Number.isInteger(floor) ? floor : null},
                               latitude = ${lat}, longitude = ${lng}, updated_at = now()
                        WHERE id = ${loc.id}`;
                // Üst konum değiştiyse alt ağacın yolunu güncelle
                const newParentId = b.parent_id === undefined ? loc.parent_id : (parseInt(b.parent_id, 10) || null);
                if (newParentId !== loc.parent_id) {
                    let prefix = '/';
                    if (newParentId) {
                        const [p] = await t`SELECT id, path FROM locations WHERE id = ${newParentId} AND org_id = ${req.org.id}`;
                        if (!p) throw bad('Yeni üst konum bulunamadı');
                        if (p.path.startsWith(loc.path)) throw bad('Konum kendi altındaki bir konuma taşınamaz');
                        prefix = p.path;
                    }
                    const newPath = `${prefix}${loc.id}/`;
                    await t`UPDATE locations SET parent_id = ${newParentId} WHERE id = ${loc.id}`;
                    await t`UPDATE locations SET path = ${newPath} || substr(path, ${loc.path.length + 1})
                            WHERE org_id = ${req.org.id} AND path LIKE ${loc.path + '%'}`;
                }
            });
            await audit(req, 'location.update', 'location', loc.id, { name, kind });
        }, { ok: 'Konum güncellendi.', back });
    });

    // ── Sil ───────────────────────────────────────────────────────────
    app.post('/locations/:id/delete', { preHandler: requireRole('operator') }, async (req, reply) => {
        const back = `/locations/${parseInt(req.params.id, 10)}`;
        return act(req, reply, async () => {
            const loc = await loadLocation(req.org.id, req.params.id);
            if (!loc) throw bad('Konum bulunamadı', 404);
            const [{ sub, dev }] = await sql`
                SELECT (SELECT count(*)::int FROM locations WHERE org_id = ${req.org.id} AND path LIKE ${loc.path + '%'} AND id <> ${loc.id}) AS sub,
                       (SELECT count(*)::int FROM devices d JOIN locations l ON l.id = d.location_id
                         WHERE d.org_id = ${req.org.id} AND l.path LIKE ${loc.path + '%'} AND d.status = 'installed') AS dev`;
            if ((sub || dev) && b(req).force !== '1') {
                throw bad(`Bu konumun altında ${sub} konum ve ${dev} takılı cihaz var. Silmek için onay kutusunu işaretleyin.`);
            }
            // Takılı cihazlar silinmez; konumsuz kalır ve "söküldü" olarak işaretlenir
            await sql`UPDATE devices d SET status = 'removed', removed_at = now()
                      FROM locations l WHERE l.id = d.location_id AND d.org_id = ${req.org.id}
                        AND l.path LIKE ${loc.path + '%'} AND d.status = 'installed'`;
            await sql`DELETE FROM locations WHERE id = ${loc.id}`;
            await audit(req, 'location.delete', 'location', loc.id, { name: loc.name, sub, dev });
            return { redirect: loc.parent_id ? `/locations/${loc.parent_id}` : '/locations' };
        }, { ok: 'Konum silindi.', back });
    });

    // ── Durum (montaj tamamlandı vb.) ─────────────────────────────────
    app.post('/locations/:id/status', { preHandler: requireRole('technician') }, async (req, reply) => {
        const back = `/locations/${parseInt(req.params.id, 10)}`;
        return act(req, reply, async () => {
            const loc = await loadLocation(req.org.id, req.params.id);
            if (!loc) throw bad('Konum bulunamadı', 404);
            const status = String(b(req).status || '');
            if (!STATUSES.includes(status)) throw bad('Geçersiz durum');
            await sql`UPDATE locations SET status = ${status}, status_at = now(), status_by = ${req.user?.id ?? null}, updated_at = now()
                      WHERE id = ${loc.id}`;
            await audit(req, 'location.status', 'location', loc.id, { status });
        }, { ok: 'Durum güncellendi.', back });
    });

    // ── Toplu daire üretme ────────────────────────────────────────────
    app.post('/locations/:id/bulk-units', { preHandler: requireRole('operator') }, async (req, reply) => {
        const back = `/locations/${parseInt(req.params.id, 10)}`;
        return act(req, reply, async () => {
            const loc = await loadLocation(req.org.id, req.params.id);
            if (!loc) throw bad('Konum bulunamadı', 404);
            const body = b(req);
            const floors = parseInt(body.floors, 10);
            const perFloor = parseInt(body.per_floor, 10);
            const startFloor = parseInt(body.start_floor ?? '1', 10);
            if (!(floors >= 1 && floors <= 100) || !(perFloor >= 1 && perFloor <= 100)) throw bad('Kat sayısı ve kattaki daire 1–100 arası olmalı');
            if (floors * perFloor > 2000) throw bad('Tek seferde en fazla 2000 daire üretilebilir');
            const patterns = { floor_no: 'Kat {kat} No {no}', seq: '{sira}', dash: '{kat}-{no}' };
            const pattern = body.pattern === 'custom' ? String(body.custom || '').trim() : patterns[body.pattern] ?? patterns.seq;
            if (!/\{(kat|no|sira)\}/.test(pattern)) throw bad('Desen {kat}, {no} veya {sira} içermeli');

            const [{ maxSort }] = await sql`SELECT COALESCE(max(sort_order), 0)::int AS "maxSort" FROM locations WHERE parent_id = ${loc.id}`;
            const existing = new Set((await sql`SELECT name FROM locations WHERE parent_id = ${loc.id} AND kind = 'unit'`).map((r) => r.name));
            const rows = [];
            let seq = maxSort;
            for (let f = 0; f < floors; f++) {
                for (let n = 1; n <= perFloor; n++) {
                    seq++;
                    const kat = startFloor + f;
                    const name = pattern.replace(/\{kat\}/g, kat).replace(/\{no\}/g, n).replace(/\{sira\}/g, seq - maxSort);
                    if (existing.has(name)) continue;
                    rows.push({ org_id: req.org.id, parent_id: loc.id, kind: 'unit', name, floor: kat, sort_order: seq, path: '/' });
                }
            }
            if (!rows.length) throw bad('Üretilecek yeni daire yok (aynı adlar zaten var)');
            await sql.begin(async (t) => {
                const ins = await t`INSERT INTO locations ${t(rows, 'org_id', 'parent_id', 'kind', 'name', 'floor', 'sort_order', 'path')} RETURNING id`;
                await t`UPDATE locations SET path = ${loc.path} || id || '/' WHERE id = ANY(${ins.map((r) => r.id)}::int[])`;
            });
            await audit(req, 'location.bulk_units', 'location', loc.id, { count: rows.length, pattern });
            return { created: rows.length };
        }, { ok: (r) => `${r.created} daire eklendi.`, back });
    });

    // ── Konuma cihaz tak ──────────────────────────────────────────────
    app.post('/locations/:id/devices', { preHandler: requireRole('technician') }, async (req, reply) => {
        const back = `/locations/${parseInt(req.params.id, 10)}`;
        return act(req, reply, async () => {
            const loc = await loadLocation(req.org.id, req.params.id);
            if (!loc) throw bad('Konum bulunamadı', 404);
            const body = b(req);
            const typeId = parseInt(body.type_id, 10);
            if (!typeId) throw bad('Cihaz tipi seçin');
            const identifiers = [];
            if (body.id_kind && body.id_value) identifiers.push({ kind: String(body.id_kind), value: String(body.id_value) });
            if (Array.isArray(body.identifiers)) identifiers.push(...body.identifiers);
            const meterNumber = String(body.meter_number || '').trim() || null;
            if (!meterNumber && !identifiers.length && !String(body.serial_no || '').trim()) throw bad('Sayaç no ya da kimlik girin');
            const waterTaken = body.water_taken === true || body.water_taken === '1' || body.water_taken === 'on';
            const d = await createDevice(sql, {
                orgId: req.org.id, userId: req.user?.id ?? null, typeId, locationId: loc.id, meterNumber, identifiers,
                serialNo: String(body.serial_no || '').trim() || null, name: String(body.name || '').trim() || null,
                notes: String(body.notes || '').trim() || null, flags: waterTaken ? { water_taken: true } : {},
            });
            await audit(req, 'device.install', 'device', d.id, { location_id: loc.id, serial: d.serial_no });
            return { device_id: d.id };
        }, { ok: 'Cihaz takıldı.', back });
    });
}

const b = (req) => req.body || {};
