// Farklı üreticilerin farklı alan adlarını ortak ölçüm kodlarına çeviren eşleme.
// Örn. bir NB-IoT sayaç "index" diyor, bir başkası "meter_reading" → ikisi de "volume".
// Bağlayıcı ayarlarında ek "aliases" ve "scale" verilerek genişletilebilir.

export const DEFAULT_ALIASES = {
    volume: ['volume', 'index', 'index_m3', 'meter_reading', 'reading', 'consumption', 'total_volume', 'totalizer', 'vol', 'm3'],
    volume_liters: ['index_litre', 'index_liters', 'liters', 'litres', 'volume_l', 'volume_liters'],   // → volume / 1000
    volume_reverse: ['volume_reverse', 'reverse_volume', 'backflow', 'reverse_index'],
    flow: ['flow', 'flow_rate', 'flowrate', 'q', 'debi'],
    pressure: ['pressure', 'pressure_bar', 'basinc', 'p'],
    level: ['level', 'level_m', 'water_level', 'seviye'],
    level_pct: ['level_pct', 'level_percent', 'fill_pct'],
    chlorine: ['chlorine', 'cl', 'free_chlorine', 'klor'],
    turbidity: ['turbidity', 'ntu'],
    ph: ['ph'],
    conductivity: ['conductivity', 'ec'],
    water_temperature: ['water_temperature', 'water_temp', 'temp_water', 'flow_temperature'],
    temperature: ['temperature', 'temp', 'ambient_temperature'],
    energy: ['energy', 'energy_kwh', 'kwh', 'active_energy'],
    power: ['power', 'power_kw', 'kw', 'active_power'],
    voltage: ['voltage', 'v', 'u'],
    current: ['current', 'i', 'a'],
    power_factor: ['power_factor', 'pf', 'cosphi'],
    frequency: ['frequency', 'hz'],
    operating_hours: ['operating_hours', 'run_hours', 'hours'],
    pump_running: ['pump_running', 'running', 'pump_on', 'motor_on'],
    valve_open: ['valve_open', 'valve', 'valve_state'],
    rain: ['rain', 'rain_mm', 'precipitation'],
    battery_pct: ['battery_pct', 'battery', 'battery_percent', 'bat', 'batt'],
    battery_v: ['battery_v', 'battery_voltage', 'vbat'],
    rssi: ['rssi', 'signal', 'signal_strength'],
    snr: ['snr'],
    alarm_leak: ['alarm_leak', 'leak', 'leakage', 'leak_alarm'],
    alarm_burst: ['alarm_burst', 'burst', 'max_flow_alarm'],
    alarm_reverse_flow: ['alarm_reverse_flow', 'reverse_flow', 'backflow_alarm'],
    alarm_tamper: ['alarm_tamper', 'tamper', 'magnetic', 'magnet', 'cover_open'],
    alarm_battery: ['alarm_battery', 'low_battery', 'battery_low', 'battery_alarm'],
    alarm_dry: ['alarm_dry', 'dry', 'empty_pipe', 'no_water'],
    alarm_fault: ['alarm_fault', 'fault', 'error', 'malfunction'],
};

let reverseIndex = null;
function buildIndex() {
    reverseIndex = new Map();
    for (const [code, names] of Object.entries(DEFAULT_ALIASES)) {
        for (const n of names) reverseIndex.set(n.toLowerCase(), code);
    }
}

/** Bir değeri sayıya çevirir (true/false, "12,5", "on/off" dahil). */
export function toNumber(v) {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    const s = String(v).trim().toLowerCase();
    if (['true', 'on', 'open', 'yes', 'açık', 'acik'].includes(s)) return 1;
    if (['false', 'off', 'closed', 'no', 'kapalı', 'kapali'].includes(s)) return 0;
    const n = Number(s.replace(',', '.'));
    return Number.isFinite(n) ? n : null;
}

/**
 * Serbest anahtarlı bir nesneyi ölçüm kodlarına çevirir.
 * @param {object} obj               ör. { index: 12.5, bat: 88, leak: false }
 * @param {object} [aliases]         ek eşleme { "sayac_endeks": "volume" }
 * @param {object} [scale]           çarpan { "volume": 0.001 }
 * @param {Set<string>} [known]      bilinen ölçüm kodları (bilinmeyenler atılır)
 */
export function mapValues(obj, { aliases = {}, scale = {}, known = null } = {}) {
    if (!reverseIndex) buildIndex();
    const extra = new Map(Object.entries(aliases).map(([k, v]) => [k.toLowerCase(), v]));
    const out = {};
    for (const [key, raw] of Object.entries(obj || {})) {
        if (raw !== null && typeof raw === 'object') continue;
        const k = key.toLowerCase();
        let code = extra.get(k) ?? (known?.has(k) ? k : reverseIndex.get(k));
        if (!code) continue;
        let v = toNumber(raw);
        if (v === null) continue;
        if (code === 'volume_liters') { code = 'volume'; v = v / 1000; }
        if (scale[code] !== undefined) v = v * Number(scale[code]);
        if (known && !known.has(code)) continue;
        out[code] = v;
    }
    return out;
}
