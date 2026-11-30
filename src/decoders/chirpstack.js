// ChirpStack (v4, v3 uyumlu) HTTP entegrasyonu "up" olayını ortak mesaja çevirir.
// Ölçüm değerleri, ChirpStack cihaz profilindeki codec'in ürettiği "object" alanından alınır.
// Polymeter gibi codec'i olmayan cihazlar için ham "data" (base64) arşivlenir.
import { mapValues } from './values.js';

function b64ToHex(s) {
    try { return Buffer.from(String(s), 'base64').toString('hex'); } catch { return null; }
}

export function decodeChirpstackUplink(ev, opts = {}) {
    if (!ev || typeof ev !== 'object') throw new Error('Geçersiz ChirpStack olayı');
    const info = ev.deviceInfo ?? {};
    // v4: deviceInfo.devEui (hex) | v3: devEUI (base64)
    let devEui = info.devEui ?? ev.devEui ?? null;
    if (!devEui && ev.devEUI) devEui = /^[0-9a-fA-F]{16}$/.test(ev.devEUI) ? ev.devEUI : b64ToHex(ev.devEUI);

    const obj = ev.object ?? ev.objectJSON ?? {};
    const decodedObj = typeof obj === 'string' ? safeJson(obj) : obj;
    const values = mapValues(flatten(decodedObj), { aliases: opts.aliases, scale: opts.scale, known: opts.known });

    const rx = Array.isArray(ev.rxInfo) ? ev.rxInfo : [];
    const gateways = rx.map((r) => ({
        id: r.gatewayId ?? r.gatewayID ?? (r.gatewayID && b64ToHex(r.gatewayID)),
        rssi: r.rssi, snr: r.snr ?? r.loRaSNR,
    })).filter((g) => g.id);
    const best = gateways.reduce((a, g) => (a === null || g.rssi > a.rssi ? g : a), null);
    if (best) {
        if (values.rssi === undefined && Number.isFinite(+best.rssi)) values.rssi = +best.rssi;
        if (values.snr === undefined && Number.isFinite(+best.snr)) values.snr = +best.snr;
    }
    const sf = ev.txInfo?.modulation?.lora?.spreadingFactor ?? ev.txInfo?.loRaModulationInfo?.spreadingFactor ?? null;

    const refs = [];
    if (devEui) refs.push({ kind: 'dev_eui', value: devEui });
    if (info.tags?.meter_id) refs.push({ kind: 'meter_number', value: info.tags.meter_id });

    return {
        refs,
        ts: ev.time ?? ev.publishedAt ?? null,
        values,
        radio: gateways.length ? { gateways, sf } : undefined,
        raw: { event: 'up', devEui, fCnt: ev.fCnt, fPort: ev.fPort, data: ev.data ? b64ToHex(ev.data) : null, object: decodedObj,
               rx: gateways, sf, deviceName: info.deviceName ?? ev.deviceName ?? null },
    };
}

function safeJson(s) { try { return JSON.parse(s); } catch { return {}; } }

/** İç içe nesneyi tek seviyeye indirir: {a:{b:1}} → {a_b:1, b:1} (en yaygın codec çıktıları için) */
function flatten(o, prefix = '', out = {}) {
    for (const [k, v] of Object.entries(o || {})) {
        if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
            flatten(v, `${prefix}${k}_`, out);
            for (const [k2, v2] of Object.entries(v)) if (typeof v2 !== 'object' && out[k2] === undefined) out[k2] = v2;
        } else if (!Array.isArray(v)) {
            out[prefix + k] = v;
        }
    }
    return out;
}
