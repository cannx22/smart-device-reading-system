// Yönetim → Eski sistemden aktar: SQL dökümünü tarayıcıdan yükleyip arka planda aktarır.
//
// Büyük dosyalar tek istekte yüklenince Coolify/Traefik gibi proxy'ler bağlantıyı kesebiliyor
// (ERR_CONNECTION_RESET). Bu yüzden tarayıcı dosyayı önce gzip ile sıkıştırır
// (CompressionStream; 385 MB → ~32 MB) ve 4 MB'lık parçalar halinde gönderir:
//   POST /admin/legacy-import/chunk?upload=<id>&index=<n>   (gövde: ham bayt)
//   POST /admin/legacy-import/finish                         (JSON: upload, read_since, with_readings)
import { appendFileSync, mkdirSync, unlinkSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from '../../config.js';
import { sql } from '../../db.js';
import { requireRole, audit } from '../auth.js';
import { importLegacy } from '../../legacy/importer.js';
import { computeDailyConsumption } from '../../core/jobs.js';

const DIR = process.env.IMPORT_DIR || path.join(ROOT, 'imports');
const MAX_BYTES = 2 * 1024 ** 3;
const uploadPath = (orgId, id) => path.join(DIR, `legacy-${orgId}-${id}.sql.gz`);

export default async function legacyImportRoutes(app) {
    // Bu eklentinin içinde ham bayt gövdesi (parça yükleme) kabul edilir
    app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 8 * 1024 * 1024 },
        (req, body, done) => done(null, body));

    app.get('/admin/legacy-import', { preHandler: requireRole('admin') }, async (req, reply) => {
        const runs = await sql`
            SELECT id, status, started_at, finished_at, stats, error FROM job_runs
            WHERE job = ${`legacy-import:${req.org.id}`} ORDER BY started_at DESC LIMIT 10`;
        return reply.render('legacy-import', { title: 'Eski sistemden aktar', runs, scripts: ['/public/legacy-import.js'] });
    });

    app.post('/admin/legacy-import/chunk', { preHandler: requireRole('admin') }, async (req, reply) => {
        const id = String(req.query.upload || '');
        const index = parseInt(req.query.index, 10);
        if (!/^[a-z0-9]{8,40}$/i.test(id) || !Number.isInteger(index) || index < 0) return reply.code(400).send({ error: 'Geçersiz parça' });
        if (!Buffer.isBuffer(req.body) || !req.body.length) return reply.code(400).send({ error: 'Boş parça' });
        mkdirSync(DIR, { recursive: true });
        const file = uploadPath(req.org.id, id);
        const size = existsSync(file) ? statSync(file).size : 0;
        if (index === 0 && size) unlinkSync(file);               // yeniden başlatılan yükleme
        else if (index > 0 && !size) return reply.code(409).send({ error: 'Yükleme baştan başlatılmalı' });
        if (size + req.body.length > MAX_BYTES) return reply.code(413).send({ error: 'Dosya çok büyük (en fazla 2 GB)' });
        appendFileSync(file, req.body);
        return { ok: true, received: (index === 0 ? 0 : size) + req.body.length };
    });

    app.post('/admin/legacy-import/finish', { preHandler: requireRole('admin') }, async (req, reply) => {
        const id = String(req.body?.upload || '');
        const file = uploadPath(req.org.id, id);
        if (!/^[a-z0-9]{8,40}$/i.test(id) || !existsSync(file)) return reply.code(400).send({ error: 'Yüklenen dosya bulunamadı' });
        const job = `legacy-import:${req.org.id}`;
        const [running] = await sql`SELECT id FROM job_runs WHERE job = ${job} AND status = 'running'`;
        if (running) return reply.code(409).send({ error: 'Bir aktarım zaten çalışıyor' });

        const readSince = String(req.body.read_since || '');
        const withReadings = Boolean(req.body.with_readings);
        const [{ id: runId }] = await sql`INSERT INTO job_runs (org_id, job) VALUES (${req.org.id}, ${job}) RETURNING id`;
        await audit(req, 'legacy.import_started', 'organization', req.org.id, { file: req.body.filename || null, bytes: statSync(file).size });
        const orgSlug = req.org.slug;

        // Arka planda çalıştır; sayfa job_runs'tan durumu gösterir
        (async () => {
            const log = [];
            try {
                const stats = await importLegacy(sql, {
                    file, orgSlug,
                    readSince: /^\d{4}-\d{2}-\d{2}$/.test(readSince) ? `${readSince}T00:00:00+03:00` : null,
                    withReadings,
                    log: (m) => {
                        log.push(m);
                        sql`UPDATE job_runs SET stats = ${sql.json({ log: log.slice(-30) })} WHERE id = ${runId}`.catch(() => {});
                    },
                });
                log.push('günlük tüketim hesaplanıyor...');
                const cons = await computeDailyConsumption(sql, { days: 400 });
                await sql`UPDATE job_runs SET status = 'ok', finished_at = now(),
                          stats = ${sql.json({ ...stats, daily_consumption: cons.rows, log: log.slice(-30) })} WHERE id = ${runId}`;
            } catch (e) {
                await sql`UPDATE job_runs SET status = 'error', finished_at = now(), error = ${e.message} WHERE id = ${runId}`;
            } finally {
                if (existsSync(file)) unlinkSync(file);
            }
        })();
        return { ok: true, run_id: runId };
    });
}
