// TR Meter (EG800K) "E5" satırı: çözücü + HTTP alma + geriye dönük yeniden işleme
import { freshDb } from './_helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { findTrmeterLine, decodeTrmeterLine } from '../src/decoders/trmeter.js';

const LINE = 'E5,866846061358932,8990011629150312491,40041000,00000267,00,00,00,26,363,0,2';

test('çözücü: endeks BCD litre → m³, CSQ → dBm, pil volt, kimlikler', () => {
    const m = decodeTrmeterLine(LINE);
    assert.deepEqual(m.values, { volume: 0.267, rssi: -61, battery_v: 3.63 });
    assert.deepEqual(m.refs, [{ kind: 'meter_number', value: '40041000' }, { kind: 'imei', value: '866846061358932' }]);
    assert.equal(m.raw.iccid, '8990011629150312491');
});

test('satır bulma: metin, form nesnesi, arşiv biçimi; başka gövdelerde null', () => {
    assert.equal(findTrmeterLine(LINE + '\r\n'), LINE);
    assert.equal(findTrmeterLine({ [LINE + '\r\n']: '' }), LINE);
    assert.equal(findTrmeterLine({ values: { [LINE + '\r\n']: '' } }), LINE);
    assert.equal(findTrmeterLine({ text: LINE }), LINE);
    assert.equal(findTrmeterLine(Buffer.from(LINE)), LINE);
    assert.equal(findTrmeterLine({ imei: '1', volume: 2 }), null);
    assert.equal(findTrmeterLine('merhaba'), null);
    assert.equal(decodeTrmeterLine(LINE.replace(',26,', ',99,')).values.rssi, undefined);
});

let sql, app, orgId, connectorId;
const TOKEN = 'trmeter-test-token-1234567890abcdef';

before(async () => {
    sql = await freshDb();
    const { createOrganization } = await import('../src/core/orgs.js');
    const { sha256 } = await import('../src/lib/crypto.js');
    const { buildApp } = await import('../src/web/app.js');
    orgId = (await createOrganization(sql, { slug: 'trm', name: 'TRM' })).id;
    [{ id: connectorId }] = await sql`
        INSERT INTO connectors (org_id, type, name, ingest_token_hash, config)
        VALUES (${orgId}, 'http-raw', 'Esnek', ${sha256(TOKEN)}, ${sql.json({})}) RETURNING id`;
    app = await buildApp({ logger: false });
});
after(async () => { await app?.close(); await sql.end(); });

test('geriye dönük: cihaz kaydından önce gelen paket, geldiği saatle cihaza yazılır', async () => {
    // Eski davranışla arşivlenmiş paket: 29.12 15:53 (TR), çözülememiş
    const at = new Date('2026-12-29T15:53:00+03:00');
    const [{ id: rawId }] = await sql`
        INSERT INTO raw_messages (org_id, connector_id, received_at, payload, status, error)
        VALUES (${orgId}, ${connectorId}, ${at}, ${sql.json({ values: { [LINE + '\r\n']: '' } })}, 'error', 'Mesajda geçerli cihaz kimliği yok')
        RETURNING id`;

    // Cihaz sonradan kaydedildi
    const [{ id: typeId }] = await sql`SELECT id FROM device_types WHERE code = 'nbiot-water-meter'`;
    const [{ id: dev }] = await sql`INSERT INTO devices (org_id, device_type_id, serial_no) VALUES (${orgId}, ${typeId}, '40041000') RETURNING id`;
    await sql`INSERT INTO device_identifiers (device_id, org_id, kind, value) VALUES (${dev}, ${orgId}, 'meter_number', '40041000')`;

    const { reprocessRaw } = await import('../src/core/reprocess.js');
    const r = await reprocessRaw({ orgId, connectorId });
    assert.equal(r.processed, 1);
    assert.equal(r.measurements, 3);

    const [vol] = await sql`SELECT dl.value, dl.ts FROM device_latest dl JOIN metrics m ON m.id = dl.metric_id WHERE dl.device_id = ${dev} AND m.code = 'volume'`;
    assert.equal(vol.value, 0.267);
    assert.equal(new Date(vol.ts).getTime(), at.getTime());
    const [d] = await sql`SELECT last_seen_at, comm_status FROM devices WHERE id = ${dev}`;
    assert.equal(new Date(d.last_seen_at).getTime(), at.getTime());
    const [raw] = await sql`SELECT status, device_id, error, received_at FROM raw_messages WHERE id = ${rawId}`;
    assert.equal(raw.status, 'processed');
    assert.equal(raw.device_id, dev);
    assert.equal(raw.error, null);
    assert.equal(new Date(raw.received_at).getTime(), at.getTime(), 'canlı veri sırası bozulmaz');

    // İkinci kez: işlenecek bir şey kalmadı, ölçüm çoğalmaz
    const r2 = await reprocessRaw({ orgId, connectorId });
    assert.equal(r2.checked, 0);
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM measurements WHERE device_id = ${dev}`;
    assert.equal(n, 3);

    // Bundan sonra gelen paket doğrudan işlenir (cihazın yolladığı gibi form-urlencoded)
    const res = await app.inject({
        method: 'POST', url: `/ingest/${TOKEN}`,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: LINE.replace('00000267', '00000270') + '\r\n',
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().matched, 1);
    const [vol2] = await sql`SELECT dl.value FROM device_latest dl JOIN metrics m ON m.id = dl.metric_id WHERE dl.device_id = ${dev} AND m.code = 'volume'`;
    assert.equal(vol2.value, 0.27);
});
