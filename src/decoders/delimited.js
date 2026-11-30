// ═══════════════════════════════════════════════════════════════════════
// Ayraçlı metin çözücü — alanları "|" (ya da ; , gibi) ile ayrılmış düz metin
// gönderen cihazlar için. Örnek (NB-IoT M-Bus okuyucu):
//
//   866207050760812|07|70030910|00007764|00000000|00|0|0|0|0|0
//    IMEI           tür sayaç no endeks   ...
//
// Hangi sıradaki alanın ne olduğu "columns" ayarıyla verilir (aynı ayraçla):
//   imei|medium|meter_number|volume
// Sütun adları:
//   • kimlik türleri: imei, meter_number, mbus_secondary, serial, external, dev_eui, iccid
//   • ölçüm kodları: volume, flow, pressure, battery_pct, ... (metrics kataloğu)
//   • medium: sayaç türü (M-Bus ortam kodu; 07 su, 04 ısı ...)
//   • ts: zaman damgası (yoksa alınma anı)
//   • -  : kullanılmayan alan
// "medium_filter" verilirse (ör. 07) yalnızca o türdeki paketler işlenir, diğerleri yok sayılır.
// ═══════════════════════════════════════════════════════════════════════
import { toNumber } from './values.js';

const ID_KINDS = new Set(['imei', 'meter_number', 'mbus_secondary', 'serial', 'external', 'dev_eui', 'iccid']);

export const DEFAULT_COLUMNS = 'imei|medium|meter_number|volume';

/**
 * @param {string} line            tek paket
 * @param {object} opts
 * @param {string} [opts.columns]  sütun tanımı
 * @param {string} [opts.delimiter='|']
 * @param {string} [opts.mediumFilter] ör. "07"
 * @param {object} [opts.scale]    { volume: 0.01 } gibi çarpanlar
 * @param {Set}    [opts.known]    bilinen ölçüm kodları
 * @returns {object|null} ortak mesaj; filtreye takılırsa null
 */
export function decodeDelimitedLine(line, opts = {}) {
    const delimiter = opts.delimiter || '|';
    const columns = String(opts.columns || DEFAULT_COLUMNS).split(delimiter).map((c) => c.trim());
    const parts = String(line).trim().split(delimiter).map((p) => p.trim());
    if (parts.length < 2) throw new Error(`Alan sayısı yetersiz ("${delimiter}" ile ayrılmış değil mi?)`);

    const ids = [];
    const values = {};
    let medium = null;
    let ts = null;
    columns.forEach((col, i) => {
        const raw = parts[i];
        if (!col || col === '-' || raw === undefined || raw === '') return;
        if (col === 'medium') { medium = raw; return; }
        if (col === 'ts') { ts = raw; return; }
        if (ID_KINDS.has(col)) { ids.push({ kind: col, value: raw }); return; }
        if (opts.known && !opts.known.has(col)) return;
        let v = toNumber(raw);
        if (v === null) return;
        if (opts.scale && opts.scale[col] !== undefined) v *= Number(opts.scale[col]);
        values[col] = v;
    });

    if (opts.mediumFilter) {
        const allowed = String(opts.mediumFilter).split(/[,\s]+/).filter(Boolean);
        if (medium === null || !allowed.includes(medium)) return null;   // başka türde sayaç → yok say
    }

    // Bir modem (IMEI) birden çok sayaç okuyabilir: başka bir kimlik varsa IMEI eşleştirmede
    // kullanılmaz (yanlış sayaca yazılmasın), yalnızca arşivlenir.
    const nonImei = ids.filter((r) => r.kind !== 'imei');
    const refs = nonImei.length ? nonImei : ids;
    return {
        refs,
        ts,
        values,
        raw: { format: 'delimited', line: String(line).trim(), medium, imei: ids.find((r) => r.kind === 'imei')?.value ?? null },
    };
}

/** Gövde birden çok satır içerebilir; filtreye takılanlar atılır. */
export function decodeDelimitedBody(body, opts = {}) {
    const text = Buffer.isBuffer(body) ? body.toString('utf8') : typeof body === 'string' ? body : String(body?.line ?? body?.data ?? '');
    return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
        .map((l) => {
            try { return decodeDelimitedLine(l, opts); } catch (e) { return { refs: [], raw: { line: l }, error: e.message }; }
        })
        .filter(Boolean);
}
