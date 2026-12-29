// ═══════════════════════════════════════════════════════════════════════
// UDP / TCP DİNLEYİCİSİ (NB-IoT, SIM kartlı cihazlar) — işçi (worker) UDP_PORT ve
// TCP_PORT'ta gelen paketleri buraya verir. TCP'de akış "paketlere" işçide bölünür
// (satır sonu ya da kısa sessizlik), sonrası UDP ile aynıdır.
//
// Paket nasıl bir bağlayıcıya (kuruma) bağlanır?
//   1. JSON ve içinde "key" (ya da "token") varsa → o tokenın UDP/TCP bağlayıcısı
//   2. Değilse → "Anahtarsız paketleri kabul et" açık olan (aynı taşımadaki) bağlayıcı
//      (cihaz key ekleyemiyorsa ya da formatı henüz bilinmiyorsa)
//   3. Hiçbiri yoksa paket reddedilir (ERR) ve yalnızca işçi loguna yazılır.
//
// Bağlayıcı bulunduysa paket ne olursa olsun ham arşive girer (raw_messages):
// çözülemese bile "error" olarak saklanır → Canlı veri sayfasında görünür.
// Cevap: "OK" ya da "ERR <neden>"
// ═══════════════════════════════════════════════════════════════════════
import { sql as defaultSql } from '../db.js';
import { sha256 } from '../lib/crypto.js';
import { decodeBody } from '../decoders/index.js';
import { ingest, storeRawError } from '../core/pipeline.js';
import { metricsCatalog } from '../core/catalog.js';
import { findTrmeterLine, decodeTrmeterLine } from '../decoders/trmeter.js';

const parseJson = (v) => {
    if (!v) return {};
    if (typeof v === 'object') return v;
    try { return JSON.parse(v); } catch { return {}; }
};

/** Paket yazdırılabilir metin mi (UTF-8, kontrol karakteri yok)? */
function isPrintable(text) {
    return !/[\u0000-\u0008\u000e-\u001f�]/.test(text);
}

/**
 * Ham UDP paketini inceler (veritabanı gerektirmez).
 * @returns {{ text: string|null, hex: string, json: object|null, bytes: number }}
 */
export function inspectPacket(buf) {
    const raw = buf.toString('utf8');
    const text = isPrintable(raw) ? raw : null;
    let json = null;
    if (text) {
        const t = text.trim();
        if (t.startsWith('{') || t.startsWith('[')) {
            try { json = JSON.parse(t); } catch { json = null; }
        }
    }
    return { text, hex: buf.toString('hex'), json, bytes: buf.length };
}

/** Arşive konacak ham gövde: metinse metin, değilse HEX */
function rawPayload(p) {
    if (p.json) return p.json;
    return p.text !== null ? { text: p.text.slice(0, 8000) } : { hex: p.hex.slice(0, 16000) };
}

async function findConnector(sql, p, type) {
    const key = p.json && !Array.isArray(p.json) ? (p.json.key ?? p.json.token) : null;
    if (key) {
        const [c] = await sql`SELECT * FROM connectors WHERE ingest_token_hash = ${sha256(String(key))} AND enabled AND type = ${type}`;
        if (!c) return { error: 'geçersiz key' };
        return { connector: c, keyed: true };
    }
    // Anahtarsız: bu seçeneği açık olan (en eski) aynı tipteki bağlayıcı
    const [c] = await sql`
        SELECT * FROM connectors
        WHERE enabled AND type = ${type} AND (config->>'accept_keyless')::boolean IS TRUE
        ORDER BY id LIMIT 1`;
    if (!c) return { error: `key yok (paket JSON değil ya da "key" alanı yok; anahtarsız kabul açık bir ${type.toUpperCase()} entegrasyonu da yok)` };
    return { connector: c, keyed: false };
}

/**
 * Tek bir UDP paketini işler.
 * @returns {Promise<string>} cihaza dönülecek cevap ("OK" / "ERR ...")
 */
export async function handleUdpPacket(buf, rinfo = {}, opts = {}) {
    return (await handlePacket(buf, rinfo, { ...opts, transport: 'udp' })).reply;
}

/**
 * TCP bağlantısından ayrılmış tek bir paketi işler.
 * @returns {Promise<{ reply: string, connector: object|null }>} cevap + bulunan bağlayıcı
 *          (cevabın cihaza yazılıp yazılmayacağı bağlayıcının "reply" ayarına bağlıdır)
 */
export async function handleTcpPacket(buf, rinfo = {}, opts = {}) {
    return handlePacket(buf, rinfo, { ...opts, transport: 'tcp' });
}

async function handlePacket(buf, rinfo, { sql = defaultSql, log = () => {}, transport }) {
    const p = inspectPacket(buf);
    const source = { transport, ip: rinfo.address ?? null, port: rinfo.port ?? null, bytes: p.bytes };

    const found = await findConnector(sql, p, transport);
    if (!found.connector) {
        log(`${transport.toUpperCase()} reddedildi ${source.ip}:${source.port} (${p.bytes} bayt): ${found.error} — ${(p.text ?? p.hex).slice(0, 200)}`);
        return { reply: `ERR ${found.error}`, connector: null };
    }
    const c = found.connector;
    return { reply: await processPacket(sql, c, p, source), connector: c };
}

async function processPacket(sql, c, p, source) {
    const cfg = c.config || {};
    const payload = rawPayload(p);
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) { delete payload.key; delete payload.token; }

    let messages;
    try {
        const catalog = await metricsCatalog();
        const opts = {
            aliases: parseJson(cfg.aliases), scale: parseJson(cfg.scale), known: new Set(catalog.byCode.keys()),
            columns: cfg.columns, delimiter: cfg.delimiter, mediumFilter: cfg.medium_filter,
        };
        const format = cfg.format || 'generic-json';
        const trLine = p.text !== null ? findTrmeterLine(p.text) : null;
        if (trLine) {
            messages = [decodeTrmeterLine(trLine)];
        } else if (format === 'delimited') {
            if (p.text === null) throw new Error('Paket metin değil (ikili veri) — ayraçlı biçim çözülemez');
            messages = decodeBody('delimited', p.text, opts);
            if (!messages.length) return 'OK';   // filtreye takılan paket (ör. su dışı sayaç)
        } else {
            if (!p.json) throw new Error(p.text !== null ? 'Paket JSON değil' : 'Paket ikili (binary) veri — JSON değil');
            messages = decodeBody('generic-json', payload, opts);
        }
        if (!messages.length) throw new Error('Pakette mesaj bulunamadı');
    } catch (e) {
        await storeRawError({ sql, orgId: c.org_id, connectorId: c.id, payload, error: e.message, source });
        return `ERR ${e.message}`;
    }

    const s = await ingest({ sql, orgId: c.org_id, connector: c, messages, source });
    if (s.errors && !s.matched && !s.unmatched) return 'ERR mesajda geçerli cihaz kimliği yok';
    if (!s.matched && !s.registered) return 'ERR cihaz bulunamadı';
    return 'OK';
}
