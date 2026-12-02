// ═══════════════════════════════════════════════════════════════════════
// VERİ ALMA UÇLARI (push) — cihaz, ağ sunucusu veya konsantratör veriyi buraya yollar.
//
//   POST /ingest/{token}                         (token adreste)
//   POST /ingest   + Authorization: Bearer {token}
//
// Token, Entegrasyonlar sayfasında push bağlayıcısı oluşturulunca verilir; veritabanında
// yalnızca özeti tutulur. Gövde: JSON (genel biçim / ChirpStack) veya text/plain
// (M-Bus: satır başına bir HEX çerçeve). Oturum / CSRF gerekmez.
// ═══════════════════════════════════════════════════════════════════════
import { sql } from '../../db.js';
import { sha256 } from '../../lib/crypto.js';
import { CONNECTOR_TYPES } from '../../connectors/index.js';
import { decodeBody } from '../../decoders/index.js';
import { ingest, storeRawError } from '../../core/pipeline.js';
import { metricsCatalog } from '../../core/catalog.js';

const RATE_LIMIT = 600;          // bağlayıcı başına dakikada en fazla istek
const rate = new Map();           // connectorId → { start, count }

function allow(connectorId) {
    const now = Date.now();
    const r = rate.get(connectorId);
    if (!r || now - r.start > 60_000) {
        rate.set(connectorId, { start: now, count: 1 });
        return true;
    }
    r.count++;
    return r.count <= RATE_LIMIT;
}

const parseJson = (v) => {
    if (!v) return {};
    if (typeof v === 'object') return v;
    try { return JSON.parse(v); } catch { return {}; }
};

async function findConnector(token) {
    if (!token || token.length < 16) return null;
    const [c] = await sql`SELECT * FROM connectors WHERE ingest_token_hash = ${sha256(token)} AND enabled`;
    if (!c || CONNECTOR_TYPES[c.type]?.kind !== 'push') return null;
    return c;
}

function formatFor(c) {
    if (c.type === 'mbus-http') return c.config?.wireless ? 'wmbus-hex' : 'mbus-hex';
    return CONNECTOR_TYPES[c.type].format;
}

/** ChirpStack "up" dışı olaylar: status (pil) işlenir, diğerleri yok sayılır. */
function chirpstackNonUp(event, body) {
    if (event === 'status' && body && typeof body === 'object') {
        const devEui = body.deviceInfo?.devEui ?? body.devEui;
        const level = body.batteryLevel ?? (body.batteryLevelUnavailable ? null : undefined);
        if (devEui && Number.isFinite(Number(level))) {
            return [{ refs: [{ kind: 'dev_eui', value: devEui }], ts: body.time ?? null,
                      values: { battery_pct: Number(level) }, raw: { event: 'status', devEui, batteryLevel: level, margin: body.margin } }];
        }
    }
    return null;
}

/** Gelen gövdenin arşive yazılacak hali (metin / HEX / nesne). */
function archivable(body) {
    if (Buffer.isBuffer(body)) return { hex: body.toString('hex').slice(0, 16000) };
    if (typeof body === 'string') return { text: body.slice(0, 8000) };
    return body ?? {};
}

/** Adres parametrelerinden token dışındakiler (GET ile veri yollayan cihazlar için). */
function queryData(q) {
    const out = {};
    for (const [k, v] of Object.entries(q || {})) if (!['key', 'token', 'event'].includes(k)) out[k] = v;
    return out;
}

async function handle(req, reply, token, { body = req.body } = {}) {
    const c = await findConnector(token);
    if (!c) return reply.code(401).send({ error: 'Geçersiz veya kapalı veri gönderme anahtarı' });
    const textReply = c.config?.reply === 'text';
    // Kısa cevap isteyen cihazlar: "OK" / "ERR <neden>"
    const send = (code, obj) => (textReply
        ? reply.code(code).type('text/plain; charset=utf-8').send(obj.error ? `ERR ${obj.error}` : 'OK')
        : reply.code(code).send(obj));
    if (!allow(c.id)) return send(429, { error: `Hız sınırı: dakikada en fazla ${RATE_LIMIT} istek` });

    if (body === undefined || body === null || body === '' || (Buffer.isBuffer(body) && !body.length)) {
        return send(400, { error: 'Gövde boş' });
    }

    const format = formatFor(c);
    const source = {
        transport: 'http', method: req.method, ip: req.ip,
        content_type: String(req.headers['content-type'] || '').slice(0, 80) || null,
        bytes: Number(req.headers['content-length']) || null,
    };
    let messages;
    try {
        if (format === 'chirpstack') {
            const event = String(req.query.event ?? 'up').toLowerCase();
            if (event !== 'up') {
                messages = chirpstackNonUp(event, body);
                if (!messages) return send(200, { ok: true, ignored: true, event });
            }
        }
        if (!messages) {
            const catalog = await metricsCatalog();
            const cfg = c.config || {};
            messages = decodeBody(format, body, {
                aliases: parseJson(cfg.aliases), scale: parseJson(cfg.scale), known: new Set(catalog.byCode.keys()),
                textFormat: cfg.text_format, columns: cfg.columns, delimiter: cfg.delimiter, mediumFilter: cfg.medium_filter,
            });
        }
        if (!messages.length) {
            if (format === 'flex' && c.config?.medium_filter) return send(200, { ok: true, ignored: true });
            throw new Error('Gövdede mesaj bulunamadı');
        }
    } catch (e) {
        await storeRawError({ orgId: c.org_id, connectorId: c.id, error: e.message, source, payload: archivable(body) });
        return send(400, { error: `Veri çözülemedi: ${e.message}` });
    }

    const s = await ingest({ orgId: c.org_id, connector: c, messages, source });
    if (textReply && !s.matched && !s.registered) return send(200, { error: s.errors ? 'mesajda geçerli cihaz kimliği yok' : 'cihaz bulunamadı' });
    return send(200, {
        ok: true, received: s.received, matched: s.matched, unmatched: s.unmatched,
        registered: s.registered, measurements: s.measurements, errors: s.errors,
    });
}

/** Token: adres (/ingest/TOKEN), ?key= / ?token=, Authorization: Bearer ya da X-Ingest-Token başlığı */
function tokenFrom(req) {
    const auth = String(req.headers.authorization || '');
    if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
    return String(req.headers['x-ingest-token'] || req.query?.key || req.query?.token || '');
}

/** İçerik ne olursa olsun kabul: JSON görünüyorsa JSON, yazdırılabilir metinse metin, değilse Buffer (HEX arşivlenir). */
function anyBodyParser(req, buf, done) {
    const s = buf.toString('utf8');
    if (/[\u0000-\u0008\u000e-\u001f�]/.test(s)) return done(null, buf);
    const t = s.trim();
    if (t.startsWith('{') || t.startsWith('[')) {
        try { return done(null, JSON.parse(t)); } catch { /* bozuk JSON: metin olarak geçer, çözücü hata verir */ }
    }
    done(null, s);
}

export default async function ingestRoutes(app) {
    // Tüm hatalar tek biçimde: { error } (bozuk JSON, çok büyük gövde vb. dahil)
    app.setErrorHandler((err, req, reply) => {
        const code = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
        if (code >= 500) req.log.error(err);
        const msg = err.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ? 'Gövde geçerli bir JSON değil'
            : err.code === 'FST_ERR_CTP_BODY_TOO_LARGE' ? 'Gövde çok büyük (en fazla 10 MB)'
            : code < 500 ? err.message : 'Sunucu hatası';
        return reply.code(code).send({ error: msg });
    });

    // ChirpStack, gateway'ler ve basit cihazlar application/octet-stream ya da başka/boş tür yollayabilir
    app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, anyBodyParser);
    app.addContentTypeParser('*', { parseAs: 'buffer' }, anyBodyParser);

    app.post('/ingest/:token', async (req, reply) => handle(req, reply, req.params.token));
    app.post('/ingest', async (req, reply) => handle(req, reply, tokenFrom(req)));

    // GET: "HTTP GET / POST" entegrasyonunda veri adres parametreleriyle gelir (?imei=...&volume=...).
    // Parametre yoksa (ya da başka tür entegrasyonsa) tarayıcıdan bağlantı testi bilgisi döner.
    async function handleGet(req, reply, token) {
        const c = await findConnector(token);
        if (!c) return reply.code(401).send({ error: 'Geçersiz veya kapalı veri gönderme anahtarı' });
        const data = queryData(req.query);
        if (c.type === 'http-raw' && Object.keys(data).length) return handle(req, reply, token, { body: data });
        return {
            ok: true, connector: c.name, format: formatFor(c),
            method: c.type === 'http-raw' ? 'GET ya da POST' : 'POST',
            hint: c.type === 'http-raw'
                ? 'GET ile: bu adrese ?imei=...&volume=... ekleyin. POST ile: JSON, form ya da düz metin gönderin.'
                : 'Veriyi bu adrese POST ile gönderin.',
        };
    }
    app.get('/ingest/:token', async (req, reply) => handleGet(req, reply, req.params.token));
    app.get('/ingest', async (req, reply) => handleGet(req, reply, tokenFrom(req)));
}
