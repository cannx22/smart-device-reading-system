// ═══════════════════════════════════════════════════════════════════════
// BVT Malatya — Polymeter Sayaç Sorgu Servisi (GraphQL, salt okunur)
//
// Her çalıştırmada iki adım:
//   1. Durum senkronu: bağlayıcıya bağlı tüm sayaçlar metersLastSeen ile
//      1000'lik parçalar halinde sorgulanır → endeks, son veri zamanı, durum.
//   2. Sinyal/alarm turu: veri gönderen sayaçlardan sırası gelen N tanesinin
//      son paketi (meterLastPacket) alınır → RSSI/SNR, gateway, alarm bitleri.
//      Sayaç başına ~0,5 sn; tüm sayaçlar birkaç saatte bir tur tamamlanır.
// ═══════════════════════════════════════════════════════════════════════
import { fromLastSeen, fromLastPacket } from '../decoders/polymeter.js';
import { ingest } from '../core/pipeline.js';

export const bvtPolymeter = {
    type: 'bvt-polymeter',
    kind: 'pull',
    label: 'BVT Polymeter Sorgu Servisi',
    description: 'Polymeter LoRaWAN sayaçlarının son veri zamanı, endeksi, sinyal ve alarm bilgisi BVT GraphQL servisinden çekilir.',
    defaultSchedule: '*/10 * * * *',
    configFields: [
        { key: 'url', label: 'Servis adresi', type: 'text', default: 'https://malatya.bvtcloud.com/graphql', required: true },
        { key: 'ignore_before', label: 'Bu tarihten eski okumalar geçersiz', type: 'date',
          help: 'Montaj kampanyası başlangıcı. Daha eski son-veri, "hiç veri yok" sayılır. Boş = hepsi geçerli.' },
        { key: 'signal_batch', label: 'Her çalıştırmada sinyal sorgulanacak sayaç sayısı', type: 'number', default: 200,
          help: 'Sayaç başına ~0,5 sn. 0 = sinyal turu kapalı.' },
        { key: 'signal_max_age_hours', label: 'Sinyal bilgisi yenileme aralığı (saat)', type: 'number', default: 24 },
    ],
    secretFields: [
        { key: 'token', label: 'API token (Bearer)', required: true },
    ],

    async run({ sql, connector, config, secrets, log }) {
        const client = makeClient(config.url, secrets.token);
        const stats = { status_queried: 0, signal_queried: 0, signal_failed: 0 };

        // ── 1. Durum senkronu ─────────────────────────────────────────
        const devices = await sql`
            SELECT d.id,
                   (SELECT value FROM device_identifiers i WHERE i.device_id = d.id AND i.kind = 'meter_number' LIMIT 1) AS meter_number,
                   (SELECT value FROM device_identifiers i WHERE i.device_id = d.id AND i.kind = 'dev_eui' LIMIT 1) AS dev_eui
            FROM devices d
            WHERE d.connector_id = ${connector.id} AND d.status <> 'removed'`;
        const refs = devices.map((d) => (d.meter_number || d.dev_eui || '').toUpperCase()).filter(Boolean);
        const totals = { received: 0, matched: 0, unmatched: 0, measurements: 0 };
        for (let i = 0; i < refs.length; i += 1000) {
            const chunk = refs.slice(i, i + 1000);
            const data = await client(
                'query($m:[String!]!){ metersLastSeen(meters:$m){ meter found status message devEUI meterNumber lastSeen consumption } }',
                { m: chunk });
            const rows = data.metersLastSeen || [];
            const messages = rows.map((r) => fromLastSeen(r, { ignoreBefore: config.ignore_before || null }));
            const s = await ingest({ sql, orgId: connector.org_id, connector, messages, storeRaw: 'errors' });
            for (const k of Object.keys(totals)) totals[k] += s[k] || 0;
            stats.status_queried += chunk.length;
            log?.(`durum: ${Math.min(i + 1000, refs.length)}/${refs.length}`);
        }
        Object.assign(stats, { status: totals });

        // ── 2. Sinyal / alarm turu ─────────────────────────────────────
        const batch = Number(config.signal_batch ?? 200);
        if (batch > 0) {
            const maxAge = Number(config.signal_max_age_hours ?? 24);
            const due = await sql`
                SELECT d.id,
                       COALESCE((SELECT value FROM device_identifiers i WHERE i.device_id = d.id AND i.kind = 'meter_number' LIMIT 1),
                                (SELECT value FROM device_identifiers i WHERE i.device_id = d.id AND i.kind = 'dev_eui' LIMIT 1)) AS ref
                FROM devices d
                WHERE d.connector_id = ${connector.id} AND d.comm_status IN ('ok', 'stale')
                  AND (d.meta->>'signal_checked_at' IS NULL
                       OR (d.meta->>'signal_checked_at')::timestamptz < now() - make_interval(hours => ${maxAge}::int))
                ORDER BY (d.meta->>'signal_checked_at') NULLS FIRST
                LIMIT ${batch}`;
            const started = Date.now();
            const messages = [];
            const checked = [];
            // 4 paralel istek — servisi yormadan hızlı
            for (let i = 0; i < due.length; i += 4) {
                const part = due.slice(i, i + 4).filter((d) => d.ref);
                const res = await Promise.allSettled(part.map((d) => client(
                    `query($m:String!){ meterLastPacket(meter:$m){ meter status message deviceName devEUI meterNumber lastSeen consumption
                       fCnt fPort spreadingFactor frequency rawPayload gateways { gatewayID rssi snr channel time } decoded } }`,
                    { m: d.ref.toUpperCase() })));
                res.forEach((r, k) => {
                    checked.push(part[k].id);
                    if (r.status === 'fulfilled' && r.value.meterLastPacket) {
                        messages.push(fromLastPacket(r.value.meterLastPacket, { ignoreBefore: config.ignore_before || null }));
                        stats.signal_queried++;
                    } else {
                        stats.signal_failed++;
                    }
                });
                if (Date.now() - started > 8 * 60_000) break; // bir sonraki zamanlamayla çakışmasın
            }
            if (messages.length) await ingest({ sql, orgId: connector.org_id, connector, messages, storeRaw: 'all' });
            if (checked.length) {
                await sql`UPDATE devices SET meta = meta || jsonb_build_object('signal_checked_at', now())
                          WHERE id = ANY(${checked}::int[])`;
            }
        }
        return stats;
    },

    /** Bağlantı testi: tek sayaç sorgular. */
    async test({ config, secrets }) {
        const client = makeClient(config.url, secrets.token);
        const data = await client('query($m:[String!]!){ metersLastSeen(meters:$m){ meter status message } }', { m: ['40002381'] });
        return `Bağlantı başarılı. Örnek cevap: ${JSON.stringify(data.metersLastSeen?.[0] ?? {})}`;
    },
};

export function makeClient(url, token) {
    if (!url || !token) throw new Error('Servis adresi ve token gerekli');
    return async (query, variables) => {
        const res = await fetch(url, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ query, variables }),
            signal: AbortSignal.timeout(60_000),
        });
        const text = await res.text();
        let json;
        try { json = JSON.parse(text); } catch { throw new Error(`BVT geçersiz cevap (HTTP ${res.status})`); }
        if (json.errors?.length) throw new Error(`BVT: ${json.errors[0].message}`);
        if (!res.ok || !json.data) throw new Error(`BVT HTTP ${res.status}: ${json.message ?? ''}`);
        return json.data;
    };
}
