// Çözücü kaydı. Push bağlayıcıları gövdeyi "format"a göre çözer.
import { decodeGenericBody } from './generic-json.js';
import { decodeChirpstackUplink } from './chirpstack.js';
import { decodeMbusFrame, decodeWmbusFrame, mbusToMessage } from './mbus.js';
import { decodeDelimitedBody } from './delimited.js';
import { decodeFlexBody } from './flex.js';

export const FORMATS = {
    'generic-json': 'Genel JSON (NB-IoT, data logger, dış sistemler)',
    'chirpstack': 'ChirpStack HTTP/MQTT "up" olayı (LoRaWAN)',
    'mbus-hex': 'M-Bus uzun çerçeve (HEX)',
    'wmbus-hex': 'Şifresiz wM-Bus çerçevesi (HEX)',
    'delimited': 'Ayraçlı metin (ör. IMEI|tür|sayaç no|endeks)',
    'flex': 'Esnek HTTP (GET parametreleri, düz/genel JSON, form, anahtar=değer, ayraçlı metin)',
};

/**
 * Ham gövdeyi ortak mesaj listesine çevirir.
 * mbus-hex / wmbus-hex için gövde:  { "frames": ["68...16", ...], "ts": "...", "gateway": "..." }
 *                              veya  düz metin (satır başına bir çerçeve)
 */
export function decodeBody(format, body, opts = {}) {
    switch (format) {
        case 'generic-json':
            return decodeGenericBody(body, opts);
        case 'chirpstack': {
            const list = Array.isArray(body) ? body : [body];
            return list.map((ev) => decodeChirpstackUplink(ev, opts));
        }
        case 'mbus-hex':
        case 'wmbus-hex': {
            const frames = typeof body === 'string'
                ? body.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
                : Array.isArray(body?.frames) ? body.frames : body?.frame ? [body.frame] : [];
            if (!frames.length) throw new Error('Gövdede "frames" (HEX çerçeve listesi) yok');
            const fn = format === 'mbus-hex' ? decodeMbusFrame : decodeWmbusFrame;
            return frames.map((f) => {
                try {
                    return mbusToMessage(fn(f), { frame: f, ts: body?.ts });
                } catch (e) {
                    return { refs: [], raw: { frame: f, error: e.message }, error: e.message };
                }
            });
        }
        case 'delimited':
            return decodeDelimitedBody(body, opts);
        case 'flex':
            return decodeFlexBody(body, opts);
        default:
            throw new Error(`Bilinmeyen biçim: ${format}`);
    }
}
