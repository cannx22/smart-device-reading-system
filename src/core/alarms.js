// ═══════════════════════════════════════════════════════════════════════
// ALARMLAR
//   • Anlık: veri geldiği anda — cihaz alarm bitleri (alarm_*) ve eşik kuralları
//   • Periyodik: işçi (worker) düzenli çalıştırır — "veri gelmiyor", gece debisi
// Aynı cihaz + kod için açık alarm varsa yenisi açılmaz; tekrar sayısı artar.
// Koşul düzelince (bit 0'a döndü, değer eşiğin içine girdi) alarm kendiliğinden kapanır.
// ═══════════════════════════════════════════════════════════════════════
import { sql as defaultSql } from '../db.js';
import { metricsCatalog } from './catalog.js';

const FLAG_SEVERITY = {
    alarm_burst: 'critical',
    alarm_leak: 'warning',
    alarm_reverse_flow: 'warning',
    alarm_tamper: 'warning',
    alarm_dry: 'warning',
    alarm_fault: 'warning',
    alarm_battery: 'info',
};

/** Alarm aç (açık olan varsa günceller). */
export async function raiseAlarm(sql, { orgId, deviceId, ruleId = null, code, severity, message, value = null }) {
    await sql`
        INSERT INTO alarms (org_id, device_id, rule_id, code, severity, message, last_value)
        VALUES (${orgId}, ${deviceId}, ${ruleId}, ${code}, ${severity}, ${message}, ${value})
        ON CONFLICT (device_id, code) WHERE status <> 'closed'
        DO UPDATE SET occurrences = alarms.occurrences + 1, last_seen_at = now(),
                      last_value = EXCLUDED.last_value, message = EXCLUDED.message`;
}

/** Koşulu düzelen alarmı kapatır. */
export async function clearAlarm(sql, deviceId, code) {
    await sql`
        UPDATE alarms SET status = 'closed', closed_at = now()
        WHERE device_id = ${deviceId} AND code = ${code} AND status <> 'closed'`;
}

/**
 * Yeni gelen değerlere göre anlık alarmları değerlendirir.
 * @param {Map<number, Record<string, number>>} latestVals deviceId → {metricCode: value}
 */
export async function evaluateDevices(sql = defaultSql, orgId, latestVals) {
    const catalog = await metricsCatalog();
    const rules = await sql`
        SELECT id, name, device_type_id, device_id, metric_code, condition, threshold, severity
        FROM alarm_rules
        WHERE org_id = ${orgId} AND enabled AND condition IN ('above', 'below')`;

    let types = new Map();
    if (rules.some((r) => r.device_type_id)) {
        const ids = [...latestVals.keys()];
        const rows = await sql`SELECT id, device_type_id FROM devices WHERE id = ANY(${ids}::int[])`;
        types = new Map(rows.map((r) => [r.id, r.device_type_id]));
    }

    for (const [deviceId, vals] of latestVals) {
        // Cihazın kendi alarm bitleri
        for (const [code, v] of Object.entries(vals)) {
            if (!code.startsWith('alarm_')) continue;
            const label = catalog.byCode.get(code)?.name ?? code;
            if (v) {
                await raiseAlarm(sql, { orgId, deviceId, code: `flag:${code}`, severity: FLAG_SEVERITY[code] ?? 'warning',
                                        message: `Cihaz alarmı: ${label}`, value: v });
            } else {
                await clearAlarm(sql, deviceId, `flag:${code}`);
            }
        }
        // Eşik kuralları
        for (const r of rules) {
            if (r.device_id && r.device_id !== deviceId) continue;
            if (r.device_type_id && types.get(deviceId) !== r.device_type_id) continue;
            if (!(r.metric_code in vals) || r.threshold === null) continue;
            const v = vals[r.metric_code];
            const bad = r.condition === 'above' ? v > r.threshold : v < r.threshold;
            const code = `rule:${r.id}`;
            if (bad) {
                const m = catalog.byCode.get(r.metric_code);
                await raiseAlarm(sql, {
                    orgId, deviceId, ruleId: r.id, code, severity: r.severity, value: v,
                    message: `${r.name}: ${m?.name ?? r.metric_code} = ${v}${m?.unit ? ' ' + m.unit : ''} `
                           + `(${r.condition === 'above' ? 'üst' : 'alt'} sınır ${r.threshold})`,
                });
            } else {
                await clearAlarm(sql, deviceId, code);
            }
        }
    }
}

/**
 * Periyodik kurallar: "veri gelmiyor" (no_data) ve gece debisi (night_flow).
 * İşçi saatte bir çalıştırır.
 */
export async function evaluatePeriodicRules(sql = defaultSql, orgId) {
    const rules = await sql`
        SELECT * FROM alarm_rules
        WHERE org_id = ${orgId} AND enabled AND condition IN ('no_data', 'night_flow')`;
    const stats = { raised: 0, cleared: 0 };

    for (const r of rules) {
        const code = `rule:${r.id}`;
        if (r.condition === 'no_data') {
            const hours = r.threshold ?? 48;
            // Kural kapsamındaki takılı cihazlar
            const devices = await sql`
                SELECT d.id, d.last_seen_at,
                       (d.last_seen_at IS NULL OR d.last_seen_at < now() - make_interval(hours => ${hours}::int)) AS silent
                FROM devices d
                WHERE d.org_id = ${orgId} AND d.status = 'installed'
                  AND (${r.device_id}::int IS NULL OR d.id = ${r.device_id})
                  AND (${r.device_type_id}::int IS NULL OR d.device_type_id = ${r.device_type_id})
                  AND d.first_seen_at IS NOT NULL`;   // hiç veri göndermemiş cihazda alarm üretme (montaj aşaması)
            for (const d of devices) {
                if (d.silent) {
                    await raiseAlarm(sql, { orgId, deviceId: d.id, ruleId: r.id, code, severity: r.severity,
                        message: `${r.name}: ${hours} saattir veri yok` });
                    stats.raised++;
                } else {
                    await clearAlarm(sql, d.id, code);
                }
            }
        } else if (r.condition === 'night_flow') {
            // Dün gece 02:00–05:00 arası tüketim (sayaç endeks farkı) eşiği aşıyorsa kaçak şüphesi
            const threshold = r.threshold ?? 0.01; // m³ (3 saatte 10 litre)
            const rows = await sql`
                WITH w AS (
                    SELECT m.device_id, max(m.value) - min(m.value) AS used
                    FROM measurements m
                    JOIN devices d ON d.id = m.device_id
                    JOIN device_types dt ON dt.id = d.device_type_id
                    JOIN metrics mt ON mt.id = m.metric_id AND mt.code = 'volume'
                    WHERE d.org_id = ${orgId} AND d.status = 'installed'
                      AND (${r.device_id}::int IS NULL OR d.id = ${r.device_id})
                      AND (${r.device_type_id}::int IS NULL OR d.device_type_id = ${r.device_type_id})
                      -- Kapsam verilmemişse yalnızca abone su sayaçları (ana hat / kuyu debimetresinde gece akışı normaldir)
                      AND (${r.device_id}::int IS NOT NULL OR ${r.device_type_id}::int IS NOT NULL OR dt.category = 'water_meter')
                      AND m.ts >= (date_trunc('day', now() AT TIME ZONE 'Europe/Istanbul') + interval '2 hours') AT TIME ZONE 'Europe/Istanbul'
                      AND m.ts <  (date_trunc('day', now() AT TIME ZONE 'Europe/Istanbul') + interval '5 hours') AT TIME ZONE 'Europe/Istanbul'
                    GROUP BY m.device_id HAVING count(*) >= 2
                )
                SELECT device_id, used FROM w`;
            for (const row of rows) {
                if (row.used > threshold) {
                    await raiseAlarm(sql, { orgId, deviceId: row.device_id, ruleId: r.id, code, severity: r.severity,
                        value: row.used, message: `${r.name}: gece 02-05 arası ${(row.used * 1000).toFixed(0)} L tüketim (kaçak şüphesi)` });
                    stats.raised++;
                } else {
                    await clearAlarm(sql, row.device_id, code);
                    stats.cleared++;
                }
            }
        }
    }
    return stats;
}

/** Yeni kurum için makul varsayılan alarm kuralları. */
export async function seedDefaultRules(sql, orgId) {
    const rows = [
        { org_id: orgId, name: 'Veri gelmiyor (su sayacı, 10 gün)', condition: 'no_data', threshold: 240, severity: 'warning',
          device_type_id: null, metric_code: null },
        { org_id: orgId, name: 'Gece tüketimi (kaçak şüphesi)', condition: 'night_flow', threshold: 0.02, severity: 'info',
          device_type_id: null, metric_code: 'volume' },
        { org_id: orgId, name: 'Düşük basınç', condition: 'below', threshold: 1.0, severity: 'warning',
          device_type_id: null, metric_code: 'pressure' },
        { org_id: orgId, name: 'Yüksek basınç', condition: 'above', threshold: 10.0, severity: 'warning',
          device_type_id: null, metric_code: 'pressure' },
        { org_id: orgId, name: 'Düşük pil', condition: 'below', threshold: 15, severity: 'info',
          device_type_id: null, metric_code: 'battery_pct' },
        { org_id: orgId, name: 'Klor düşük', condition: 'below', threshold: 0.2, severity: 'critical',
          device_type_id: null, metric_code: 'chlorine' },
    ];
    await sql`INSERT INTO alarm_rules ${sql(rows)}`;
}
