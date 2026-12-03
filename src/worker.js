// ═══════════════════════════════════════════════════════════════════════
// İŞÇİ (worker) — arka planda sürekli çalışan süreç:
//   • zamanlanmış sistem işleri (durum, tüketim, alarm, temizlik)
//   • pull bağlayıcılar (BVT, Modbus, HTTP çekme) — kendi cron ifadeleriyle
//   • MQTT abonelikleri (mqtt tipi bağlayıcılar)
//   • UDP dinleyicisi (NB-IoT) — UDP_PORT verilmişse
//   • TCP dinleyicisi (SIM kartlı cihazlar, ham soket) — TCP_PORT verilmişse
// Bağlayıcı ayarları değişince 60 sn içinde kendiliğinden yeniden yüklenir.
// ═══════════════════════════════════════════════════════════════════════
import dgram from 'node:dgram';
import net from 'node:net';
import mqtt from 'mqtt';
import { Cron } from 'croner';
import { config } from './config.js';
import { sql, closeDb } from './db.js';
import { migrate } from './migrate.js';
import { SYSTEM_JOBS, runSystemJob } from './core/jobs.js';
import { CONNECTOR_TYPES, runConnector } from './connectors/index.js';
import { decodeBody } from './decoders/index.js';
import { ingest, storeRawError } from './core/pipeline.js';
import { metricsCatalog } from './core/catalog.js';
import { decryptJson } from './lib/crypto.js';
import { handleUdpPacket, handleTcpPacket } from './connectors/udp-listener.js';
import { createTcpFramer } from './connectors/tcp-framer.js';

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
    const rows = await sql`SELECT c.*, o.slug AS org_slug FROM connectors c JOIN organizations o ON o.id = c.org_id WHERE c.enabled`;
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
    // "{org}" yer tutucusu kurumun kısa adıyla değişir (ör. sdrs/{org}/+/up → sdrs/malatya/+/up)
    const topic = String(cfg.topic || '#').replaceAll('{org}', c.org_slug || '');
    client.on('connect', () => {
        client.subscribe(topic, { qos: 1 });
        log(`#${c.id} MQTT bağlandı → ${topic}`);
    });
    client.on('error', (e) => log(`#${c.id} MQTT hata: ${e.message}`));
    client.on('message', async (t, payload) => {
        const source = { transport: 'mqtt', topic: t, bytes: payload.length };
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
            await ingest({ orgId: c.org_id, connector: c, messages, source });
        } catch (e) {
            await storeRawError({ orgId: c.org_id, connectorId: c.id, error: e.message, source,
                                  payload: { topic: t, text: payload.toString('utf8').slice(0, 4000) } })
                .catch((e2) => log(`#${c.id} MQTT arşiv hatası: ${e2.message}`));
        }
    });
    mqttClients.set(c.id, { client, signature });
}

const parseJson = (v) => (typeof v === 'string' ? (v.trim() ? JSON.parse(v) : {}) : v || {});

// ── UDP dinleyicisi (NB-IoT) ─────────────────────────────────────
// Paket: JSON (genel biçim) + "key": bağlayıcı tokenı. Cevap: "OK" / "ERR <neden>"
// Ayrıntılar: connectors/udp-listener.js (anahtarsız paket, ham/HEX arşiv, ayraçlı biçim)
let udp = null;
if (config.udpPort > 0) {
    udp = dgram.createSocket('udp4');
    udp.on('message', async (buf, rinfo) => {
        let reply;
        try {
            reply = await handleUdpPacket(buf, rinfo, { log });
        } catch (e) {
            log(`UDP hata ${rinfo.address}:${rinfo.port}: ${e.message}`);
            reply = `ERR ${e.message}`;
        }
        udp.send(reply, rinfo.port, rinfo.address);
    });
    udp.bind(config.udpPort, () => log(`UDP dinleniyor :${config.udpPort}`));
}

// ── TCP dinleyicisi (SIM kartlı cihazlar) ────────────────────────
// Cihaz TCP_PORT'a bağlanır ve veri basar. Akış paketlere bölünür (connectors/tcp-framer.js):
// metinde her satır bir paket; satırsız metin / ikili veri kısa bir sessizlikten sonra tek paket.
// Her paket UDP ile aynı yoldan işlenir; cevap yalnızca entegrasyonda "Cihaza cevap gönder" açıksa yazılır.
let tcp = null;
if (config.tcpPort > 0) {
    tcp = net.createServer((sock) => {
        const rinfo = { address: (sock.remoteAddress || '').replace(/^::ffff:/, ''), port: sock.remotePort };
        log(`TCP bağlandı ${rinfo.address}:${rinfo.port}`);
        sock.setKeepAlive(true, 60_000);
        sock.setTimeout(30 * 60_000, () => sock.destroy());   // 30 dk sessiz bağlantı kapatılır
        let chain = Promise.resolve();
        const framer = createTcpFramer((buf) => {
            chain = chain.then(async () => {
                let res;
                try {
                    res = await handleTcpPacket(buf, rinfo, { log });
                } catch (e) {
                    log(`TCP hata ${rinfo.address}:${rinfo.port}: ${e.message}`);
                    return;
                }
                if (res.connector?.config?.reply && !sock.destroyed) sock.write(`${res.reply}\r\n`);
            });
        });
        sock.on('data', (d) => framer.push(d));
        sock.on('end', () => framer.flush());
        sock.on('close', () => { framer.flush(); log(`TCP kapandı ${rinfo.address}:${rinfo.port}`); });
        sock.on('error', (e) => log(`TCP soket hatası ${rinfo.address}:${rinfo.port}: ${e.message}`));
    });
    tcp.on('error', (e) => log(`TCP sunucu hatası: ${e.message}`));
    tcp.listen(config.tcpPort, () => log(`TCP dinleniyor :${config.tcpPort}`));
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
    tcp?.close();
    await closeDb();
    process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
