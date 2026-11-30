// Gateway'ler (LoRaWAN gateway, M-Bus konsantratörü vb.): liste, harita, ekle/düzenle/sil,
// sinyal verisinde görülen ama kayıtlı olmayan gateway'ler için tahmini konum.
import { sql } from '../../db.js';
import { requireRole, audit } from '../auth.js';

const KINDS = { lorawan: 'LoRaWAN gateway', mbus_concentrator: 'M-Bus konsantratörü', nbiot_cell: 'NB-IoT baz istasyonu', other: 'Diğer' };
const httpError = (msg, code = 400) => Object.assign(new Error(msg), { statusCode: code });

function normalizeGatewayId(kind, v) {
    const s = String(v || '').trim();
    if (kind === 'lorawan') {
        const hx = s.replace(/[^0-9a-fA-F]/g, '').toLowerCase();
        if (hx.length !== 16) throw httpError('LoRaWAN gateway kimliği 16 haneli hex olmalı (örn. 34FA40FFFE2DB235).');
        return hx;
    }
    const x = s.toLowerCase().replace(/\s+/g, '');
    if (!x) throw httpError('Kimlik zorunlu.');
    return x;
}

function parseCoord(v, min, max, label) {
    const s = String(v ?? '').trim().replace(',', '.');
    if (s === '') return null;
    const n = Number(s);
    if (!Number.isFinite(n) || n < min || n > max) throw httpError(`${label} geçersiz (${min} … ${max}).`);
    return n;
}

/**
 * Bir gateway kimliği için tahmini konum: onu duyan cihazların konum koordinatlarının
 * doğrusal güç (10^(rssi/10)) ağırlıklı ortalaması; en güçlü 15 cihaz.
 * Cihazın konumunda koordinat yoksa koordinatı olan en yakın üst konum (bina, bölge) kullanılır.
 */
export async function estimateGatewayLocation(orgId, ref) {
    const rows = await sql`
        SELECT lq.rssi, c.latitude, c.longitude
        FROM link_quality lq
        JOIN devices d ON d.id = lq.device_id AND d.org_id = ${orgId}
        JOIN locations l ON l.id = d.location_id
        CROSS JOIN LATERAL (
            SELECT p.latitude, p.longitude
            FROM locations p
            WHERE p.org_id = ${orgId} AND p.latitude IS NOT NULL AND p.longitude IS NOT NULL
              AND (p.id = l.id OR l.path LIKE '%/' || p.id || '/%')
            ORDER BY length(p.path) DESC
            LIMIT 1
        ) c
        WHERE lq.gateway_ref = ${ref} AND lq.rssi IS NOT NULL
        ORDER BY lq.rssi DESC
        LIMIT 15`;
    if (!rows.length) return null;
    let w = 0, la = 0, lo = 0;
    for (const r of rows) {
        const weight = Math.pow(10, r.rssi / 10);
        w += weight; la += r.latitude * weight; lo += r.longitude * weight;
    }
    return { latitude: la / w, longitude: lo / w, samples: rows.length };
}

export default async function gatewayRoutes(app) {
    const view = requireRole('viewer');
    const edit = requireRole('operator');

    app.get('/gateways', { preHandler: view }, async (req, reply) => {
        const org = req.org.id;
        const rows = await sql`
            SELECT g.*, s.devices, s.avg_rssi, s.last_ts
            FROM gateways g
            LEFT JOIN LATERAL (
                SELECT count(*)::int AS devices, round(avg(lq.rssi))::int AS avg_rssi, max(lq.ts) AS last_ts
                FROM link_quality lq JOIN devices d ON d.id = lq.device_id AND d.org_id = ${org}
                WHERE lq.gateway_ref = g.identifier
            ) s ON TRUE
            WHERE g.org_id = ${org}
            ORDER BY g.name, g.identifier`;
        const unknown = await sql`
            SELECT lq.gateway_ref, count(*)::int AS devices, round(avg(lq.rssi))::int AS avg_rssi, max(lq.ts) AS last_ts
            FROM link_quality lq JOIN devices d ON d.id = lq.device_id AND d.org_id = ${org}
            WHERE NOT EXISTS (SELECT 1 FROM gateways g WHERE g.org_id = ${org} AND g.identifier = lq.gateway_ref)
            GROUP BY lq.gateway_ref ORDER BY devices DESC LIMIT 100`;
        return reply.render('gateways', {
            title: 'Gateway\'ler', rows, unknown, KINDS, leaflet: true,
            editRow: req.query.edit ? rows.find((r) => r.id === parseInt(req.query.edit, 10)) : null,
            prefill: req.query.identifier ? { identifier: req.query.identifier } : null,
            scripts: ['/vendor/leaflet/leaflet.js', '/public/gateways.js'],
        });
    });

    app.post('/gateways', { preHandler: edit }, async (req, reply) => {
        const b = req.body;
        const kind = KINDS[b.kind] ? b.kind : 'lorawan';
        try {
            const identifier = normalizeGatewayId(kind, b.identifier);
            const lat = parseCoord(b.latitude, -90, 90, 'Enlem');
            const lng = parseCoord(b.longitude, -180, 180, 'Boylam');
            if ((lat === null) !== (lng === null)) throw httpError('Enlem ve boylam birlikte girilmeli.');
            const id = parseInt(b.id, 10) || 0;
            const [dup] = await sql`SELECT id FROM gateways WHERE org_id = ${req.org.id} AND kind = ${kind} AND identifier = ${identifier} AND id <> ${id}`;
            if (dup) throw httpError('Bu kimlikle bir gateway zaten kayıtlı.');
            if (id) {
                const r = await sql`
                    UPDATE gateways SET kind = ${kind}, identifier = ${identifier}, name = ${String(b.name || '').trim()},
                        latitude = ${lat}, longitude = ${lng}, notes = ${String(b.notes || '').trim() || null},
                        location_source = 'manual'
                    WHERE id = ${id} AND org_id = ${req.org.id}`;
                if (!r.count) throw httpError('Gateway bulunamadı', 404);
                await audit(req, 'gateway.update', 'gateway', id, { identifier });
            } else {
                const [g] = await sql`
                    INSERT INTO gateways (org_id, kind, identifier, name, latitude, longitude, notes, created_by)
                    VALUES (${req.org.id}, ${kind}, ${identifier}, ${String(b.name || '').trim()}, ${lat}, ${lng},
                            ${String(b.notes || '').trim() || null}, ${req.user?.id ?? null})
                    RETURNING id`;
                await audit(req, 'gateway.create', 'gateway', g.id, { identifier });
            }
            return reply.flash('success', 'Gateway kaydedildi.').redirect('/gateways');
        } catch (e) {
            if (!e.statusCode) throw e;
            return reply.flash('error', e.message).redirect('/gateways' + (b.id ? `?edit=${encodeURIComponent(b.id)}` : ''));
        }
    });

    app.post('/gateways/:id/delete', { preHandler: edit }, async (req, reply) => {
        const r = await sql`DELETE FROM gateways WHERE id = ${parseInt(req.params.id, 10) || 0} AND org_id = ${req.org.id} RETURNING identifier`;
        if (r.count) await audit(req, 'gateway.delete', 'gateway', req.params.id, { identifier: r[0].identifier });
        return reply.flash('success', 'Gateway silindi.').redirect('/gateways');
    });

    // Sinyal verisinde görülen kayıtsız gateway'i tahmini konumla ekle
    app.post('/gateways/estimate', { preHandler: edit }, async (req, reply) => {
        const ref = String(req.body.gateway_ref || '').toLowerCase().replace(/[^0-9a-z]/g, '');
        if (!ref) throw httpError('Gateway kimliği yok');
        const est = await estimateGatewayLocation(req.org.id, ref);
        if (!est) return reply.flash('warning', 'Bu gateway\'i duyan cihazların konumlarında koordinat yok; konum tahmin edilemedi. Elle ekleyin.').redirect(`/gateways?identifier=${ref}`);
        const kind = /^[0-9a-f]{16}$/.test(ref) ? 'lorawan' : 'other';
        const [g] = await sql`
            INSERT INTO gateways (org_id, kind, identifier, name, latitude, longitude, location_source, notes, created_by)
            VALUES (${req.org.id}, ${kind}, ${ref}, '', ${est.latitude}, ${est.longitude}, 'estimated',
                    ${`Tahmini konum: ${est.samples} cihazın sinyal ağırlıklı ortalaması`}, ${req.user?.id ?? null})
            ON CONFLICT (org_id, kind, identifier) DO UPDATE
               SET latitude = EXCLUDED.latitude, longitude = EXCLUDED.longitude, location_source = 'estimated'
             WHERE gateways.location_source <> 'manual'
            RETURNING id`;
        await audit(req, 'gateway.estimate', 'gateway', g?.id ?? null, { identifier: ref, ...est });
        return reply.flash('success', `Gateway tahmini konumla eklendi (${est.samples} cihazdan). Gerçek konumu biliyorsanız düzenleyin.`).redirect('/gateways');
    });

    // Kayıtlı (tahmini) gateway'in konumunu yeniden tahmin et
    app.post('/gateways/:id/re-estimate', { preHandler: edit }, async (req, reply) => {
        const [g] = await sql`SELECT * FROM gateways WHERE id = ${parseInt(req.params.id, 10) || 0} AND org_id = ${req.org.id}`;
        if (!g) throw httpError('Gateway bulunamadı', 404);
        const est = await estimateGatewayLocation(req.org.id, g.identifier);
        if (!est) return reply.flash('warning', 'Tahmin için yeterli sinyal/konum verisi yok.').redirect('/gateways');
        await sql`UPDATE gateways SET latitude = ${est.latitude}, longitude = ${est.longitude}, location_source = 'estimated' WHERE id = ${g.id}`;
        await audit(req, 'gateway.estimate', 'gateway', g.id, est);
        return reply.flash('success', `Konum yeniden tahmin edildi (${est.samples} cihaz).`).redirect('/gateways');
    });
}
