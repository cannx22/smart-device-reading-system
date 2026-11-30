// Konumlar → KML yükle: belediyeden gelen MAKS bina ve numarataj KML dosyaları.
//   • Çokgenli kayıtlar (MAKS bina) → bina konumu oluşturulur / güncellenir.
//     Eşleştirme kurum içinde "kod" ile (KML'deki id, yoksa code) — eski panelden
//     aktarılan binaların kodu aynıdır, tekrar eklenmez.
//   • Noktalı kayıtlar (MAKS numarataj) → Building_Id ile bulunan binaya kapı no ve UAVT eklenir.
import { sql } from '../../db.js';
import { requireRole, audit } from '../auth.js';
import { parseKml, polygonCenter, buildingName } from '../../core/kml.js';
import { rebuildPaths } from '../../legacy/importer.js';

const AREA_KINDS = ['region', 'district', 'neighborhood', 'street'];

export async function importKml(sql_, { orgId, parentId, newRegionName, text, userId = null }) {
    const marks = parseKml(text);
    if (!marks.length) throw Object.assign(new Error('Dosyada hiç Placemark bulunamadı (geçerli bir KML değil mi?)'), { statusCode: 400 });

    // Üst konum: seçilen ya da yeni bölge
    let parent;
    if (newRegionName) {
        [parent] = await sql_`INSERT INTO locations (org_id, kind, name, status) VALUES (${orgId}, 'region', ${newRegionName}, 'planned') RETURNING id`;
        await sql_`UPDATE locations SET path = '/' || id || '/' WHERE id = ${parent.id}`;
    } else {
        [parent] = await sql_`SELECT id FROM locations WHERE id = ${parentId} AND org_id = ${orgId} AND kind = ANY(${AREA_KINDS}::text[])`;
        if (!parent) throw Object.assign(new Error('Binaların ekleneceği bölgeyi seçin'), { statusCode: 400 });
    }

    const stats = { placemarks: marks.length, created: 0, updated: 0, addresses: 0, skipped: 0, not_found: 0 };
    const buildings = marks.filter((p) => p.polygon);
    const points = marks.filter((p) => !p.polygon && p.point);

    // ── Binalar ──
    const rows = [];
    for (const p of buildings) {
        const code = p.fields.id || p.fields.code || p.fields.ID || null;
        if (!code) { stats.skipped++; continue; }
        const [lat, lng] = polygonCenter(p.polygon);
        const units = parseInt(p.fields.independent_unit_count || p.fields['Abone Sayısı'] || '', 10);
        rows.push({
            code: String(code), name: buildingName(p, code), lat, lng, geometry: p.polygon,
            meta: { kml: { national_code: p.fields.national_code || null, units: Number.isFinite(units) ? units : null,
                           subscribers: p.fields['Abone Sayısı'] || null, status: p.fields['Durum Kodu'] || null } },
        });
    }
    if (rows.length) {
        const existing = new Map((await sql_`
            SELECT id, code FROM locations WHERE org_id = ${orgId} AND kind = 'building' AND code = ANY(${rows.map((r) => r.code)}::text[])`)
            .map((r) => [r.code, r.id]));
        const toInsert = [];
        for (const r of rows) {
            const id = existing.get(r.code);
            if (id) {
                // Var olan bina: geometri/konum/ad güncellenir, bölgesi ve montaj durumu korunur
                await sql_`UPDATE locations SET name = ${r.name}, latitude = ${r.lat}, longitude = ${r.lng},
                                  geometry = ${sql_.json(r.geometry)}, meta = meta || ${sql_.json(r.meta)}, updated_at = now()
                           WHERE id = ${id}`;
                stats.updated++;
            } else {
                toInsert.push({ org_id: orgId, parent_id: parent.id, kind: 'building', name: r.name, code: r.code,
                                latitude: r.lat, longitude: r.lng, geometry: r.geometry, meta: r.meta, status: 'planned' });
            }
        }
        for (let i = 0; i < toInsert.length; i += 1000) {
            const part = toInsert.slice(i, i + 1000);
            await sql_`INSERT INTO locations ${sql_(part, 'org_id', 'parent_id', 'kind', 'name', 'code', 'latitude', 'longitude', 'geometry', 'meta', 'status')}`;
            stats.created += part.length;
        }
        if (toInsert.length) await rebuildPaths(sql_, orgId);
    }

    // ── Numarataj (kapı no) ──
    if (points.length) {
        const byBuilding = new Map();
        for (const p of points) {
            const bid = p.fields.Building_Id || p.fields.building_id;
            if (!bid) { stats.skipped++; continue; }
            const door = p.fields['Dış Kapı No'] || p.fields.door_number || '';
            if (!byBuilding.has(bid)) byBuilding.set(bid, { doors: [], uavt: [] });
            const e = byBuilding.get(bid);
            if (door && !e.doors.includes(door)) e.doors.push(door);
            if (p.fields.door_uavt) e.uavt.push(p.fields.door_uavt);
        }
        const found = new Map((await sql_`
            SELECT id, code FROM locations WHERE org_id = ${orgId} AND kind = 'building' AND code = ANY(${[...byBuilding.keys()]}::text[])`)
            .map((r) => [r.code, r.id]));
        for (const [bid, e] of byBuilding) {
            const id = found.get(bid);
            if (!id) { stats.not_found++; continue; }
            await sql_`UPDATE locations SET address = ${e.doors.length ? 'Dış kapı no: ' + e.doors.join(', ') : null},
                              meta = meta || ${sql_.json({ door_numbers: e.doors, door_uavt: e.uavt })}, updated_at = now()
                       WHERE id = ${id}`;
            stats.addresses++;
        }
    }
    return { ...stats, parent_id: parent.id };
}

export default async function kmlImportRoutes(app) {
    app.get('/locations/kml-import', { preHandler: requireRole('operator') }, async (req, reply) => {
        const regions = await sql`SELECT id, name, kind FROM locations WHERE org_id = ${req.org.id} AND kind = ANY(${AREA_KINDS}::text[]) ORDER BY path`;
        return reply.render('kml-import', { title: 'KML yükle', regions, result: null });
    });

    app.post('/locations/kml-import', { preHandler: requireRole('operator') }, async (req, reply) => {
        const part = await req.file({ limits: { fileSize: 200 * 1024 * 1024 } });
        if (!part) return reply.flash('error', 'Dosya seçilmedi.').redirect('/locations/kml-import');
        if (!/\.kml$/i.test(part.filename)) return reply.flash('error', 'Dosya .kml olmalı (KMZ ise önce açıp içindeki .kml dosyasını yükleyin).').redirect('/locations/kml-import');
        const text = (await part.toBuffer()).toString('utf8');
        const f = part.fields || {};
        const result = await importKml(sql, {
            orgId: req.org.id,
            parentId: parseInt(f.parent_id?.value, 10) || 0,
            newRegionName: String(f.new_region?.value || '').trim() || null,
            text, userId: req.user?.id,
        });
        await audit(req, 'location.kml_import', 'location', result.parent_id, { file: part.filename, ...result });
        const regions = await sql`SELECT id, name, kind FROM locations WHERE org_id = ${req.org.id} AND kind = ANY(${AREA_KINDS}::text[]) ORDER BY path`;
        return reply.render('kml-import', { title: 'KML yükle', regions, result: { file: part.filename, ...result } });
    });
}
