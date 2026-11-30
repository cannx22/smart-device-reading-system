// ═══════════════════════════════════════════════════════════════════════
// İŞÇİ (worker) — arka planda sürekli çalışan süreç:
//   • zamanlanmış sistem işleri (durum, tüketim, alarm, temizlik)
//   • pull bağlayıcılar (BVT, Modbus, HTTP çekme) — kendi cron ifadeleriyle
//   • MQTT abonelikleri (mqtt tipi bağlayıcılar)
//   • UDP dinleyicisi (NB-IoT) — UDP_PORT verilmişse
// Bağlayıcı ayarları değişince 60 sn içinde kendiliğinden yeniden yüklenir.
// ═══════════════════════════════════════════════════════════════════════
import dgram from 'node:dgram';
import mqtt from 'mqtt';
import { Cron } from 'croner';
import { config } from './config.js';
import { sql, closeDb } from './db.js';
import { migrate } from './migrate.js';
import { SYSTEM_JOBS, runSystemJob } from './core/jobs.js';
import { CONNECTOR_TYPES, runConnector } from './connectors/index.js';
import { decodeBody } from './decoders/index.js';
import { ingest } from './core/pipeline.js';
import { metricsCatalog } from './core/catalog.js';
import { decryptJson, sha256 } from './lib/crypto.js';

const log = (...a) => console.log(new Date().toISOString(), '[worker]', ...a);

await migrate(sql, log);

// ── Sistem işleri ─────────────────────────────────────────────────
const systemCrons = Object.entries(SYSTEM_JOBS).map(([name, def]) =>
    new Cron(def.schedule, { timezone: 'Europe/Istanbul', protect: true }, async () => {
        try {
            const s = await runSystemJob(name);
            log(`${name} tamam`, JSON.stringify(s));
        } catch (e) {
            log(`${name} HATA: ${e.message}`);
        }
    }));

// ── Pull bağlayıcıları + MQTT abonelikleri ───────────────────────
const connectorCrons = new Map();   // id → { cron, signature }
const mqttClients = new Map();      // id → { client, signature }

async function reloadConnectors() {
    const rows = await sql`SELECT * FROM connectors WHERE enabled`;
    const seen = new Set();
    for (const c of rows) {
        const def = CONNECTOR_TYPES[c.type];
        if (!def) continue;
        const signature = JSON.stringify([c.config, c.secrets, c.schedule, c.updated_at ?? null]);
        seen.add(c.id);

        if (def.kind === 'pull') {
            const schedule = c.schedule || def.defaultSchedule;
            const cur = connectorCrons.get(c.id);
            if (cur && cur.signature === signature) continue;
            cur?.cron.stop();
            try {
                const cron = new Cron(schedule, { timezone: 'Europe/Istanbul', protect: true }, async () => {
                    try {
                        const s = await runConnector(c.id, { log: (m) => log(`#${c.id} ${c.name}: ${m}`) });
                        log(`#${c.id} ${c.name} tamam`, JSON.stringify(s));
                    } catch (e) {
                        log(`#${c.id} ${c.name} HATA: ${e.message}`);
                    }
                });
                connectorCrons.set(c.id, { cron, signature });
                log(`bağlayıcı zamanlandı #${c.id} ${c.name} (${schedule})`);
            } catch (e) {
                log(`#${c.id} geçersiz zamanlama "${schedule}": ${e.message}`);
            }
        }

        if (c.type === 'mqtt') {
            const cur = mqttClients.get(c.id);
            if (cur && cur.signature === signature) continue;
            cur?.client.end(true);
            startMqtt(c, signature);
        }
    }
    // Silinen / kapatılan bağlayıcıları durdur
    for (const [id, v] of connectorCrons) if (!seen.has(id)) { v.cron.stop(); connectorCrons.delete(id); }
    for (const [id, v] of mqttClients) if (!seen.has(id)) { v.client.end(true); mqttClients.delete(id); }
}

function startMqtt(c, signature) {
    const cfg = c.config || {};
    const secrets = decryptJson(c.secrets);
    const url = cfg.url || config.mqttUrl;
    if (!url) { log(`#${c.id} MQTT: broker adresi yok (MQTT_URL ya da bağlayıcı ayarı)`); return; }
    const client = mqtt.connect(url, {
        username: secrets.username || (cfg.url ? undefined : config.mqttUsername) || undefined,
        password: secrets.password || (cfg.url ? undefined : config.mqttPassword) || undefined,
        clientId: `sdrs-worker-${c.id}-${Math.random().toString(16).slice(2, 8)}`,
        reconnectPeriod: 5000,
    });
    const topic = cfg.topic || '#';
    client.on('connect', () => {
        client.subscribe(topic, { qos: 1 });
        log(`#${c.id} MQTT bağlandı → ${topic}`);
    });
    client.on('error', (e) => log(`#${c.id} MQTT hata: ${e.message}`));
    client.on('message', async (t, payload) => {
        try {
            const catalog = await metricsCatalog();
            const text = payload.toString('utf8');
            const format = cfg.format || 'generic-json';
            let body;
            if (format === 'mbus-hex' || format === 'wmbus-hex') {
                body = text.trim().startsWith('{') ? JSON.parse(text) : text;
            } else if (format === 'delimited') {
                body = text;
            } else {
                body = JSON.parse(text);
            }
            const messages = decodeBody(format, body, {
                aliases: parseJson(cfg.aliases), scale: parseJson(cfg.scale), known: new Set(catalog.byCode.keys()),
                columns: cfg.columns, delimiter: cfg.delimiter, mediumFilter: cfg.medium_filter,
            });
            if (!messages.length) return; // filtreye takılan paket (ör. su dışı sayaç türü)
            // Cihaz kimliği konudan alınacaksa (ör. sdrs/malatya/imei:8612.../up)
            const lvl = Number(cfg.device_from_topic);
            if (lvl > 0) {
                const part = t.split('/')[lvl - 1];
                if (part) for (const m of messages) m.refs = [...(m.refs || []), part.includes(':') ? part : { kind: 'external', value: part }];
            }
            await ingest({ orgId: c.org_id, connector: c, messages });
        } catch (e) {
            await sql`INSERT INTO raw_messages (org_id, connector_id, payload, status, error)
                      VALUES (${c.org_id}, ${c.id}, ${sql.json({ topic: t, text: payload.toString('utf8').slice(0, 4000) })}, 'error', ${e.message})`;
        }
    });
    mqttClients.set(c.id, { client, signature });
}

const parseJson = (v) => (typeof v === 'string' ? (v.trim() ? JSON.parse(v) : {}) : v || {});

// ── UDP dinleyicisi (NB-IoT) ─────────────────────────────────────
// Paket: JSON (genel biçim) + "key": bağlayıcı tokenı. Cevap: "OK" / "ERR <neden>"
let udp = null;
if (config.udpPort > 0) {
    udp = dgram.createSocket('udp4');
    udp.on('message', async (buf, rinfo) => {
        let reply = 'OK';
        try {
            const body = JSON.parse(buf.toString('utf8'));
            const key = body.key || body.token;
            if (!key) throw new Error('key yok');
            const [c] = await sql`SELECT * FROM connectors WHERE ingest_token_hash = ${sha256(key)} AND enabled AND type = 'udp'`;
            if (!c) throw new Error('geçersiz key');
            delete body.key; delete body.token;
            const catalog = await metricsCatalog();
            const cfg = c.config || {};
            const messages = decodeBody('generic-json', body, { aliases: parseJson(cfg.aliases), scale: parseJson(cfg.scale), known: new Set(catalog.byCode.keys()) });
            const s = await ingest({ orgId: c.org_id, connector: c, messages });
            if (!s.matched) reply = 'ERR cihaz bulunamadı';
        } catch (e) {
            reply = `ERR ${e.message}`;
        }
        udp.send(reply, rinfo.port, rinfo.address);
    });
    udp.bind(config.udpPort, () => log(`UDP dinleniyor :${config.udpPort}`));
}

await reloadConnectors();
const reloadTimer = setInterval(() => reloadConnectors().catch((e) => log('yeniden yükleme hatası', e.message)), 60_000);
log(`işçi çalışıyor — ${systemCrons.length} sistem işi, ${connectorCrons.size} zamanlanmış bağlayıcı, ${mqttClients.size} MQTT aboneliği`);

async function shutdown() {
    log('kapanıyor...');
    clearInterval(reloadTimer);
    systemCrons.forEach((c) => c.stop());
    for (const v of connectorCrons.values()) v.cron.stop();
    for (const v of mqttClients.values()) v.client.end(true);
    udp?.close();
    await closeDb();
    process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
