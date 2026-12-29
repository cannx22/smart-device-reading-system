// ═══════════════════════════════════════════════════════════════════════
// Esnek HTTP biçimi — "HTTP GET / POST" entegrasyonu bunu kullanır.
// Cihaz hangi biçimde yollarsa yollasın kabul edilir:
//
//   GET  /ingest/TOKEN?imei=861234567890123&volume=12.5&bat=88
//   POST application/json             {"imei":"8612...","volume":12.5}   (düz)  ya da genel JSON biçimi
//   POST x-www-form-urlencoded        imei=8612...&volume=12.5
//   POST text/plain                   imei=8612...&volume=12.5   |  {"imei":...}  |  8612...|07|...|12.5 (ayraçlı)
//   TR Meter (EG800K) satırı          E5,IMEI,ICCID,sayaç no,endeks BCD,...   (bkz. trmeter.js)
//
// Düz nesnede kimlik alanları (imei, iccid, dev_eui, meter_number, serial, id) cihazı bulur;
// diğer alanlar ölçüm olarak eşlenir (volume, index, bat, rssi... — values.js eşlemesi + bağlayıcı alan eşlemesi).
// ═══════════════════════════════════════════════════════════════════════
import { decodeGenericMessage } from './generic-json.js';
import { decodeDelimitedBody } from './delimited.js';
import { findTrmeterLine, decodeTrmeterLine } from './trmeter.js';

const ID_FLAT = {
    imei: 'imei', iccid: 'iccid', dev_eui: 'dev_eui', deveui: 'dev_eui', meter_number: 'meter_number', meter: 'meter_number',
    meter_no: 'meter_number', meterno: 'meter_number', sayac_no: 'meter_number', sayacno: 'meter_number',
    serial: 'serial', serial_no: 'serial', serialno: 'serial', sn: 'serial', id: 'external', device_id: 'external', deviceid: 'external',
};
const TS_KEYS = ['ts', 'time', 'timestamp', 'date', 'datetime'];
const SKIP_KEYS = new Set(['key', 'token', 'event']);

/** Düz (tek seviyeli) bir nesneyi genel JSON mesajına çevirir; zaten genel biçimdeyse dokunmaz. */
export function flatToMessage(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
    if (obj.values || obj.data || obj.series || (obj.device && typeof obj.device === 'object')) return obj;
    const device = {};
    const values = {};
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
        const lk = k.toLowerCase();
        if (SKIP_KEYS.has(lk)) continue;
        if (lk === 'device' && typeof v === 'string') { out.device = v; continue; }
        if (ID_FLAT[lk]) { device[ID_FLAT[lk]] = v; continue; }
        if (TS_KEYS.includes(lk)) { out.ts = v; continue; }
        values[k] = v;
    }
    if (Object.keys(device).length && !out.device) out.device = device;
    return { ...out, values };
}

function isPrintable(s) {
    return !/[\u0000-\u0008\u000e-\u001f�]/.test(s);
}

/**
 * @param {*} body   nesne / dizi / metin / Buffer
 * @param {object} opts  generic-json seçenekleri + textFormat ('auto'|'delimited'), columns, delimiter, mediumFilter
 */
export function decodeFlexBody(body, opts = {}) {
    // Bilinen cihaz satırları (ör. TR Meter "E5,IMEI,...") önce denenir
    const trLine = findTrmeterLine(body);
    if (trLine) return [decodeTrmeterLine(trLine)];
    if (Buffer.isBuffer(body)) {
        const s = body.toString('utf8');
        if (!isPrintable(s)) throw new Error('İkili (binary) veri geldi — bu cihaz için özel çözücü gerekli (ham HEX kaydedildi)');
        body = s;
    }
    if (typeof body === 'string') {
        const t = body.trim();
        if (!t) throw new Error('Gövde boş');
        if (t.startsWith('{') || t.startsWith('[')) {
            try { body = JSON.parse(t); } catch (e) { throw new Error(`JSON bozuk: ${e.message}`); }
        } else if (opts.textFormat === 'delimited') {
            return decodeDelimitedBody(t, opts);
        } else if (/^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(t)) {
            body = Object.fromEntries(new URLSearchParams(t));
        } else {
            throw new Error('Metin çözülemedi (JSON ya da anahtar=değer değil; ayraçlı ise "Düz metin biçimi" = delimited yapın)');
        }
    }
    if (!body || typeof body !== 'object') throw new Error('Gövde çözülemedi');
    const list = Array.isArray(body) ? body : Array.isArray(body.messages) ? body.messages : [body];
    return list.map((m) => decodeGenericMessage(flatToMessage(m), opts));
}
