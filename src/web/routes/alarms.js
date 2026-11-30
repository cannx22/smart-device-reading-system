// Alarmlar (liste, onay, kapatma) ve alarm kuralları.
import { sql } from '../../db.js';
import { requireRole, audit } from '../auth.js';
import { CATEGORY_LABELS } from '../../core/catalog.js';
import { pager } from '../helpers.js';

export const CONDITIONS = {
    above:        { label: 'Üst sınırı aştı',       unit: 'ölçümün birimi',  help: 'Ölçüm eşiğin ÜSTÜNE çıkınca alarm (ör. basınç > 10 bar).', needsMetric: true },
    below:        { label: 'Alt sınırın altında',   unit: 'ölçümün birimi',  help: 'Ölçüm eşiğin ALTINA düşünce alarm (ör. klor < 0,2 mg/L, pil < %15).', needsMetric: true },
    no_data:      { label: 'Veri gelmiyor',         unit: 'saat',            help: 'Daha önce veri göndermiş cihazdan eşik kadar SAAT veri gelmezse alarm.' },
    flag:         { label: 'Cihaz alarm biti',      unit: '—',               help: 'Cihazın kendi alarm bitleri (kaçak, ters akış, müdahale, pil...) zaten otomatik değerlendirilir; bu kural belgeleme içindir.' },
    night_flow:   { label: 'Gece tüketimi (kaçak şüphesi)', unit: 'm³',      help: 'Gece 02:00–05:00 arası tüketim eşiği (m³) aşarsa alarm. 0,02 m³ = 20 litre.' },
    reverse_flow: { label: 'Ters akış / endeks geriledi', unit: '—',         help: 'Sayaç endeksi gerilerse (günlük tüketim hesabında işaretlenir).' },
};
const SEVERITIES = ['info', 'warning', 'critical'];
const httpError = (msg, code = 400) => Object.assign(new Error(msg), { statusCode: code });

export default async function alarmRoutes(app) {
    app.get('/alarms', { preHandler: requireRole('viewer') }, async (req, reply) => {
        const q = req.query;
        const status = ['open', 'ack', 'closed', 'active', 'all'].includes(q.status) ? q.status : 'active';
        const severity = SEVERITIES.includes(q.severity) ? q.severity : null;
        const category = CATEGORY_LABELS[q.category] ? q.category : null;
        const search = String(q.q || '').trim();
        const where = sql`
            a.org_id = ${req.org.id}
            ${status === 'active' ? sql`AND a.status <> 'closed'` : status === 'all' ? sql`` : sql`AND a.status = ${status}`}
            ${severity ? sql`AND a.severity = ${severity}` : sql``}
            ${category ? sql`AND dt.category = ${category}` : sql``}
            ${search ? sql`AND (a.message ILIKE ${'%' + search + '%'} OR d.serial_no ILIKE ${'%' + search + '%'} OR l.name ILIKE ${'%' + search + '%'})` : sql``}`;
        const [{ total }] = await sql`
            SELECT count(*)::int AS total FROM alarms a
            LEFT JOIN devices d ON d.id = a.device_id LEFT JOIN device_types dt ON dt.id = d.device_type_id
            LEFT JOIN locations l ON l.id = d.location_id WHERE ${where}`;
        const pg = pager(req, total, 50);
        const rows = await sql`
            SELECT a.*, d.serial_no, d.name AS device_name, dt.category, l.id AS location_id, l.name AS location_name,
                   ua.username AS ack_name, uc.username AS closed_name
            FROM alarms a
            LEFT JOIN devices d ON d.id = a.device_id
            LEFT JOIN device_types dt ON dt.id = d.device_type_id
            LEFT JOIN locations l ON l.id = d.location_id
            LEFT JOIN users ua ON ua.id = a.ack_by
            LEFT JOIN users uc ON uc.id = a.closed_by
            WHERE ${where}
            ORDER BY CASE a.status WHEN 'open' THEN 0 WHEN 'ack' THEN 1 ELSE 2 END,
                     CASE a.severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, a.last_seen_at DESC
            LIMIT ${pg.perPage} OFFSET ${pg.offset}`;
        const [counts] = await sql`
            SELECT count(*) FILTER (WHERE status = 'open')::int AS open, count(*) FILTER (WHERE status = 'ack')::int AS ack,
                   count(*) FILTER (WHERE status <> 'closed' AND severity = 'critical')::int AS critical
            FROM alarms WHERE org_id = ${req.org.id}`;
        return reply.render('alarms', { title: 'Alarmlar', rows, pg, counts, status, severity, category, search, CATEGORY_LABELS });
    });

    // Tekil ya da toplu onay / kapatma
    app.post('/alarms/action', { preHandler: requireRole('technician') }, async (req, reply) => {
        let ids = req.body.ids ?? req.body.id ?? [];
        if (!Array.isArray(ids)) ids = [ids];
        ids = ids.map((x) => parseInt(x, 10)).filter(Boolean);
        const act = req.body.action;
        if (!ids.length) return reply.flash('warning', 'Alarm seçilmedi.').redirect(req.body.back || '/alarms');
        let r;
        if (act === 'ack') {
            r = await sql`UPDATE alarms SET status = 'ack', ack_by = ${req.user?.id ?? null}, ack_at = now()
                          WHERE org_id = ${req.org.id} AND id = ANY(${ids}::bigint[]) AND status = 'open'`;
        } else if (act === 'close') {
            r = await sql`UPDATE alarms SET status = 'closed', closed_by = ${req.user?.id ?? null}, closed_at = now()
                          WHERE org_id = ${req.org.id} AND id = ANY(${ids}::bigint[]) AND status <> 'closed'`;
        } else {
            throw httpError('Geçersiz işlem');
        }
        await audit(req, `alarm.${act}`, 'alarm', ids.length === 1 ? ids[0] : null, { ids });
        const back = typeof req.body.back === 'string' && req.body.back.startsWith('/') ? req.body.back : '/alarms';
        return reply.flash('success', `${r.count} alarm ${act === 'ack' ? 'onaylandı' : 'kapatıldı'}.`).redirect(back);
    });

    // ── Kurallar ────────────────────────────────────────────────
    app.get('/alarms/rules', { preHandler: requireRole('operator') }, async (req, reply) => {
        const rules = await sql`
            SELECT r.*, dt.name AS type_name, d.serial_no, d.name AS device_name,
                   (SELECT count(*)::int FROM alarms a WHERE a.rule_id = r.id AND a.status <> 'closed') AS open_alarms
            FROM alarm_rules r
            LEFT JOIN device_types dt ON dt.id = r.device_type_id
            LEFT JOIN devices d ON d.id = r.device_id
            WHERE r.org_id = ${req.org.id} ORDER BY r.enabled DESC, r.name`;
        const metrics = await sql`SELECT code, name, unit FROM metrics ORDER BY id`;
        const types = await sql`SELECT id, name FROM device_types WHERE org_id IS NULL OR org_id = ${req.org.id} ORDER BY name`;
        const editId = parseInt(req.query.edit, 10);
        const edit = editId ? rules.find((r) => r.id === editId) : null;
        return reply.render('alarms-rules', { title: 'Alarm kuralları', rules, metrics, types, edit, CONDITIONS, SEVERITIES });
    });

    app.post('/alarms/rules', { preHandler: requireRole('operator') }, async (req, reply) => {
        const b = req.body;
        const fail = (m) => reply.flash('error', m).redirect('/alarms/rules' + (b.id ? `?edit=${encodeURIComponent(b.id)}` : ''));
        const name = String(b.name || '').trim();
        if (!name) return fail('Kural adı zorunlu.');
        const cond = CONDITIONS[b.condition] ? b.condition : null;
        if (!cond) return fail('Koşul seçin.');
        const metric = String(b.metric_code || '').trim() || null;
        if (CONDITIONS[cond].needsMetric && !metric) return fail('Bu koşul için ölçüm seçilmeli.');
        if (metric) {
            const [m] = await sql`SELECT 1 FROM metrics WHERE code = ${metric}`;
            if (!m) return fail('Bilinmeyen ölçüm.');
        }
        const thrRaw = String(b.threshold ?? '').trim().replace(',', '.');
        const threshold = thrRaw === '' ? null : Number(thrRaw);
        if (thrRaw !== '' && !Number.isFinite(threshold)) return fail('Eşik bir sayı olmalı.');
        if (['above', 'below'].includes(cond) && threshold === null) return fail('Bu koşul için eşik değeri gerekli.');
        const severity = SEVERITIES.includes(b.severity) ? b.severity : 'warning';
        let typeId = null, deviceId = null;
        if (b.scope === 'type') {
            typeId = parseInt(b.device_type_id, 10) || null;
            const [t] = typeId ? await sql`SELECT id FROM device_types WHERE id = ${typeId} AND (org_id IS NULL OR org_id = ${req.org.id})` : [];
            if (!t) return fail('Cihaz tipi seçin.');
        } else if (b.scope === 'device') {
            const ref = String(b.device_ref || '').trim().replace(/^#/, '');
            const [d] = ref ? await sql`
                SELECT id FROM devices WHERE org_id = ${req.org.id}
                  AND (id::text = ${ref} OR lower(serial_no) = lower(${ref})
                       OR id IN (SELECT device_id FROM device_identifiers WHERE org_id = ${req.org.id} AND value = lower(${ref})))
                LIMIT 1` : [];
            if (!d) return fail(`"${ref}" ile cihaz bulunamadı (cihaz no, seri no ya da kimlik girin).`);
            deviceId = d.id;
        }
        const enabled = b.enabled === 'on' || b.enabled === undefined && !b.id;
        const id = parseInt(b.id, 10) || 0;
        if (id) {
            const r = await sql`UPDATE alarm_rules SET name = ${name}, condition = ${cond}, metric_code = ${metric}, threshold = ${threshold},
                                severity = ${severity}, device_type_id = ${typeId}, device_id = ${deviceId}, enabled = ${b.enabled === 'on'}
                                WHERE id = ${id} AND org_id = ${req.org.id}`;
            if (!r.count) throw httpError('Kural bulunamadı', 404);
            await audit(req, 'alarm_rule.update', 'alarm_rule', id);
        } else {
            const [r] = await sql`INSERT INTO alarm_rules (org_id, name, condition, metric_code, threshold, severity, device_type_id, device_id, enabled)
                                  VALUES (${req.org.id}, ${name}, ${cond}, ${metric}, ${threshold}, ${severity}, ${typeId}, ${deviceId}, ${enabled})
                                  RETURNING id`;
            await audit(req, 'alarm_rule.create', 'alarm_rule', r.id, { name, cond });
        }
        return reply.flash('success', 'Kural kaydedildi.').redirect('/alarms/rules');
    });

    app.post('/alarms/rules/:id/toggle', { preHandler: requireRole('operator') }, async (req, reply) => {
        await sql`UPDATE alarm_rules SET enabled = NOT enabled WHERE id = ${parseInt(req.params.id, 10) || 0} AND org_id = ${req.org.id}`;
        await audit(req, 'alarm_rule.toggle', 'alarm_rule', req.params.id);
        return reply.redirect('/alarms/rules');
    });

    app.post('/alarms/rules/:id/delete', { preHandler: requireRole('operator') }, async (req, reply) => {
        const id = parseInt(req.params.id, 10) || 0;
        // Kurala bağlı açık alarmları kapat
        await sql`UPDATE alarms SET status = 'closed', closed_at = now(), closed_by = ${req.user?.id ?? null}
                  WHERE rule_id = ${id} AND org_id = ${req.org.id} AND status <> 'closed'`;
        const r = await sql`DELETE FROM alarm_rules WHERE id = ${id} AND org_id = ${req.org.id}`;
        if (r.count) await audit(req, 'alarm_rule.delete', 'alarm_rule', id);
        return reply.flash('success', 'Kural silindi; bu kuralın açık alarmları kapatıldı.').redirect('/alarms/rules');
    });
}
