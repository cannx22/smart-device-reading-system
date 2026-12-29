// ═══════════════════════════════════════════════════════════════════════
// Kimlik doğrulama, kurum (tenant) seçimi, roller, CSRF.
//
// Her istekte:
//   req.user        giriş yapan kullanıcı (yoksa null)
//   req.org         seçili kurum {id, slug, name, timezone}
//   req.role        seçili kurumdaki rol (superadmin için 'admin')
//   req.memberships kullanıcının üye olduğu kurumlar (kurum değiştirici için)
//   req.csrf        formlara konacak CSRF anahtarı
// API anahtarıyla gelen isteklerde req.apiKey dolu olur (CSRF aranmaz).
// Cihaza kısıtlı anahtar (req.apiKey.deviceIds dolu) yalnızca /api/v1 altında geçerlidir.
// ═══════════════════════════════════════════════════════════════════════
import bcrypt from 'bcryptjs';
import { sql } from '../db.js';
import { config } from '../config.js';
import { randomToken, sha256, safeEqual } from '../lib/crypto.js';

export const ROLE_RANK = { viewer: 1, technician: 2, operator: 3, admin: 4 };
export const ROLE_LABELS = { admin: 'Yönetici', operator: 'Operatör', technician: 'Teknisyen', viewer: 'İzleyici' };
const COOKIE = 'sdrs_sid';

export async function hashPassword(pw) {
    return bcrypt.hash(pw, 11);
}

/** PHP'nin $2y$ bcrypt özetleri de doğrulanır (eski sistemden aktarılan kullanıcılar). */
export async function verifyPassword(pw, hash) {
    if (!hash) return false;
    return bcrypt.compare(pw, hash.replace(/^\$2y\$/, '$2b$'));
}

export async function createSession(reply, req, user, orgId) {
    const token = randomToken(32);
    const expires = new Date(Date.now() + config.sessionDays * 86400_000);
    await sql`
        INSERT INTO sessions (id, user_id, org_id, csrf_token, ip, user_agent, expires_at)
        VALUES (${sha256(token)}, ${user.id}, ${orgId}, ${randomToken(18)}, ${req.ip}, ${String(req.headers['user-agent'] || '').slice(0, 300)}, ${expires})`;
    await sql`UPDATE users SET last_login_at = now() WHERE id = ${user.id}`;
    reply.setCookie(COOKIE, token, {
        path: '/', httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, expires,
    });
}

export async function destroySession(reply, req) {
    const token = req.cookies?.[COOKIE];
    if (token) await sql`DELETE FROM sessions WHERE id = ${sha256(token)}`;
    reply.clearCookie(COOKIE, { path: '/' });
}

/** Kullanıcının varsayılan kurumu: ilk üyeliği (superadmin ise ilk aktif kurum). */
export async function defaultOrgFor(user) {
    const [m] = await sql`SELECT org_id FROM memberships WHERE user_id = ${user.id} ORDER BY created_at LIMIT 1`;
    if (m) return m.org_id;
    if (user.is_superadmin) {
        const [o] = await sql`SELECT id FROM organizations WHERE active ORDER BY id LIMIT 1`;
        return o?.id ?? null;
    }
    return null;
}

/** Her istekte çalışan kimlik yükleyici (Fastify onRequest kancası). */
export async function loadIdentity(req) {
    req.user = null; req.org = null; req.role = null; req.memberships = []; req.csrf = null; req.apiKey = null;

    // 1) API anahtarı: Authorization: Bearer sdrs_xxx
    const auth = req.headers.authorization || '';
    if (auth.startsWith('Bearer sdrs_')) {
        const key = auth.slice(7).trim();
        const [k] = await sql`
            SELECT k.id, k.org_id, k.scopes, k.device_ids, o.slug, o.name, o.timezone
            FROM api_keys k JOIN organizations o ON o.id = k.org_id
            WHERE k.key_hash = ${sha256(key)} AND k.revoked_at IS NULL AND o.active`;
        const deviceIds = k?.device_ids?.length ? k.device_ids : null;
        // Kısıtlı anahtar web sayfalarına / diğer uçlara erişemez (kimliksiz sayılır)
        if (k && deviceIds && !req.url.startsWith('/api/v1/')) return;
        if (k) {
            req.apiKey = { id: k.id, scopes: k.scopes, deviceIds };
            req.org = { id: k.org_id, slug: k.slug, name: k.name, timezone: k.timezone };
            req.role = k.scopes.includes('write') ? 'operator' : 'viewer';
            sql`UPDATE api_keys SET last_used_at = now() WHERE id = ${k.id}`.catch(() => {});
        }
        return;
    }

    // 2) Oturum çerezi
    const token = req.cookies?.[COOKIE];
    if (!token) return;
    const [s] = await sql`
        SELECT s.id AS sid, s.org_id, s.csrf_token, u.id, u.username, u.full_name, u.email, u.is_superadmin
        FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id = ${sha256(token)} AND s.expires_at > now() AND u.active`;
    if (!s) return;
    req.user = { id: s.id, username: s.username, full_name: s.full_name, email: s.email, is_superadmin: s.is_superadmin };
    req.sessionId = s.sid;
    req.csrf = s.csrf_token;

    req.memberships = s.is_superadmin
        ? await sql`SELECT o.id, o.slug, o.name, 'admin'::text AS role FROM organizations o WHERE o.active ORDER BY o.name`
        : await sql`SELECT o.id, o.slug, o.name, m.role::text AS role FROM memberships m JOIN organizations o ON o.id = m.org_id
                    WHERE m.user_id = ${s.id} AND o.active ORDER BY o.name`;
    const current = req.memberships.find((m) => m.id === s.org_id) ?? req.memberships[0];
    if (current) {
        const [o] = await sql`SELECT id, slug, name, timezone, settings FROM organizations WHERE id = ${current.id}`;
        req.org = o;
        req.role = current.role;
    }
}

export const hasRole = (req, min) => Boolean(req.role) && (ROLE_RANK[req.role] ?? 0) >= ROLE_RANK[min];

/**
 * Rota koruyucu: giriş + kurum + en az şu rol.
 *   { preHandler: requireRole('operator') }
 */
export function requireRole(min = 'viewer') {
    return async (req, reply) => {
        if (!req.user && !req.apiKey) {
            if (req.url.startsWith('/api/')) return reply.code(401).send({ error: 'Kimlik doğrulama gerekli' });
            return reply.redirect(`/login?next=${encodeURIComponent(req.url)}`);
        }
        if (!req.org) {
            if (req.url.startsWith('/api/')) return reply.code(403).send({ error: 'Bir kuruma üye değilsiniz' });
            return reply.code(403).render('error', { title: 'Yetki yok', message: 'Herhangi bir kuruma üye değilsiniz. Yöneticinizle görüşün.' });
        }
        if (!hasRole(req, min)) {
            if (req.url.startsWith('/api/') || req.headers.accept?.includes('application/json')) {
                return reply.code(403).send({ error: 'Bu işlem için yetkiniz yok' });
            }
            return reply.code(403).render('error', { title: 'Yetki yok', message: 'Bu işlem için yetkiniz yok.' });
        }
        // CSRF: oturumla yapılan değiştirici isteklerde form/başlık anahtarı zorunlu
        if (req.user && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
            // multipart formlarda gövde henüz okunmadığı için anahtar adres satırında (?_csrf=) gelir
            const sent = req.body?._csrf ?? req.headers['x-csrf-token'] ?? req.query?._csrf;
            if (!sent || !safeEqual(sent, req.csrf)) {
                return reply.code(403).send({ error: 'Güvenlik anahtarı (CSRF) geçersiz — sayfayı yenileyip tekrar deneyin' });
            }
        }
    };
}

export const requireSuperadmin = async (req, reply) => {
    if (!req.user?.is_superadmin) return reply.code(403).render('error', { title: 'Yetki yok', message: 'Bu sayfa yalnızca platform yöneticisi içindir.' });
    if (req.method !== 'GET') {
        const sent = req.body?._csrf ?? req.headers['x-csrf-token'];
        if (!sent || !safeEqual(sent, req.csrf)) return reply.code(403).send({ error: 'CSRF geçersiz' });
    }
};

/** API anahtarının kapsamını kontrol eder (oturumla gelenlerde rol yeterli). */
export function requireScope(scope) {
    return async (req, reply) => {
        if (req.apiKey && !req.apiKey.scopes.includes(scope)) {
            return reply.code(403).send({ error: `API anahtarında "${scope}" yetkisi yok` });
        }
    };
}

/** Denetim günlüğüne yazar. */
export async function audit(req, action, entity = null, entityId = null, details = {}) {
    await sql`
        INSERT INTO audit_log (org_id, user_id, action, entity, entity_id, details)
        VALUES (${req.org?.id ?? null}, ${req.user?.id ?? null}, ${action}, ${entity}, ${entityId === null ? null : String(entityId)}, ${sql.json(details)})`;
}
