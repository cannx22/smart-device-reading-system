// BVT Malatya — Polymeter Sayaç Sorgu Servisi cevaplarını ortak mesaja çevirir.
//   metersLastSeen  → durum + endeks + son veri zamanı (toplu, 1000'lik)
//   meterLastPacket → son paketin tamamı: gateway/RSSI, alarm bitleri, vana durumu
import { polymeterDevEui } from '../lib/identifiers.js';

// Servis durumları → haberleşme durumu
export const BVT_STATUS = {
    DATA_RECEIVED: { comm: 'ok', label: 'Sayaç veri gönderiyor' },
    NO_COMMUNICATION: { comm: 'never', label: 'Eklendi, ilk iletişimini kuramadı' },
    JOINED_NO_DATA: { comm: 'never', label: 'Ağa katıldı (join), veri paketi yok' },
    DATA_NOT_PROCESSED: { comm: 'error', label: 'Veri geldi ama işlenmedi (BVT tarafı)' },
    NOT_REGISTERED: { comm: 'error', label: 'Sistemde kayıtlı değil' },
    UNKNOWN: { comm: null, label: 'Durum belirlenemedi (geçici)' },
};

function refsFor(row) {
    const refs = [];
    if (row.devEUI) refs.push({ kind: 'dev_eui', value: row.devEUI });
    if (row.meterNumber) refs.push({ kind: 'meter_number', value: row.meterNumber });
    // Sorguda gönderilen değer (sayaç no ya da DevEUI)
    if (row.meter) {
        const m = String(row.meter);
        if (/^[0-9a-fA-F]{16}$/.test(m)) refs.push({ kind: 'dev_eui', value: m });
        else if (/^[0-9a-fA-F]{8}$/.test(m)) {
            refs.push({ kind: 'meter_number', value: m });
            refs.push({ kind: 'dev_eui', value: polymeterDevEui(m) });
        }
    }
    return refs;
}

/**
 * metersLastSeen satırı → ortak mesaj
 * @param {object} row
 * @param {object} [opts]
 * @param {string} [opts.ignoreBefore] bu tarihten eski okumalar geçersiz sayılır (kampanya başlangıcı)
 */
export function fromLastSeen(row, { ignoreBefore = null } = {}) {
    const st = BVT_STATUS[row.status] ?? BVT_STATUS.UNKNOWN;
    const msg = { refs: refsFor(row), raw: null };
    if (row.status === 'DATA_RECEIVED' && row.lastSeen) {
        if (ignoreBefore && new Date(row.lastSeen) < new Date(ignoreBefore)) {
            msg.comm = { status: 'never', message: `Son veri ${row.lastSeen.slice(0, 10)} — başlangıç tarihinden eski, geçersiz` };
            return msg;
        }
        msg.ts = row.lastSeen;
        msg.values = row.consumption !== null && row.consumption !== undefined ? { volume: Number(row.consumption) } : {};
        msg.comm = { status: 'ok', message: st.label };
        if (!Object.keys(msg.values).length) msg.comm = { status: 'ok', message: st.label };
    } else if (st.comm) {
        msg.comm = { status: st.comm, message: row.message || st.label };
    }
    return msg;
}

const WARNING_MAP = {
    battery_dead: 'alarm_battery',
    reverse_flow: 'alarm_reverse_flow',
    leakage_warning: 'alarm_leak',
    maximum_flow_rate: 'alarm_burst',
    pulse_malfunction: 'alarm_fault',
    valve_malfunction: 'alarm_fault',
};
const PENALTY_MAP = {
    magnetic_affected: 'alarm_tamper',
    meter_cover_opened: 'alarm_tamper',
    battery_cover_opened: 'alarm_tamper',
    fitting_removed: 'alarm_tamper',
    leakage_penalty: 'alarm_leak',
};

/** meterLastPacket cevabı → ortak mesaj (sinyal + alarm bitleri dahil) */
export function fromLastPacket(p, opts = {}) {
    const msg = fromLastSeen(p, opts);
    if (p.status !== 'DATA_RECEIVED' || !msg.ts) return msg;
    const dec = p.decoded || {};
    const values = { ...(msg.values || {}) };

    const setMax = (code, v) => { values[code] = Math.max(values[code] ?? 0, v); };
    for (const [bit, code] of Object.entries(WARNING_MAP)) {
        if (dec.warning_bits && bit in dec.warning_bits) setMax(code, String(dec.warning_bits[bit]) === '1' ? 1 : 0);
    }
    for (const [bit, code] of Object.entries(PENALTY_MAP)) {
        if (dec.penalty_bits && bit in dec.penalty_bits) setMax(code, String(dec.penalty_bits[bit]) === '1' ? 1 : 0);
    }
    if (dec.meter_status_bits && 'ValveStatus' in dec.meter_status_bits) {
        values.valve_open = String(dec.meter_status_bits.ValveStatus) === '1' ? 1 : 0;
    }
    if (dec.battery_mv !== null && dec.battery_mv !== undefined) values.battery_v = Number(dec.battery_mv) / 1000;

    const gateways = (p.gateways || []).map((g) => ({ id: g.gatewayID, rssi: g.rssi, snr: g.snr }));
    const best = gateways.reduce((a, g) => (a === null || g.rssi > a.rssi ? g : a), null);
    if (best) {
        values.rssi = best.rssi;
        if (best.snr !== null && best.snr !== undefined) values.snr = best.snr;
    }
    msg.values = values;
    msg.radio = gateways.length ? { gateways, sf: p.spreadingFactor ?? null } : undefined;
    msg.raw = {
        source: 'bvt.meterLastPacket', meter: p.meter, status: p.status, lastSeen: p.lastSeen,
        consumption: p.consumption, fCnt: p.fCnt, sf: p.spreadingFactor, frequency: p.frequency,
        rawPayload: p.rawPayload, gateways: p.gateways, decoded: p.decoded,
    };
    return msg;
}
