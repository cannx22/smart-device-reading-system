// Fastify uygulamasını kurar (sunucu ve testler bunu kullanır).
import path from 'node:path';
import Fastify from 'fastify';
import fastifyView from '@fastify/view';
import fastifyStatic from '@fastify/static';
import fastifyCookie from '@fastify/cookie';
import fastifyFormbody from '@fastify/formbody';
import fastifyMultipart from '@fastify/multipart';
import ejs from 'ejs';
import { ROOT, config } from '../config.js';
import { loadIdentity } from './auth.js';
import { helpers } from './helpers.js';

import authRoutes from './routes/auth.js';
import dashboardRoutes from './routes/dashboard.js';
import locationRoutes from './routes/locations.js';
import deviceRoutes from './routes/devices.js';
import mapRoutes from './routes/map.js';
import alarmRoutes from './routes/alarms.js';
import zoneRoutes from './routes/zones.js';
import reportRoutes from './routes/reports.js';
import integrationRoutes from './routes/integrations.js';
import gatewayRoutes from './routes/gateways.js';
import adminRoutes from './routes/admin.js';
import ingestRoutes from './routes/ingest.js';
import apiRoutes from './routes/api.js';
import legacyImportRoutes from './routes/legacy-import.js';
import docsRoutes from './routes/docs.js';
import kmlImportRoutes from './routes/kml-import.js';
import liveRoutes from './routes/live.js';

export async function buildApp({ logger = true } = {}) {
    const app = Fastify({
        logger: logger ? { level: config.logLevel } : false,
        trustProxy: true,              // Coolify/Traefik arkasında gerçek IP ve https
        bodyLimit: 10 * 1024 * 1024,   // toplu ingest için 10 MB
    });

    await app.register(fastifyCookie);
    await app.register(fastifyFormbody);
    await app.register(fastifyMultipart, { limits: { fileSize: 50 * 1024 * 1024, files: 1 } });
    // M-Bus konsantratörleri düz metin (satır başına HEX çerçeve) yollayabilir
    app.addContentTypeParser('text/plain', { parseAs: 'string' }, (req, body, done) => done(null, body));

    await app.register(fastifyStatic, { root: path.join(ROOT, 'src/web/public'), prefix: '/public/' });
    const vendor = (dir, prefix) => app.register(fastifyStatic, { root: path.join(ROOT, 'node_modules', dir), prefix, decorateReply: false });
    await vendor('bootstrap/dist', '/vendor/bootstrap/');
    await vendor('bootstrap-icons/font', '/vendor/bootstrap-icons/');
    await vendor('leaflet/dist', '/vendor/leaflet/');
    await vendor('chart.js/dist', '/vendor/chartjs/');
    await vendor('@fontsource-variable/geist', '/vendor/geist/');
    await vendor('@fontsource-variable/geist-mono', '/vendor/geist-mono/');

    await app.register(fastifyView, {
        engine: { ejs },
        root: path.join(ROOT, 'src/web/views'),
        defaultContext: { h: helpers, appName: 'SDRS', publicUrl: config.publicUrl },
    });

    // Kısa ömürlü bildirim mesajları ("Kaydedildi" vb.) — tek seferlik çerez
    app.decorateReply('flash', function (type, message) {
        this.setCookie('sdrs_flash', JSON.stringify({ type, message }), { path: '/', httpOnly: true, sameSite: 'lax', maxAge: 30 });
        return this;
    });
    /** Sayfa çizer: req, flash ve sayfa verisini şablona verir. */
    app.decorateReply('render', function (page, data = {}) {
        const req = this.request;
        let flash = null;
        if (req.cookies?.sdrs_flash) {
            try { flash = JSON.parse(req.cookies.sdrs_flash); } catch { /* yok say */ }
            this.clearCookie('sdrs_flash', { path: '/' });
        }
        return this.view(`pages/${page}.ejs`, { req, flash, title: '', ...data });
    });

    app.addHook('onRequest', async (req) => {
        if (req.url.startsWith('/public/') || req.url.startsWith('/vendor/') || req.url === '/health') return;
        await loadIdentity(req);
    });

    app.get('/health', async () => ({ ok: true, time: new Date().toISOString() }));

    await app.register(authRoutes);
    await app.register(dashboardRoutes);
    await app.register(locationRoutes);
    await app.register(deviceRoutes);
    await app.register(mapRoutes);
    await app.register(alarmRoutes);
    await app.register(zoneRoutes);
    await app.register(reportRoutes);
    await app.register(integrationRoutes);
    await app.register(gatewayRoutes);
    await app.register(adminRoutes);
    await app.register(ingestRoutes);
    await app.register(legacyImportRoutes);
    await app.register(docsRoutes);
    await app.register(kmlImportRoutes);
    await app.register(liveRoutes);
    await app.register(apiRoutes, { prefix: '/api/v1' });

    app.setNotFoundHandler((req, reply) => {
        if (req.url.startsWith('/api/') || req.url.startsWith('/ingest')) return reply.code(404).send({ error: 'Bulunamadı' });
        return reply.code(404).render('error', { title: 'Bulunamadı', message: 'Aradığınız sayfa bulunamadı.' });
    });
    app.setErrorHandler((err, req, reply) => {
        req.log.error(err);
        const code = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
        const message = code < 500 ? err.message : 'Beklenmeyen bir hata oluştu. Kayıtlara yazıldı.';
        if (req.url.startsWith('/api/') || req.url.startsWith('/ingest') || req.headers.accept?.includes('application/json')) {
            return reply.code(code).send({ error: message });
        }
        return reply.code(code).render('error', { title: 'Hata', message });
    });

    return app;
}

/** Kullanıcıya gösterilecek hata (400). */
export function userError(message, statusCode = 400) {
    const e = new Error(message);
    e.statusCode = statusCode;
    return e;
}
