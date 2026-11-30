// Görünümlerde (EJS) kullanılan yardımcılar — her şablona "h" adıyla verilir.
import { CATEGORY_LABELS, CATEGORY_ICONS, LOCATION_KIND_LABELS, COMM_LABELS, formatValue } from '../core/catalog.js';
import { ROLE_LABELS, hasRole } from './auth.js';

const TZ = 'Europe/Istanbul';

export function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function fmtDate(d, withTime = true) {
    if (!d) return '—';
    const x = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(x.getTime())) return '—';
    return x.toLocaleString('tr-TR', {
        timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric',
        ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}),
    });
}

/** "3 saat önce" gibi göreli zaman */
export function ago(d) {
    if (!d) return 'hiç';
    const s = Math.round((Date.now() - new Date(d).getTime()) / 1000);
    if (s < 60) return 'az önce';
    if (s < 3600) return `${Math.floor(s / 60)} dk önce`;
    if (s < 86400) return `${Math.floor(s / 3600)} saat önce`;
    if (s < 86400 * 60) return `${Math.floor(s / 86400)} gün önce`;
    return fmtDate(d, false);
}

export function num(v, decimals = 0) {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return '—';
    return Number(v).toLocaleString('tr-TR', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

export const COMM_COLORS = { ok: 'success', stale: 'warning', never: 'secondary', error: 'danger' };

export function commBadge(status, message) {
    const c = COMM_COLORS[status] ?? 'secondary';
    return `<span class="badge text-bg-${c}" title="${esc(message || '')}">${esc(COMM_LABELS[status] ?? status)}</span>`;
}

export const SEVERITY_COLORS = { info: 'info', warning: 'warning', critical: 'danger' };
export const SEVERITY_LABELS = { info: 'Bilgi', warning: 'Uyarı', critical: 'Kritik' };
export const DEVICE_STATUS_LABELS = { in_stock: 'Depoda', installed: 'Takılı', faulty: 'Arızalı', removed: 'Söküldü' };
export const LOCATION_STATUS_LABELS = { planned: 'Planlandı', in_progress: 'Devam ediyor', done: 'Tamamlandı', inactive: 'Pasif' };

/** Sayfalama: ?page=N */
export function pager(req, total, perPage = 50) {
    const page = Math.max(1, parseInt(req.query?.page, 10) || 1);
    const pages = Math.max(1, Math.ceil(total / perPage));
    return { page, pages, perPage, offset: (page - 1) * perPage, total };
}

/** Mevcut sorgu parametrelerini koruyarak URL üretir. */
export function qs(req, changes = {}) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...(req.query || {}), ...changes })) {
        if (v !== undefined && v !== null && v !== '') p.set(k, v);
    }
    const s = p.toString();
    return s ? `?${s}` : '';
}

export const helpers = {
    esc, fmtDate, ago, num, commBadge, pager, qs, formatValue, hasRole,
    CATEGORY_LABELS, CATEGORY_ICONS, LOCATION_KIND_LABELS, COMM_LABELS, COMM_COLORS, ROLE_LABELS,
    SEVERITY_COLORS, SEVERITY_LABELS, DEVICE_STATUS_LABELS, LOCATION_STATUS_LABELS,
};
