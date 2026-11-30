// Dış bir HTTP/REST adresinden düzenli veri çekme (ör. bir üreticinin bulut API'si,
// operatör NB-IoT platformu, başka bir belediye sistemi). Cevap genel JSON biçimine
// eşlenir; cevapta dizi başka bir alanın içindeyse "items_path" ile gösterilir.
import { decodeBody } from '../decoders/index.js';
import { ingest } from '../core/pipeline.js';
import { metricsCatalog } from '../core/catalog.js';

export const httpPull = {
    type: 'http-pull',
    kind: 'pull',
    label: 'HTTP API\'den çekme',
    description: 'Belirtilen adres düzenli aralıklarla çağrılır, dönen JSON genel biçime göre çözülüp kaydedilir.',
    defaultSchedule: '*/15 * * * *',
    configFields: [
        { key: 'url', label: 'Adres (URL)', type: 'text', required: true },
        { key: 'method', label: 'Yöntem', type: 'select', options: ['GET', 'POST'], default: 'GET' },
        { key: 'body', label: 'POST gövdesi (JSON)', type: 'json' },
        { key: 'items_path', label: 'Mesaj dizisinin yolu', type: 'text', help: 'ör. data.items — boşsa cevabın kendisi' },
        { key: 'aliases', label: 'Alan eşleme (JSON)', type: 'json', help: '{"sayac_endeks": "volume"}' },
        { key: 'scale', label: 'Çarpanlar (JSON)', type: 'json', help: '{"volume": 0.001}' },
    ],
    secretFields: [
        { key: 'bearer', label: 'Bearer token (isteğe bağlı)' },
        { key: 'headers', label: 'Ek başlıklar (JSON, isteğe bağlı)' },
    ],

    async run({ sql, connector, config, secrets }) {
        const headers = { Accept: 'application/json', ...(secrets.headers ? JSON.parse(secrets.headers) : {}) };
        if (secrets.bearer) headers.Authorization = `Bearer ${secrets.bearer}`;
        if (config.method === 'POST') headers['Content-Type'] = 'application/json';
        const res = await fetch(config.url, {
            method: config.method || 'GET', headers,
            body: config.method === 'POST' ? (typeof config.body === 'string' ? config.body : JSON.stringify(config.body ?? {})) : undefined,
            signal: AbortSignal.timeout(60_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        let data = await res.json();
        if (config.items_path) for (const k of String(config.items_path).split('.')) data = data?.[k];
        const catalog = await metricsCatalog();
        const messages = decodeBody('generic-json', data, {
            aliases: parseJson(config.aliases), scale: parseJson(config.scale), known: new Set(catalog.byCode.keys()),
        });
        return ingest({ sql, orgId: connector.org_id, connector, messages, storeRaw: 'errors' });
    },
};

const parseJson = (v) => (typeof v === 'string' ? (v.trim() ? JSON.parse(v) : {}) : v || {});
