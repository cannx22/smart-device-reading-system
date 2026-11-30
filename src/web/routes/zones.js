// ═══════════════════════════════════════════════════════════════════════
// BÖLGELER (DMA / basınç bölgesi) ve SU DENGESİ
//
// Bölge haritada çizilen bir çokgendir. Su dengesi:
//   sisteme verilen = Σ giriş sayaçları − Σ çıkış sayaçları   (zone_devices)
//   ölçülen         = Σ bölgedeki abone sayaçları              (devices.zone_id)
//   kayıp           = verilen − ölçülen   → kayıp oranı %
// Üyelik "Üyeleri yeniden hesapla" ile konumu çokgen içinde kalan sayaçlara verilir.
// ═══════════════════════════════════════════════════════════════════════
import { sql } from '../../db.js';
import { requireRole, audit, hasRole } from '../auth.js';
import { pointInPolygon, normalizePolygon, locationPoint, geometryPoint } from '../../core/geo.js';
import { waterBalance, mapBuildings, defaultRange, parseDay } from '../../core/analytics.js';

const ZONE_KINDS = { dma: 'DMA (ölçüm bölgesi)', pressure_zone: 'Basınç bölgesi', supply_area: 'Besleme alanı', other: 'Diğer' };
const intOrNull = (v) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : null;
};

async function getZone(orgId, id) {
    const [z] = await sql`SELECT * FROM zones WHERE id = ${id} AND org_id = ${orgId}`;
    return z ?? null;
}

/**
 * Konumu çokgen içinde kalan su sayaçlarını bölgeye üye yapar.
 * Cihazın konumunda koordinat yoksa en yakın atasınınki (genelde bina) kullanılır.
 */
export async function recomputeZoneMembers(orgId, zone) {
    const devices = await sql`
        SELECT d.id, d.zone_id, l.path
        FROM devices d
        JOIN device_types dt ON dt.id = d.device_type_id AND dt.category = 'water_meter'
        JOIN locations l ON l.id = d.location_id
        WHERE d.org_id = ${orgId} AND d.status = 'installed'
          AND NOT EXISTS (SELECT 1 FROM zone_devices zd WHERE zd.zone_id = ${zone.id} AND zd.device_id = d.id)`;
    const coords = await sql`
        SELECT id, latitude, longitude, geometry FROM locations
        WHERE org_id = ${orgId} AND (latitude IS NOT NULL OR geometry IS NOT NULL)`;
    const pointById = new Map();
    for (const c of coords) {
        const p = locationPoint(c);
        if (p) pointById.set(c.id, p);
    }
    const inside = [];
    let noCoord = 0;
    for (const d of devices) {
        const ids = String(d.path || '').split('/').filter(Boolean).map(Number).reverse();
        let p = null;
        for (const id of ids) { p = pointById.get(id); if (p) break; }
        if (!p) { noCoord++; continue; }
        if (pointInPolygon(p.lat, p.lng, zone.geometry)) inside.push(d.id);
    }
    await sql.begin(async (t) => {
        await t`UPDATE devices SET zone_id = NULL WHERE org_id = ${orgId} AND zone_id = ${zone.id} AND NOT (id = ANY(${inside}::int[]))`;
        if (inside.length) await t`UPDATE devices SET zone_id = ${zone.id} WHERE org_id = ${orgId} AND id = ANY(${inside}::int[])`;
    });
    return { members: inside.length, checked: devices.length, no_coordinate: noCoord };
}

function parseZoneBody(b) {
    const name = String(b.name ?? '').trim();
    if (!name) throw Object.assign(new Error('Bölge adı gerekli'), { statusCode: 400 });
    const kind = ZONE_KINDS[b.kind] ? b.kind : 'dma';
    let geometry = null;
    if (b.geometry && String(b.geometry).trim()) {
        try {
            geometry = normalizePolygon(b.geometry);
        } catch (e) {
            throw Object.assign(new Error(e.message), { statusCode: 400 });
        }
    }
    return { name, kind, geometry, notes: String(b.notes ?? '').trim() };
}

export default async function zoneRoutes(app) {
    app.get('/zones', { preHandler: requireRole('viewer') }, async (req, reply) => {
        const zones = await sql`
            SELECT z.id, z.name, z.kind, z.geometry, z.meta, z.created_at,
                   (SELECT count(*)::int FROM devices d WHERE d.zone_id = z.id AND d.status = 'installed') AS members,
                   (SELECT count(*)::int FROM zone_devices zd WHERE zd.zone_id = z.id AND zd.role = 'inlet') AS inlets,
                   (SELECT count(*)::int FROM zone_devices zd WHERE zd.zone_id = z.id AND zd.role = 'outlet') AS outlets
            FROM zones z WHERE z.org_id = ${req.org.id} ORDER BY z.name`;
        return reply.render('zones', {
            title: 'Bölgeler (DMA)', zones, ZONE_KINDS, leaflet: true,
            canManage: hasRole(req, 'operator'),
            scripts: ['/vendor/leaflet/leaflet.js', '/public/zones.js'],
        });
    });

    app.get('/zones/new', { preHandler: requireRole('operator') }, async (req, reply) => reply.render('zone-form', {
        title: 'Yeni bölge', zone: null, ZONE_KINDS, leaflet: true,
        scripts: ['/vendor/leaflet/leaflet.js', '/public/zones.js'],
    }));

    app.post('/zones', { preHandler: requireRole('operator') }, async (req, reply) => {
        let z;
        try { z = parseZoneBody(req.body); } catch (e) { return reply.flash('error', e.message).redirect('/zones/new'); }
        const [row] = await sql`
            INSERT INTO zones (org_id, kind, name, geometry, meta)
            VALUES (${req.org.id}, ${z.kind}, ${z.name}, ${z.geometry ? sql.json(z.geometry) : null}, ${sql.json({ notes: z.notes })})
            RETURNING *`;
        let msg = 'Bölge oluşturuldu.';
        if (row.geometry) {
            const r = await recomputeZoneMembers(req.org.id, row);
            msg += ` ${r.members} sayaç bölgeye dahil edildi.`;
        }
        await audit(req, 'zone.create', 'zone', row.id, { name: z.name });
        return reply.flash('success', msg).redirect(`/zones/${row.id}`);
    });

    app.get('/zones/device-search.json', { preHandler: requireRole('operator') }, async (req) => {
        const q = String(req.query.q ?? '').trim().toLowerCase();
        if (q.length < 2) return { items: [] };
        const term = `%${q}%`;
        const items = await sql`
            SELECT d.id, COALESCE(d.serial_no, d.name, '#' || d.id) AS label, dt.name AS type_name, dt.category, l.name AS location_name
            FROM devices d
            JOIN device_types dt ON dt.id = d.device_type_id AND dt.category IN ('bulk_meter', 'water_meter')
            LEFT JOIN locations l ON l.id = d.location_id
            WHERE d.org_id = ${req.org.id} AND d.status <> 'removed'
              AND (lower(COALESCE(d.serial_no, '')) LIKE ${term} OR lower(COALESCE(d.name, '')) LIKE ${term}
                   OR lower(COALESCE(l.name, '')) LIKE ${term}
                   OR EXISTS (SELECT 1 FROM device_identifiers i WHERE i.device_id = d.id AND i.value LIKE ${term}))
            ORDER BY (dt.category = 'bulk_meter') DESC, label LIMIT 20`;
        return { items };
    });

    app.get('/zones/:id', { preHandler: requireRole('viewer') }, async (req, reply) => {
        const zone = await getZone(req.org.id, intOrNull(req.params.id));
        if (!zone) return reply.code(404).render('error', { title: 'Bulunamadı', message: 'Bölge bulunamadı.' });
        const def = defaultRange(30);
        const from = parseDay(req.query.from, def.from);
        const to = parseDay(req.query.to, def.to) < from ? from : parseDay(req.query.to, def.to);
        const [balance, io] = await Promise.all([
            waterBalance(sql, req.org.id, zone.id, { from, to }),
            sql`SELECT zd.role, d.id, COALESCE(d.serial_no, d.name, '#' || d.id) AS label, dt.name AS type_name, d.comm_status, d.last_seen_at,
                       l.name AS location_name
                FROM zone_devices zd
                JOIN devices d ON d.id = zd.device_id AND d.org_id = ${req.org.id}
                JOIN device_types dt ON dt.id = d.device_type_id
                LEFT JOIN locations l ON l.id = d.location_id
                WHERE zd.zone_id = ${zone.id} ORDER BY zd.role, label`,
        ]);
        // Haritada gösterilecek, çokgen içindeki binalar
        let buildings = [];
        if (zone.geometry) {
            buildings = (await mapBuildings(sql, req.org.id))
                .filter((b) => Number.isFinite(b.lat) && Number.isFinite(b.lng) && pointInPolygon(b.lat, b.lng, zone.geometry))
                .map((b) => ({ id: b.id, name: b.name, lat: b.lat, lng: b.lng, total: b.total, ok: b.ok, color: b.color }));
        }
        return reply.render('zone', {
            title: zone.name, zone, ZONE_KINDS, from, to, balance, io, buildings,
            center: zone.geometry ? geometryPoint(zone.geometry) : null,
            canManage: hasRole(req, 'operator'), leaflet: true,
            scripts: ['/vendor/leaflet/leaflet.js', '/vendor/chartjs/chart.umd.js', '/public/zones.js'],
        });
    });

    app.get('/zones/:id/edit', { preHandler: requireRole('operator') }, async (req, reply) => {
        const zone = await getZone(req.org.id, intOrNull(req.params.id));
        if (!zone) return reply.code(404).render('error', { title: 'Bulunamadı', message: 'Bölge bulunamadı.' });
        return reply.render('zone-form', {
            title: `${zone.name} — düzenle`, zone, ZONE_KINDS, leaflet: true,
            scripts: ['/vendor/leaflet/leaflet.js', '/public/zones.js'],
        });
    });

    app.post('/zones/:id', { preHandler: requireRole('operator') }, async (req, reply) => {
        const zone = await getZone(req.org.id, intOrNull(req.params.id));
        if (!zone) return reply.code(404).send({ error: 'Bölge bulunamadı' });
        let z;
        try { z = parseZoneBody(req.body); } catch (e) { return reply.flash('error', e.message).redirect(`/zones/${zone.id}/edit`); }
        const [row] = await sql`
            UPDATE zones SET name = ${z.name}, kind = ${z.kind}, geometry = ${z.geometry ? sql.json(z.geometry) : null},
                   meta = meta || ${sql.json({ notes: z.notes })}
            WHERE id = ${zone.id} RETURNING *`;
        let msg = 'Bölge güncellendi.';
        if (row.geometry && JSON.stringify(row.geometry) !== JSON.stringify(zone.geometry)) {
            const r = await recomputeZoneMembers(req.org.id, row);
            msg += ` Üyelik yeniden hesaplandı: ${r.members} sayaç.`;
        }
        await audit(req, 'zone.update', 'zone', zone.id, { name: z.name });
        return reply.flash('success', msg).redirect(`/zones/${zone.id}`);
    });

    app.post('/zones/:id/delete', { preHandler: requireRole('operator') }, async (req, reply) => {
        const zone = await getZone(req.org.id, intOrNull(req.params.id));
        if (!zone) return reply.code(404).send({ error: 'Bölge bulunamadı' });
        await sql.begin(async (t) => {
            await t`UPDATE devices SET zone_id = NULL WHERE zone_id = ${zone.id} AND org_id = ${req.org.id}`;
            await t`DELETE FROM zones WHERE id = ${zone.id}`;
        });
        await audit(req, 'zone.delete', 'zone', zone.id, { name: zone.name });
        return reply.flash('success', `"${zone.name}" bölgesi silindi.`).redirect('/zones');
    });

    app.post('/zones/:id/recompute', { preHandler: requireRole('operator') }, async (req, reply) => {
        const zone = await getZone(req.org.id, intOrNull(req.params.id));
        if (!zone) return reply.code(404).send({ error: 'Bölge bulunamadı' });
        if (!zone.geometry) return reply.flash('error', 'Önce bölgenin sınırını çizin.').redirect(`/zones/${zone.id}`);
        const r = await recomputeZoneMembers(req.org.id, zone);
        await audit(req, 'zone.recompute', 'zone', zone.id, r);
        return reply.flash('success', `${r.members} sayaç bölgeye dahil edildi (${r.checked} sayaç kontrol edildi`
            + `${r.no_coordinate ? `, ${r.no_coordinate} sayacın konumunda koordinat yok` : ''}).`).redirect(`/zones/${zone.id}`);
    });

    app.post('/zones/:id/devices', { preHandler: requireRole('operator') }, async (req, reply) => {
        const zone = await getZone(req.org.id, intOrNull(req.params.id));
        if (!zone) return reply.code(404).send({ error: 'Bölge bulunamadı' });
        const deviceId = intOrNull(req.body.device_id);
        const role = req.body.role === 'outlet' ? 'outlet' : 'inlet';
        const [d] = await sql`SELECT id FROM devices WHERE id = ${deviceId} AND org_id = ${req.org.id}`;
        if (!d) return reply.flash('error', 'Cihaz bulunamadı.').redirect(`/zones/${zone.id}`);
        await sql`INSERT INTO zone_devices (zone_id, device_id, role) VALUES (${zone.id}, ${d.id}, ${role})
                  ON CONFLICT (zone_id, device_id) DO UPDATE SET role = EXCLUDED.role`;
        // Giriş/çıkış sayacı üye sayılmaz
        await sql`UPDATE devices SET zone_id = NULL WHERE id = ${d.id} AND zone_id = ${zone.id}`;
        await audit(req, 'zone.device_add', 'zone', zone.id, { device_id: d.id, role });
        return reply.flash('success', `Sayaç ${role === 'inlet' ? 'giriş' : 'çıkış'} olarak eklendi.`).redirect(`/zones/${zone.id}`);
    });

    app.post('/zones/:id/devices/:deviceId/remove', { preHandler: requireRole('operator') }, async (req, reply) => {
        const zone = await getZone(req.org.id, intOrNull(req.params.id));
        if (!zone) return reply.code(404).send({ error: 'Bölge bulunamadı' });
        await sql`DELETE FROM zone_devices WHERE zone_id = ${zone.id} AND device_id = ${intOrNull(req.params.deviceId)}`;
        await audit(req, 'zone.device_remove', 'zone', zone.id, { device_id: intOrNull(req.params.deviceId) });
        return reply.flash('success', 'Sayaç bölgeden çıkarıldı.').redirect(`/zones/${zone.id}`);
    });
}
