// ═══════════════════════════════════════════════════════════════════════
// Modbus TCP okuyucu — sistemin KENDİSİNİN gidip okuduğu cihazlar:
// pompa istasyonu PLC'leri, debimetreler, seviye/klor analizörleri, enerji analizörleri.
//
// Okuma haritası (JSON) — her satır bir değer:
//   [
//     { "device": "modbus:pompa1", "metric": "pressure", "fc": 3, "address": 100, "type": "f32", "scale": 1 },
//     { "device": "modbus:pompa1", "metric": "pump_running", "fc": 1, "address": 0 },
//     { "device": "modbus:pompa1", "metric": "energy", "fc": 4, "address": 30, "type": "u32", "scale": 0.1 }
//   ]
// "device": cihazın kimliklerinden biri (genelde "modbus:<ad>" kimliği cihaza eklenir).
// "unit": satıra özel Modbus birim no (yoksa bağlayıcının varsayılanı).
// ═══════════════════════════════════════════════════════════════════════
import { ModbusTcpClient, decodeRegisters, registerCount } from '../protocols/modbus-tcp.js';
import { ingest } from '../core/pipeline.js';

export const modbusTcp = {
    type: 'modbus-tcp',
    kind: 'pull',
    label: 'Modbus TCP (PLC / analizör)',
    description: 'Sistem belirli aralıklarla Modbus TCP cihazına bağlanıp tanımlı register\'ları okur (pompa istasyonu, debimetre, seviye, klor, enerji).',
    defaultSchedule: '*/5 * * * *',
    configFields: [
        { key: 'host', label: 'IP / alan adı', type: 'text', required: true },
        { key: 'port', label: 'Port', type: 'number', default: 502 },
        { key: 'unit_id', label: 'Varsayılan birim no (Unit ID)', type: 'number', default: 1 },
        { key: 'timeout_ms', label: 'Zaman aşımı (ms)', type: 'number', default: 5000 },
        { key: 'points', label: 'Okuma haritası (JSON)', type: 'json', required: true,
          default: '[\n  { "device": "modbus:istasyon1", "metric": "pressure", "fc": 3, "address": 0, "type": "f32", "scale": 1 }\n]',
          help: 'Her satır: device, metric, fc (1/2/3/4), address, type (u16,i16,u32,i32,f32,u32le,i32le,f32le,f64), scale, offset, unit' },
    ],
    secretFields: [],

    async run({ sql, connector, config, log }) {
        const points = parsePoints(config.points);
        const client = new ModbusTcpClient({ host: config.host, port: Number(config.port || 502), timeout: Number(config.timeout_ms || 5000) });
        await client.connect();
        const byDevice = new Map();
        const errors = [];
        try {
            for (const p of points) {
                try {
                    const unit = Number(p.unit ?? config.unit_id ?? 1);
                    const fc = Number(p.fc ?? 3);
                    let v;
                    if (fc === 1 || fc === 2) {
                        v = (await client.readBits(unit, fc, Number(p.address), 1))[0] ? 1 : 0;
                    } else {
                        const type = p.type || 'u16';
                        const buf = await client.readRegisters(unit, fc, Number(p.address), registerCount(type));
                        v = decodeRegisters(buf, type) * Number(p.scale ?? 1) + Number(p.offset ?? 0);
                    }
                    if (!byDevice.has(p.device)) byDevice.set(p.device, {});
                    byDevice.get(p.device)[p.metric] = v;
                } catch (e) {
                    errors.push(`${p.device}/${p.metric}: ${e.message}`);
                }
            }
        } finally {
            client.close();
        }
        const ts = new Date().toISOString();
        const messages = [...byDevice.entries()].map(([ref, values]) => {
            const i = String(ref).indexOf(':');
            const refs = i > 0 ? [{ kind: ref.slice(0, i), value: ref.slice(i + 1) }] : [{ kind: 'modbus', value: ref }];
            return { refs, ts, values, raw: { source: 'modbus-tcp', host: config.host, values } };
        });
        const s = messages.length ? await ingest({ sql, orgId: connector.org_id, connector, messages, storeRaw: 'none' }) : {};
        if (errors.length) log?.(`okuma hataları: ${errors.slice(0, 5).join('; ')}`);
        if (errors.length && !messages.length) throw new Error(errors.slice(0, 3).join('; '));
        return { points: points.length, devices: messages.length, errors: errors.length, ...s };
    },

    async test({ config }) {
        const client = new ModbusTcpClient({ host: config.host, port: Number(config.port || 502), timeout: Number(config.timeout_ms || 5000) });
        await client.connect();
        client.close();
        return `${config.host}:${config.port || 502} bağlantısı başarılı.`;
    },
};

function parsePoints(v) {
    const list = typeof v === 'string' ? JSON.parse(v || '[]') : v;
    if (!Array.isArray(list) || !list.length) throw new Error('Okuma haritası boş');
    for (const p of list) {
        if (!p.device || !p.metric || p.address === undefined) throw new Error('Her satırda device, metric ve address olmalı');
    }
    return list;
}
