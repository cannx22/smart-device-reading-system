// ═══════════════════════════════════════════════════════════════════════
// SİSTEM İŞLERİ — işçi (worker) bunları zamanlayıcıyla çalıştırır;
// elle de çalıştırılabilir:  npm run job -- consumption.daily
// ═══════════════════════════════════════════════════════════════════════
import { sql as defaultSql } from '../db.js';
import { config } from '../config.js';
import { evaluatePeriodicRules } from './alarms.js';

/**
 * Haberleşme durumunu tazeler: süresi geçen "ok" cihazları "stale" yapar,
 * yeniden veri gelenleri "ok" yapar. Eşik: cihaz tipinin stale_hours ayarı.
 */
export async function refreshCommStatus(sql = defaultSql) {
    const r = await sql`
        UPDATE devices d SET comm_status = x.st, updated_at = now()
        FROM (
            SELECT d2.id,
                   CASE WHEN d2.last_seen_at >= now() - make_interval(hours => COALESCE((dt.settings->>'stale_hours')::int, 48))
                        THEN 'ok' ELSE 'stale' END AS st
            FROM devices d2 JOIN device_types dt ON dt.id = d2.device_type_id
            WHERE d2.last_seen_at IS NOT NULL
        ) x
        WHERE d.id = x.id AND d.comm_status IS DISTINCT FROM x.st AND d.comm_status <> 'error'`;
    return { changed: r.count };
}

/**
 * Günlük tüketim: sayaç tipi (counter) ölçümler için her gün ilk/son okumadan fark.
 * Varsayılan: dün ve bugün (bugün kısmi) yeniden hesaplanır. days ile geriye gidilebilir.
 * Gün sınırı kurumun saat dilimine göredir (Türkiye).
 */
export async function computeDailyConsumption(sql = defaultSql, { days = 2, tz = 'Europe/Istanbul' } = {}) {
    const r = await sql`
        WITH bounds AS (
            SELECT (date_trunc('day', now() AT TIME ZONE ${tz}) - make_interval(days => ${days - 1}::int)) AT TIME ZONE ${tz} AS since
        ),
        daily AS (
            SELECT m.device_id, m.metric_id,
                   (m.ts AT TIME ZONE ${tz})::date AS day,
                   (array_agg(m.value ORDER BY m.ts ASC))[1]  AS first_v,
                   (array_agg(m.value ORDER BY m.ts DESC))[1] AS last_v,
                   count(*) AS samples
            FROM measurements m
            JOIN metrics mt ON mt.id = m.metric_id AND mt.kind = 'counter'
            WHERE m.ts >= (SELECT since FROM bounds) - interval '7 days'
            GROUP BY 1, 2, 3
        ),
        withprev AS (
            SELECT d.*,
                   lag(d.last_v) OVER (PARTITION BY d.device_id, d.metric_id ORDER BY d.day) AS prev_last
            FROM daily d
        )
        INSERT INTO daily_consumption (device_id, metric_id, day, start_value, end_value, consumption, samples, anomaly)
        SELECT device_id, metric_id, day,
               COALESCE(prev_last, first_v) AS start_value,
               last_v,
               CASE WHEN last_v - COALESCE(prev_last, first_v) < 0 THEN NULL
                    ELSE round((last_v - COALESCE(prev_last, first_v))::numeric, 6)::float8 END,
               samples,
               CASE WHEN last_v - COALESCE(prev_last, first_v) < 0 THEN 'reverse' END
        FROM withprev
        WHERE day >= ((SELECT since FROM bounds) AT TIME ZONE ${tz})::date
        ON CONFLICT (device_id, metric_id, day) DO UPDATE SET
            start_value = EXCLUDED.start_value, end_value = EXCLUDED.end_value,
            consumption = EXCLUDED.consumption, samples = EXCLUDED.samples, anomaly = EXCLUDED.anomaly`;
    return { rows: r.count };
}

/** Periyodik alarm kuralları (veri yok, gece tüketimi) — tüm kurumlar */
export async function runPeriodicAlarms(sql = defaultSql) {
    const orgs = await sql`SELECT id FROM organizations WHERE active`;
    const total = { raised: 0, cleared: 0 };
    for (const o of orgs) {
        const s = await evaluatePeriodicRules(sql, o.id);
        total.raised += s.raised;
        total.cleared += s.cleared;
    }
    return total;
}

/** Eski ham mesajları, süresi dolan oturumları, eski iş kayıtlarını temizler. */
export async function retention(sql = defaultSql) {
    const raw = await sql`DELETE FROM raw_messages WHERE received_at < now() - make_interval(days => ${config.rawRetentionDays}::int)`;
    const sess = await sql`DELETE FROM sessions WHERE expires_at < now()`;
    const jobs = await sql`DELETE FROM job_runs WHERE started_at < now() - interval '30 days'`;
    // Çöken bir işçiden kalan "running" kilitleri (2 saatten eski) serbest bırak
    const stuck = await sql`UPDATE job_runs SET status = 'error', finished_at = now(), error = 'Yarıda kaldı (işçi yeniden başladı)'
                            WHERE status = 'running' AND started_at < now() - interval '2 hours'`;
    return { raw: raw.count, sessions: sess.count, job_runs: jobs.count, stuck: stuck.count };
}

export const SYSTEM_JOBS = {
    'status.refresh':    { schedule: '*/15 * * * *', label: 'Haberleşme durumunu tazele', fn: refreshCommStatus },
    'consumption.daily': { schedule: '20 * * * *',   label: 'Günlük tüketim hesabı',      fn: (sql) => computeDailyConsumption(sql) },
    'alarms.periodic':   { schedule: '10 * * * *',   label: 'Periyodik alarm kuralları',  fn: runPeriodicAlarms },
    'retention':         { schedule: '30 3 * * *',   label: 'Eski kayıt temizliği',       fn: retention },
};

/** Sistem işini kilitli çalıştırır (aynı anda tek kopya) ve sonucu job_runs'a yazar. */
export async function runSystemJob(name, sql = defaultSql) {
    const def = SYSTEM_JOBS[name];
    if (!def) throw new Error(`Bilinmeyen iş: ${name}`);
    let id;
    try {
        [{ id }] = await sql`INSERT INTO job_runs (job) VALUES (${name}) RETURNING id`;
    } catch (e) {
        if (e.code === '23505') return { skipped: true };
        throw e;
    }
    try {
        const stats = await def.fn(sql);
        await sql`UPDATE job_runs SET status = 'ok', finished_at = now(), stats = ${sql.json(stats ?? {})} WHERE id = ${id}`;
        return stats;
    } catch (e) {
        await sql`UPDATE job_runs SET status = 'error', finished_at = now(), error = ${e.message} WHERE id = ${id}`;
        throw e;
    }
}
