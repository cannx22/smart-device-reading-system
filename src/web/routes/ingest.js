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

async function handle(req, reply, token) {
    const c = await findConnector(token);
    if (!c) return reply.code(401).send({ error: 'Geçersiz veya kapalı veri gönderme anahtarı' });
    if (!allow(c.id)) return reply.code(429).send({ error: `Hız sınırı: dakikada en fazla ${RATE_LIMIT} istek` });

    const body = req.body;
    if (body === undefined || body === null || body === '') return reply.code(400).send({ error: 'Gövde boş' });

    const format = formatFor(c);
    const source = {
        transport: 'http', ip: req.ip, content_type: String(req.headers['content-type'] || '').slice(0, 80) || null,
        bytes: Number(req.headers['content-length']) || null,
    };
    let messages;
    try {
        if (format === 'chirpstack') {
            const event = String(req.query.event ?? 'up').toLowerCase();
            if (event !== 'up') {
                messages = chirpstackNonUp(event, body);
                if (!messages) return reply.send({ ok: true, ignored: true, event });
            }
        }
        if (!messages) {
            const catalog = await metricsCatalog();
            const cfg = c.config || {};
            messages = decodeBody(format, body, {
                aliases: parseJson(cfg.aliases), scale: parseJson(cfg.scale), known: new Set(catalog.byCode.keys()),
            });
        }
        if (!messages.length) throw new Error('Gövdede mesaj bulunamadı');
    } catch (e) {
        await storeRawError({
            orgId: c.org_id, connectorId: c.id, error: e.message, source,
            payload: typeof body === 'string' ? { text: body.slice(0, 8000) } : body,
        });
        return reply.code(400).send({ error: `Veri çözülemedi: ${e.message}` });
    }

    const s = await ingest({ orgId: c.org_id, connector: c, messages, source });
    return reply.send({
        ok: true, received: s.received, matched: s.matched, unmatched: s.unmatched,
        registered: s.registered, measurements: s.measurements, errors: s.errors,
    });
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

    // ChirpStack ve bazı gateway'ler application/octet-stream ya da başka tür yollayabilir
    app.addContentTypeParser('application/octet-stream', { parseAs: 'string' }, (req, body, done) => {
            const t = body.trim();
            if (t.startsWith('{') || t.startsWith('[')) {
                try { return done(null, JSON.parse(t)); } catch (e) { e.statusCode = 400; return done(e); }
            }
            done(null, body);
        });

    app.post('/ingest/:token', async (req, reply) => handle(req, reply, req.params.token));

    app.post('/ingest', async (req, reply) => {
        const auth = String(req.headers.authorization || '');
        const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : String(req.headers['x-ingest-token'] || '');
        return handle(req, reply, token);
    });

    // Bağlantı testi için (tarayıcıdan açınca bilgi verir)
    app.get('/ingest/:token', async (req, reply) => {
        const c = await findConnector(req.params.token);
        if (!c) return reply.code(401).send({ error: 'Geçersiz veya kapalı veri gönderme anahtarı' });
        return { ok: true, connector: c.name, format: formatFor(c), method: 'POST', hint: 'Veriyi bu adrese POST ile gönderin.' };
    });
}
