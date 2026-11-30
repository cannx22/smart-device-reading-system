// Yönetim → Eski sistemden aktar: SQL dökümünü tarayıcıdan yükleyip arka planda aktarır.
import { createWriteStream, mkdirSync, unlinkSync, existsSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { ROOT } from '../../config.js';
import { sql } from '../../db.js';
import { requireRole, audit } from '../auth.js';
import { importLegacy } from '../../legacy/importer.js';
import { computeDailyConsumption } from '../../core/jobs.js';

const DIR = process.env.IMPORT_DIR || path.join(ROOT, 'imports');

export default async function legacyImportRoutes(app) {
    app.get('/admin/legacy-import', { preHandler: requireRole('admin') }, async (req, reply) => {
        const runs = await sql`
            SELECT id, status, started_at, finished_at, stats, error FROM job_runs
            WHERE job = ${`legacy-import:${req.org.id}`} ORDER BY started_at DESC LIMIT 10`;
        return reply.render('legacy-import', { title: 'Eski sistemden aktar', runs });
    });

    // Dosya yükleme (multipart). CSRF anahtarı adres satırında (?_csrf=) gelir.
    app.post('/admin/legacy-import', { preHandler: requireRole('admin') }, async (req, reply) => {
        const job = `legacy-import:${req.org.id}`;
        const [running] = await sql`SELECT id FROM job_runs WHERE job = ${job} AND status = 'running'`;
        if (running) return reply.flash('warning', 'Bir aktarım zaten çalışıyor.').redirect('/admin/legacy-import');

        const part = await req.file({ limits: { fileSize: 2 * 1024 ** 3 } });
        if (!part) return reply.flash('error', 'Dosya seçilmedi.').redirect('/admin/legacy-import');
        if (!/\.sql(\.gz)?$/i.test(part.filename)) return reply.flash('error', 'Dosya .sql veya .sql.gz olmalı.').redirect('/admin/legacy-import');
        mkdirSync(DIR, { recursive: true });
        const file = path.join(DIR, `legacy-${req.org.id}-${Date.now()}${/\.gz$/i.test(part.filename) ? '.sql.gz' : '.sql'}`);
        await pipeline(part.file, createWriteStream(file));
        if (part.file.truncated) {
            unlinkSync(file);
            return reply.flash('error', 'Dosya çok büyük (en fazla 2 GB).').redirect('/admin/legacy-import');
        }
        const fields = part.fields || {};
        const readSince = fields.read_since?.value || '';
        const withReadings = fields.with_readings?.value === '1';

        const [{ id: runId }] = await sql`INSERT INTO job_runs (org_id, job) VALUES (${req.org.id}, ${job}) RETURNING id`;
        await audit(req, 'legacy.import_started', 'organization', req.org.id, { file: part.filename });
        const orgSlug = req.org.slug;

        // Arka planda çalıştır; sayfa job_runs'tan durumu gösterir
        (async () => {
            const log = [];
            try {
                const stats = await importLegacy(sql, {
                    file, orgSlug,
                    readSince: readSince ? `${readSince}T00:00:00+03:00` : null,
                    withReadings,
                    log: (m) => {
                        log.push(m);
                        sql`UPDATE job_runs SET stats = ${sql.json({ log: log.slice(-30) })} WHERE id = ${runId}`.catch(() => {});
                    },
                });
                const cons = await computeDailyConsumption(sql, { days: 400 });
                await sql`UPDATE job_runs SET status = 'ok', finished_at = now(),
                          stats = ${sql.json({ ...stats, daily_consumption: cons.rows, log: log.slice(-30) })} WHERE id = ${runId}`;
            } catch (e) {
                await sql`UPDATE job_runs SET status = 'error', finished_at = now(), error = ${e.message} WHERE id = ${runId}`;
            } finally {
                if (existsSync(file)) unlinkSync(file);
            }
        })();

        return reply.flash('success', 'Dosya yüklendi, aktarım arka planda başladı. Bu sayfayı yenileyerek ilerlemeyi izleyebilirsiniz.').redirect('/admin/legacy-import');
    });
}
