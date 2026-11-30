// ═══════════════════════════════════════════════════════════════════════
// RAPORLAR — her rapor: filtreler + (isteğe bağlı) grafik + bir veya daha çok
// tablo bölümü. ?format=csv ile ilk (veya ?section=N) bölüm Excel uyumlu CSV iner.
// Yeni rapor eklemek: REPORTS nesnesine bir giriş eklemek yeterli.
// ═══════════════════════════════════════════════════════════════════════
import { sql } from '../../db.js';
import { requireRole } from '../auth.js';
import { CATEGORY_LABELS } from '../../core/catalog.js';
import {
    parseDay, defaultRange, dailyConsumption, consumptionGrouped, newActive, noDataDevices, unreadByBuilding,
    nightFlow, anomalies, weakSignalDevices, signalGateways, installationProgress, toCsv, isoDay,
} from '../../core/analytics.js';

const COMM = { ok: 'Veri geliyor', stale: 'Gecikmiş', never: 'Hiç veri yok', error: 'Hata' };
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const deviceLink = (r) => `/devices/${r.id}`;
const locLink = (r) => (r.location_id ? `/locations/${r.location_id}` : null);

const REPORTS = {
    consumption: {
        title: 'Tüketim',
        icon: 'bi-droplet',
        description: 'Sayaç endeks farklarından hesaplanan günlük tüketimin seçilen döneme ve gruplamaya göre toplamı.',
        filters: (q) => {
            const r = defaultRange(30);
            return [
                { name: 'from', label: 'Başlangıç', type: 'date', value: parseDay(q.from, r.from) },
                { name: 'to', label: 'Bitiş', type: 'date', value: parseDay(q.to, r.to) },
                { name: 'group', label: 'Gruplama', type: 'select', value: q.group || 'region',
                  options: [['region', 'Bölge'], ['building', 'Bina'], ['category', 'Cihaz türü'], ['day', 'Gün'], ['device', 'Cihaz']] },
            ];
        },
        async build(orgId, f) {
            const [grouped, daily, top] = await Promise.all([
                consumptionGrouped(sql, orgId, { from: f.from, to: f.to, group: f.group }),
                dailyConsumption(sql, orgId, { from: f.from, to: f.to, category: null }),
                consumptionGrouped(sql, orgId, { from: f.from, to: f.to, group: 'device', limit: 20 }),
            ]);
            const total = daily.reduce((s, r) => s + (r.m3 || 0), 0);
            const groupLabel = { region: 'Bölge', building: 'Bina', category: 'Cihaz türü', day: 'Gün', device: 'Cihaz' }[f.group] ?? 'Grup';
            const groupCols = f.group === 'day'
                ? [{ key: 'day', label: 'Gün', format: 'day' }, { key: 'm3', label: 'Tüketim (m³)', format: 'num3', align: 'end' }, { key: 'devices', label: 'Cihaz', format: 'int', align: 'end' }]
                : [
                    { key: 'label', label: groupLabel, value: (r) => (f.group === 'category' ? CATEGORY_LABELS[r.label] ?? r.label : r.label),
                      link: f.group === 'device' ? (r) => `/devices/${r.key}` : f.group === 'category' ? null : (r) => `/locations/${r.key}` },
                    ...(f.group === 'device' ? [{ key: 'path', label: 'Konum', wrap: true }] : []),
                    { key: 'm3', label: 'Tüketim (m³)', format: 'num3', align: 'end' },
                    { key: 'devices', label: 'Cihaz', format: 'int', align: 'end' },
                    { key: 'share', label: 'Pay %', value: (r) => pct(r.m3 || 0, total), format: 'num1', align: 'end' },
                ];
            return {
                summary: [
                    { label: 'Toplam tüketim', value: total, format: 'num3', unit: 'm³' },
                    { label: 'Gün sayısı', value: daily.length, format: 'int' },
                    { label: 'Günlük ortalama', value: daily.length ? total / daily.length : 0, format: 'num3', unit: 'm³' },
                ],
                chart: daily.length ? { type: 'bar', label: 'Günlük tüketim (m³)', labels: daily.map((r) => r.day), values: daily.map((r) => r.m3) } : null,
                sections: [
                    { title: `${groupLabel} bazında tüketim`, csv: 'tuketim', columns: groupCols, rows: grouped },
                    { title: 'En çok tüketen 20 cihaz', csv: 'en-cok-tuketen', columns: [
                        { key: 'label', label: 'Cihaz', link: (r) => `/devices/${r.key}` },
                        { key: 'path', label: 'Konum', wrap: true },
                        { key: 'm3', label: 'Tüketim (m³)', format: 'num3', align: 'end' },
                        { key: 'days', label: 'Gün', format: 'int', align: 'end' },
                    ], rows: top },
                ],
            };
        },
    },

    'new-active': {
        title: 'Yeni aktif cihazlar',
        icon: 'bi-lightning-charge',
        description: 'İlk kez veri gönderen cihazlar. "Son 12 saat" saat başında kayan bir penceredir (ör. 14:00\'te 02:00 öncesi düşer).',
        filters: (q) => [
            { name: 'window', label: 'Dönem', type: 'select', value: q.window || '12h',
              options: [['12h', 'Son 12 saat'], ['24h', 'Son 24 saat'], ['7d', 'Son 7 gün'], ['all', 'Tümü']] },
        ],
        async build(orgId, f) {
            const rows = await newActive(sql, orgId, { window: f.window });
            return {
                summary: [{ label: 'İlk kez veri gönderen', value: rows.length, format: 'int' }],
                sections: [{ title: 'Cihazlar (en yeni üstte)', csv: 'yeni-aktif', columns: [
                    { key: 'first_seen_at', label: 'İlk veri', format: 'date' },
                    { key: 'label', label: 'Cihaz', link: deviceLink },
                    { key: 'type_name', label: 'Tür' },
                    { key: 'path', label: 'Konum', link: locLink, wrap: true },
                    { key: 'comm_status', label: 'Durum', value: (r) => COMM[r.comm_status] ?? r.comm_status },
                    { key: 'last_seen_at', label: 'Son veri', format: 'date' },
                ], rows }],
            };
        },
    },

    'no-data': {
        title: 'Veri gelmeyen cihazlar',
        icon: 'bi-wifi-off',
        description: 'Takılı olup süresi içinde veri göndermeyen (gecikmiş), hiç veri göndermemiş veya hatalı cihazlar.',
        filters: (q) => [
            { name: 'status', label: 'Durum', type: 'select', value: q.status || '',
              options: [['', 'Tümü'], ['stale', 'Gecikmiş'], ['never', 'Hiç veri yok'], ['error', 'Hata']] },
        ],
        async build(orgId, f) {
            const [devices, buildings] = await Promise.all([
                noDataDevices(sql, orgId, { status: f.status || null }),
                unreadByBuilding(sql, orgId, { limit: 300 }),
            ]);
            const count = (s) => devices.filter((d) => d.comm_status === s).length;
            return {
                summary: [
                    { label: 'Toplam', value: devices.length, format: 'int' },
                    { label: 'Gecikmiş', value: count('stale'), format: 'int' },
                    { label: 'Hiç veri yok', value: count('never'), format: 'int' },
                    { label: 'Hata', value: count('error'), format: 'int' },
                ],
                sections: [
                    { title: 'Cihazlar', csv: 'veri-gelmeyen', columns: [
                        { key: 'label', label: 'Cihaz', link: deviceLink },
                        { key: 'type_name', label: 'Tür' },
                        { key: 'path', label: 'Konum', link: locLink, wrap: true },
                        { key: 'comm_status', label: 'Durum', value: (r) => COMM[r.comm_status] ?? r.comm_status },
                        { key: 'last_seen_at', label: 'Son veri', format: 'date' },
                        { key: 'comm_message', label: 'Açıklama', wrap: true },
                    ], rows: devices },
                    { title: 'Bina bazında okunmayan oranı (en kötü 300)', csv: 'bina-okunmayan', columns: [
                        { key: 'name', label: 'Bina', link: (r) => `/locations/${r.id}` },
                        { key: 'path', label: 'Konum', wrap: true },
                        { key: 'total', label: 'Cihaz', format: 'int', align: 'end' },
                        { key: 'unread', label: 'Okunmayan', format: 'int', align: 'end' },
                        { key: 'unread_pct', label: 'Okunmayan %', format: 'num1', align: 'end' },
                    ], rows: buildings },
                ],
            };
        },
    },

    'night-flow': {
        title: 'Gece tüketimi (kaçak şüphesi)',
        icon: 'bi-moon-stars',
        description: 'Seçilen günün gecesi 02:00–05:00 arasında eşiğin üzerinde tüketim yapan sayaçlar. Gece sürekli tüketim çoğunlukla tesisat kaçağına işaret eder.',
        filters: (q) => [
            { name: 'day', label: 'Gün', type: 'date', value: parseDay(q.day, isoDay(Date.now())) },
            { name: 'threshold', label: 'Eşik (litre)', type: 'number', value: Number(q.threshold) > 0 ? Number(q.threshold) : 10 },
        ],
        async build(orgId, f) {
            const rows = await nightFlow(sql, orgId, { thresholdL: f.threshold, day: f.day });
            return {
                summary: [
                    { label: 'Şüpheli sayaç', value: rows.length, format: 'int' },
                    { label: 'Toplam gece tüketimi', value: rows.reduce((s, r) => s + r.liters, 0), format: 'num1', unit: 'L' },
                ],
                sections: [{ title: 'Sayaçlar (en yüksek üstte)', csv: 'gece-tuketimi', columns: [
                    { key: 'label', label: 'Sayaç', link: deviceLink },
                    { key: 'path', label: 'Konum', link: locLink, wrap: true },
                    { key: 'liters', label: '02–05 tüketim (L)', format: 'num1', align: 'end' },
                    { key: 'samples', label: 'Okuma', format: 'int', align: 'end' },
                ], rows }],
                note: 'Bu rapor için sayacın gece en az 2 okuma göndermesi gerekir (saatlik/sık veri gönderen sayaçlar).',
            };
        },
    },

    anomalies: {
        title: 'Anormallikler',
        icon: 'bi-exclamation-triangle',
        description: 'Endeksi geriye giden, veri gönderdiği halde hiç tüketim görünmeyen ve alışılmışın çok üstünde tüketen sayaçlar.',
        filters: (q) => [
            { name: 'days', label: 'Son kaç gün', type: 'number', value: Math.min(90, Math.max(1, parseInt(q.days, 10) || 7)) },
            { name: 'factor', label: 'Aşırı tüketim katsayısı', type: 'number', value: Number(q.factor) > 1 ? Number(q.factor) : 5 },
        ],
        async build(orgId, f) {
            const a = await anomalies(sql, orgId, { days: f.days, spikeFactor: f.factor });
            return {
                summary: [
                    { label: 'Ters endeks', value: a.reverse.length, format: 'int' },
                    { label: 'Sıfır tüketim', value: a.zero.length, format: 'int' },
                    { label: 'Aşırı tüketim', value: a.spikes.length, format: 'int' },
                ],
                sections: [
                    { title: 'Endeksi geriye giden (ters akış / değişim / okuma hatası)', csv: 'ters-endeks', columns: [
                        { key: 'label', label: 'Sayaç', link: deviceLink }, { key: 'path', label: 'Konum', link: locLink, wrap: true },
                        { key: 'day', label: 'Gün', format: 'day' }, { key: 'start_value', label: 'Önceki', format: 'num3', align: 'end' },
                        { key: 'end_value', label: 'Son', format: 'num3', align: 'end' },
                    ], rows: a.reverse },
                    { title: 'Veri geliyor ama tüketim yok (boş daire / takılı sayaç / ters montaj)', csv: 'sifir-tuketim', columns: [
                        { key: 'label', label: 'Sayaç', link: deviceLink }, { key: 'path', label: 'Konum', link: locLink, wrap: true },
                        { key: 'days', label: 'Gün', format: 'int', align: 'end' }, { key: 'index', label: 'Endeks (m³)', format: 'num3', align: 'end' },
                        { key: 'last_seen_at', label: 'Son veri', format: 'date' },
                    ], rows: a.zero },
                    { title: `Alışılmışın ${f.factor} katından fazla tüketen günler`, csv: 'asiri-tuketim', columns: [
                        { key: 'label', label: 'Sayaç', link: deviceLink }, { key: 'path', label: 'Konum', link: locLink, wrap: true },
                        { key: 'day', label: 'Gün', format: 'day' }, { key: 'consumption', label: 'Tüketim (m³)', format: 'num3', align: 'end' },
                        { key: 'avg_prev', label: 'Önceki ort. (m³)', format: 'num3', align: 'end' },
                    ], rows: a.spikes },
                ],
            };
        },
    },

    signal: {
        title: 'Sinyal ve kapsama',
        icon: 'bi-reception-3',
        description: 'Gateway başına duyulan cihaz sayısı ve sinyal kalitesi; en iyi sinyali eşiğin altında kalan cihazlar.',
        filters: (q) => [
            { name: 'threshold', label: 'Zayıf sinyal eşiği (dBm)', type: 'number', value: Number.isFinite(parseInt(q.threshold, 10)) ? parseInt(q.threshold, 10) : -120 },
        ],
        async build(orgId, f) {
            const [gws, weak] = await Promise.all([signalGateways(sql, orgId), weakSignalDevices(sql, orgId, { threshold: f.threshold })]);
            return {
                summary: [
                    { label: 'Görülen gateway', value: gws.length, format: 'int' },
                    { label: 'Kayıtlı olmayan', value: gws.filter((g) => !g.gateway_id).length, format: 'int' },
                    { label: 'Zayıf sinyalli cihaz', value: weak.length, format: 'int' },
                ],
                chart: gws.length ? { type: 'bar', label: 'Duyulan cihaz', labels: gws.slice(0, 30).map((g) => g.name || g.gateway_ref.toUpperCase()), values: gws.slice(0, 30).map((g) => g.devices) } : null,
                sections: [
                    { title: 'Gateway\'ler', csv: 'gateway-kapsama', columns: [
                        { key: 'gateway_ref', label: 'Gateway', value: (r) => r.gateway_ref.toUpperCase(), mono: true },
                        { key: 'name', label: 'Ad', value: (r) => r.name || (r.gateway_id ? '' : 'kayıtlı değil') },
                        { key: 'devices', label: 'Cihaz', format: 'int', align: 'end' },
                        { key: 'avg_rssi', label: 'Ort. RSSI', format: 'int', align: 'end' },
                        { key: 'min_rssi', label: 'En kötü', format: 'int', align: 'end' },
                        { key: 'avg_snr', label: 'Ort. SNR', format: 'num1', align: 'end' },
                        { key: 'last_ts', label: 'Son', format: 'date' },
                    ], rows: gws },
                    { title: `En iyi RSSI'si ${f.threshold} dBm altında olan cihazlar`, csv: 'zayif-sinyal', columns: [
                        { key: 'label', label: 'Cihaz', link: deviceLink }, { key: 'path', label: 'Konum', link: locLink, wrap: true },
                        { key: 'rssi', label: 'En iyi RSSI', format: 'int', align: 'end' }, { key: 'snr', label: 'SNR', format: 'num1', align: 'end' },
                        { key: 'gateways', label: 'Duyan gateway', format: 'int', align: 'end' }, { key: 'ts', label: 'Ölçüm', format: 'date' },
                    ], rows: weak },
                ],
            };
        },
    },

    installation: {
        title: 'Montaj ilerlemesi',
        icon: 'bi-tools',
        description: 'Bölge veya bina bazında daire sayısı, sayaç takılan daire, veri gelen daire ve tamamlanan bina oranları.',
        filters: (q) => [
            { name: 'level', label: 'Düzey', type: 'select', value: q.level === 'building' ? 'building' : 'region',
              options: [['region', 'Bölge'], ['building', 'Bina']] },
        ],
        async build(orgId, f) {
            const rows = (await installationProgress(sql, orgId, { level: f.level })).map((r) => ({
                ...r,
                device_pct: pct(r.units_with_device, r.units),
                reporting_pct: pct(r.units_reporting, r.units_with_device),
                done_pct: pct(r.buildings_done, r.buildings),
            }));
            const sum = (k) => rows.reduce((s, r) => s + (r[k] || 0), 0);
            return {
                summary: [
                    { label: 'Daire', value: sum('units'), format: 'int' },
                    { label: 'Sayaçlı daire', value: sum('units_with_device'), format: 'int' },
                    { label: 'Veri gelen', value: sum('units_reporting'), format: 'int' },
                    { label: 'Tamamlanan bina', value: `${sum('buildings_done')} / ${sum('buildings')}` },
                ],
                sections: [{ title: f.level === 'building' ? 'Binalar' : 'Bölgeler', csv: 'montaj', columns: [
                    { key: 'name', label: f.level === 'building' ? 'Bina' : 'Bölge', link: (r) => `/locations/${r.id}` },
                    ...(f.level === 'region' ? [{ key: 'buildings', label: 'Bina', format: 'int', align: 'end' },
                        { key: 'done_pct', label: 'Tamamlanan %', format: 'num1', align: 'end' }] : [{ key: 'status', label: 'Durum' }]),
                    { key: 'units', label: 'Daire', format: 'int', align: 'end' },
                    { key: 'units_with_device', label: 'Sayaçlı', format: 'int', align: 'end' },
                    { key: 'device_pct', label: 'Sayaçlı %', format: 'num1', align: 'end', bar: true },
                    { key: 'units_reporting', label: 'Veri gelen', format: 'int', align: 'end' },
                    { key: 'reporting_pct', label: 'Veri gelen %', format: 'num1', align: 'end', bar: true },
                ], rows }],
            };
        },
    },
};

/** Sütun değerini düz değer olarak döndürür (CSV için) */
function plain(col, row) {
    const v = typeof col.value === 'function' ? col.value(row) : row[col.key];
    if (col.format === 'day' && v) return String(v).slice(0, 10);
    return v;
}

export default async function reportRoutes(app) {
    app.get('/reports', { preHandler: requireRole('viewer') }, async (req, reply) => {
        const list = Object.entries(REPORTS).map(([key, r]) => ({ key, title: r.title, icon: r.icon, description: r.description }));
        return reply.render('reports', { title: 'Raporlar', reports: list });
    });

    app.get('/reports/:key', { preHandler: requireRole('viewer') }, async (req, reply) => {
        const r = REPORTS[req.params.key];
        if (!r) return reply.code(404).render('error', { title: 'Bulunamadı', message: 'Böyle bir rapor yok.' });
        const filters = r.filters(req.query);
        const f = Object.fromEntries(filters.map((x) => [x.name, x.value]));
        const result = await r.build(req.org.id, f);

        if (req.query.format === 'csv') {
            const idx = Math.min(result.sections.length - 1, Math.max(0, parseInt(req.query.section, 10) || 0));
            const s = result.sections[idx];
            const csv = toCsv(s.columns.map((c) => ({ label: c.label, value: (row) => plain(c, row) })), s.rows);
            const name = `${s.csv || req.params.key}-${isoDay(Date.now())}.csv`;
            return reply.header('Content-Type', 'text/csv; charset=utf-8')
                .header('Content-Disposition', `attachment; filename="${name}"`).send(csv);
        }
        return reply.render('report', {
            title: r.title, key: req.params.key, report: r, filters, result,
            scripts: result.chart ? ['/vendor/chartjs/chart.umd.js', '/public/reports.js'] : [],
        });
    });
}
