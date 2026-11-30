// Cihaz kimliklerinin tek tip (normalize) hale getirilmesi. Gelen veri ile
// kayıtlı cihaz bu normalize değerler üzerinden eşleşir.

export const IDENTIFIER_KINDS = {
    dev_eui:        'LoRaWAN DevEUI',
    imei:           'IMEI (NB-IoT)',
    iccid:          'ICCID (SIM)',
    mbus_secondary: 'M-Bus ikincil adres',
    mbus_primary:   'M-Bus birincil adres',
    meter_number:   'Sayaç no',
    serial:         'Seri no',
    modbus:         'Modbus (host:port/unit)',
    external:       'Dış sistem kimliği',
};

const hexOnly = (v) => String(v ?? '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
const digitsOnly = (v) => String(v ?? '').replace(/\D/g, '');

/** Kimlik türüne göre değeri normalize eder; geçersizse null döner. */
export function normalizeIdentifier(kind, value) {
    if (value === null || value === undefined) return null;
    const raw = String(value).trim();
    if (!raw) return null;
    switch (kind) {
        case 'dev_eui': {
            const h = hexOnly(raw);
            return h.length === 16 ? h : null;
        }
        case 'imei': {
            const d = digitsOnly(raw);
            return d.length >= 14 && d.length <= 16 ? d : null;
        }
        case 'iccid': {
            const d = digitsOnly(raw);
            return d.length >= 18 && d.length <= 22 ? d : null;
        }
        case 'mbus_secondary':
            // 8 haneli kimlik (+ isteğe bağlı üretici/sürüm/ortam) — harf/rakam dışını at
            return raw.replace(/[^0-9a-zA-Z]/g, '').toLowerCase() || null;
        case 'mbus_primary': {
            const n = parseInt(raw, 10);
            return Number.isInteger(n) && n >= 0 && n <= 250 ? String(n) : null;
        }
        case 'meter_number':
        case 'serial':
            return raw.replace(/\s+/g, '').toLowerCase();
        case 'modbus':
        case 'external':
            return raw.toLowerCase();
        default:
            return null;
    }
}

/**
 * Polymeter / Malatya kuralı: DevEUI = "000019c6" + 8 haneli sayaç no.
 * Sayaç no verilince DevEUI'yi, DevEUI verilince sayaç no'yu türetir.
 */
export function polymeterDevEui(meterNumber) {
    const m = hexOnly(meterNumber);
    return m.length === 8 ? '000019c6' + m : null;
}
export function meterNumberFromDevEui(devEui) {
    const h = hexOnly(devEui);
    return h.length === 16 ? h.slice(-8) : null;
}

/**
 * Gelen "kind:value" veya {kind, value} biçimindeki referansları normalize eder.
 * Geçersiz olanlar atılır.
 */
export function normalizeRefs(refs) {
    const list = Array.isArray(refs) ? refs : [refs];
    const out = [];
    for (const r of list) {
        if (!r) continue;
        let kind, value;
        if (typeof r === 'string') {
            const i = r.indexOf(':');
            if (i <= 0) continue;
            kind = r.slice(0, i);
            value = r.slice(i + 1);
        } else {
            ({ kind, value } = r);
        }
        const v = normalizeIdentifier(kind, value);
        if (v) out.push({ kind, value: v });
    }
    return out;
}
