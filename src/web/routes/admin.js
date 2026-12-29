// Yönetim: kullanıcılar, API anahtarları, cihaz tipleri, kurum ayarları,
// kurumlar (platform yöneticisi), denetim günlüğü, sistem durumu.
import { sql } from '../../db.js';
import { requireRole, requireSuperadmin, audit, hashPassword, ROLE_LABELS } from '../auth.js';
import { createUser, createOrganization } from '../../core/orgs.js';
import { randomToken, sha256 } from '../../lib/crypto.js';
import { SYSTEM_JOBS, runSystemJob } from '../../core/jobs.js';
import { CATEGORY_LABELS } from '../../core/catalog.js';

const ROLES = Object.keys(ROLE_LABELS);
const PROTOCOLS = ['lorawan', 'nbiot', 'mbus', 'wmbus', 'modbus', 'mqtt', 'http', 'manual', 'other'];
const DECODERS = ['generic-json', 'chirpstack', 'mbus', 'polymeter-bvt'];
const TIMEZONES = ['Europe/Istanbul', 'Europe/London', 'Europe/Berlin', 'Asia/Baku', 'UTC'];
const httpError = (msg, code = 400) => Object.assign(new Error(msg), { statusCode: code });

export default async function adminRoutes(app) {
    const admin = requireRole('admin');
    const back = (reply, path, type, msg) => reply.flash(type, msg).redirect(path);

    app.get('/admin', { preHandler: admin }, async (req, reply) => reply.redirect('/admin/users'));

    // ── a) Kullanıcılar ─────────────────────────────────────────
    app.get('/admin/users', { preHandler: admin }, async (req, reply) => {
        const users = await sql`
            SELECT u.id, u.username, u.full_name, u.email, u.active, u.is_superadmin, u.last_login_at, m.role::text AS role, m.created_at AS joined_at
            FROM memberships m JOIN users u ON u.id = m.user_id
            WHERE m.org_id = ${req.org.id}
            ORDER BY CASE m.role WHEN 'admin' THEN 0 WHEN 'operator' THEN 1 WHEN 'technician' THEN 2 ELSE 3 END, u.full_name, u.username`;
        return reply.render('admin-users', { title: 'Kullanıcılar', tab: 'users', users, ROLES, ROLE_LABELS });
    });

    app.post('/admin/users', { preHandler: admin }, async (req, reply) => {
        const b = req.body;
        const role = ROLES.includes(b.role) ? b.role : 'viewer';
        const username = String(b.username || '').trim();
        if (!/^[a-zA-Z0-9._@-]{3,60}$/.test(username)) return back(reply, '/admin/users', 'error', 'Kullanıcı adı 3-60 karakter; harf, rakam ve . _ @ - içerebilir.');
        const [existing] = await sql`SELECT id FROM users WHERE lower(username) = lower(${username})`;
        if (b.mode === 'existing') {
            if (!existing) return back(reply, '/admin/users', 'error', `"${username}" adlı kullanıcı bulunamadı.`);
            await sql`INSERT INTO memberships (user_id, org_id, role) VALUES (${existing.id}, ${req.org.id}, ${role})
                      ON CONFLICT (user_id, org_id) DO UPDATE SET role = EXCLUDED.role`;
            await audit(req, 'membership.add', 'user', existing.id, { role });
            return back(reply, '/admin/users', 'success', `"${username}" kuruma eklendi.`);
        }
        if (existing) return back(reply, '/admin/users', 'error', `"${username}" kullanıcı adı alınmış. Var olan kullanıcıyı eklemek için "Var olan kullanıcı" seçeneğini kullanın.`);
        const password = String(b.password || '');
        if (password.length < 8) return back(reply, '/admin/users', 'error', 'Şifre en az 8 karakter olmalı.');
        const email = String(b.email || '').trim() || null;
        if (email) {
            const [e] = await sql`SELECT id FROM users WHERE lower(email) = lower(${email})`;
            if (e) return back(reply, '/admin/users', 'error', 'Bu e-posta başka bir kullanıcıda kayıtlı.');
        }
        const u = await createUser(sql, { username, password, fullName: String(b.full_name || '').trim(), email, orgId: req.org.id, role });
        await audit(req, 'user.create', 'user', u.id, { username, role });
        return back(reply, '/admin/users', 'success', `"${username}" oluşturuldu.`);
    });

    async function loadMember(req, id) {
        const [m] = await sql`SELECT u.*, m.role::text AS role FROM memberships m JOIN users u ON u.id = m.user_id
                              WHERE m.org_id = ${req.org.id} AND u.id = ${parseInt(id, 10) || 0}`;
        if (!m) throw httpError('Kullanıcı bu kurumda değil', 404);
        return m;
    }
    async function adminCount(orgId) {
        const [{ n }] = await sql`SELECT count(*)::int AS n FROM memberships m JOIN users u ON u.id = m.user_id
                                  WHERE m.org_id = ${orgId} AND m.role = 'admin' AND u.active`;
        return n;
    }

    app.post('/admin/users/:id/role', { preHandler: admin }, async (req, reply) => {
        const m = await loadMember(req, req.params.id);
        const role = ROLES.includes(req.body.role) ? req.body.role : null;
        if (!role) throw httpError('Geçersiz rol');
        if (m.role === 'admin' && role !== 'admin' && (await adminCount(req.org.id)) <= 1) {
            return back(reply, '/admin/users', 'error', 'Kurumun son yöneticisinin rolü değiştirilemez.');
        }
        await sql`UPDATE memberships SET role = ${role} WHERE user_id = ${m.id} AND org_id = ${req.org.id}`;
        await audit(req, 'membership.role', 'user', m.id, { from: m.role, to: role });
        return back(reply, '/admin/users', 'success', `${m.username}: rol "${ROLE_LABELS[role]}" yapıldı.`);
    });

    app.post('/admin/users/:id/remove', { preHandler: admin }, async (req, reply) => {
        const m = await loadMember(req, req.params.id);
        if (m.id === req.user?.id) return back(reply, '/admin/users', 'error', 'Kendinizi kurumdan çıkaramazsınız.');
        if (m.role === 'admin' && (await adminCount(req.org.id)) <= 1) return back(reply, '/admin/users', 'error', 'Kurumun son yöneticisi çıkarılamaz.');
        await sql`DELETE FROM memberships WHERE user_id = ${m.id} AND org_id = ${req.org.id}`;
        await sql`DELETE FROM sessions WHERE user_id = ${m.id} AND org_id = ${req.org.id}`;
        await audit(req, 'membership.remove', 'user', m.id, { username: m.username });
        return back(reply, '/admin/users', 'success', `${m.username} kurumdan çıkarıldı.`);
    });

    app.post('/admin/users/:id/password', { preHandler: admin }, async (req, reply) => {
        const m = await loadMember(req, req.params.id);
        if (m.is_superadmin && !req.user?.is_superadmin) return back(reply, '/admin/users', 'error', 'Platform yöneticisinin şifresini yalnızca platform yöneticisi değiştirebilir.');
        // Başka kurumlarda da üye olan kişinin şifresini bir kurum yöneticisi değiştiremez
        // (aksi halde o kurumların verisine de erişim kazanırdı)
        if (!req.user?.is_superadmin) {
            const [{ n }] = await sql`SELECT count(*)::int AS n FROM memberships WHERE user_id = ${m.id} AND org_id <> ${req.org.id}`;
            if (n > 0) return back(reply, '/admin/users', 'error', `${m.username} başka kurumlarda da üye; şifresini yalnızca platform yöneticisi değiştirebilir.`);
        }
        const pw = String(req.body.password || '');
        if (pw.length < 8) return back(reply, '/admin/users', 'error', 'Şifre en az 8 karakter olmalı.');
        await sql`UPDATE users SET password_hash = ${await hashPassword(pw)} WHERE id = ${m.id}`;
        await sql`DELETE FROM sessions WHERE user_id = ${m.id}`;
        await audit(req, 'user.password_reset', 'user', m.id);
        return back(reply, '/admin/users', 'success', `${m.username} şifresi değiştirildi; açık oturumları kapatıldı.`);
    });

    app.post('/admin/users/:id/active', { preHandler: requireSuperadmin }, async (req, reply) => {
        const id = parseInt(req.params.id, 10) || 0;
        if (id === req.user.id) return back(reply, '/admin/users', 'error', 'Kendi hesabınızı pasifleştiremezsiniz.');
        const [u] = await sql`UPDATE users SET active = NOT active WHERE id = ${id} RETURNING username, active`;
        if (!u) throw httpError('Kullanıcı bulunamadı', 404);
        if (!u.active) await sql`DELETE FROM sessions WHERE user_id = ${id}`;
        await audit(req, u.active ? 'user.activate' : 'user.deactivate', 'user', id);
        return back(reply, '/admin/users', 'success', `${u.username} ${u.active ? 'aktifleştirildi' : 'pasifleştirildi'}.`);
    });

    // ── b) API anahtarları ──────────────────────────────────────
    // Anahtar listesi + kısıtlı anahtarların cihaz adları
    const listKeys = (orgId) => sql`
        SELECT k.*, u.username AS created_by_name,
               (SELECT json_agg(json_build_object('id', d.id, 'label', COALESCE(d.serial_no, d.name, '#' || d.id)) ORDER BY d.id)
                FROM devices d WHERE d.id = ANY(k.device_ids)) AS devices
        FROM api_keys k LEFT JOIN users u ON u.id = k.created_by
        WHERE k.org_id = ${orgId} ORDER BY k.revoked_at NULLS FIRST, k.created_at DESC`;

    // "Cihazlar" alanı: cihaz no (#12 / 12), seri no ya da kimlik (IMEI, sayaç no...) — virgül/satır ile ayrılmış
    async function resolveDevices(orgId, text) {
        const terms = String(text || '').split(/[\s,;]+/).map((t) => t.replace(/^#/, '').trim()).filter(Boolean);
        const ids = [];
        const missing = [];
        for (const t of terms) {
            const num = /^\d{1,9}$/.test(t) ? parseInt(t, 10) : null;
            const [d] = await sql`
                SELECT d.id FROM devices d
                WHERE d.org_id = ${orgId} AND (
                    d.id = ${num}
                    OR lower(d.serial_no) = lower(${t})
                    OR EXISTS (SELECT 1 FROM device_identifiers i WHERE i.device_id = d.id AND lower(i.value) = lower(${t})))
                ORDER BY (d.id = ${num}) IS TRUE, d.id LIMIT 1`;   // seri no / kimlik eşleşmesi cihaz no'dan önce
            if (d) { if (!ids.includes(d.id)) ids.push(d.id); } else missing.push(t);
        }
        return { ids, missing };
    }

    app.get('/admin/api-keys', { preHandler: admin }, async (req, reply) => {
        const keys = await listKeys(req.org.id);
        // Cihaz sayfasındaki "API ile paylaş" düğmesi: ?device=ID → form önceden doldurulur
        let preDevice = null;
        const did = parseInt(req.query.device, 10);
        if (did) {
            [preDevice] = await sql`SELECT id, COALESCE(serial_no, name, '#' || id) AS label FROM devices WHERE id = ${did} AND org_id = ${req.org.id}`;
        }
        return reply.render('admin-api-keys', { title: 'API anahtarları', tab: 'api-keys', keys, newKey: null, preDevice: preDevice ?? null });
    });

    app.post('/admin/api-keys', { preHandler: admin }, async (req, reply) => {
        const name = String(req.body.name || '').trim();
        if (!name) return back(reply, '/admin/api-keys', 'error', 'Anahtara bir ad verin.');
        let scopes = req.body.scopes ?? [];
        if (!Array.isArray(scopes)) scopes = [scopes];
        scopes = scopes.filter((s) => ['read', 'write', 'ingest'].includes(s));
        if (!scopes.length) scopes = ['read'];
        // Cihaza kısıtlı anahtar: yalnızca okuma
        let deviceIds = null;
        if (String(req.body.devices || '').trim()) {
            const { ids, missing } = await resolveDevices(req.org.id, req.body.devices);
            if (missing.length) return back(reply, '/admin/api-keys', 'error', `Cihaz bulunamadı: ${missing.join(', ')}`);
            deviceIds = ids;
            scopes = ['read'];
        }
        const key = 'sdrs_' + randomToken(30);
        const [k] = await sql`
            INSERT INTO api_keys (org_id, name, prefix, key_hash, scopes, device_ids, created_by)
            VALUES (${req.org.id}, ${name}, ${key.slice(0, 10)}, ${sha256(key)}, ${scopes}, ${deviceIds}, ${req.user?.id ?? null}) RETURNING id`;
        await audit(req, 'api_key.create', 'api_key', k.id, { name, scopes, device_ids: deviceIds });
        const keys = await listKeys(req.org.id);
        return reply.render('admin-api-keys', {
            title: 'API anahtarları', tab: 'api-keys', keys, preDevice: null,
            newKey: { name, key, scopes, deviceIds },
        });
    });

    app.post('/admin/api-keys/:id/revoke', { preHandler: admin }, async (req, reply) => {
        const r = await sql`UPDATE api_keys SET revoked_at = now() WHERE id = ${parseInt(req.params.id, 10) || 0} AND org_id = ${req.org.id} AND revoked_at IS NULL`;
        if (r.count) await audit(req, 'api_key.revoke', 'api_key', req.params.id);
        return back(reply, '/admin/api-keys', 'success', 'Anahtar iptal edildi.');
    });

    // ── c) Cihaz tipleri ────────────────────────────────────────
    app.get('/admin/device-types', { preHandler: admin }, async (req, reply) => {
        const types = await sql`
            SELECT dt.*, (SELECT count(*)::int FROM devices d WHERE d.device_type_id = dt.id AND d.org_id = ${req.org.id}) AS used
            FROM device_types dt WHERE dt.org_id IS NULL OR dt.org_id = ${req.org.id}
            ORDER BY dt.org_id NULLS FIRST, dt.category, dt.name`;
        const metrics = await sql`SELECT code, name, unit FROM metrics ORDER BY id`;
        const editId = parseInt(req.query.edit, 10);
        const edit = editId ? types.find((t) => t.id === editId && t.org_id === req.org.id) : null;
        return reply.render('admin-device-types', {
            title: 'Cihaz tipleri', tab: 'device-types', types, metrics, edit,
            CATEGORY_LABELS, PROTOCOLS, DECODERS,
        });
    });

    app.post('/admin/device-types', { preHandler: admin }, async (req, reply) => {
        const b = req.body;
        const code = String(b.code || '').trim().toLowerCase();
        if (!/^[a-z0-9_-]{2,60}$/.test(code)) return back(reply, '/admin/device-types', 'error', 'Kod 2-60 karakter; küçük harf, rakam, - ve _ olmalı.');
        const name = String(b.name || '').trim();
        if (!name) return back(reply, '/admin/device-types', 'error', 'Ad zorunlu.');
        if (!CATEGORY_LABELS[b.category]) return back(reply, '/admin/device-types', 'error', 'Kategori seçin.');
        const protocol = PROTOCOLS.includes(b.protocol) ? b.protocol : 'other';
        const decoder = DECODERS.includes(b.decoder) ? b.decoder : 'generic-json';
        let metrics = b.metrics ?? [];
        if (!Array.isArray(metrics)) metrics = [metrics];
        const known = new Set((await sql`SELECT code FROM metrics`).map((r) => r.code));
        metrics = metrics.filter((m) => known.has(m));
        const stale = parseInt(b.stale_hours, 10);
        const settings = { stale_hours: Number.isFinite(stale) && stale > 0 ? stale : 48 };
        const id = parseInt(b.id, 10) || 0;
        const [dup] = await sql`SELECT id FROM device_types WHERE org_id = ${req.org.id} AND code = ${code} AND id <> ${id}`;
        if (dup) return back(reply, '/admin/device-types', 'error', 'Bu kod kurumda zaten kullanılıyor.');
        const fields = {
            code, name, category: b.category, medium: String(b.medium || '').trim() || null,
            manufacturer: String(b.manufacturer || '').trim() || null, model: String(b.model || '').trim() || null,
            protocol, decoder, metrics, settings,
        };
        if (id) {
            const [cur] = await sql`SELECT settings FROM device_types WHERE id = ${id} AND org_id = ${req.org.id}`;
            if (!cur) throw httpError('Bu tip düzenlenemez (global tipler salt okunurdur)', 403);
            await sql`UPDATE device_types SET code = ${code}, name = ${name}, category = ${fields.category}, medium = ${fields.medium},
                      manufacturer = ${fields.manufacturer}, model = ${fields.model}, protocol = ${protocol}, decoder = ${decoder},
                      metrics = ${metrics}, settings = ${sql.json({ ...(cur.settings || {}), ...settings })}
                      WHERE id = ${id} AND org_id = ${req.org.id}`;
            await audit(req, 'device_type.update', 'device_type', id, { code });
        } else {
            const [t] = await sql`INSERT INTO device_types (org_id, code, name, category, medium, manufacturer, model, protocol, decoder, metrics, settings)
                                  VALUES (${req.org.id}, ${code}, ${name}, ${fields.category}, ${fields.medium}, ${fields.manufacturer}, ${fields.model},
                                          ${protocol}, ${decoder}, ${metrics}, ${sql.json(settings)}) RETURNING id`;
            await audit(req, 'device_type.create', 'device_type', t.id, { code });
        }
        return back(reply, '/admin/device-types', 'success', 'Cihaz tipi kaydedildi.');
    });

    app.post('/admin/device-types/:id/delete', { preHandler: admin }, async (req, reply) => {
        const id = parseInt(req.params.id, 10) || 0;
        const [t] = await sql`SELECT id, code FROM device_types WHERE id = ${id} AND org_id = ${req.org.id}`;
        if (!t) throw httpError('Bu tip silinemez', 403);
        const [{ n }] = await sql`SELECT count(*)::int AS n FROM devices WHERE device_type_id = ${id}`;
        if (n) return back(reply, '/admin/device-types', 'error', `Bu tip ${n} cihazda kullanılıyor; silinemez.`);
        await sql`UPDATE connectors SET default_device_type_id = NULL WHERE default_device_type_id = ${id}`;
        await sql`DELETE FROM device_types WHERE id = ${id}`;
        await audit(req, 'device_type.delete', 'device_type', id, { code: t.code });
        return back(reply, '/admin/device-types', 'success', 'Cihaz tipi silindi.');
    });

    // ── d) Kurum ayarları ───────────────────────────────────────
    app.get('/admin/settings', { preHandler: admin }, async (req, reply) =>
        reply.render('admin-settings', { title: 'Kurum ayarları', tab: 'settings', TIMEZONES }));

    app.post('/admin/settings', { preHandler: admin }, async (req, reply) => {
        const name = String(req.body.name || '').trim();
        if (!name) return back(reply, '/admin/settings', 'error', 'Kurum adı zorunlu.');
        const tz = TIMEZONES.includes(req.body.timezone) ? req.body.timezone : 'Europe/Istanbul';
        await sql`UPDATE organizations SET name = ${name}, timezone = ${tz} WHERE id = ${req.org.id}`;
        await audit(req, 'org.update', 'organization', req.org.id, { name, timezone: tz });
        return back(reply, '/admin/settings', 'success', 'Kurum ayarları kaydedildi.');
    });

    // ── e) Kurumlar (platform yöneticisi) ──────────────────────
    app.get('/admin/orgs', { preHandler: requireSuperadmin }, async (req, reply) => {
        const orgs = await sql`
            SELECT o.*, (SELECT count(*)::int FROM memberships m WHERE m.org_id = o.id) AS users,
                        (SELECT count(*)::int FROM devices d WHERE d.org_id = o.id) AS devices
            FROM organizations o ORDER BY o.name`;
        return reply.render('admin-orgs', { title: 'Kurumlar', tab: 'orgs', orgs });
    });

    app.post('/admin/orgs', { preHandler: requireSuperadmin }, async (req, reply) => {
        const b = req.body;
        const slug = String(b.slug || '').trim().toLowerCase();
        const name = String(b.name || '').trim();
        if (!/^[a-z0-9-]{2,40}$/.test(slug)) return back(reply, '/admin/orgs', 'error', 'Kısa ad (slug) 2-40 karakter; küçük harf, rakam ve tire.');
        if (!name) return back(reply, '/admin/orgs', 'error', 'Kurum adı zorunlu.');
        const [dup] = await sql`SELECT id FROM organizations WHERE slug = ${slug}`;
        if (dup) return back(reply, '/admin/orgs', 'error', 'Bu kısa ad kullanılıyor.');
        const adminUser = String(b.admin_username || '').trim();
        if (adminUser) {
            if (!/^[a-zA-Z0-9._@-]{3,60}$/.test(adminUser)) return back(reply, '/admin/orgs', 'error', 'Yönetici kullanıcı adı geçersiz.');
            const [ex] = await sql`SELECT id FROM users WHERE lower(username) = lower(${adminUser})`;
            if (!ex && String(b.admin_password || '').length < 8) return back(reply, '/admin/orgs', 'error', 'Yeni yönetici için en az 8 karakterlik şifre girin.');
        }
        const org = await createOrganization(sql, { slug, name });
        if (adminUser) {
            const [ex] = await sql`SELECT id FROM users WHERE lower(username) = lower(${adminUser})`;
            if (ex) await sql`INSERT INTO memberships (user_id, org_id, role) VALUES (${ex.id}, ${org.id}, 'admin') ON CONFLICT DO NOTHING`;
            else await createUser(sql, { username: adminUser, password: String(b.admin_password), fullName: String(b.admin_full_name || '').trim(), orgId: org.id, role: 'admin' });
        }
        await audit(req, 'org.create', 'organization', org.id, { slug, name, admin: adminUser || null });
        return back(reply, '/admin/orgs', 'success', `"${name}" kurumu oluşturuldu (varsayılan alarm kurallarıyla).`);
    });

    app.post('/admin/orgs/:id/active', { preHandler: requireSuperadmin }, async (req, reply) => {
        const id = parseInt(req.params.id, 10) || 0;
        const [o] = await sql`UPDATE organizations SET active = NOT active WHERE id = ${id} RETURNING name, active`;
        if (!o) throw httpError('Kurum bulunamadı', 404);
        await audit(req, o.active ? 'org.activate' : 'org.deactivate', 'organization', id);
        return back(reply, '/admin/orgs', 'success', `${o.name} ${o.active ? 'aktifleştirildi' : 'pasifleştirildi'}.`);
    });

    // ── f) Denetim günlüğü ──────────────────────────────────────
    app.get('/admin/audit', { preHandler: admin }, async (req, reply) => {
        const action = String(req.query.action || '').trim();
        const user = String(req.query.user || '').trim();
        const rows = await sql`
            SELECT a.*, u.username FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
            WHERE a.org_id = ${req.org.id}
              ${action ? sql`AND a.action ILIKE ${'%' + action + '%'}` : sql``}
              ${user ? sql`AND u.username ILIKE ${'%' + user + '%'}` : sql``}
            ORDER BY a.created_at DESC LIMIT 200`;
        return reply.render('admin-audit', { title: 'Denetim günlüğü', tab: 'audit', rows, action, user });
    });

    // ── g) Sistem durumu ────────────────────────────────────────
    app.get('/admin/system', { preHandler: admin }, async (req, reply) => {
        const isSuper = req.user?.is_superadmin;
        const runs = await sql`
            SELECT j.*, EXTRACT(EPOCH FROM (COALESCE(j.finished_at, now()) - j.started_at))::int AS secs, c.name AS connector_name
            FROM job_runs j
            LEFT JOIN connectors c ON j.job LIKE 'connector:%' AND c.id = NULLIF(split_part(j.job, ':', 2), '')::int
            WHERE (j.org_id = ${req.org.id} OR j.org_id IS NULL)
            ORDER BY j.started_at DESC LIMIT 60`;
        const [db] = await sql`SELECT pg_size_pretty(pg_database_size(current_database())) AS size`;
        const tables = await sql`
            SELECT relname AS name, reltuples::bigint AS rows, pg_size_pretty(pg_total_relation_size(oid)) AS size
            FROM pg_class WHERE relkind IN ('r', 'p') AND relname IN ('measurements', 'raw_messages', 'devices', 'locations', 'daily_consumption', 'link_quality', 'alarms', 'audit_log')
            ORDER BY pg_total_relation_size(oid) DESC`;
        const [counts] = await sql`
            SELECT (SELECT count(*)::int FROM devices WHERE org_id = ${req.org.id}) AS devices,
                   (SELECT count(*)::int FROM raw_messages WHERE org_id = ${req.org.id} AND received_at > now() - interval '24 hours') AS raw_24h`;
        return reply.render('admin-system', { title: 'Sistem durumu', tab: 'system', runs, db, tables, counts, SYSTEM_JOBS, isSuper });
    });

    app.post('/admin/system/run', { preHandler: admin }, async (req, reply) => {
        const name = String(req.body.job || '');
        if (!SYSTEM_JOBS[name]) throw httpError('Bilinmeyen iş');
        // Sistem işleri tüm kurumları kapsar → yalnızca platform yöneticisi tetikleyebilir
        if (!req.user?.is_superadmin) throw httpError('Sistem işlerini yalnızca platform yöneticisi çalıştırabilir', 403);
        runSystemJob(name).catch((e) => req.log.warn(`${name}: ${e.message}`));
        await audit(req, 'system.job_run', 'job', name);
        return back(reply, '/admin/system', 'info', `"${SYSTEM_JOBS[name].label}" arka planda başlatıldı. Sonuç aşağıdaki listede görünür.`);
    });
}
