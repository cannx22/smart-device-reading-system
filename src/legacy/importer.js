// ═══════════════════════════════════════════════════════════════════════
// ESKİ SİSTEMDEN AKTARIM — Malatya teknik servis paneli (PHP + MariaDB) dökümü.
//
//   regions        → locations (kind=region)
//   blocks         → locations (kind=building; dış hat GeoJSON'a çevrilir; is_done → status=done)
//   apartments     → locations (kind=unit)
//   meters         → devices (tip: polymeter-lora) + device_identifiers (dev_eui, meter_number)
//                    BVT durumu → comm_status / last_seen_at / first_seen_at, son endeks → measurements
//                    water_taken → flags.water_taken
//   meter_readings → measurements (volume = index_liters / 1000)   [isteğe bağlı, büyük]
//   gateways       → gateways (lorawan)
//   users          → users + memberships (şifreler korunur — PHP bcrypt)
//
// Tekrar çalıştırılabilir: legacy_id ile eşleşen kayıtlar güncellenir, çoğaltılmaz.
// Zaman: döküm "SET time_zone = +00:00" ile alınır → TIMESTAMP sütunları UTC,
//        DATETIME sütunları uygulamanın yazdığı yerel saat (Türkiye, UTC+3).
// ═══════════════════════════════════════════════════════════════════════
import { readDump } from './sqldump.js';
import { normalizeIdentifier } from '../lib/identifiers.js';

const utc = (s) => (s ? new Date(String(s).replace(' ', 'T') + 'Z') : null);          // TIMESTAMP
const local = (s) => (s ? new Date(String(s).replace(' ', 'T') + '+03:00') : null);   // DATETIME

/** [[lat, lng], ...] → GeoJSON Polygon ([lng, lat]) */
export function legacyGeometryToGeoJson(raw) {
    if (!raw) return null;
    let pts;
    try { pts = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return null; }
    if (pts && pts.type) return pts; // zaten GeoJSON
    if (!Array.isArray(pts) || pts.length < 3) return null;
    const ring = pts.filter((p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(+p[0]) && Number.isFinite(+p[1]))
                    .map((p) => [Number(p[1]), Number(p[0])]);
    if (ring.length < 3) return null;
    const [f, l] = [ring[0], ring[ring.length - 1]];
    if (f[0] !== l[0] || f[1] !== l[1]) ring.push([...f]);
    return { type: 'Polygon', coordinates: [ring] };
}

/** Eski sayacın BVT alanlarından yeni haberleşme durumu */
export function legacyComm(m, readSince) {
    const lastSeen = local(m.bvt_last_seen);
    const valid = lastSeen && m.bvt_status === 'DATA_RECEIVED' && (!readSince || lastSeen >= readSince);
    let comm;
    if (valid) comm = Number(m.bvt_read) === 1 ? 'ok' : 'stale';
    else if (m.bvt_status === 'DATA_NOT_PROCESSED' || m.bvt_status === 'NOT_REGISTERED') comm = 'error';
    else comm = 'never';
    let firstSeen = local(m.bvt_first_read_at);
    if (!firstSeen && Number(m.bvt_ever_read) === 1) firstSeen = readSince ?? lastSeen; // ilk okunma anı bilinmiyor
    if (!valid) firstSeen = Number(m.bvt_ever_read) === 1 ? firstSeen : null;
    let message = m.bvt_message || null;
    if (lastSeen && m.bvt_status === 'DATA_RECEIVED' && !valid) message = `Son veri ${m.bvt_last_seen.slice(0, 10)} — başlangıç tarihinden eski`;
    return { comm, lastSeen: valid ? lastSeen : null, firstSeen, message,
             volume: valid && m.bvt_consumption !== null ? Number(m.bvt_consumption) : null };
}

export async function importLegacy(sql, { file, orgSlug, readSince = '2026-11-04T00:00:00+03:00', withReadings = true, log = console.log }) {
    const [org] = await sql`SELECT * FROM organizations WHERE slug = ${orgSlug}`;
    if (!org) throw new Error(`Kurum bulunamadı: ${orgSlug} (önce oluşturun ya da ADMIN_ORG_SLUG ile ilk kurulumu yapın)`);
    const orgId = org.id;
    const since = readSince ? new Date(readSince) : null;
    const stats = {};

    // ── 1. Küçük tabloları belleğe al (meter_readings hariç) ────────────
    log('döküm okunuyor (1. geçiş: yapı tabloları)...');
    const data = { regions: [], blocks: [], apartments: [], meters: [], users: [], gateways: [] };
    for await (const { table, row } of readDump(file, { tables: new Set(Object.keys(data)) })) data[table].push(row);
    for (const [k, v] of Object.entries(data)) log(`  ${k}: ${v.length}`);

    // ── 2. Kullanıcılar ───────────────────────────────────────────────
    const userMap = new Map();
    for (const u of data.users) {
        const role = u.role === 'admin' ? 'admin' : 'technician';
        const [ex] = await sql`SELECT id FROM users WHERE lower(username) = lower(${u.username})`;
        let id = ex?.id;
        if (!id) {
            [{ id }] = await sql`INSERT INTO users (username, full_name, password_hash, created_at)
                                 VALUES (${u.username}, ${u.full_name || ''}, ${u.password_hash}, ${utc(u.created_at)}) RETURNING id`;
        }
        await sql`INSERT INTO memberships (user_id, org_id, role) VALUES (${id}, ${orgId}, ${role}) ON CONFLICT DO NOTHING`;
        userMap.set(Number(u.id), id);
    }
    stats.users = userMap.size;

    // ── 3. Konumlar ───────────────────────────────────────────────────
    const upsertLocations = async (rows) => {
        const out = new Map();
        for (let i = 0; i < rows.length; i += 2000) {
            const part = rows.slice(i, i + 2000);
            const res = await sql`
                INSERT INTO locations ${sql(part, 'org_id', 'parent_id', 'kind', 'name', 'code', 'floor', 'latitude', 'longitude',
                                              'geometry', 'status', 'status_at', 'status_by', 'sort_order', 'legacy_id', 'created_at')}
                ON CONFLICT (org_id, legacy_id) WHERE legacy_id IS NOT NULL DO UPDATE SET
                    parent_id = EXCLUDED.parent_id, name = EXCLUDED.name, code = EXCLUDED.code, floor = EXCLUDED.floor,
                    latitude = EXCLUDED.latitude, longitude = EXCLUDED.longitude, geometry = EXCLUDED.geometry,
                    status = EXCLUDED.status, status_at = EXCLUDED.status_at, status_by = EXCLUDED.status_by,
                    sort_order = EXCLUDED.sort_order, updated_at = now()
                RETURNING id, legacy_id`;
            for (const r of res) out.set(r.legacy_id, r.id);
        }
        return out;
    };
    const base = { org_id: orgId, code: null, floor: null, latitude: null, longitude: null, geometry: null,
                   status: 'planned', status_at: null, status_by: null, sort_order: 0 };

    const regionIds = await upsertLocations(data.regions.map((r) => ({
        ...base, parent_id: null, kind: 'region', name: r.name, legacy_id: `region:${r.id}`, created_at: utc(r.created_at),
    })));
    const blocksWithMeters = new Set();
    const aptBlock = new Map(data.apartments.map((a) => [Number(a.id), Number(a.block_id)]));
    for (const m of data.meters) blocksWithMeters.add(aptBlock.get(Number(m.apartment_id)));

    const blockIds = await upsertLocations(data.blocks.map((b) => ({
        ...base,
        parent_id: regionIds.get(`region:${b.region_id}`) ?? null,
        kind: 'building', name: b.name, code: b.external_id ?? null,
        latitude: b.latitude !== null ? Number(b.latitude) : null,
        longitude: b.longitude !== null ? Number(b.longitude) : null,
        geometry: legacyGeometryToGeoJson(b.geometry),
        status: Number(b.is_done) === 1 ? 'done' : blocksWithMeters.has(Number(b.id)) ? 'in_progress' : 'planned',
        status_at: local(b.done_at), status_by: b.done_by ? (userMap.get(Number(b.done_by)) ?? null) : null,
        legacy_id: `block:${b.id}`, created_at: utc(b.created_at),
    })));
    const aptIds = await upsertLocations(data.apartments.map((a) => ({
        ...base,
        parent_id: blockIds.get(`block:${a.block_id}`) ?? null,
        kind: 'unit', name: a.name, floor: a.floor !== null ? Number(a.floor) : null,
        sort_order: naturalOrder(a.name), legacy_id: `apt:${a.id}`, created_at: utc(a.created_at),
    })));
    await rebuildPaths(sql, orgId);
    stats.locations = { regions: regionIds.size, buildings: blockIds.size, units: aptIds.size };
    log(`  konumlar: ${JSON.stringify(stats.locations)}`);

    // ── 4. BVT bağlayıcısı (yoksa kapalı olarak oluşturulur; token arayüzden girilir) ──
    let [conn] = await sql`SELECT id FROM connectors WHERE org_id = ${orgId} AND type = 'bvt-polymeter' ORDER BY id LIMIT 1`;
    if (!conn) {
        [conn] = await sql`
            INSERT INTO connectors (org_id, type, name, enabled, config, schedule)
            VALUES (${orgId}, 'bvt-polymeter', 'BVT Polymeter (eski sistemden)', false,
                    ${sql.json({ url: 'https://malatya.bvtcloud.com/graphql', ignore_before: readSince ? readSince.slice(0, 10) : null,
                                 signal_batch: 200, signal_max_age_hours: 24 })},
                    '*/10 * * * *')
            RETURNING id`;
        log('  BVT bağlayıcısı oluşturuldu (KAPALI — Entegrasyonlar sayfasından token girip açın)');
    }
    const [type] = await sql`SELECT id FROM device_types WHERE org_id IS NULL AND code = 'polymeter-lora'`;

    // ── 5. Sayaçlar → cihazlar ─────────────────────────────────────────
    const devRows = [];
    const extra = new Map(); // legacy → {comm, identifiers}
    for (const m of data.meters) {
        const devEui = normalizeIdentifier('dev_eui', m.dev_eui);
        if (!devEui) continue;
        const c = legacyComm(m, since);
        const legacy = `meter:${m.id}`;
        devRows.push({
            org_id: orgId, device_type_id: type.id,
            location_id: aptIds.get(`apt:${m.apartment_id}`) ?? null,
            connector_id: conn.id,
            serial_no: devEui.slice(-8).toUpperCase(),
            status: 'installed', comm_status: c.comm, comm_message: c.message,
            first_seen_at: c.firstSeen, last_seen_at: c.lastSeen,
            installed_at: utc(m.created_at),
            flags: { water_taken: Number(m.water_taken) === 1 },
            notes: m.notes || null,
            legacy_id: legacy,
            created_by: m.created_by ? (userMap.get(Number(m.created_by)) ?? null) : null,
            created_at: utc(m.created_at),
        });
        extra.set(legacy, { devEui, c });
    }
    const devIds = new Map();
    for (let i = 0; i < devRows.length; i += 2000) {
        const part = devRows.slice(i, i + 2000);
        const res = await sql`
            INSERT INTO devices ${sql(part, 'org_id', 'device_type_id', 'location_id', 'connector_id', 'serial_no', 'status',
                                        'comm_status', 'comm_message', 'first_seen_at', 'last_seen_at', 'installed_at', 'flags',
                                        'notes', 'legacy_id', 'created_by', 'created_at')}
            ON CONFLICT (org_id, legacy_id) WHERE legacy_id IS NOT NULL DO UPDATE SET
                location_id = EXCLUDED.location_id, serial_no = EXCLUDED.serial_no,
                comm_status = EXCLUDED.comm_status, comm_message = EXCLUDED.comm_message,
                first_seen_at = COALESCE(devices.first_seen_at, EXCLUDED.first_seen_at),
                last_seen_at = GREATEST(devices.last_seen_at, EXCLUDED.last_seen_at),
                flags = devices.flags || EXCLUDED.flags, notes = EXCLUDED.notes, updated_at = now()
            RETURNING id, legacy_id`;
        for (const r of res) devIds.set(r.legacy_id, r.id);
    }

    // Kimlikler + son endeks
    const idRows = [];
    const mDev = [], mTs = [], mVal = [];
    const devByEui = new Map();
    for (const [legacy, { devEui, c }] of extra) {
        const id = devIds.get(legacy);
        if (!id) continue;
        devByEui.set(devEui, id);
        idRows.push({ device_id: id, org_id: orgId, kind: 'dev_eui', value: devEui });
        idRows.push({ device_id: id, org_id: orgId, kind: 'meter_number', value: devEui.slice(-8) });
        if (c.volume !== null && c.lastSeen) { mDev.push(id); mTs.push(c.lastSeen); mVal.push(c.volume); }
    }
    let idConflicts = 0;
    for (let i = 0; i < idRows.length; i += 5000) {
        const res = await sql`INSERT INTO device_identifiers ${sql(idRows.slice(i, i + 5000))} ON CONFLICT DO NOTHING`;
        idConflicts += idRows.slice(i, i + 5000).length - res.count;
    }
    const [vol] = await sql`SELECT id FROM metrics WHERE code = 'volume'`;
    if (mDev.length) {
        await sql`INSERT INTO measurements (device_id, metric_id, ts, value)
                  SELECT d, ${vol.id}, t, v FROM unnest(${mDev}::int[], ${mTs}::timestamptz[], ${mVal}::float8[]) AS u(d, t, v)
                  ON CONFLICT DO NOTHING`;
        await sql`INSERT INTO device_latest (device_id, metric_id, ts, value)
                  SELECT d, ${vol.id}, t, v FROM unnest(${mDev}::int[], ${mTs}::timestamptz[], ${mVal}::float8[]) AS u(d, t, v)
                  ON CONFLICT (device_id, metric_id) DO UPDATE SET ts = EXCLUDED.ts, value = EXCLUDED.value WHERE EXCLUDED.ts >= device_latest.ts`;
    }
    stats.devices = { imported: devIds.size, identifier_conflicts: idConflicts, with_index: mDev.length };
    log(`  cihazlar: ${JSON.stringify(stats.devices)}`);

    // ── 6. Gateway'ler ────────────────────────────────────────────────
    for (const g of data.gateways) {
        await sql`
            INSERT INTO gateways (org_id, kind, identifier, name, latitude, longitude, notes, created_at)
            VALUES (${orgId}, 'lorawan', ${String(g.gateway_eui).toLowerCase()}, ${g.name || ''}, ${g.latitude}, ${g.longitude}, ${g.notes}, ${local(g.created_at)})
            ON CONFLICT (org_id, kind, identifier) DO UPDATE SET latitude = EXCLUDED.latitude, longitude = EXCLUDED.longitude`;
    }
    stats.gateways = data.gateways.length;

    // ── 7. Eski okumalar (büyük) ──────────────────────────────────────
    if (withReadings) {
        log('döküm okunuyor (2. geçiş: meter_readings)...');
        const legacyMeterDev = new Map([...devIds].map(([k, v]) => [Number(k.slice(6)), v]));
        let batch = { d: [], t: [], v: [] };
        let total = 0, inserted = 0, skipped = 0;
        const flush = async () => {
            if (!batch.d.length) return;
            const r = await sql`INSERT INTO measurements (device_id, metric_id, ts, value)
                                SELECT d, ${vol.id}, t, v FROM unnest(${batch.d}::int[], ${batch.t}::timestamptz[], ${batch.v}::float8[]) AS u(d, t, v)
                                ON CONFLICT DO NOTHING`;
            inserted += r.count;
            batch = { d: [], t: [], v: [] };
        };
        for await (const { row } of readDump(file, { tables: new Set(['meter_readings']) })) {
            total++;
            if (row.index_liters === null || !row.received_at) { skipped++; continue; }
            const dev = (row.meter_id && legacyMeterDev.get(Number(row.meter_id)))
                     || devByEui.get(String(row.dev_eui || '').toLowerCase());
            if (!dev) { skipped++; continue; }
            batch.d.push(dev); batch.t.push(local(row.received_at)); batch.v.push(Number(row.index_liters) / 1000);
            if (batch.d.length >= 10000) {
                await flush();
                if (total % 200000 < 10000) log(`  okumalar: ${total.toLocaleString('tr-TR')} satır işlendi`);
            }
        }
        await flush();
        stats.readings = { total, inserted, skipped };
        log(`  okumalar: ${JSON.stringify(stats.readings)}`);
    }
    return stats;
}

/** "Daire 12" → 12 gibi doğal sıralama anahtarı */
function naturalOrder(name) {
    const m = /(\d+)/.exec(String(name || ''));
    return m ? Math.min(parseInt(m[1], 10), 2_000_000_000) : 0;
}

/** Konum ağacındaki path alanlarını parent zincirinden yeniden hesaplar. */
export async function rebuildPaths(sql, orgId) {
    await sql`
        WITH RECURSIVE t AS (
            SELECT id, '/' || id || '/' AS p FROM locations WHERE org_id = ${orgId} AND parent_id IS NULL
            UNION ALL
            SELECT l.id, t.p || l.id || '/' FROM locations l JOIN t ON l.parent_id = t.id
        )
        UPDATE locations l SET path = t.p FROM t WHERE l.id = t.id AND l.path IS DISTINCT FROM t.p`;
}
