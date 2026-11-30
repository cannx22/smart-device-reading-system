// Harita: binalar (haberleşme durumuna göre renkli), tesisler, gateway'ler,
// alan seçimi ve (operatör+) RSSI ısı haritası.
import { sql } from '../../db.js';
import { requireRole } from '../auth.js';
import {
    mapBuildings, mapFacilities, mapGateways, regionsList,
    signalByBuilding, signalGateways, signalForLocation,
} from '../../core/analytics.js';

const intOrNull = (v) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : null;
};
const normGw = (v) => {
    const s = String(v ?? '').toLowerCase().replace(/[^0-9a-z]/g, '');
    return s || null;
};

export default async function mapRoutes(app) {
    app.get('/map', { preHandler: requireRole('viewer') }, async (req, reply) => {
        const regions = await regionsList(sql, req.org.id);
        return reply.render('map', {
            title: 'Harita', regions, leaflet: true,
            canHeat: ['admin', 'operator'].includes(req.role),
            scripts: ['/vendor/leaflet/leaflet.js', '/public/map.js'],
        });
    });

    app.get('/map/data.json', { preHandler: requireRole('viewer') }, async (req) => {
        const regionId = intOrNull(req.query.region);
        const [buildings, facilities, gateways] = await Promise.all([
            mapBuildings(sql, req.org.id, { regionId }),
            mapFacilities(sql, req.org.id, { regionId }),
            mapGateways(sql, req.org.id),
        ]);
        return {
            buildings: buildings.map((b) => ({
                id: b.id, name: b.name, status: b.status, lat: b.lat, lng: b.lng,
                geometry: b.geometry && ['Polygon', 'MultiPolygon'].includes(b.geometry.type) ? b.geometry : null,
                total: b.total, ok: b.ok, stale: b.stale, never: b.never, error: b.error, water_taken: b.water_taken,
                color: b.color, not_done: b.not_done,
            })),
            facilities,
            gateways,
        };
    });

    app.get('/map/signal.json', { preHandler: requireRole('operator') }, async (req) => {
        const gateway = normGw(req.query.gateway);
        const [buildings, gateways] = await Promise.all([
            signalByBuilding(sql, req.org.id, { gateway }),
            signalGateways(sql, req.org.id),
        ]);
        const [coverage] = await sql`
            SELECT (SELECT count(*)::int FROM devices WHERE org_id = ${req.org.id} AND status = 'installed' AND comm_status IN ('ok', 'stale')) AS reporting,
                   (SELECT count(DISTINCT lq.device_id)::int FROM link_quality lq JOIN devices d ON d.id = lq.device_id WHERE d.org_id = ${req.org.id}) AS with_signal,
                   (SELECT max(lq.ts) FROM link_quality lq JOIN devices d ON d.id = lq.device_id WHERE d.org_id = ${req.org.id}) AS last_ts`;
        return { gateway, buildings, gateways, coverage };
    });

    app.get('/map/signal-block.json', { preHandler: requireRole('operator') }, async (req, reply) => {
        const id = intOrNull(req.query.location_id);
        if (!id) return reply.code(400).send({ error: 'location_id gerekli' });
        return { items: await signalForLocation(sql, req.org.id, id) };
    });
}
