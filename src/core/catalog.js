// Ölçüm kataloğu önbelleği (metrics tablosu nadiren değişir).
import { sql } from '../db.js';

let cache = null;
let loadedAt = 0;

export async function metricsCatalog(force = false) {
    if (!cache || force || Date.now() - loadedAt > 60_000) {
        const rows = await sql`SELECT id, code, name, unit, kind, decimals FROM metrics ORDER BY id`;
        cache = {
            list: rows,
            byCode: new Map(rows.map((r) => [r.code, r])),
            byId: new Map(rows.map((r) => [r.id, r])),
        };
        loadedAt = Date.now();
    }
    return cache;
}

/** Değeri ölçümün ondalık ayarına göre biçimlendirir: 21.29 → "21,290 m³" */
export function formatValue(metric, value, withUnit = true) {
    if (value === null || value === undefined || Number.isNaN(value)) return '—';
    if (metric?.kind === 'state') return Number(value) ? 'Evet' : 'Hayır';
    const s = Number(value).toLocaleString('tr-TR', {
        minimumFractionDigits: metric?.decimals ?? 2,
        maximumFractionDigits: metric?.decimals ?? 2,
    });
    return withUnit && metric?.unit ? `${s} ${metric.unit}` : s;
}

export const CATEGORY_LABELS = {
    water_meter: 'Su sayacı',
    bulk_meter: 'Ana hat / debimetre',
    pressure: 'Basınç',
    level: 'Seviye',
    quality: 'Su kalitesi',
    pump: 'Pompa',
    energy: 'Enerji',
    valve: 'Vana',
    weather: 'Meteoroloji',
    gateway: 'Haberleşme',
    other: 'Diğer',
};

export const CATEGORY_ICONS = {
    water_meter: 'bi-droplet',
    bulk_meter: 'bi-speedometer2',
    pressure: 'bi-speedometer',
    level: 'bi-bar-chart-steps',
    quality: 'bi-eyedropper',
    pump: 'bi-fan',
    energy: 'bi-lightning-charge',
    valve: 'bi-sliders',
    weather: 'bi-cloud-rain',
    gateway: 'bi-router',
    other: 'bi-cpu',
};

export const LOCATION_KIND_LABELS = {
    region: 'Bölge',
    district: 'İlçe',
    neighborhood: 'Mahalle',
    street: 'Sokak',
    building: 'Bina',
    unit: 'Daire / Abone',
    pump_station: 'Pompa istasyonu',
    reservoir: 'Depo',
    well: 'Kuyu',
    treatment_plant: 'Arıtma tesisi',
    valve_chamber: 'Vana odası',
    facility: 'Tesis',
    point: 'Ölçüm noktası',
};

export const COMM_LABELS = {
    ok: 'Veri geliyor',
    stale: 'Veri gecikmiş',
    never: 'Hiç veri yok',
    error: 'Hata',
};
