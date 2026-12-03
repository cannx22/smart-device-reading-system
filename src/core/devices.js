// ═══════════════════════════════════════════════════════════════════════
// CİHAZ SERVİSİ — montaj, sökme, değiştirme, taşıma, kimlikler, bayraklar,
// elle okuma, CSV dışa/içe aktarma. Web rotaları ve API bu fonksiyonları kullanır.
// Ölçüm yazımı her zaman veri hattından (pipeline.ingest) geçer.
// ═══════════════════════════════════════════════════════════════════════
import { sql as defaultSql } from '../db.js';
import { normalizeIdentifier, polymeterDevEui, meterNumberFromDevEui, IDENTIFIER_KINDS } from '../lib/identifiers.js';
import { ingest } from './pipeline.js';
import { metricsCatalog } from './catalog.js';

/** Kullanıcıya gösterilecek iş kuralı hatası (HTTP 400). */
export class DeviceError extends Error {
    constructor(message, statusCode = 400) {
        super(message);
        this.statusCode = statusCode;
    }
}

// Cihaz tipinin çözücüsü/protokolü → uygun bağlayıcı türleri (öncelik sırasıyla)
const CONNECTOR_MATCH = {
    'polymeter-bvt': ['bvt-polymeter'],
    chirpstack: ['chirpstack', 'mqtt'],
    mbus: ['mbus-http', 'mqtt'],
};
const PROTOCOL_MATCH = {
    lorawan: ['chirpstack', 'mqtt'],
    nbiot: ['http-push', 'udp', 'tcp', 'mqtt'],
    mbus: ['mbus-http', 'mqtt'],
    wmbus: ['mbus-http', 'http-push', 'mqtt'],
    modbus: ['modbus-tcp'],
    mqtt: ['mqtt'],
    http: ['http-push', 'http-pull'],
};

/** Cihaz tipine uyan, kurumun ilk etkin bağlayıcısını bulur (yoksa null). */
export async function findConnectorFor(sql, orgId, deviceType) {
    const types = CONNECTOR_MATCH[deviceType.decoder] ?? PROTOCOL_MATCH[deviceType.protocol] ?? [];
    if (!types.length) return null;
    const rows = await sql`
        SELECT id, type FROM connectors
        WHERE org_id = ${orgId} AND enabled AND type = ANY(${types}::text[])
        ORDER BY id`;
    rows.sort((a, b) => types.indexOf(a.type) - types.indexOf(b.type));
    return rows[0]?.id ?? null;
}

export async function getDeviceType(sql, orgId, typeId) {
    const [t] = await sql`
        SELECT * FROM device_types WHERE id = ${typeId} AND (org_id IS NULL OR org_id = ${orgId})`;
    if (!t) throw new DeviceError('Cihaz tipi bulunamadı');
    return t;
}

export async function getDevice(sql, orgId, deviceId) {
    const [d] = await sql`SELECT * FROM devices WHERE id = ${deviceId} AND org_id = ${orgId}`;
    if (!d) throw new DeviceError('Cihaz bulunamadı', 404);
    return d;
}

async function getLocation(sql, orgId, locationId) {
    if (!locationId) return null;
    const [l] = await sql`SELECT id, name, kind, path FROM locations WHERE id = ${locationId} AND org_id = ${orgId}`;
    if (!l) throw new DeviceError('Konum bulunamadı');
    return l;
}

/**
 * Formdan gelen kimlikleri normalize eder ve tipe göre türetilenleri ekler.
 *   Polymeter: 8 haneli sayaç no → dev_eui = 000019c6 + no (ve tersi)
 * @returns {{identifiers: Array<{kind, value}>, serialNo: string|null}}
 */
export function buildIdentifiers(deviceType, { meterNumber = null, identifiers = [], serialNo = null }) {
    const out = [];
    const add = (kind, value) => {
        const v = normalizeIdentifier(kind, value);
        if (!v) throw new DeviceError(`Geçersiz ${IDENTIFIER_KINDS[kind] ?? kind}: "${value}"`);
        if (!out.some((x) => x.kind === kind && x.value === v)) out.push({ kind, value: v });
    };
    const mn = meterNumber ? String(meterNumber).trim() : '';
    if (mn) {
        if (deviceType.decoder === 'polymeter-bvt') {
            if (!/^[0-9a-fA-F]{8}$/.test(mn)) throw new DeviceError('Sayaç no 8 haneli olmalı (örn. 40011010)');
            add('meter_number', mn);
            add('dev_eui', polymeterDevEui(mn));
        } else {
            add('meter_number', mn);
        }
    }
    for (const i of identifiers) {
        if (!i || !i.kind || i.value === undefined || String(i.value).trim() === '') continue;
        if (!IDENTIFIER_KINDS[i.kind]) throw new DeviceError(`Bilinmeyen kimlik türü: ${i.kind}`);
        add(i.kind, i.value);
        // Polymeter: DevEUI verildiyse sayaç no'yu da türet
        if (deviceType.decoder === 'polymeter-bvt' && i.kind === 'dev_eui') {
            add('meter_number', meterNumberFromDevEui(i.value));
        }
    }
    const serial = serialNo ? String(serialNo).trim()
        : (out.find((x) => x.kind === 'meter_number')?.value?.toUpperCase() ?? null);
    if (serial && !out.length) add('serial', serial);
    return { identifiers: out, serialNo: serial };
}

/** Kimliklerden herhangi biri başka cihazda kayıtlıysa o cihazı döndürür. */
export async function findIdentifierConflict(sql, orgId, identifiers, exceptDeviceId = null) {
    if (!identifiers.length) return null;
    const [row] = await sql`
        SELECT di.kind, di.value, d.id, d.serial_no, d.status, d.location_id, l.name AS location_name
        FROM device_identifiers di
        JOIN devices d ON d.id = di.device_id
        LEFT JOIN locations l ON l.id = d.location_id
        JOIN unnest(${identifiers.map((i) => i.kind)}::text[], ${identifiers.map((i) => i.value)}::text[]) AS q(kind, value)
          ON di.kind = q.kind AND di.value = q.value
        WHERE di.org_id = ${orgId} AND (${exceptDeviceId}::int IS NULL OR d.id <> ${exceptDeviceId})
        LIMIT 1`;
    return row ?? null;
}

function conflictMessage(c) {
    const where = c.location_name ? ` (${c.location_name} konumunda takılı)` : c.status === 'removed' ? ' (sökülmüş)' : '';
    return `${IDENTIFIER_KINDS[c.kind] ?? c.kind} "${c.value.toUpperCase()}" zaten #${c.id} numaralı cihazda kayıtlı${where}.`;
}

async function logEvent(sql, { orgId, deviceId, event, locationId = null, userId = null, details = {} }) {
    await sql`
        INSERT INTO device_events (org_id, device_id, event, location_id, user_id, details)
        VALUES (${orgId}, ${deviceId}, ${event}, ${locationId}, ${userId}, ${sql.json(details)})`;
}

/**
 * Yeni cihaz oluşturur (genelde bir konuma takarak).
 * Aynı kimlik sökülmüş / depodaki bir cihazda kayıtlıysa yeni kayıt açmak yerine
 * o cihaz bu konuma yeniden takılır (reuseRemoved = true).
 */
export async function createDevice(sql = defaultSql, {
    orgId, userId = null, typeId, locationId = null, meterNumber = null, identifiers = [], serialNo = null,
    name = null, notes = null, flags = {}, status = 'installed', reuseRemoved = true,
}) {
    const type = await getDeviceType(sql, orgId, typeId);
    const loc = await getLocation(sql, orgId, locationId);
    const built = buildIdentifiers(type, { meterNumber, identifiers, serialNo });

    return sql.begin(async (t) => {
        const conflict = await findIdentifierConflict(t, orgId, built.identifiers);
        if (conflict) {
            // Sökülmüş / depodaki / konumu silinmiş (sahipsiz) cihaz bu konuma yeniden takılır
            if (reuseRemoved && loc && (['removed', 'in_stock'].includes(conflict.status) || !conflict.location_id)) {
                await t`
                    UPDATE devices SET location_id = ${loc.id}, status = 'installed', installed_at = now(), removed_at = NULL,
                           device_type_id = ${type.id}, flags = flags || ${t.json(flags || {})},
                           notes = COALESCE(${notes}, notes), updated_at = now()
                    WHERE id = ${conflict.id}`;
                await logEvent(t, { orgId, deviceId: conflict.id, event: 'installed', locationId: loc.id, userId, details: { reused: true } });
                const [d] = await t`SELECT * FROM devices WHERE id = ${conflict.id}`;
                return d;
            }
            throw new DeviceError(conflictMessage(conflict), 409);
        }
        const connectorId = await findConnectorFor(t, orgId, type);
        const [d] = await t`
            INSERT INTO devices (org_id, device_type_id, location_id, connector_id, name, serial_no, status,
                                 installed_at, flags, notes, created_by)
            VALUES (${orgId}, ${type.id}, ${loc?.id ?? null}, ${connectorId}, ${name || null}, ${built.serialNo},
                    ${status}, ${status === 'installed' ? new Date() : null}, ${t.json(flags || {})}, ${notes || null}, ${userId})
            RETURNING *`;
        const ids = built.identifiers.length ? built.identifiers : [{ kind: 'external', value: `dev-${d.id}` }];
        await t`INSERT INTO device_identifiers ${t(ids.map((i) => ({ device_id: d.id, org_id: orgId, kind: i.kind, value: i.value })))}`;
        await logEvent(t, { orgId, deviceId: d.id, event: 'installed', locationId: loc?.id ?? null, userId,
                            details: { type: type.code, identifiers: ids } });
        return d;
    });
}

/** Cihazı söker: konumdan çıkar, durum "söküldü". Kimlikleri korunur (başka yere takılabilir). */
export async function removeDevice(sql = defaultSql, { orgId, userId = null, deviceId, reason = null }) {
    const d = await getDevice(sql, orgId, deviceId);
    await sql`UPDATE devices SET status = 'removed', removed_at = now(), location_id = NULL, updated_at = now() WHERE id = ${d.id}`;
    await logEvent(sql, { orgId, deviceId: d.id, event: 'removed', locationId: d.location_id, userId, details: { reason } });
    return d;
}

/** Cihazı kalıcı siler (yanlış kayıt). Ölçümleri de silinir. */
export async function deleteDevice(sql = defaultSql, { orgId, deviceId }) {
    const d = await getDevice(sql, orgId, deviceId);
    await sql`DELETE FROM devices WHERE id = ${d.id}`;
    return d;
}

/** Eski cihazı söküp aynı konuma yenisini takar. */
export async function replaceDevice(sql = defaultSql, { orgId, userId = null, deviceId, typeId = null, meterNumber = null, identifiers = [], notes = null }) {
    const old = await getDevice(sql, orgId, deviceId);
    const locationId = old.location_id;
    await removeDevice(sql, { orgId, userId, deviceId: old.id, reason: 'replaced' });
    try {
        const nd = await createDevice(sql, {
            orgId, userId, typeId: typeId || old.device_type_id, locationId, meterNumber, identifiers, notes,
            flags: old.flags?.water_taken ? { water_taken: true } : {},
        });
        await logEvent(sql, { orgId, deviceId: old.id, event: 'replaced', locationId, userId, details: { new_device_id: nd.id } });
        await logEvent(sql, { orgId, deviceId: nd.id, event: 'replaced', locationId, userId, details: { old_device_id: old.id } });
        return nd;
    } catch (e) {
        // Yeni cihaz takılamadıysa eskisini geri tak
        await sql`UPDATE devices SET status = 'installed', removed_at = NULL, location_id = ${locationId} WHERE id = ${old.id}`;
        throw e;
    }
}

/** Cihazı başka konuma taşır / yeniden takar. */
export async function moveDevice(sql = defaultSql, { orgId, userId = null, deviceId, locationId }) {
    const d = await getDevice(sql, orgId, deviceId);
    const loc = await getLocation(sql, orgId, locationId);
    await sql`UPDATE devices SET location_id = ${loc?.id ?? null},
                     status = CASE WHEN ${loc?.id ?? null}::int IS NULL THEN status ELSE 'installed' END,
                     installed_at = CASE WHEN status <> 'installed' THEN now() ELSE installed_at END,
                     removed_at = NULL, updated_at = now()
              WHERE id = ${d.id}`;
    await logEvent(sql, { orgId, deviceId: d.id, event: 'moved', locationId: loc?.id ?? null, userId, details: { from: d.location_id } });
}

/**
 * Sayaç no düzeltme (yanlış girilen ID). Polymeter'de dev_eui de güncellenir.
 */
export async function changeMeterNumber(sql = defaultSql, { orgId, userId = null, deviceId, meterNumber }) {
    const d = await getDevice(sql, orgId, deviceId);
    const type = await getDeviceType(sql, orgId, d.device_type_id);
    const built = buildIdentifiers(type, { meterNumber });
    if (!built.identifiers.length) throw new DeviceError('Sayaç no gerekli');
    return sql.begin(async (t) => {
        const conflict = await findIdentifierConflict(t, orgId, built.identifiers, d.id);
        if (conflict) throw new DeviceError(conflictMessage(conflict), 409);
        const kinds = built.identifiers.map((i) => i.kind);
        await t`DELETE FROM device_identifiers WHERE device_id = ${d.id} AND kind = ANY(${kinds}::text[])`;
        await t`INSERT INTO device_identifiers ${t(built.identifiers.map((i) => ({ device_id: d.id, org_id: orgId, kind: i.kind, value: i.value })))}`;
        await t`UPDATE devices SET serial_no = ${built.serialNo}, comm_status = 'never', comm_message = NULL,
                       last_seen_at = NULL, first_seen_at = NULL, updated_at = now() WHERE id = ${d.id}`;
        // Eski numaranın ölçümleri yeni sayaca ait değil
        await t`DELETE FROM device_latest WHERE device_id = ${d.id}`;
        await t`DELETE FROM link_quality WHERE device_id = ${d.id}`;
        await logEvent(t, { orgId, deviceId: d.id, event: 'identifier_changed', locationId: d.location_id, userId,
                            details: { from: d.serial_no, to: built.serialNo } });
    });
}

export async function addIdentifier(sql = defaultSql, { orgId, userId = null, deviceId, kind, value }) {
    const d = await getDevice(sql, orgId, deviceId);
    if (!IDENTIFIER_KINDS[kind]) throw new DeviceError('Bilinmeyen kimlik türü');
    const v = normalizeIdentifier(kind, value);
    if (!v) throw new DeviceError(`Geçersiz ${IDENTIFIER_KINDS[kind]}: "${value}"`);
    const conflict = await findIdentifierConflict(sql, orgId, [{ kind, value: v }], d.id);
    if (conflict) throw new DeviceError(conflictMessage(conflict), 409);
    await sql`INSERT INTO device_identifiers (device_id, org_id, kind, value) VALUES (${d.id}, ${orgId}, ${kind}, ${v})
              ON CONFLICT DO NOTHING`;
    await logEvent(sql, { orgId, deviceId: d.id, event: 'identifier_added', userId, details: { kind, value: v } });
}

export async function removeIdentifier(sql = defaultSql, { orgId, userId = null, deviceId, kind, value }) {
    const d = await getDevice(sql, orgId, deviceId);
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM device_identifiers WHERE device_id = ${d.id}`;
    if (n <= 1) throw new DeviceError('Cihazın en az bir kimliği olmalı');
    await sql`DELETE FROM device_identifiers WHERE device_id = ${d.id} AND kind = ${kind} AND value = ${value}`;
    await logEvent(sql, { orgId, deviceId: d.id, event: 'identifier_removed', userId, details: { kind, value } });
}

/** Saha bayrağı (ör. water_taken = "su almış") aç/kapa. */
export async function setFlag(sql = defaultSql, { orgId, userId = null, deviceId, flag, value }) {
    if (!/^[a-z_]{2,40}$/.test(flag)) throw new DeviceError('Geçersiz bayrak');
    const d = await getDevice(sql, orgId, deviceId);
    await sql`UPDATE devices SET flags = jsonb_set(flags, ${[flag]}::text[], ${sql.json(Boolean(value))}), updated_at = now() WHERE id = ${d.id}`;
    await logEvent(sql, { orgId, deviceId: d.id, event: 'flag', locationId: d.location_id, userId, details: { flag, value: Boolean(value) } });
}

export async function setNotes(sql = defaultSql, { orgId, userId = null, deviceId, notes }) {
    const d = await getDevice(sql, orgId, deviceId);
    await sql`UPDATE devices SET notes = ${notes || null}, updated_at = now() WHERE id = ${d.id}`;
    await logEvent(sql, { orgId, deviceId: d.id, event: 'note', locationId: d.location_id, userId, details: { notes } });
}

/**
 * Elle okuma: değer veri hattından geçer (alarmlar, son değer, tüketim hesabı çalışır).
 * @param {string} metric ölçüm kodu (volume, pressure ...)
 */
export async function manualReading(sql = defaultSql, { orgId, userId = null, deviceId, metric, value, ts = null }) {
    const d = await getDevice(sql, orgId, deviceId);
    const catalog = await metricsCatalog();
    if (!catalog.byCode.has(metric)) throw new DeviceError('Bilinmeyen ölçüm türü');
    const v = Number(String(value).replace(',', '.'));
    if (!Number.isFinite(v)) throw new DeviceError('Değer sayı olmalı');
    const when = ts ? new Date(ts) : new Date();
    if (Number.isNaN(when.getTime())) throw new DeviceError('Geçersiz tarih');
    if (when.getTime() > Date.now() + 10 * 60_000) throw new DeviceError('Gelecek tarihli okuma girilemez');
    const [ref] = await sql`SELECT kind, value FROM device_identifiers WHERE device_id = ${d.id} LIMIT 1`;
    if (!ref) throw new DeviceError('Cihazın kimliği yok');
    const stats = await ingest({
        sql, orgId,
        messages: [{ refs: [ref], ts: when.toISOString(), values: { [metric]: v }, raw: { source: 'manual', user_id: userId, metric, value: v } }],
    });
    await logEvent(sql, { orgId, deviceId: d.id, event: 'manual_reading', locationId: d.location_id, userId, details: { metric, value: v, ts: when } });
    return stats;
}

// ── CSV ─────────────────────────────────────────────────────────────

/** Excel (Türkçe) uyumlu CSV: UTF-8 BOM, ";" ayraç, gerektiğinde tırnak. */
export function toCsv(columns, rows) {
    const cell = (v) => {
        if (v === null || v === undefined) return '';
        let s = v instanceof Date ? v.toISOString() : String(v);
        if (/[";\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
        return s;
    };
    const lines = [columns.map((c) => cell(c.label)).join(';')];
    for (const r of rows) lines.push(columns.map((c) => cell(typeof c.value === 'function' ? c.value(r) : r[c.key])).join(';'));
    return '﻿' + lines.join('\r\n') + '\r\n';
}

/** Basit CSV ayrıştırıcı (tırnaklı alanlar dahil); ayraç ilk satırdan tahmin edilir. */
export function parseCsv(text) {
    const src = String(text || '').replace(/^﻿/, '');
    const firstLine = src.split(/\r?\n/, 1)[0] || '';
    const counts = { ';': (firstLine.match(/;/g) || []).length, ',': (firstLine.match(/,/g) || []).length, '\t': (firstLine.match(/\t/g) || []).length };
    const delim = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][1] > 0 ? Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0] : ';';
    const rows = [];
    let row = [], field = '', q = false;
    for (let i = 0; i < src.length; i++) {
        const c = src[i];
        if (q) {
            if (c === '"') { if (src[i + 1] === '"') { field += '"'; i++; } else q = false; }
            else field += c;
        } else if (c === '"') q = true;
        else if (c === delim) { row.push(field); field = ''; }
        else if (c === '\n' || c === '\r') {
            if (c === '\r' && src[i + 1] === '\n') i++;
            row.push(field); field = '';
            if (row.some((x) => x.trim() !== '')) rows.push(row);
            row = [];
        } else field += c;
    }
    row.push(field);
    if (row.some((x) => x.trim() !== '')) rows.push(row);
    return rows;
}

const HEADER_ALIASES = {
    tip_kodu: 'type', tip: 'type', type: 'type', type_code: 'type',
    sayac_no: 'meter_number', 'sayaç_no': 'meter_number', meter_number: 'meter_number', sayacno: 'meter_number',
    kimlik_turu: 'id_kind', 'kimlik_türü': 'id_kind', id_kind: 'id_kind',
    kimlik: 'id_value', id_value: 'id_value', identifier: 'id_value',
    konum_kodu: 'location_code', location_code: 'location_code',
    konum_id: 'location_id', location_id: 'location_id',
    not: 'notes', notlar: 'notes', notes: 'notes',
    seri_no: 'serial', serial: 'serial',
};

/**
 * CSV ile toplu cihaz içe aktarma.
 * Sütunlar: tip_kodu;sayaç_no;kimlik_türü;kimlik;konum_kodu;konum_id;not (başlık satırı zorunlu)
 * @returns {{created:number, reused:number, errors:Array<{line:number, message:string}>}}
 */
export async function importDevicesCsv(sql = defaultSql, { orgId, userId = null, text, defaultTypeId = null }) {
    const rows = parseCsv(text);
    if (rows.length < 2) throw new DeviceError('CSV boş ya da yalnızca başlık satırı var');
    const header = rows[0].map((h) => HEADER_ALIASES[h.trim().toLowerCase().replace(/\s+/g, '_')] ?? null);
    if (!header.includes('type') && !defaultTypeId) throw new DeviceError('Başlıkta "tip_kodu" sütunu yok');
    if (rows.length > 20001) throw new DeviceError('Tek seferde en fazla 20.000 satır içe aktarılabilir');

    const types = await sql`SELECT id, code FROM device_types WHERE org_id IS NULL OR org_id = ${orgId}`;
    const typeByCode = new Map(types.map((t) => [t.code.toLowerCase(), t.id]));
    const report = { created: 0, reused: 0, errors: [] };

    for (let i = 1; i < rows.length; i++) {
        const r = {};
        header.forEach((k, j) => { if (k) r[k] = (rows[i][j] ?? '').trim(); });
        try {
            const typeId = r.type ? typeByCode.get(r.type.toLowerCase()) : defaultTypeId;
            if (!typeId) throw new DeviceError(`Bilinmeyen tip kodu "${r.type}"`);
            let locationId = null;
            if (r.location_id) {
                locationId = parseInt(r.location_id, 10) || null;
            } else if (r.location_code) {
                const [l] = await sql`SELECT id FROM locations WHERE org_id = ${orgId} AND code = ${r.location_code} LIMIT 1`;
                if (!l) throw new DeviceError(`Konum kodu bulunamadı: "${r.location_code}"`);
                locationId = l.id;
            }
            const identifiers = r.id_kind && r.id_value ? [{ kind: r.id_kind.toLowerCase(), value: r.id_value }] : [];
            if (!r.meter_number && !identifiers.length && !r.serial) throw new DeviceError('Sayaç no ya da kimlik gerekli');
            const before = await findIdentifierConflict(sql, orgId,
                buildIdentifiers(await getDeviceType(sql, orgId, typeId), { meterNumber: r.meter_number || null, identifiers, serialNo: r.serial || null }).identifiers);
            await createDevice(sql, {
                orgId, userId, typeId, locationId, meterNumber: r.meter_number || null, identifiers,
                serialNo: r.serial || null, notes: r.notes || null, status: locationId ? 'installed' : 'in_stock',
            });
            if (before) report.reused++; else report.created++;
        } catch (e) {
            report.errors.push({ line: i + 1, message: e.message });
        }
    }
    return report;
}
