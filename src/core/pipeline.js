// ═══════════════════════════════════════════════════════════════════════
// VERİ HATTI — sisteme giren her ölçüm buradan geçer.
//
// Hangi kaynaktan gelirse gelsin (BVT, ChirpStack, NB-IoT, M-Bus, Modbus,
// MQTT, CSV...) bağlayıcı/çözücü veriyi önce ORTAK MESAJ biçimine çevirir:
//
//   {
//     refs:   [{ kind: 'dev_eui', value: '000019c640002381' }, ...]  // cihaz kimlikleri (biri yeter)
//     ts:     '2026-11-30T10:06:51+03:00'      // ölçüm zamanı (yoksa şimdi)
//     values: { volume: 21.29, battery_pct: 90, alarm_leak: 0 }   // ölçüm kodu → sayı
//     series: [{ ts, values }]                 // (isteğe bağlı) zaman damgalı çoklu örnek
//     comm:   { status: 'never', message: 'Join oldu, veri yok' }  // (isteğe bağlı) yalnız durum
//     radio:  { gateways: [{ id, rssi, snr }], sf: 12 }            // (isteğe bağlı) sinyal
//     raw:    {...}                            // (isteğe bağlı) arşivlenecek ham veri
//   }
//
// Sonra burada şu adımlar toplu (batch) olarak yapılır:
//   1. kimlik → cihaz eşleştirme (bulunamazsa: otomatik kayıt ya da "eşleşmedi")
//   2. ham mesaj arşivi (raw_messages)
//   3. ölçümleri yaz (measurements) + son değerleri güncelle (device_latest)
//   4. cihazın haberleşme durumunu güncelle (devices.last_seen_at / comm_status)
//   5. sinyal kalitesini güncelle (link_quality)
//   6. anlık alarmları değerlendir (cihaz alarm bitleri + eşik kuralları)
// ═══════════════════════════════════════════════════════════════════════
import { sql as defaultSql } from '../db.js';
import { normalizeRefs } from '../lib/identifiers.js';
import { metricsCatalog } from './catalog.js';
import { evaluateDevices } from './alarms.js';

const CHUNK = 500;

/**
 * @param {object} opts
 * @param {number} opts.orgId
 * @param {object} [opts.connector]   connectors satırı (id, auto_register, default_device_type_id)
 * @param {Array}  opts.messages      ortak mesaj listesi
 * @param {'all'|'errors'|'none'} [opts.storeRaw='all']  ham arşiv politikası
 * @param {object} [opts.source]      verinin geliş bilgisi (canlı izleme): { transport, ip, port, topic, bytes }
 * @param {boolean} [opts.collect]    true ise stats.items'a mesaj başına sonuç yazılır
 * @returns {Promise<{received:number, matched:number, unmatched:number, registered:number, measurements:number, errors:number}>}
 */
export async function ingest({ orgId, connector = null, messages, storeRaw = 'all', source = null, sql = defaultSql, collect = false }) {
    const stats = { received: 0, matched: 0, unmatched: 0, registered: 0, measurements: 0, errors: 0 };
    if (collect) stats.items = [];   // mesaj başına sonuç (yeniden işleme için)
    const catalog = await metricsCatalog();
    for (let i = 0; i < messages.length; i += CHUNK) {
        await processChunk(sql, orgId, connector, messages.slice(i, i + CHUNK), storeRaw, catalog, stats, source);
    }
    if (connector?.id && stats.matched > 0) {
        await sql`UPDATE connectors SET last_data_at = now() WHERE id = ${connector.id}`;
    }
    return stats;
}

function toDate(v, fallback = new Date()) {
    if (v === null || v === undefined || v === '') return fallback;
    const d = v instanceof Date ? v : typeof v === 'number' ? new Date(v < 1e12 ? v * 1000 : v) : new Date(v);
    return Number.isNaN(d.getTime()) ? fallback : d;
}

/**
 * Çözülemeyen / reddedilen bir paketi ham arşive "error" olarak yazar
 * (canlı izleme sayfasında hata sebebiyle görünür).
 */
export async function storeRawError({ orgId, connectorId = null, payload, error, source = null, sql = defaultSql }) {
    await sql`
        INSERT INTO raw_messages (org_id, connector_id, payload, status, error, source)
        VALUES (${orgId}, ${connectorId}, ${sql.json(payload ?? {})}, 'error', ${String(error ?? '').slice(0, 500)},
                ${source ? sql.json(source) : null})`;
}

async function processChunk(sql, orgId, connector, chunk, storeRaw, catalog, stats, source = null) {
    stats.received += chunk.length;
    const now = new Date();

    // ── 1. Kimlik eşleştirme (tek sorguda) ───────────────────────────
    const items = chunk.map((m) => ({ msg: m, refs: normalizeRefs(m.refs || []), deviceId: null, error: null }));
    const kinds = [];
    const values = [];
    for (const it of items) for (const r of it.refs) { kinds.push(r.kind); values.push(r.value); }

    const found = new Map();
    if (kinds.length) {
        const rows = await sql`
            SELECT di.kind, di.value, di.device_id
            FROM device_identifiers di
            JOIN unnest(${kinds}::text[], ${values}::text[]) AS q(kind, value)
              ON di.kind = q.kind AND di.value = q.value
            WHERE di.org_id = ${orgId}`;
        for (const r of rows) found.set(`${r.kind}:${r.value}`, r.device_id);
    }
    for (const it of items) {
        for (const r of it.refs) {
            const id = found.get(`${r.kind}:${r.value}`);
            if (id) { it.deviceId = id; break; }
        }
        if (it.msg.error) it.error = String(it.msg.error);
        else if (!it.refs.length) it.error = 'Mesajda geçerli cihaz kimliği yok';
    }

    // Bilinmeyen cihazı otomatik kaydet (bağlayıcıda açıksa)
    if (connector?.auto_register && connector.default_device_type_id) {
        for (const it of items) {
            if (it.deviceId || !it.refs.length) continue;
            it.deviceId = await registerDevice(sql, orgId, connector, it.refs);
            for (const r of it.refs) found.set(`${r.kind}:${r.value}`, it.deviceId);
            stats.registered++;
        }
    }

    // ── 2. Ham arşiv ────────────────────────────────────────────────
    const rawRows = [];
    for (const it of items) {
        const status = it.error ? 'error' : it.deviceId ? 'processed' : 'unmatched';
        if (status === 'processed') stats.matched++;
        else if (status === 'unmatched') stats.unmatched++;
        else stats.errors++;
        stats.items?.push({ status, deviceId: it.deviceId, error: it.error,
                            deviceRef: it.refs[0] ? `${it.refs[0].kind}:${it.refs[0].value}` : null, payload: it.msg.raw ?? null });
        if (storeRaw === 'none' || (storeRaw === 'errors' && status === 'processed')) continue;
        rawRows.push({
            org_id: orgId,
            connector_id: connector?.id ?? null,
            device_id: it.deviceId,
            device_ref: it.refs[0] ? `${it.refs[0].kind}:${it.refs[0].value}` : null,
            payload: it.msg.raw ?? { values: it.msg.values ?? null, ts: it.msg.ts ?? null, comm: it.msg.comm ?? null },
            status,
            error: it.error,
            source,
        });
    }
    if (rawRows.length) {
        await sql`INSERT INTO raw_messages ${sql(rawRows, 'org_id', 'connector_id', 'device_id', 'device_ref', 'payload', 'status', 'error', 'source')}`;
    }

    // ── 3. Ölçümler ────────────────────────────────────────────────
    const mDev = [], mMet = [], mTs = [], mVal = [];
    const lastSeen = new Map();   // deviceId → en yeni veri zamanı
    const commOnly = new Map();   // deviceId → {status, message} (değer içermeyen durum mesajı)
    const touched = new Set();
    const latestVals = new Map(); // deviceId → {code: value} (alarm değerlendirmesi için)

    for (const it of items) {
        if (!it.deviceId) continue;
        touched.add(it.deviceId);
        const m = it.msg;
        const samples = [];
        if (m.values && Object.keys(m.values).length) samples.push({ ts: m.ts, values: m.values });
        if (Array.isArray(m.series)) samples.push(...m.series);

        let wrote = false;
        for (const s of samples) {
            const ts = toDate(s.ts ?? m.ts, now);
            if (ts.getTime() > now.getTime() + 10 * 60_000) continue; // gelecekten veri: yok say
            for (const [code, raw] of Object.entries(s.values || {})) {
                const metric = catalog.byCode.get(code);
                const v = typeof raw === 'boolean' ? (raw ? 1 : 0) : Number(raw);
                if (!metric || raw === null || raw === '' || !Number.isFinite(v)) continue;
                mDev.push(it.deviceId); mMet.push(metric.id); mTs.push(ts); mVal.push(v);
                const lv = latestVals.get(it.deviceId) || {};
                lv[code] = v;
                latestVals.set(it.deviceId, lv);
                wrote = true;
            }
            if (wrote) {
                const prev = lastSeen.get(it.deviceId);
                if (!prev || ts > prev) lastSeen.set(it.deviceId, ts);
            }
        }
        if (m.comm && !wrote) commOnly.set(it.deviceId, m.comm);
        else if (m.comm?.message) commOnly.set(it.deviceId, { ...m.comm, withData: true });
    }

    if (mDev.length) {
        const res = await sql`
            INSERT INTO measurements (device_id, metric_id, ts, value)
            SELECT * FROM unnest(${mDev}::int[], ${mMet}::smallint[], ${mTs}::timestamptz[], ${mVal}::float8[])
            ON CONFLICT DO NOTHING`;
        stats.measurements += res.count;

        // Son değerler: aynı cihaz+ölçüm için yalnızca en yeni zaman damgası kalır
        await sql`
            INSERT INTO device_latest (device_id, metric_id, ts, value)
            SELECT DISTINCT ON (d, m) d, m, t, v
            FROM unnest(${mDev}::int[], ${mMet}::smallint[], ${mTs}::timestamptz[], ${mVal}::float8[]) AS u(d, m, t, v)
            ORDER BY d, m, t DESC
            ON CONFLICT (device_id, metric_id) DO UPDATE
               SET ts = EXCLUDED.ts, value = EXCLUDED.value
             WHERE EXCLUDED.ts >= device_latest.ts`;
    }

    // ── 4. Haberleşme durumu ────────────────────────────────────────
    if (lastSeen.size) {
        const ids = [...lastSeen.keys()];
        const tss = ids.map((id) => lastSeen.get(id));
        const msgs = ids.map((id) => commOnly.get(id)?.message ?? null);
        await sql`
            UPDATE devices d SET
                last_seen_at  = GREATEST(COALESCE(d.last_seen_at, u.ts), u.ts),
                first_seen_at = COALESCE(d.first_seen_at, u.ts),
                comm_message  = u.msg,
                comm_status   = CASE
                    WHEN GREATEST(COALESCE(d.last_seen_at, u.ts), u.ts)
                         >= now() - make_interval(hours => COALESCE((dt.settings->>'stale_hours')::int, 48))
                    THEN 'ok' ELSE 'stale' END,
                updated_at    = now()
            FROM unnest(${ids}::int[], ${tss}::timestamptz[], ${msgs}::text[]) AS u(id, ts, msg),
                 device_types dt
            WHERE d.id = u.id AND dt.id = d.device_type_id`;
    }
    const statusOnly = [...commOnly.entries()].filter(([id, c]) => !lastSeen.has(id) && !c.withData);
    if (statusOnly.length) {
        const ids = statusOnly.map(([id]) => id);
        const sts = statusOnly.map(([, c]) => (['never', 'error', 'stale', 'ok'].includes(c.status) ? c.status : 'error'));
        const msgs = statusOnly.map(([, c]) => c.message ?? null);
        // Daha önce veri göndermiş cihaz "hiç veri yok" olamaz → gecikmiş (stale) sayılır
        await sql`
            UPDATE devices d SET
                comm_status  = CASE WHEN u.st = 'never' AND d.last_seen_at IS NOT NULL THEN 'stale' ELSE u.st END,
                comm_message = u.msg,
                updated_at   = now()
            FROM unnest(${ids}::int[], ${sts}::text[], ${msgs}::text[]) AS u(id, st, msg)
            WHERE d.id = u.id`;
    }

    // ── 5. Sinyal kalitesi ──────────────────────────────────────────
    const lqDev = [], lqGw = [], lqRssi = [], lqSnr = [], lqSf = [], lqTs = [];
    const lqDevices = new Set();
    for (const it of items) {
        const gws = it.deviceId && it.msg.radio?.gateways;
        if (!Array.isArray(gws) || !gws.length) continue;
        lqDevices.add(it.deviceId);
        const ts = toDate(it.msg.ts, now);
        const seen = new Set();
        for (const g of gws) {
            const ref = String(g.id ?? '').toLowerCase().replace(/[^0-9a-z]/g, '');
            if (!ref || seen.has(ref)) continue;
            seen.add(ref);
            lqDev.push(it.deviceId); lqGw.push(ref);
            lqRssi.push(Number.isFinite(+g.rssi) ? Math.round(+g.rssi) : null);
            lqSnr.push(Number.isFinite(+g.snr) ? +g.snr : null);
            lqSf.push(Number.isFinite(+it.msg.radio.sf) ? +it.msg.radio.sf : null);
            lqTs.push(ts);
        }
    }
    if (lqDevices.size) {
        // Servisler yalnızca son paketi bildirir: cihazın eski gateway satırlarını sil, yenilerini yaz
        await sql`DELETE FROM link_quality WHERE device_id = ANY(${[...lqDevices]}::int[])`;
        await sql`
            INSERT INTO link_quality (device_id, gateway_ref, rssi, snr, spreading_factor, ts)
            SELECT * FROM unnest(${lqDev}::int[], ${lqGw}::text[], ${lqRssi}::smallint[], ${lqSnr}::real[], ${lqSf}::smallint[], ${lqTs}::timestamptz[])
            ON CONFLICT (device_id, gateway_ref) DO UPDATE
               SET rssi = EXCLUDED.rssi, snr = EXCLUDED.snr, spreading_factor = EXCLUDED.spreading_factor, ts = EXCLUDED.ts`;
        await sql`
            UPDATE gateways g SET last_seen_at = now()
            WHERE g.org_id = ${orgId} AND g.kind = 'lorawan' AND g.identifier = ANY(${[...new Set(lqGw)]}::text[])`;
    }

    // ── 6. Alarmlar ─────────────────────────────────────────────────
    if (latestVals.size) {
        await evaluateDevices(sql, orgId, latestVals);
    }
    return touched;
}

/** Bilinmeyen cihazı bağlayıcının varsayılan tipiyle kaydeder. */
async function registerDevice(sql, orgId, connector, refs) {
    const serial = refs.find((r) => r.kind === 'meter_number' || r.kind === 'serial')?.value
        ?? refs[0].value;
    const [dev] = await sql`
        INSERT INTO devices (org_id, device_type_id, connector_id, serial_no, status, meta)
        VALUES (${orgId}, ${connector.default_device_type_id}, ${connector.id}, ${serial}, 'installed',
                ${sql.json({ auto_registered: true })})
        RETURNING id`;
    const rows = refs.map((r) => ({ device_id: dev.id, org_id: orgId, kind: r.kind, value: r.value }));
    await sql`INSERT INTO device_identifiers ${sql(rows)} ON CONFLICT DO NOTHING`;
    await sql`INSERT INTO device_events (org_id, device_id, event, details)
              VALUES (${orgId}, ${dev.id}, 'registered', ${sql.json({ connector_id: connector.id, auto: true })})`;
    return dev.id;
}
