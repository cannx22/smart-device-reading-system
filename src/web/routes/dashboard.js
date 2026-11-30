// Ana pano: kurumun genel durumu tek ekranda.
import { sql } from '../../db.js';
import { requireRole } from '../auth.js';

export default async function dashboardRoutes(app) {
    app.get('/', { preHandler: requireRole('viewer') }, async (req, reply) => {
        const org = req.org.id;

        const [totals] = await sql`
            SELECT count(*)::int AS total,
                   count(*) FILTER (WHERE comm_status = 'ok')::int AS ok,
                   count(*) FILTER (WHERE comm_status = 'stale')::int AS stale,
                   count(*) FILTER (WHERE comm_status = 'never')::int AS never,
                   count(*) FILTER (WHERE comm_status = 'error')::int AS error,
                   -- Son 12 saatte İLK KEZ veri gönderen cihazlar (saat başında kayar)
                   count(*) FILTER (WHERE first_seen_at >= date_trunc('hour', now()) - interval '12 hours')::int AS new_active
            FROM devices WHERE org_id = ${org} AND status = 'installed'`;

        const byCategory = await sql`
            SELECT dt.category, count(*)::int AS total,
                   count(*) FILTER (WHERE d.comm_status = 'ok')::int AS ok
            FROM devices d JOIN device_types dt ON dt.id = d.device_type_id
            WHERE d.org_id = ${org} AND d.status = 'installed'
            GROUP BY dt.category ORDER BY total DESC`;

        const [alarmCounts] = await sql`
            SELECT count(*) FILTER (WHERE status = 'open')::int AS open,
                   count(*) FILTER (WHERE status = 'open' AND severity = 'critical')::int AS critical
            FROM alarms WHERE org_id = ${org} AND status <> 'closed'`;

        const recentAlarms = await sql`
            SELECT a.id, a.severity, a.message, a.opened_at, a.status, d.id AS device_id, d.serial_no, l.name AS location_name
            FROM alarms a
            LEFT JOIN devices d ON d.id = a.device_id
            LEFT JOIN locations l ON l.id = d.location_id
            WHERE a.org_id = ${org} AND a.status <> 'closed'
            ORDER BY CASE a.severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, a.opened_at DESC
            LIMIT 8`;

        // Son 30 gün abone su tüketimi (m³)
        const consumption = await sql`
            SELECT dc.day, round(sum(dc.consumption)::numeric, 3)::float AS m3, count(*)::int AS meters
            FROM daily_consumption dc
            JOIN devices d ON d.id = dc.device_id
            JOIN device_types dt ON dt.id = d.device_type_id AND dt.category = 'water_meter'
            JOIN metrics mt ON mt.id = dc.metric_id AND mt.code = 'volume'
            WHERE d.org_id = ${org} AND dc.day >= current_date - 30
            GROUP BY dc.day ORDER BY dc.day`;

        const [progress] = await sql`
            SELECT count(*) FILTER (WHERE kind = 'building')::int AS buildings,
                   count(*) FILTER (WHERE kind = 'building' AND status = 'done')::int AS buildings_done,
                   count(*) FILTER (WHERE kind = 'unit')::int AS units,
                   count(*) FILTER (WHERE kind IN ('pump_station','reservoir','well','treatment_plant','valve_chamber','facility'))::int AS facilities
            FROM locations WHERE org_id = ${org}`;
        const [{ units_with_device }] = await sql`
            SELECT count(DISTINCT d.location_id)::int AS units_with_device
            FROM devices d JOIN locations l ON l.id = d.location_id AND l.kind = 'unit'
            WHERE d.org_id = ${org} AND d.status = 'installed'`;

        const connectors = await sql`
            SELECT id, name, type, enabled, last_status, last_run_at, last_data_at, last_message
            FROM connectors WHERE org_id = ${org} ORDER BY name`;

        return reply.render('dashboard', {
            title: 'Pano', totals, byCategory, alarmCounts, recentAlarms, consumption,
            progress: { ...progress, units_with_device }, connectors,
            scripts: ['/vendor/chartjs/chart.umd.js', '/public/dashboard.js'],
        });
    });
}
