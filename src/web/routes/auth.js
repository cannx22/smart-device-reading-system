// Giriş / çıkış / kurum değiştirme / şifre değiştirme
import { sql } from '../../db.js';
import { createSession, destroySession, defaultOrgFor, verifyPassword, hashPassword, requireRole, audit } from '../auth.js';

// Basit kaba kuvvet koruması: IP başına 15 dakikada 10 hatalı deneme
const failures = new Map();
const tooMany = (ip) => {
    const f = failures.get(ip);
    if (!f || Date.now() - f.first > 15 * 60_000) return false;
    return f.count >= 10;
};
const fail = (ip) => {
    const f = failures.get(ip);
    if (!f || Date.now() - f.first > 15 * 60_000) failures.set(ip, { first: Date.now(), count: 1 });
    else f.count++;
};

export default async function authRoutes(app) {
    app.get('/login', async (req, reply) => {
        if (req.user) return reply.redirect('/');
        return reply.render('login', { title: 'Giriş', error: null, next: req.query.next || '/' });
    });

    app.post('/login', async (req, reply) => {
        const { username = '', password = '', next = '/' } = req.body || {};
        const safeNext = typeof next === 'string' && next.startsWith('/') && !next.startsWith('//') ? next : '/';
        if (tooMany(req.ip)) {
            return reply.code(429).render('login', { title: 'Giriş', error: 'Çok fazla hatalı deneme. 15 dakika sonra tekrar deneyin.', next: safeNext });
        }
        const [user] = await sql`SELECT * FROM users WHERE lower(username) = lower(${String(username).trim()}) AND active`;
        if (!user || !(await verifyPassword(String(password), user.password_hash))) {
            fail(req.ip);
            return reply.code(401).render('login', { title: 'Giriş', error: 'Kullanıcı adı veya şifre hatalı.', next: safeNext });
        }
        // Eski sistemden gelen PHP özeti ise güncel biçime yükselt
        if (user.password_hash.startsWith('$2y$')) {
            await sql`UPDATE users SET password_hash = ${await hashPassword(String(password))} WHERE id = ${user.id}`;
        }
        failures.delete(req.ip);
        await createSession(reply, req, user, await defaultOrgFor(user));
        return reply.redirect(safeNext);
    });

    app.post('/logout', async (req, reply) => {
        await destroySession(reply, req);
        return reply.redirect('/login');
    });

    app.post('/org/switch', { preHandler: requireRole('viewer') }, async (req, reply) => {
        const orgId = parseInt(req.body.org_id, 10);
        if (req.memberships.some((m) => m.id === orgId)) {
            await sql`UPDATE sessions SET org_id = ${orgId} WHERE id = ${req.sessionId}`;
        }
        return reply.redirect(req.headers.referer && new URL(req.headers.referer, 'http://x').pathname.startsWith('/') ? new URL(req.headers.referer, 'http://x').pathname : '/');
    });

    app.get('/profile', { preHandler: requireRole('viewer') }, async (req, reply) => reply.render('profile', { title: 'Şifre değiştir' }));

    app.post('/profile', { preHandler: requireRole('viewer') }, async (req, reply) => {
        const { current = '', password = '', password2 = '' } = req.body;
        const [u] = await sql`SELECT password_hash FROM users WHERE id = ${req.user.id}`;
        if (!(await verifyPassword(current, u.password_hash))) return reply.flash('error', 'Mevcut şifre hatalı.').redirect('/profile');
        if (password.length < 8) return reply.flash('error', 'Yeni şifre en az 8 karakter olmalı.').redirect('/profile');
        if (password !== password2) return reply.flash('error', 'Yeni şifreler eşleşmiyor.').redirect('/profile');
        await sql`UPDATE users SET password_hash = ${await hashPassword(password)} WHERE id = ${req.user.id}`;
        // Diğer cihazlardaki oturumları kapat
        await sql`DELETE FROM sessions WHERE user_id = ${req.user.id} AND id <> ${req.sessionId}`;
        await audit(req, 'user.password_changed', 'user', req.user.id);
        return reply.flash('success', 'Şifreniz değiştirildi.').redirect('/profile');
    });
}
