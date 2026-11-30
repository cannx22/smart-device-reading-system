// Basit ve şeffaf migration çalıştırıcısı: migrations/NNN_ad.sql dosyalarını
// sırayla, her birini kendi transaction'ında bir kez çalıştırır.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';

const DIR = path.join(ROOT, 'migrations');

export async function migrate(sql, log = console.log) {
    await sql`CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
    // Aynı anda iki konteyner başlarsa (app + worker) çakışmasın
    await sql`SELECT pg_advisory_lock(424242)`;
    try {
        const done = new Set((await sql`SELECT name FROM schema_migrations`).map((r) => r.name));
        const files = readdirSync(DIR).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
        let applied = 0;
        for (const f of files) {
            if (done.has(f)) continue;
            const body = readFileSync(path.join(DIR, f), 'utf8');
            await sql.begin(async (t) => {
                await t.unsafe(body);
                await t`INSERT INTO schema_migrations (name) VALUES (${f})`;
            });
            log(`migration uygulandı: ${f}`);
            applied++;
        }
        return applied;
    } finally {
        await sql`SELECT pg_advisory_unlock(424242)`;
    }
}
