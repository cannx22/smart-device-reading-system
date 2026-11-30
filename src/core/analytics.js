// ═══════════════════════════════════════════════════════════════════════
// ANALİZ SORGULARI — harita, raporlar ve su dengesi bunları kullanır.
// Hepsi (sql, orgId, params) alır ve düz satır dizisi döndürür; kurum
// izolasyonu her sorguda org_id ile sağlanır.
//
// Konum hiyerarşisi: locations.path = "/kök/.../kendisi/" id zinciri.
// Bir cihazın binası/bölgesi bu zincirden eşitlik birleştirmesiyle bulunur
// (LIKE taraması yok → binlerce bina × on binlerce cihazda hızlı).
// ═══════════════════════════════════════════════════════════════════════
import { geometryPoint } from './geo.js';

export const TZ = 'Europe/Istanbul';
export const FACILITY_KINDS = ['pump_station', 'reservoir', 'well', 'treatment_plant', 'valve_chamber', 'facility', 'point'];
export const COLOR = { none: '#adb5bd', ok: '#198754', partial: '#fd7e14', bad: '#dc3545', notDone: '#212529' };
export const UNREAD_ORANGE_LIMIT = 0.13;

/** "2026-11-30" biçimini doğrular; geçersizse varsayılanı döndürür. */
export function parseDay(v, fallback) {
    return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : fallback;
}
export function isoDay(d) {
    // Türkiye saatine göre gün (YYYY-MM-DD)
    return new Date(d).toLocaleDateString('sv-SE', { timeZone: TZ });
}
export function defaultRange(days = 30) {
    const to = isoDay(Date.now());
    const from = isoDay(Date.now() - (days - 1) * 86400_000);
    return { from, to };
}

/** Bina renk kuralı (eski paneldeki ile aynı mantık) */
export function buildingColor({ total, ok }) {
    if (!total) return COLOR.none;
    const unread = total - ok;
    if (unread === 0) return COLOR.ok;
    return unread / total < UNREAD_ORANGE_LIMIT ? COLOR.partial : COLOR.bad;
}

/** Konumun ata zincirinden okunur yol: "Bölge › Bina › Daire" (SQL ifadesi) */
const pathLabel = (sql, alias) => sql`COALESCE((
    SELECT string_agg(a.name, ' › ' ORDER BY array_position(p.ids, a.id))
    FROM (SELECT string_to_array(NULLIF(trim(both '/' from ${sql(alias)}.path), ''), '/')::int[] AS ids) p
    JOIN locations a ON a.id = ANY(p.ids)), ${sql(alias)}.name)`;

// ── HARİTA ───────────────────────────────────────────────────────────

/**
 * Binalar + altlarındaki takılı cihazların haberleşme toplamları (tek sorgu).
 * @returns {Array<{id,name,path,status,lat,lng,geometry,total,ok,stale,never,error,color,not_done}>}
 */
export async function mapBuildings(sql, orgId, { regionId = null } = {}) {
    const rows = await sql`
        WITH agg AS (
            SELECT anc.id::int AS building_id,
                   count(*)::int AS total,
                   count(*) FILTER (WHERE d.comm_status = 'ok')::int AS ok,
                   count(*) FILTER (WHERE d.comm_status = 'stale')::int AS stale,
                   count(*) FILTER (WHERE d.comm_status = 'never')::int AS never,
                   count(*) FILTER (WHERE d.comm_status = 'error')::int AS error,
                   count(*) FILTER (WHERE (d.flags->>'water_taken')::boolean)::int AS water_taken
            FROM devices d
            JOIN locations l ON l.id = d.location_id
            CROSS JOIN LATERAL unnest(string_to_array(NULLIF(trim(both '/' from l.path), ''), '/')) AS anc(id)
            JOIN locations b ON b.id = anc.id::int AND b.kind = 'building' AND b.org_id = ${orgId}
            WHERE d.org_id = ${orgId} AND d.status = 'installed'
            GROUP BY anc.id
        )
        SELECT b.id, b.name, b.path, b.status, b.latitude AS lat, b.longitude AS lng, b.geometry, b.parent_id,
               COALESCE(a.total, 0) AS total, COALESCE(a.ok, 0) AS ok, COALESCE(a.stale, 0) AS stale,
               COALESCE(a.never, 0) AS never, COALESCE(a.error, 0) AS error, COALESCE(a.water_taken, 0) AS water_taken
        FROM locations b
        LEFT JOIN agg a ON a.building_id = b.id
        WHERE b.org_id = ${orgId} AND b.kind = 'building'
          AND (b.latitude IS NOT NULL OR b.geometry IS NOT NULL)
          AND (${regionId}::int IS NULL OR b.path LIKE '%/' || ${regionId}::int || '/%')`;
    return rows.map((r) => {
        let { lat, lng } = r;
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
            const p = geometryPoint(r.geometry);
            lat = p?.lat ?? null;
            lng = p?.lng ?? null;
        }
        return { ...r, lat, lng, color: buildingColor(r), not_done: r.total > 0 && r.status !== 'done' };
    });
}

/** Tesisler (pompa istasyonu, depo, kuyu...) + cihazlarının son ana değerleri */
export async function mapFacilities(sql, orgId, { regionId = null } = {}) {
    const facilities = await sql`
        SELECT f.id, f.name, f.kind, f.path, f.status, f.latitude AS lat, f.longitude AS lng, f.geometry
        FROM locations f
        WHERE f.org_id = ${orgId} AND f.kind = ANY(${FACILITY_KINDS})
          AND (f.latitude IS NOT NULL OR f.geometry IS NOT NULL)
          AND (${regionId}::int IS NULL OR f.path LIKE '%/' || ${regionId}::int || '/%')`;
    if (!facilities.length) return [];
    const ids = facilities.map((f) => f.id);
    const values = await sql`
        SELECT anc.id::int AS facility_id, d.id AS device_id, COALESCE(d.name, d.serial_no, dt.name) AS device_name,
               d.comm_status, m.code, m.name AS metric_name, m.unit, m.kind AS metric_kind, m.decimals, dl.value, dl.ts
        FROM devices d
        JOIN device_types dt ON dt.id = d.device_type_id
        JOIN locations l ON l.id = d.location_id
        CROSS JOIN LATERAL unnest(string_to_array(NULLIF(trim(both '/' from l.path), ''), '/')) AS anc(id)
        LEFT JOIN device_latest dl ON dl.device_id = d.id
        LEFT JOIN metrics m ON m.id = dl.metric_id
           AND m.code IN ('pressure', 'level', 'level_pct', 'flow', 'chlorine', 'turbidity', 'pump_running', 'valve_open', 'power', 'volume')
        WHERE d.org_id = ${orgId} AND d.status = 'installed' AND anc.id::int = ANY(${ids}::int[])
        ORDER BY anc.id, d.id, m.id`;
    const byFac = new Map();
    for (const v of values) {
        if (!byFac.has(v.facility_id)) byFac.set(v.facility_id, new Map());
        const devs = byFac.get(v.facility_id);
        if (!devs.has(v.device_id)) devs.set(v.device_id, { id: v.device_id, name: v.device_name, comm: v.comm_status, values: [] });
        if (v.code) devs.get(v.device_id).values.push({ code: v.code, name: v.metric_name, unit: v.unit, kind: v.metric_kind, decimals: v.decimals, value: v.value, ts: v.ts });
    }
    return facilities.map((f) => {
        let { lat, lng } = f;
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) ({ lat = null, lng = null } = geometryPoint(f.geometry) || {});
        const devices = [...(byFac.get(f.id)?.values() ?? [])];
        return { ...f, geometry: undefined, lat, lng, devices };
    });
}

export async function mapGateways(sql, orgId) {
    return sql`
        SELECT g.id, g.kind, g.identifier, g.name, g.latitude AS lat, g.longitude AS lng, g.location_source, g.notes, g.last_seen_at,
               (SELECT count(*)::int FROM link_quality lq JOIN devices d ON d.id = lq.device_id
                 WHERE d.org_id = ${orgId} AND lq.gateway_ref = g.identifier) AS devices
        FROM gateways g
        WHERE g.org_id = ${orgId} AND g.latitude IS NOT NULL AND g.longitude IS NOT NULL`;
}

/** Bölge seçimi için kök seviyedeki bölgeler */
export async function regionsList(sql, orgId) {
    return sql`SELECT id, name, kind FROM locations
               WHERE org_id = ${orgId} AND kind IN ('region', 'district', 'neighborhood') AND parent_id IS NULL
               ORDER BY name`;
}

// ── SİNYAL / ISI HARİTASI ────────────────────────────────────────────

/** Bina başına RSSI özeti. gateway verilirse yalnız o gateway'in duyduğu değerler. */
export async function signalByBuilding(sql, orgId, { gateway = null } = {}) {
    return sql`
        WITH dev AS (
            SELECT lq.device_id, max(lq.rssi) AS rssi, max(lq.snr) AS snr, max(lq.ts) AS ts
            FROM link_quality lq
            JOIN devices d ON d.id = lq.device_id AND d.org_id = ${orgId}
            WHERE lq.rssi IS NOT NULL AND (${gateway}::text IS NULL OR lq.gateway_ref = ${gateway})
            GROUP BY lq.device_id
        )
        SELECT anc.id::int AS building_id, count(*)::int AS meters,
               round(avg(dev.rssi))::int AS avg_rssi, min(dev.rssi)::int AS min_rssi, max(dev.rssi)::int AS max_rssi,
               round(avg(dev.snr)::numeric, 1)::float AS avg_snr, max(dev.ts) AS last_ts
        FROM dev
        JOIN devices d ON d.id = dev.device_id
        JOIN locations l ON l.id = d.location_id
        CROSS JOIN LATERAL unnest(string_to_array(NULLIF(trim(both '/' from l.path), ''), '/')) AS anc(id)
        JOIN locations b ON b.id = anc.id::int AND b.kind = 'building'
        GROUP BY anc.id`;
}

/** Sinyal verisinde görülen tüm gateway'ler (kayıtlı olmayanlar dahil) */
export async function signalGateways(sql, orgId) {
    return sql`
        SELECT lq.gateway_ref, count(DISTINCT lq.device_id)::int AS devices,
               round(avg(lq.rssi))::int AS avg_rssi, min(lq.rssi)::int AS min_rssi, max(lq.rssi)::int AS max_rssi,
               round(avg(lq.snr)::numeric, 1)::float AS avg_snr, max(lq.ts) AS last_ts,
               g.id AS gateway_id, g.name, g.latitude AS lat, g.longitude AS lng, g.location_source
        FROM link_quality lq
        JOIN devices d ON d.id = lq.device_id AND d.org_id = ${orgId}
        LEFT JOIN gateways g ON g.org_id = ${orgId} AND g.identifier = lq.gateway_ref
        GROUP BY lq.gateway_ref, g.id, g.name, g.latitude, g.longitude, g.location_source
        ORDER BY devices DESC`;
}

/** Bir binayı (alt ağacını) duyan gateway'lerin dağılımı */
export async function signalForLocation(sql, orgId, locationId) {
    return sql`
        SELECT lq.gateway_ref, g.name, count(DISTINCT lq.device_id)::int AS devices,
               round(avg(lq.rssi))::int AS avg_rssi, min(lq.rssi)::int AS min_rssi, max(lq.rssi)::int AS max_rssi,
               round(avg(lq.snr)::numeric, 1)::float AS avg_snr
        FROM link_quality lq
        JOIN devices d ON d.id = lq.device_id AND d.org_id = ${orgId}
        JOIN locations l ON l.id = d.location_id
        JOIN locations b ON b.id = ${locationId} AND b.org_id = ${orgId}
        LEFT JOIN gateways g ON g.org_id = ${orgId} AND g.identifier = lq.gateway_ref
        WHERE l.path LIKE b.path || '%'
        GROUP BY lq.gateway_ref, g.name
        ORDER BY avg_rssi DESC NULLS LAST`;
}

// ── RAPORLAR ─────────────────────────────────────────────────────────

/** Günlük toplam abone tüketimi (m³) */
export async function dailyConsumption(sql, orgId, { from, to, category = 'water_meter' }) {
    return sql`
        SELECT dc.day::text AS day, round(sum(dc.consumption)::numeric, 3)::float AS m3, count(DISTINCT dc.device_id)::int AS devices
        FROM daily_consumption dc
        JOIN devices d ON d.id = dc.device_id AND d.org_id = ${orgId}
        JOIN device_types dt ON dt.id = d.device_type_id
        JOIN metrics mt ON mt.id = dc.metric_id AND mt.code = 'volume'
        WHERE dc.day BETWEEN ${from}::date AND ${to}::date
          AND (${category}::text IS NULL OR dt.category = ${category})
        GROUP BY dc.day ORDER BY dc.day`;
}

/**
 * Tüketim — gruplu. group: region | building | category | day | device
 */
export async function consumptionGrouped(sql, orgId, { from, to, group = 'region', limit = 500 }) {
    if (group === 'day') return dailyConsumption(sql, orgId, { from, to, category: null });
    if (group === 'category') {
        return sql`
            SELECT dt.category AS key, dt.category AS label, round(sum(dc.consumption)::numeric, 3)::float AS m3,
                   count(DISTINCT dc.device_id)::int AS devices
            FROM daily_consumption dc
            JOIN devices d ON d.id = dc.device_id AND d.org_id = ${orgId}
            JOIN device_types dt ON dt.id = d.device_type_id
            JOIN metrics mt ON mt.id = dc.metric_id AND mt.code = 'volume'
            WHERE dc.day BETWEEN ${from}::date AND ${to}::date
            GROUP BY dt.category ORDER BY m3 DESC NULLS LAST`;
    }
    if (group === 'device') {
        return sql`
            SELECT d.id AS key, COALESCE(d.serial_no, d.name, '#' || d.id) AS label, ${pathLabel(sql, 'l')} AS path,
                   round(sum(dc.consumption)::numeric, 3)::float AS m3, count(*)::int AS days, 1 AS devices
            FROM daily_consumption dc
            JOIN devices d ON d.id = dc.device_id AND d.org_id = ${orgId}
            JOIN metrics mt ON mt.id = dc.metric_id AND mt.code = 'volume'
            LEFT JOIN locations l ON l.id = d.location_id
            WHERE dc.day BETWEEN ${from}::date AND ${to}::date
            GROUP BY d.id, l.id ORDER BY m3 DESC NULLS LAST LIMIT ${limit}`;
    }
    const kind = group === 'building' ? 'building' : 'region';
    return sql`
        SELECT a.id AS key, a.name AS label, round(sum(dc.consumption)::numeric, 3)::float AS m3,
               count(DISTINCT dc.device_id)::int AS devices
        FROM daily_consumption dc
        JOIN devices d ON d.id = dc.device_id AND d.org_id = ${orgId}
        JOIN metrics mt ON mt.id = dc.metric_id AND mt.code = 'volume'
        JOIN locations l ON l.id = d.location_id
        CROSS JOIN LATERAL unnest(string_to_array(NULLIF(trim(both '/' from l.path), ''), '/')) AS anc(id)
        JOIN locations a ON a.id = anc.id::int AND a.kind = ${kind}
        WHERE dc.day BETWEEN ${from}::date AND ${to}::date
        GROUP BY a.id, a.name ORDER BY m3 DESC NULLS LAST LIMIT ${limit}`;
}

/** İlk kez veri gönderen cihazlar. window: 12h | 24h | 7d | all */
export async function newActive(sql, orgId, { window = '12h', limit = 2000 }) {
    const hours = { '12h': 12, '24h': 24, '7d': 168 }[window] ?? null;
    return sql`
        SELECT d.id, COALESCE(d.serial_no, d.name, '#' || d.id) AS label, dt.name AS type_name, dt.category,
               d.first_seen_at, d.last_seen_at, d.comm_status, l.id AS location_id, ${pathLabel(sql, 'l')} AS path
        FROM devices d
        JOIN device_types dt ON dt.id = d.device_type_id
        LEFT JOIN locations l ON l.id = d.location_id
        WHERE d.org_id = ${orgId} AND d.first_seen_at IS NOT NULL
          AND (${hours}::int IS NULL OR d.first_seen_at >= date_trunc('hour', now()) - make_interval(hours => ${hours}::int))
        ORDER BY d.first_seen_at DESC LIMIT ${limit}`;
}

/** Haberleşme sorunlu cihazlar */
export async function noDataDevices(sql, orgId, { status = null, limit = 5000 }) {
    return sql`
        SELECT d.id, COALESCE(d.serial_no, d.name, '#' || d.id) AS label, dt.name AS type_name, dt.category,
               d.comm_status, d.comm_message, d.last_seen_at, d.installed_at, l.id AS location_id, ${pathLabel(sql, 'l')} AS path
        FROM devices d
        JOIN device_types dt ON dt.id = d.device_type_id
        LEFT JOIN locations l ON l.id = d.location_id
        WHERE d.org_id = ${orgId} AND d.status = 'installed'
          AND d.comm_status IN ('stale', 'never', 'error')
          AND (${status}::text IS NULL OR d.comm_status = ${status})
        ORDER BY path NULLS LAST, label LIMIT ${limit}`;
}

/** Bina bazında okunmayan oranı (en kötüden iyiye) */
export async function unreadByBuilding(sql, orgId, { limit = 300 } = {}) {
    const rows = await mapBuildingsAll(sql, orgId);
    return rows.filter((r) => r.total > 0 && r.total - r.ok > 0)
        .map((r) => ({ ...r, unread: r.total - r.ok, unread_pct: Math.round(((r.total - r.ok) / r.total) * 1000) / 10 }))
        .sort((a, b) => b.unread_pct - a.unread_pct || b.unread - a.unread)
        .slice(0, limit);
}

/** Koordinat şartı olmadan tüm binaların cihaz toplamları */
async function mapBuildingsAll(sql, orgId) {
    return sql`
        SELECT b.id, b.name, b.status, ${pathLabel(sql, 'b')} AS path,
               count(d.id)::int AS total, count(d.id) FILTER (WHERE d.comm_status = 'ok')::int AS ok
        FROM devices d
        JOIN locations l ON l.id = d.location_id
        CROSS JOIN LATERAL unnest(string_to_array(NULLIF(trim(both '/' from l.path), ''), '/')) AS anc(id)
        JOIN locations b ON b.id = anc.id::int AND b.kind = 'building'
        WHERE d.org_id = ${orgId} AND d.status = 'installed'
        GROUP BY b.id`;
}

/** Dün gece 02:00–05:00 arası tüketimi eşiği aşan sayaçlar (litre) */
export async function nightFlow(sql, orgId, { thresholdL = 10, day = null }) {
    const d = parseDay(day, isoDay(Date.now()));
    return sql`
        WITH w AS (
            SELECT m.device_id, max(m.value) - min(m.value) AS used, count(*)::int AS samples
            FROM measurements m
            JOIN devices dv ON dv.id = m.device_id AND dv.org_id = ${orgId} AND dv.status = 'installed'
            JOIN metrics mt ON mt.id = m.metric_id AND mt.code = 'volume'
            WHERE m.ts >= (${d}::date + interval '2 hours') AT TIME ZONE ${TZ}
              AND m.ts <  (${d}::date + interval '5 hours') AT TIME ZONE ${TZ}
            GROUP BY m.device_id HAVING count(*) >= 2
        )
        SELECT dv.id, COALESCE(dv.serial_no, dv.name, '#' || dv.id) AS label, round((w.used * 1000)::numeric, 1)::float AS liters,
               w.samples, l.id AS location_id, ${pathLabel(sql, 'l')} AS path
        FROM w
        JOIN devices dv ON dv.id = w.device_id
        LEFT JOIN locations l ON l.id = dv.location_id
        WHERE w.used * 1000 > ${Number(thresholdL)}
        ORDER BY w.used DESC`;
}

/** Anormallikler: ters endeks, sıfır tüketim, aşırı tüketim */
export async function anomalies(sql, orgId, { days = 7, spikeFactor = 5 }) {
    const reverse = await sql`
        SELECT d.id, COALESCE(d.serial_no, d.name, '#' || d.id) AS label, dc.day::text AS day, dc.start_value, dc.end_value,
               l.id AS location_id, ${pathLabel(sql, 'l')} AS path
        FROM daily_consumption dc
        JOIN devices d ON d.id = dc.device_id AND d.org_id = ${orgId}
        LEFT JOIN locations l ON l.id = d.location_id
        WHERE dc.anomaly = 'reverse' AND dc.day >= current_date - ${days}::int
        ORDER BY dc.day DESC LIMIT 1000`;
    const zero = await sql`
        SELECT d.id, COALESCE(d.serial_no, d.name, '#' || d.id) AS label, count(*)::int AS days, max(dc.end_value) AS index,
               d.last_seen_at, l.id AS location_id, ${pathLabel(sql, 'l')} AS path
        FROM daily_consumption dc
        JOIN devices d ON d.id = dc.device_id AND d.org_id = ${orgId} AND d.status = 'installed'
        JOIN device_types dt ON dt.id = d.device_type_id AND dt.category = 'water_meter'
        JOIN metrics mt ON mt.id = dc.metric_id AND mt.code = 'volume'
        LEFT JOIN locations l ON l.id = d.location_id
        WHERE dc.day >= current_date - ${days}::int AND dc.samples > 0
        GROUP BY d.id, l.id
        HAVING count(*) >= LEAST(${days}::int, 3) AND COALESCE(sum(dc.consumption), 0) = 0
        ORDER BY days DESC LIMIT 2000`;
    const spikes = await sql`
        WITH s AS (
            SELECT dc.device_id, dc.day, dc.consumption,
                   avg(dc.consumption) OVER (PARTITION BY dc.device_id ORDER BY dc.day ROWS BETWEEN 30 PRECEDING AND 1 PRECEDING) AS avg_prev
            FROM daily_consumption dc
            JOIN devices d ON d.id = dc.device_id AND d.org_id = ${orgId}
            JOIN metrics mt ON mt.id = dc.metric_id AND mt.code = 'volume'
            WHERE dc.day >= current_date - (${days}::int + 31)
        )
        SELECT d.id, COALESCE(d.serial_no, d.name, '#' || d.id) AS label, s.day::text AS day,
               round(s.consumption::numeric, 3)::float AS consumption, round(s.avg_prev::numeric, 3)::float AS avg_prev,
               l.id AS location_id, ${pathLabel(sql, 'l')} AS path
        FROM s
        JOIN devices d ON d.id = s.device_id
        LEFT JOIN locations l ON l.id = d.location_id
        WHERE s.day >= current_date - ${days}::int AND s.avg_prev > 0.01 AND s.consumption > s.avg_prev * ${Number(spikeFactor)}
        ORDER BY s.consumption / s.avg_prev DESC LIMIT 1000`;
    return { reverse, zero, spikes };
}

/** Zayıf sinyalli cihazlar (en iyi RSSI eşiğin altında) */
export async function weakSignalDevices(sql, orgId, { threshold = -120, limit = 2000 }) {
    return sql`
        WITH best AS (
            SELECT lq.device_id, max(lq.rssi) AS rssi, max(lq.snr) AS snr, count(*)::int AS gateways, max(lq.ts) AS ts
            FROM link_quality lq JOIN devices d ON d.id = lq.device_id AND d.org_id = ${orgId}
            GROUP BY lq.device_id
        )
        SELECT d.id, COALESCE(d.serial_no, d.name, '#' || d.id) AS label, best.rssi, best.snr, best.gateways, best.ts,
               l.id AS location_id, ${pathLabel(sql, 'l')} AS path
        FROM best JOIN devices d ON d.id = best.device_id
        LEFT JOIN locations l ON l.id = d.location_id
        WHERE best.rssi < ${Number(threshold)}
        ORDER BY best.rssi ASC LIMIT ${limit}`;
}

/** Montaj ilerlemesi — bölge (level=region) veya bina (level=building) bazında */
export async function installationProgress(sql, orgId, { level = 'region' }) {
    const kind = level === 'building' ? 'building' : 'region';
    return sql`
        WITH g AS (SELECT id, name, path, status FROM locations WHERE org_id = ${orgId} AND kind = ${kind}),
        units AS (
            SELECT anc.id::int AS gid, u.id AS unit_id
            FROM locations u
            CROSS JOIN LATERAL unnest(string_to_array(NULLIF(trim(both '/' from u.path), ''), '/')) AS anc(id)
            JOIN g ON g.id = anc.id::int
            WHERE u.org_id = ${orgId} AND u.kind = 'unit'
        ),
        dev AS (
            SELECT DISTINCT ON (d.location_id) d.location_id, d.comm_status
            FROM devices d WHERE d.org_id = ${orgId} AND d.status = 'installed' AND d.location_id IS NOT NULL
            ORDER BY d.location_id, (d.comm_status = 'ok') DESC
        ),
        bld AS (
            SELECT anc.id::int AS gid, count(b.id)::int AS buildings, count(b.id) FILTER (WHERE b.status = 'done')::int AS buildings_done
            FROM locations b
            CROSS JOIN LATERAL unnest(string_to_array(NULLIF(trim(both '/' from b.path), ''), '/')) AS anc(id)
            JOIN g ON g.id = anc.id::int
            WHERE b.org_id = ${orgId} AND b.kind = 'building'
            GROUP BY anc.id
        )
        SELECT g.id, g.name, g.status,
               COALESCE(bld.buildings, 0) AS buildings, COALESCE(bld.buildings_done, 0) AS buildings_done,
               count(units.unit_id)::int AS units,
               count(dev.location_id)::int AS units_with_device,
               count(dev.location_id) FILTER (WHERE dev.comm_status = 'ok')::int AS units_reporting
        FROM g
        LEFT JOIN units ON units.gid = g.id
        LEFT JOIN dev ON dev.location_id = units.unit_id
        LEFT JOIN bld ON bld.gid = g.id
        GROUP BY g.id, g.name, g.status, bld.buildings, bld.buildings_done
        ORDER BY g.name`;
}

// ── SU DENGESİ (DMA) ─────────────────────────────────────────────────

/**
 * Bölge su dengesi: giriş − çıkış = sisteme verilen; üye sayaçların toplamı = ölçülen.
 * @returns {{days: Array, totals: object, coverage: object}}
 */
export async function waterBalance(sql, orgId, zoneId, { from, to }) {
    const daily = await sql`
        WITH days AS (SELECT generate_series(${from}::date, ${to}::date, interval '1 day')::date AS day),
        io AS (
            SELECT dc.day,
                   sum(dc.consumption) FILTER (WHERE zd.role = 'inlet')  AS inlet,
                   sum(dc.consumption) FILTER (WHERE zd.role = 'outlet') AS outlet
            FROM zone_devices zd
            JOIN devices d ON d.id = zd.device_id AND d.org_id = ${orgId}
            JOIN daily_consumption dc ON dc.device_id = zd.device_id
            JOIN metrics mt ON mt.id = dc.metric_id AND mt.code = 'volume'
            WHERE zd.zone_id = ${zoneId} AND dc.day BETWEEN ${from}::date AND ${to}::date
            GROUP BY dc.day
        ),
        members AS (
            SELECT dc.day, sum(dc.consumption) AS metered, count(DISTINCT dc.device_id)::int AS reporting
            FROM devices d
            JOIN daily_consumption dc ON dc.device_id = d.id
            JOIN metrics mt ON mt.id = dc.metric_id AND mt.code = 'volume'
            WHERE d.org_id = ${orgId} AND d.zone_id = ${zoneId}
              AND NOT EXISTS (SELECT 1 FROM zone_devices zd WHERE zd.zone_id = ${zoneId} AND zd.device_id = d.id)
              AND dc.day BETWEEN ${from}::date AND ${to}::date
            GROUP BY dc.day
        )
        SELECT days.day::text AS day,
               round(io.inlet::numeric, 3)::float AS inlet, round(io.outlet::numeric, 3)::float AS outlet,
               round((COALESCE(io.inlet, 0) - COALESCE(io.outlet, 0))::numeric, 3)::float AS supplied,
               round(members.metered::numeric, 3)::float AS metered, COALESCE(members.reporting, 0) AS reporting,
               (io.inlet IS NOT NULL) AS has_inlet
        FROM days
        LEFT JOIN io ON io.day = days.day
        LEFT JOIN members ON members.day = days.day
        ORDER BY days.day`;
    const [{ members }] = await sql`
        SELECT count(*)::int AS members FROM devices d
        WHERE d.org_id = ${orgId} AND d.zone_id = ${zoneId} AND d.status = 'installed'
          AND NOT EXISTS (SELECT 1 FROM zone_devices zd WHERE zd.zone_id = ${zoneId} AND zd.device_id = d.id)`;

    const sum = (k) => daily.reduce((s, r) => s + (r[k] ?? 0), 0);
    const inlet = sum('inlet'), outlet = sum('outlet');
    const supplied = inlet - outlet;
    const metered = sum('metered');
    const loss = supplied - metered;
    const daysWithInlet = daily.filter((r) => r.has_inlet).length;
    const avgReporting = daily.length ? daily.reduce((s, r) => s + r.reporting, 0) / daily.length : 0;
    return {
        days: daily,
        totals: {
            inlet: round3(inlet), outlet: round3(outlet), supplied: round3(supplied), metered: round3(metered),
            loss: round3(loss), loss_pct: supplied > 0 ? Math.round((loss / supplied) * 1000) / 10 : null,
        },
        coverage: {
            members, days: daily.length, days_with_inlet: daysWithInlet,
            avg_reporting: Math.round(avgReporting * 10) / 10,
            reporting_pct: members ? Math.round((avgReporting / members) * 1000) / 10 : null,
        },
    };
}
const round3 = (v) => Math.round(v * 1000) / 1000;

// ── CSV ──────────────────────────────────────────────────────────────

/** Satırları Excel uyumlu CSV'ye çevirir (UTF-8 BOM, ; ayraç, ondalık virgül). */
export function toCsv(columns, rows) {
    const cell = (v) => {
        if (v === null || v === undefined) return '';
        if (v instanceof Date) return v.toLocaleString('tr-TR', { timeZone: TZ });
        if (typeof v === 'number') return String(v).replace('.', ',');
        const s = String(v);
        return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [columns.map((c) => cell(c.label)).join(';')];
    for (const r of rows) lines.push(columns.map((c) => cell(typeof c.value === 'function' ? c.value(r) : r[c.key])).join(';'));
    return '﻿' + lines.join('\r\n') + '\r\n';
}
