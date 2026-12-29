// ═══════════════════════════════════════════════════════════════════════
// TR Meter "E5" satırı — Quectel EG800K modemli NB-IoT/LTE-M su sayacı.
// Cihaz HTTP POST gövdesine tek satır yazar (form-urlencoded geldiği için
// sunucuda çoğu zaman {"E5,...\r\n": ""} biçiminde, tek anahtarlı nesne olarak görünür):
//
//   E5,866846061358932,8990011629150312491,40041000,00000267,00,00,00,26,363,0,2
//   │  │                │                   │        │        │  │  │  │  │   │ └ vana kontrol durumu (cihaza özel kod)
//   │  │                │                   │        │        │  │  │  │  │   └ sabit 0
//   │  │                │                   │        │        │  │  │  │  └ pil (AT+CBC; 363 → 3,63 V)
//   │  │                │                   │        │        │  │  │  └ sinyal (AT+CSQ 0–31; 99 = bilinmiyor)
//   │  │                │                   │        │        │  └──┴ konum 1 / konum 2
//   │  │                │                   │        │        └ cihaz durumu (Current_State, HEX)
//   │  │                │                   │        └ endeks: BCD, litre  (00000267 → 267 L = 0,267 m³)
//   │  │                │                   └ sayaç no (sID, 8 hane)
//   │  │                └ SIM ICCID
//   │  └ modem IMEI
//   └ paket tipi (E5 = anlık okuma)
//
// "6B" (saatlik geçmiş) paketi henüz çözülmez; ham olarak saklanır.
// ═══════════════════════════════════════════════════════════════════════

const LINE_RE = /^E5,\d{14,16},/;

/**
 * Gövdede bir TR Meter satırı var mı? Varsa satırı (string) döner, yoksa null.
 * Metin, Buffer, tek anahtarlı form nesnesi ({ "E5,...": "" }) ve
 * arşivdeki { values: { "E5,...": "" } } / { text: "E5,..." } biçimlerini tanır.
 */
export function findTrmeterLine(body) {
    if (body === null || body === undefined) return null;
    if (Buffer.isBuffer(body)) body = body.toString('utf8');
    if (typeof body === 'string') {
        const t = body.trim();
        return LINE_RE.test(t) ? t : null;
    }
    if (typeof body !== 'object' || Array.isArray(body)) return null;
    if (typeof body.text === 'string') return findTrmeterLine(body.text);
    if (typeof body.line === 'string') return findTrmeterLine(body.line);
    const obj = body.values && typeof body.values === 'object' && Object.keys(body).length <= 3 ? body.values : body;
    const keys = Object.keys(obj);
    if (keys.length !== 1) return null;
    const k = keys[0];
    const v = obj[k];
    // form-urlencoded: satırın tamamı anahtar olur; satırda "=" varsa devamı değere düşer
    const line = v === '' || v === null || v === undefined ? k : `${k}=${v}`;
    return findTrmeterLine(line);
}

/** CSQ (0–31) → dBm */
function csqToDbm(csq) {
    const n = Number(csq);
    if (!Number.isInteger(n) || n < 0 || n > 31) return null;
    return -113 + 2 * n;
}

/** AT+CBC değeri → volt (363 → 3,63 · 3630 → 3,63) */
function batteryVolts(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return null;
    if (n >= 1000) return Math.round(n) / 1000;
    if (n >= 100) return Math.round(n) / 100;
    return null;
}

/**
 * E5 satırını ortak mesaja çevirir.
 * @returns {{refs, ts, values, raw}}
 */
export function decodeTrmeterLine(line) {
    const f = String(line).trim().split(',').map((s) => s.trim());
    if (f[0] !== 'E5' || f.length < 5) throw new Error('TR Meter satırı tanınmadı (E5,IMEI,ICCID,sayaç no,endeks,...)');
    const [, imei, iccid, meterNo, indexBcd, state, loc1, loc2, csq, battery, , valve] = f;
    if (!/^\d{1,10}$/.test(indexBcd ?? '')) throw new Error(`Endeks alanı BCD değil: ${indexBcd}`);

    // Endeks litre olarak gelir; sistem m³ tutar
    const liters = parseInt(indexBcd, 10);
    const values = { volume: liters / 1000 };
    const rssi = csqToDbm(csq);
    if (rssi !== null) values.rssi = rssi;
    const bv = batteryVolts(battery);
    if (bv !== null) values.battery_v = bv;

    const refs = [];
    if (meterNo && /^[0-9A-Fa-f]{8}$/.test(meterNo)) refs.push({ kind: 'meter_number', value: meterNo });
    if (imei && /^\d{14,16}$/.test(imei)) refs.push({ kind: 'imei', value: imei });

    return {
        refs,
        ts: null,                // pakette zaman yok → alınma anı
        values,
        raw: {
            format: 'trmeter-e5', line,
            imei, iccid, meter_number: meterNo, index_bcd: indexBcd, volume_liters: liters, volume_m3: values.volume,
            state: state ?? null, location: [loc1 ?? null, loc2 ?? null], csq: csq ?? null, battery_raw: battery ?? null,
            valve: valve ?? null,
        },
    };
}
