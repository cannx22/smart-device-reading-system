// Entegrasyonlar (bağlayıcılar): listeleme, oluşturma, düzenleme, token, çalıştırma, ham mesajlar.
import { sql } from '../../db.js';
import { config } from '../../config.js';
import { requireRole, audit } from '../auth.js';
import { CONNECTOR_TYPES, KIND_LABELS, runConnector } from '../../connectors/index.js';
import { encryptJson, decryptJson, randomToken, sha256 } from '../../lib/crypto.js';
import { normalizeIdentifier, IDENTIFIER_KINDS } from '../../lib/identifiers.js';
import { reprocessRaw } from '../../core/reprocess.js';

export const SCHEDULE_PRESETS = [
    { value: '*/5 * * * *', label: 'Her 5 dakikada' },
    { value: '*/10 * * * *', label: 'Her 10 dakikada' },
    { value: '*/15 * * * *', label: 'Her 15 dakikada' },
    { value: '*/30 * * * *', label: 'Her 30 dakikada' },
    { value: '0 * * * *', label: 'Saatlik' },
    { value: '0 3 * * *', label: 'Günlük (03:00)' },
];

const httpError = (msg, code = 400) => Object.assign(new Error(msg), { statusCode: code });

async function loadConnector(req, id) {
    const [c] = await sql`SELECT * FROM connectors WHERE id = ${parseInt(id, 10) || 0} AND org_id = ${req.org.id}`;
    if (!c) throw httpError('Entegrasyon bulunamadı', 404);
    return c;
}

async function deviceTypesFor(req) {
    return sql`SELECT id, code, name, org_id FROM device_types WHERE org_id IS NULL OR org_id = ${req.org.id} ORDER BY org_id NULLS FIRST, name`;
}

/** Formdan config + secrets nesnelerini üretir; JSON alanlarını doğrular. */
function parseForm(def, body, oldSecrets = {}) {
    const cfg = {};
    for (const f of def.configFields || []) {
        let v = body[`cfg_${f.key}`];
        if (f.type === 'checkbox') { cfg[f.key] = v === 'on' || v === '1' || v === 'true'; continue; }
        v = v === undefined ? '' : String(v).trim();
        if (f.required && v === '') throw httpError(`"${f.label}" alanı zorunlu.`);
        if (v === '') continue;
        if (f.type === 'number') {
            const n = Number(v.replace(',', '.'));
            if (!Number.isFinite(n)) throw httpError(`"${f.label}" bir sayı olmalı.`);
            cfg[f.key] = n;
        } else if (f.type === 'json') {
            try { JSON.parse(v); } catch (e) { throw httpError(`"${f.label}" geçerli JSON değil: ${e.message}`); }
            cfg[f.key] = v;
        } else {
            cfg[f.key] = v;
        }
    }
    const secrets = { ...oldSecrets };
    for (const f of def.secretFields || []) {
        const v = String(body[`sec_${f.key}`] ?? '').trim();
        if (v !== '') secrets[f.key] = v;
        if (f.required && !secrets[f.key]) throw httpError(`"${f.label}" alanı zorunlu.`);
    }
    return { cfg, secrets };
}

const usesToken = (def) => def && (def.kind === 'push' || def.type === 'udp' || def.type === 'tcp');

export default async function integrationRoutes(app) {
    const view = requireRole('operator');
    const edit = requireRole('admin');

    app.get('/integrations', { preHandler: view }, async (req, reply) => {
        const rows = await sql`
            SELECT c.*, (SELECT count(*)::int FROM devices d WHERE d.connector_id = c.id) AS device_count
            FROM connectors c WHERE c.org_id = ${req.org.id} ORDER BY c.name`;
        return reply.render('integrations', { title: 'Entegrasyonlar', rows, TYPES: CONNECTOR_TYPES, KIND_LABELS });
    });

    app.get('/integrations/new', { preHandler: edit }, async (req, reply) => {
        const type = req.query.type;
        if (!type || !CONNECTOR_TYPES[type]) {
            return reply.render('integrations-types', { title: 'Yeni entegrasyon', TYPES: CONNECTOR_TYPES, KIND_LABELS });
        }
        return reply.render('integrations-form', {
            title: 'Yeni entegrasyon', def: CONNECTOR_TYPES[type], c: null, secretsSet: {},
            deviceTypes: await deviceTypesFor(req), presets: SCHEDULE_PRESETS, error: null, values: {},
        });
    });

    app.post('/integrations', { preHandler: edit }, async (req, reply) => {
        const def = CONNECTOR_TYPES[req.body.type];
        if (!def) throw httpError('Geçersiz entegrasyon türü');
        const name = String(req.body.name || '').trim() || def.label;
        let parsed;
        try { parsed = parseForm(def, req.body); } catch (e) {
            return reply.code(400).render('integrations-form', {
                title: 'Yeni entegrasyon', def, c: null, secretsSet: {}, deviceTypes: await deviceTypesFor(req),
                presets: SCHEDULE_PRESETS, error: e.message, values: req.body,
            });
        }
        const token = usesToken(def) ? randomToken(24) : null;
        const typeId = parseInt(req.body.default_device_type_id, 10) || null;
        const [c] = await sql`
            INSERT INTO connectors (org_id, type, name, config, secrets, ingest_token_hash, ingest_token_hint, schedule,
                                    default_device_type_id, auto_register, enabled)
            VALUES (${req.org.id}, ${def.type}, ${name}, ${sql.json(parsed.cfg)}, ${encryptJson(parsed.secrets)},
                    ${token ? sha256(token) : null}, ${token ? token.slice(0, 6) : null},
                    ${def.kind === 'pull' ? (String(req.body.schedule || '').trim() || def.defaultSchedule) : null},
                    ${typeId}, ${req.body.auto_register === 'on'}, TRUE)
            RETURNING id`;
        await audit(req, 'connector.create', 'connector', c.id, { type: def.type, name });
        if (token) return reply.render('integrations-token', { title: 'Entegrasyon kaydedildi', c: { id: c.id, name }, token, ingestUrl: `${config.publicUrl}/ingest/${token}` });
        return reply.flash('success', 'Entegrasyon kaydedildi.').redirect(`/integrations/${c.id}`);
    });

    app.get('/integrations/:id', { preHandler: view }, async (req, reply) => {
        const c = await loadConnector(req, req.params.id);
        const def = CONNECTOR_TYPES[c.type];
        const status = ['unmatched', 'error', 'processed'].includes(req.query.status) ? req.query.status : null;
        const messages = await sql`
            SELECT id, device_id, device_ref, received_at, status, error, payload
            FROM raw_messages
            WHERE org_id = ${req.org.id} AND connector_id = ${c.id} ${status ? sql`AND status = ${status}` : sql``}
            ORDER BY received_at DESC LIMIT 50`;
        const runs = await sql`
            SELECT id, status, started_at, finished_at, stats, error,
                   EXTRACT(EPOCH FROM (COALESCE(finished_at, now()) - started_at))::int AS secs
            FROM job_runs WHERE job = ${'connector:' + c.id} ORDER BY started_at DESC LIMIT 20`;
        const [{ device_count }] = await sql`SELECT count(*)::int AS device_count FROM devices WHERE connector_id = ${c.id}`;
        const [{ unmatched }] = await sql`
            SELECT count(DISTINCT device_ref)::int AS unmatched FROM raw_messages
            WHERE org_id = ${req.org.id} AND connector_id = ${c.id} AND status = 'unmatched'`;
        const [{ failed }] = await sql`
            SELECT count(*)::int AS failed FROM raw_messages
            WHERE org_id = ${req.org.id} AND connector_id = ${c.id} AND status IN ('error', 'unmatched')`;
        const tokenShown = req.query.token && sha256(req.query.token) === c.ingest_token_hash ? req.query.token : null;
        return reply.render('integrations-detail', {
            title: c.name, c, def, KIND_LABELS, messages, runs, device_count, unmatched, failed, status,
            deviceTypes: await deviceTypesFor(req), usesToken: usesToken(def),
            baseUrl: config.publicUrl, token: tokenShown, IDENTIFIER_KINDS,
        });
    });

    app.get('/integrations/:id/edit', { preHandler: edit }, async (req, reply) => {
        const c = await loadConnector(req, req.params.id);
        const def = CONNECTOR_TYPES[c.type];
        let secretsSet = {};
        try { secretsSet = Object.fromEntries(Object.keys(decryptJson(c.secrets)).map((k) => [k, true])); } catch { /* bozuk sır */ }
        return reply.render('integrations-form', {
            title: `${c.name} — düzenle`, def, c, secretsSet, deviceTypes: await deviceTypesFor(req),
            presets: SCHEDULE_PRESETS, error: null, values: {},
        });
    });

    app.post('/integrations/:id', { preHandler: edit }, async (req, reply) => {
        const c = await loadConnector(req, req.params.id);
        const def = CONNECTOR_TYPES[c.type];
        let old = {};
        try { old = decryptJson(c.secrets); } catch { old = {}; }
        let parsed;
        try { parsed = parseForm(def, req.body, old); } catch (e) {
            return reply.code(400).render('integrations-form', {
                title: `${c.name} — düzenle`, def, c, secretsSet: Object.fromEntries(Object.keys(old).map((k) => [k, true])),
                deviceTypes: await deviceTypesFor(req), presets: SCHEDULE_PRESETS, error: e.message, values: req.body,
            });
        }
        const typeId = parseInt(req.body.default_device_type_id, 10) || null;
        await sql`
            UPDATE connectors SET
                name = ${String(req.body.name || '').trim() || c.name},
                config = ${sql.json(parsed.cfg)},
                secrets = ${encryptJson(parsed.secrets)},
                schedule = ${def.kind === 'pull' ? (String(req.body.schedule || '').trim() || def.defaultSchedule) : null},
                default_device_type_id = ${typeId},
                auto_register = ${req.body.auto_register === 'on'}
            WHERE id = ${c.id}`;
        await audit(req, 'connector.update', 'connector', c.id);
        return reply.flash('success', 'Entegrasyon güncellendi. İşçi değişikliği 1 dakika içinde alır.').redirect(`/integrations/${c.id}`);
    });

    app.post('/integrations/:id/toggle', { preHandler: edit }, async (req, reply) => {
        const c = await loadConnector(req, req.params.id);
        await sql`UPDATE connectors SET enabled = NOT enabled WHERE id = ${c.id}`;
        await audit(req, c.enabled ? 'connector.disable' : 'connector.enable', 'connector', c.id);
        return reply.flash('success', c.enabled ? 'Entegrasyon kapatıldı.' : 'Entegrasyon açıldı.').redirect(`/integrations/${c.id}`);
    });

    app.post('/integrations/:id/token', { preHandler: edit }, async (req, reply) => {
        const c = await loadConnector(req, req.params.id);
        if (!usesToken(CONNECTOR_TYPES[c.type])) throw httpError('Bu entegrasyon token kullanmıyor');
        const token = randomToken(24);
        await sql`UPDATE connectors SET ingest_token_hash = ${sha256(token)}, ingest_token_hint = ${token.slice(0, 6)} WHERE id = ${c.id}`;
        await audit(req, 'connector.token_rotate', 'connector', c.id);
        return reply.render('integrations-token', { title: 'Yeni token', c, token, ingestUrl: `${config.publicUrl}/ingest/${token}`, rotated: true });
    });

    // Hatalı / eşleşmeyen ham mesajları bugünkü çözücülerle yeniden işle (cihaz sonradan kaydedildiyse geçmiş veri kazanılır)
    app.post('/integrations/:id/reprocess', { preHandler: edit }, async (req, reply) => {
        const c = await loadConnector(req, req.params.id);
        const r = await reprocessRaw({ orgId: req.org.id, connectorId: c.id });
        await audit(req, 'connector.reprocess', 'connector', c.id, r);
        if (!r.checked) return reply.flash('info', 'Yeniden işlenecek hatalı / eşleşmeyen mesaj yok.').redirect(`/integrations/${c.id}#messages`);
        const fmt = (iso) => new Date(iso).toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul' });
        const msg = `${r.checked} mesaj yeniden işlendi: ${r.processed} tanesi cihaza yazıldı (${r.measurements} ölçüm)`
            + (r.processed ? `, ${fmt(r.first)} – ${fmt(r.last)}` : '')
            + (r.still_failed ? `. ${r.still_failed} tanesi hâlâ işlenemiyor — ör. ${r.errors[0]}` : '.');
        return reply.flash(r.processed ? 'success' : 'warning', msg).redirect(`/integrations/${c.id}#messages`);
    });

    app.post('/integrations/:id/run', { preHandler: edit }, async (req, reply) => {
        const c = await loadConnector(req, req.params.id);
        if (!CONNECTOR_TYPES[c.type]?.run) throw httpError('Bu entegrasyon elle çalıştırılamaz');
        // Uzun sürebilir: arka planda başlat, sonucu job_runs'tan izle
        runConnector(c.id, { log: (m) => req.log.info(`connector#${c.id}: ${m}`) })
            .catch((e) => req.log.warn(`connector#${c.id} hata: ${e.message}`));
        await audit(req, 'connector.run', 'connector', c.id);
        return reply.flash('info', 'Çalıştırma başlatıldı. Sonuç birkaç saniye/dakika içinde aşağıdaki "Çalıştırma geçmişi"nde görünür.').redirect(`/integrations/${c.id}`);
    });

    app.post('/integrations/:id/test', { preHandler: edit }, async (req, reply) => {
        const c = await loadConnector(req, req.params.id);
        const def = CONNECTOR_TYPES[c.type];
        if (!def?.test) return reply.flash('warning', 'Bu entegrasyon türünde bağlantı testi yok.').redirect(`/integrations/${c.id}`);
        try {
            const msg = await def.test({ sql, connector: c, config: c.config || {}, secrets: decryptJson(c.secrets) });
            return reply.flash('success', msg || 'Bağlantı başarılı.').redirect(`/integrations/${c.id}`);
        } catch (e) {
            return reply.flash('error', `Bağlantı testi başarısız: ${e.message}`).redirect(`/integrations/${c.id}`);
        }
    });

    app.post('/integrations/:id/delete', { preHandler: edit }, async (req, reply) => {
        const c = await loadConnector(req, req.params.id);
        await sql`UPDATE devices SET connector_id = NULL WHERE connector_id = ${c.id}`;
        await sql`DELETE FROM connectors WHERE id = ${c.id}`;
        await audit(req, 'connector.delete', 'connector', c.id, { name: c.name, type: c.type });
        return reply.flash('success', `"${c.name}" silindi.`).redirect('/integrations');
    });

    // Eşleşmeyen mesajın kimliğinden cihaz oluştur
    app.post('/integrations/:id/create-device', { preHandler: requireRole('operator') }, async (req, reply) => {
        const c = await loadConnector(req, req.params.id);
        const ref = String(req.body.device_ref || '');
        const i = ref.indexOf(':');
        const kind = i > 0 ? ref.slice(0, i) : '';
        const value = normalizeIdentifier(kind, ref.slice(i + 1));
        if (!value) throw httpError('Geçersiz kimlik');
        const typeId = parseInt(req.body.device_type_id, 10);
        const [dt] = await sql`SELECT id FROM device_types WHERE id = ${typeId || 0} AND (org_id IS NULL OR org_id = ${req.org.id})`;
        if (!dt) throw httpError('Cihaz tipi seçin');
        const [exists] = await sql`SELECT device_id FROM device_identifiers WHERE org_id = ${req.org.id} AND kind = ${kind} AND value = ${value}`;
        if (exists) return reply.flash('warning', 'Bu kimlikle zaten bir cihaz var.').redirect(`/devices/${exists.device_id}`);
        const serial = String(req.body.serial_no || '').trim() || (kind === 'dev_eui' ? value.slice(-8) : value);
        const deviceId = await sql.begin(async (t) => {
            const [d] = await t`
                INSERT INTO devices (org_id, device_type_id, connector_id, serial_no, status, created_by)
                VALUES (${req.org.id}, ${dt.id}, ${c.id}, ${serial}, 'installed', ${req.user?.id ?? null}) RETURNING id`;
            await t`INSERT INTO device_identifiers (device_id, org_id, kind, value) VALUES (${d.id}, ${req.org.id}, ${kind}, ${value})`;
            await t`INSERT INTO device_events (org_id, device_id, event, user_id, details)
                    VALUES (${req.org.id}, ${d.id}, 'registered', ${req.user?.id ?? null}, ${t.json({ from: 'unmatched', connector_id: c.id, ref })})`;
            return d.id;
        });
        await audit(req, 'device.create_from_unmatched', 'device', deviceId, { ref, connector_id: c.id });
        return reply.flash('success', 'Cihaz oluşturuldu. Bundan sonra bu kimlikle gelen veriler bu cihaza yazılacak; konumunu cihaz sayfasından atayabilirsiniz.')
            .redirect(`/devices/${deviceId}`);
    });
}
