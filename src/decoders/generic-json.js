// ═══════════════════════════════════════════════════════════════════════
// Genel JSON biçimi — NB-IoT cihazları, M-Bus/wM-Bus ağ geçitleri, data logger'lar,
// operatör IoT platformları ve her türlü dış sistem bu biçimle veri gönderebilir.
// Ayrıntılı açıklama: docs/ENTEGRASYON.md
//
// Tek mesaj:
//   { "device": { "imei": "861234567890123" },        // ya da "imei:8612..." ya da {"dev_eui": ...}
//     "ts": "2026-11-30T10:00:00+03:00",              // isteğe bağlı (yoksa alınma anı)
//     "values": { "volume": 123.456, "battery_pct": 87, "pressure": 3.2 },
//     "rssi": -95 }
// Toplu:   { "messages": [ ...tek mesaj... ] }   veya doğrudan dizi [ ... ]
// Logger:  { "device": ..., "series": [ { "ts": "...", "values": {...} }, ... ] }
//
// "values" içindeki anahtarlar ölçüm kodu olmalı; yaygın farklı adlar
// (index, bat, leak, ...) otomatik eşlenir. Bağlayıcı ayarında ek eşleme verilebilir.
// ═══════════════════════════════════════════════════════════════════════
import { mapValues } from './values.js';

const ID_KEYS = ['dev_eui', 'imei', 'iccid', 'mbus_secondary', 'mbus_primary', 'meter_number', 'serial', 'modbus', 'external'];
const ID_ALIASES = { deveui: 'dev_eui', devEui: 'dev_eui', devEUI: 'dev_eui', meter: 'meter_number', meter_no: 'meter_number',
                     meterNumber: 'meter_number', serial_no: 'serial', serialNumber: 'serial', external_id: 'external', id: 'external' };

function extractRefs(m) {
    const refs = [];
    const add = (kind, value) => { if (value !== undefined && value !== null && value !== '') refs.push({ kind, value: String(value) }); };
    const dev = m.device ?? m.device_id ?? m.deviceId;
    if (typeof dev === 'string') {
        if (dev.includes(':')) {
            const i = dev.indexOf(':');
            add(dev.slice(0, i), dev.slice(i + 1));
        } else {
            add('external', dev);
            add('meter_number', dev);
        }
    } else if (dev && typeof dev === 'object') {
        for (const [k, v] of Object.entries(dev)) add(ID_ALIASES[k] ?? k, v);
    }
    // Üst seviyede verilen kimlikler (imei: ..., dev_eui: ...)
    for (const k of ID_KEYS) if (m[k] !== undefined) add(k, m[k]);
    for (const [alias, kind] of Object.entries(ID_ALIASES)) if (m[alias] !== undefined && alias !== 'id') add(kind, m[alias]);
    return refs.filter((r) => ID_KEYS.includes(r.kind));
}

/** Tek bir JSON mesajını ortak mesaja çevirir. */
export function decodeGenericMessage(m, opts = {}) {
    if (!m || typeof m !== 'object') throw new Error('Mesaj bir JSON nesnesi olmalı');
    const known = opts.known;
    const values = mapValues({ ...(m.values || m.data || {}) }, { aliases: opts.aliases, scale: opts.scale, known });
    // Üst seviyedeki sinyal/pil alanları da kabul edilir
    for (const k of ['rssi', 'snr', 'battery_pct', 'battery_v']) {
        if (m[k] !== undefined && values[k] === undefined) {
            const mv = mapValues({ [k]: m[k] }, { known });
            Object.assign(values, mv);
        }
    }
    const series = Array.isArray(m.series)
        ? m.series.map((s) => ({ ts: s.ts ?? s.time ?? s.timestamp, values: mapValues(s.values || s, { aliases: opts.aliases, scale: opts.scale, known }) }))
        : undefined;
    const msg = {
        refs: extractRefs(m),
        ts: m.ts ?? m.time ?? m.timestamp ?? null,
        values,
        series,
        raw: m,
    };
    if (m.gateways || m.radio) msg.radio = m.radio ?? { gateways: m.gateways };
    if (m.status) msg.comm = { status: m.status, message: m.message ?? null };
    return msg;
}

/** Gövde tek mesaj, {messages:[...]} veya dizi olabilir. */
export function decodeGenericBody(body, opts = {}) {
    let list;
    if (Array.isArray(body)) list = body;
    else if (body && Array.isArray(body.messages)) list = body.messages;
    else list = [body];
    return list.map((m) => decodeGenericMessage(m, opts));
}
