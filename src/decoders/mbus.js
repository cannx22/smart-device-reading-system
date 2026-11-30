// ═══════════════════════════════════════════════════════════════════════
// M-Bus (EN 13757-3) çözücü — kablolu M-Bus uzun çerçeve ve şifresiz wM-Bus.
//
// Kablolu M-Bus konsantratörleri (ör. sahadaki M-Bus master / data logger)
// sayaçlardan okuduğu ham çerçeveleri HEX olarak bize yollar; bu modül
// çerçeveden kimliği ve ölçümleri çıkarır:
//
//   68 L L 68 | C A CI | ID(4,BCD) Üretici(2) Sürüm Ortam Erişim Durum İmza(2) | kayıtlar... | CS 16
//
// Her kayıt: DIF [DIFE...] VIF [VIFE...] veri. Desteklenen VIF'ler: hacim, enerji,
// güç, debi, sıcaklık, basınç, çalışma süresi, tarih/saat, hata bayrakları.
// Yalnızca anlık (storage 0, tarife 0) değerler ölçüme dönüştürülür.
// ═══════════════════════════════════════════════════════════════════════

export const MEDIUM = {
    0x00: 'other', 0x01: 'oil', 0x02: 'electricity', 0x03: 'gas', 0x04: 'heat', 0x05: 'steam',
    0x06: 'hot_water', 0x07: 'water', 0x08: 'heat_cost_allocator', 0x0a: 'heat_cooling', 0x0c: 'heat',
    0x0d: 'heat_cooling', 0x15: 'hot_water', 0x16: 'cold_water', 0x17: 'dual_water', 0x18: 'pressure',
    0x1b: 'room_sensor', 0x1c: 'gas_detector', 0x28: 'waste_water',
};

/** "68 1F 1F 68 ..." veya Buffer → Buffer */
export function toBuffer(hex) {
    if (Buffer.isBuffer(hex)) return hex;
    const clean = String(hex).replace(/[^0-9a-fA-F]/g, '');
    if (clean.length % 2) throw new Error('HEX uzunluğu tek sayı');
    return Buffer.from(clean, 'hex');
}

/** Üretici kodu (2 bayt) → 3 harf, ör. 0x4024 → "PAD" */
export function manufacturerCode(v) {
    return String.fromCharCode(((v >> 10) & 0x1f) + 64, ((v >> 5) & 0x1f) + 64, (v & 0x1f) + 64);
}

function bcd(buf) {
    // little-endian BCD; en üst yarım bayt 0xF ise negatif
    let s = '';
    for (let i = buf.length - 1; i >= 0; i--) s += buf[i].toString(16).padStart(2, '0');
    let neg = false;
    if (s[0] === 'f') { neg = true; s = s.slice(1); }
    if (!/^\d+$/.test(s)) return null; // geçersiz BCD (ör. "ffffffff" = değer yok)
    const n = parseInt(s, 10);
    return neg ? -n : n;
}

function intLE(buf) {
    if (buf.length === 0) return 0;
    let v = 0n;
    for (let i = buf.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(buf[i]);
    const bits = BigInt(buf.length * 8);
    if (v & (1n << (bits - 1n))) v -= 1n << bits; // iki'ye tümleyen
    return Number(v);
}

function dateG(b) { // 2 bayt tarih
    const day = b[0] & 0x1f, month = b[1] & 0x0f;
    const year = ((b[0] & 0xe0) >> 5) | ((b[1] & 0xf0) >> 1);
    if (!day || !month) return null;
    return { year: 2000 + year, month, day, hour: 0, minute: 0 };
}
function dateF(b) { // 4 bayt tarih-saat
    if (b[0] & 0x80) return null; // geçersiz bayrağı
    const minute = b[0] & 0x3f, hour = b[1] & 0x1f, day = b[2] & 0x1f, month = b[3] & 0x0f;
    const year = ((b[2] & 0xe0) >> 5) | ((b[3] & 0xf0) >> 1);
    if (!day || !month) return null;
    return { year: 2000 + year, month, day, hour, minute };
}

const DATA_LEN = { 0x0: 0, 0x1: 1, 0x2: 2, 0x3: 3, 0x4: 4, 0x5: 4, 0x6: 6, 0x7: 8, 0x8: 0, 0x9: 1, 0xa: 2, 0xb: 3, 0xc: 4, 0xe: 6 };
const TIME_UNIT_H = [1 / 3600, 1 / 60, 1, 24]; // saniye, dakika, saat, gün → saat

/** VIF (+ ilk VIFE) → { metric, factor } veya özel tür */
function describeVif(vif, vifes) {
    const n = vif & 0x7f;
    const pow = (e) => Math.pow(10, e);
    if (vif === 0xfd && vifes.length) {
        const e = vifes[0] & 0x7f;
        if (e === 0x17) return { special: 'error_flags' };
        if (e === 0x0e || e === 0x0f) return { special: 'firmware' };
        return { special: 'unknown' };
    }
    if (vif === 0xfb || vif === 0xff || vif === 0x7c || vif === 0xfc) return { special: 'unknown' };
    if (n <= 0x07) return { metric: 'energy', factor: pow(n - 3) / 1000 };            // Wh → kWh
    if (n >= 0x08 && n <= 0x0f) return { metric: 'energy', factor: pow(n - 8) / 3.6e6 }; // J → kWh
    if (n >= 0x10 && n <= 0x17) return { metric: 'volume', factor: pow(n - 0x10 - 6) };  // m³
    if (n >= 0x20 && n <= 0x23) return { special: 'on_time', factor: TIME_UNIT_H[n & 3] };
    if (n >= 0x24 && n <= 0x27) return { metric: 'operating_hours', factor: TIME_UNIT_H[n & 3] };
    if (n >= 0x28 && n <= 0x2f) return { metric: 'power', factor: pow(n - 0x28 - 3) / 1000 }; // W → kW
    if (n >= 0x38 && n <= 0x3f) return { metric: 'flow', factor: pow(n - 0x38 - 6) };          // m³/h
    if (n >= 0x40 && n <= 0x47) return { metric: 'flow', factor: pow(n - 0x40 - 7) * 60 };     // m³/dk → m³/h
    if (n >= 0x48 && n <= 0x4f) return { metric: 'flow', factor: pow(n - 0x48 - 9) * 3600 };   // m³/s → m³/h
    if (n >= 0x58 && n <= 0x5b) return { metric: 'water_temperature', factor: pow(n - 0x58 - 3) };
    if (n >= 0x5c && n <= 0x5f) return { special: 'return_temperature', factor: pow(n - 0x5c - 3) };
    if (n >= 0x64 && n <= 0x67) return { metric: 'temperature', factor: pow(n - 0x64 - 3) };
    if (n >= 0x68 && n <= 0x6b) return { metric: 'pressure', factor: pow(n - 0x68 - 3) };
    if (n === 0x6c) return { special: 'date' };
    if (n === 0x6d) return { special: 'datetime' };
    if (n === 0x78) return { special: 'fabrication_no' };
    return { special: 'unknown' };
}

/**
 * Değişken veri bloğundaki kayıtları çözer.
 * @returns {Array<{dif, storage, tariff, func, vif, vifes, metric?, special?, value, raw}>}
 */
export function parseRecords(buf, start = 0) {
    const records = [];
    let i = start;
    while (i < buf.length) {
        const dif = buf[i++];
        if (dif === 0x2f) continue;                          // dolgu baytı
        if (dif === 0x0f || dif === 0x1f) break;             // üreticiye özel veri → son
        let storage = (dif >> 6) & 1;
        let tariff = 0;
        const func = (dif >> 4) & 0x03;                       // 0 anlık, 1 max, 2 min, 3 hata durumu
        let ext = dif & 0x80, dIdx = 0;
        while (ext && i < buf.length) {
            const dife = buf[i++];
            storage |= (dife & 0x0f) << (1 + dIdx * 4);
            tariff |= ((dife >> 4) & 0x03) << (dIdx * 2);
            ext = dife & 0x80;
            dIdx++;
        }
        if (i >= buf.length) break;
        const vif = buf[i++];
        const vifes = [];
        let vext = vif & 0x80;
        if (vif === 0x7c || vif === 0xfc) {                   // düz metin VIF: uzunluk + ASCII
            const l = buf[i++];
            i += l;
        }
        while (vext && i < buf.length) {
            const e = buf[i++];
            vifes.push(e);
            vext = e & 0x80;
        }

        const code = dif & 0x0f;
        let len;
        if (code === 0xd) {                                    // değişken uzunluk
            const lvar = buf[i++];
            len = lvar < 0xc0 ? lvar : (lvar & 0x0f);
        } else {
            len = DATA_LEN[code];
        }
        if (len === undefined) break;
        const data = buf.subarray(i, i + len);
        i += len;
        if (data.length < len) break;

        let value = null;
        if (code === 0x5) value = data.readFloatLE(0);
        else if ([0x9, 0xa, 0xb, 0xc, 0xe].includes(code)) value = bcd(data);
        else if (code !== 0xd && len > 0) value = intLE(data);

        const desc = describeVif(vif, vifes);
        const rec = { dif, storage, tariff, func, vif, vifes, value, raw: data.toString('hex'), ...desc };
        if (desc.special === 'date') rec.date = dateG(data);
        if (desc.special === 'datetime') rec.date = len >= 4 ? dateF(data) : null;
        // Birleşik VIFE 0x3C = "yalnızca ters yön" → ters hacim
        if (rec.metric === 'volume' && vifes.some((e) => (e & 0x7f) === 0x3c)) rec.metric = 'volume_reverse';
        if (desc.factor !== undefined && value !== null) rec.scaled = value * desc.factor;
        records.push(rec);
    }
    return records;
}

function round(v, d = 6) {
    const p = Math.pow(10, d);
    return Math.round(v * p) / p;
}

/** Kayıt listesinden ortak ölçüm değerleri ve zaman damgası üretir. */
function recordsToValues(records) {
    const values = {};
    let ts = null;
    for (const r of records) {
        if (r.storage !== 0 || r.tariff !== 0) continue;
        if (r.special === 'datetime' || r.special === 'date') {
            if (r.date && !ts) ts = r.date;
            continue;
        }
        if (r.special === 'error_flags') {
            if (r.value) values.alarm_fault = 1;
            continue;
        }
        if (r.func !== 0 || !r.metric || r.scaled === undefined) continue;
        if (values[r.metric] === undefined) values[r.metric] = round(r.scaled);
    }
    return { values, ts };
}

function tsToIso(d, tzOffset = '+03:00') {
    if (!d) return null;
    const p = (n) => String(n).padStart(2, '0');
    return `${d.year}-${p(d.month)}-${p(d.day)}T${p(d.hour)}:${p(d.minute)}:00${tzOffset}`;
}

/** Durum baytından alarm bitleri */
function statusFlags(status) {
    const v = {};
    if (status & 0x04) v.alarm_battery = 1;
    if (status & 0x18) v.alarm_fault = 1;  // kalıcı / geçici hata
    return v;
}

/**
 * Kablolu M-Bus uzun çerçevesini çözer.
 * @param {string|Buffer} frame HEX
 * @returns {{ id, manufacturer, version, medium, status, accessNo, values, ts, records }}
 */
export function decodeMbusFrame(frame, { tzOffset = '+03:00' } = {}) {
    const b = toBuffer(frame);
    if (b[0] !== 0x68 || b[3] !== 0x68 || b[1] !== b[2]) throw new Error('Geçerli bir M-Bus uzun çerçevesi değil (68 L L 68)');
    const L = b[1];
    if (b.length < L + 6) throw new Error('Çerçeve eksik');
    if (b[L + 5] !== 0x16) throw new Error('Çerçeve sonu (16) bulunamadı');
    let cs = 0;
    for (let i = 4; i < 4 + L; i++) cs = (cs + b[i]) & 0xff;
    if (cs !== b[L + 4]) throw new Error('Sağlama toplamı (checksum) hatalı');

    const ci = b[6];
    const body = b.subarray(7, 4 + L);
    if (ci !== 0x72 && ci !== 0x76) throw new Error(`Desteklenmeyen CI alanı: 0x${ci.toString(16)}`);
    const id = bcd(body.subarray(0, 4));
    const manufacturer = manufacturerCode(body.readUInt16LE(4));
    const version = body[6];
    const mediumCode = body[7];
    const accessNo = body[8];
    const status = body[9];
    const records = parseRecords(body, 12);
    const parsed = recordsToValues(records);
    const values = { ...statusFlags(status), ...parsed.values };
    const ts = parsed.ts;
    return {
        id: id !== null ? String(id).padStart(8, '0') : null,
        manufacturer, version,
        medium: MEDIUM[mediumCode] ?? `0x${mediumCode.toString(16)}`,
        mediumCode, accessNo, status,
        values, ts: tsToIso(ts, tzOffset), records,
    };
}

/**
 * Şifresiz kablosuz M-Bus (wM-Bus, EN 13757-4) çerçevesi:
 *   L C M(2) A: ID(4) Sürüm Tip | CI [kısa başlık: Erişim Durum Yapılandırma(2)] | kayıtlar
 * Şifreli çerçeveler (yapılandırmada mod 5/7) için anahtar gerekir → hata döner.
 */
export function decodeWmbusFrame(frame, { tzOffset = '+03:00' } = {}) {
    const b = toBuffer(frame);
    if (b.length < 12) throw new Error('wM-Bus çerçevesi çok kısa');
    const manufacturer = manufacturerCode(b.readUInt16LE(2));
    const id = bcd(b.subarray(4, 8));
    const version = b[8];
    const mediumCode = b[9];
    const ci = b[10];
    let p = 11, status = 0;
    if (ci === 0x7a) {
        status = b[p + 1];
        const cfg = b.readUInt16LE(p + 2);
        if ((cfg >> 8) & 0x1f) throw new Error('Şifreli wM-Bus çerçevesi — çözmek için AES anahtarı gerekir');
        p += 4;
    } else if (ci === 0x72) {
        status = b[p + 9];
        const cfg = b.readUInt16LE(p + 10);
        if ((cfg >> 8) & 0x1f) throw new Error('Şifreli wM-Bus çerçevesi — çözmek için AES anahtarı gerekir');
        p += 12;
    } else if (ci !== 0x78) {
        throw new Error(`Desteklenmeyen wM-Bus CI alanı: 0x${ci.toString(16)}`);
    }
    // Şifresiz modda veri bloğu 2F 2F ile başlayabilir (dolgu) — parseRecords atlar
    const records = parseRecords(b, p);
    const parsed = recordsToValues(records);
    const values = { ...statusFlags(status), ...parsed.values };
    const ts = parsed.ts;
    return {
        id: id !== null ? String(id).padStart(8, '0') : null,
        manufacturer, version,
        medium: MEDIUM[mediumCode] ?? `0x${mediumCode.toString(16)}`,
        mediumCode, status, values, ts: tsToIso(ts, tzOffset), records,
    };
}

/** Çözülmüş M-Bus sonucunu ortak mesaja çevirir. */
export function mbusToMessage(decoded, extra = {}) {
    const refs = [];
    if (decoded.id) {
        refs.push({ kind: 'mbus_secondary', value: decoded.id + decoded.manufacturer.toLowerCase() });
        refs.push({ kind: 'mbus_secondary', value: decoded.id });
        refs.push({ kind: 'meter_number', value: decoded.id });
    }
    return {
        refs,
        ts: decoded.ts ?? extra.ts ?? null,
        values: decoded.values,
        raw: { protocol: 'mbus', frame: extra.frame ?? null, id: decoded.id, manufacturer: decoded.manufacturer,
               medium: decoded.medium, status: decoded.status, values: decoded.values },
    };
}
