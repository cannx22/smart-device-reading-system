// Bağlayıcı kaydı ve ortak yardımcılar.
// Yeni bir veri kaynağı eklemek: bu klasöre bir modül yazıp aşağıdaki listeye eklemek yeterli.
import { sql as defaultSql } from '../db.js';
import { decryptJson } from '../lib/crypto.js';
import { bvtPolymeter } from './bvt-polymeter.js';
import { modbusTcp } from './modbus-tcp.js';
import { httpPull } from './http-pull.js';
import { httpPush, httpFlex, chirpstackPush, mbusPush, mqttStream, udpStream, tcpStream } from './push.js';

export const CONNECTOR_TYPES = Object.fromEntries(
    [httpPush, httpFlex, chirpstackPush, mbusPush, mqttStream, udpStream, tcpStream, bvtPolymeter, modbusTcp, httpPull].map((c) => [c.type, c]),
);

export const KIND_LABELS = {
    push: 'Cihaz / ağ bize yollar (HTTP)',
    stream: 'Sürekli bağlantı (MQTT / UDP / TCP)',
    pull: 'Sistem kendisi okur (zamanlanmış)',
};

/** Bir pull bağlayıcıyı çalıştırır ve sonucunu kaydeder (job_runs + connectors). */
export async function runConnector(connectorId, { sql = defaultSql, log = () => {} } = {}) {
    const [c] = await sql`SELECT * FROM connectors WHERE id = ${connectorId}`;
    if (!c) throw new Error('Bağlayıcı bulunamadı');
    const def = CONNECTOR_TYPES[c.type];
    if (!def?.run) throw new Error(`"${c.type}" çalıştırılabilir bir bağlayıcı değil`);

    const job = `connector:${c.id}`;
    let runId;
    try {
        [{ id: runId }] = await sql`INSERT INTO job_runs (org_id, job) VALUES (${c.org_id}, ${job}) RETURNING id`;
    } catch (e) {
        if (e.code === '23505') return { skipped: true, reason: 'zaten çalışıyor' };
        throw e;
    }
    await sql`UPDATE connectors SET last_status = 'running', last_run_at = now() WHERE id = ${c.id}`;
    try {
        const stats = await def.run({ sql, connector: c, config: c.config || {}, secrets: decryptJson(c.secrets), log });
        await sql`UPDATE job_runs SET status = 'ok', finished_at = now(), stats = ${sql.json(stats ?? {})} WHERE id = ${runId}`;
        await sql`UPDATE connectors SET last_status = 'ok', last_message = ${summarize(stats)} WHERE id = ${c.id}`;
        return stats;
    } catch (e) {
        await sql`UPDATE job_runs SET status = 'error', finished_at = now(), error = ${e.message} WHERE id = ${runId}`;
        await sql`UPDATE connectors SET last_status = 'error', last_message = ${e.message.slice(0, 500)} WHERE id = ${c.id}`;
        throw e;
    }
}

function summarize(stats) {
    if (!stats) return 'Tamamlandı';
    const s = stats.status ?? stats;
    const parts = [];
    if (s.received !== undefined) parts.push(`${s.received} mesaj`);
    if (s.matched !== undefined) parts.push(`${s.matched} eşleşti`);
    if (s.unmatched) parts.push(`${s.unmatched} eşleşmedi`);
    if (stats.signal_queried) parts.push(`${stats.signal_queried} sinyal`);
    if (s.measurements !== undefined) parts.push(`${s.measurements} ölçüm`);
    return parts.join(', ') || 'Tamamlandı';
}
