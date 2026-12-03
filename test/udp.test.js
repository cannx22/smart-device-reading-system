// UDP dinleyicisi uçtan uca (gerçek PostgreSQL test veritabanı)
import { freshDb } from './_helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

let sql, handleUdpPacket, createOrganization, sha256;
let orgId, keyedId, keylessId, deviceId;
const KEY = 'udp-test-token-1234567890';
const rinfo = { address: '10.1.2.3', port: 40000 };

before(async () => {
    sql = await freshDb();
    ({ handleUdpPacket } = await import('../src/connectors/udp-listener.js'));
    ({ createOrganization } = await import('../src/core/orgs.js'));
    ({ sha256 } = await import('../src/lib/crypto.js'));
    const org = await createOrganization(sql, { slug: 'udptest', name: 'UDP Test' });
    orgId = org.id;
    const [{ id: typeId }] = await sql`SELECT id FROM device_types WHERE code = 'nbiot-water-meter'`;
    [{ id: deviceId }] = await sql`INSERT INTO devices (org_id, device_type_id, serial_no) VALUES (${orgId}, ${typeId}, 'U1') RETURNING id`;
    await sql`INSERT INTO device_identifiers (device_id, org_id, kind, value) VALUES (${deviceId}, ${orgId}, 'imei', '861234567890123')`;
    [{ id: keyedId }] = await sql`
        INSERT INTO connectors (org_id, type, name, ingest_token_hash, config)
        VALUES (${orgId}, 'udp', 'UDP key', ${sha256(KEY)}, ${sql.json({})}) RETURNING id`;
});
after(async () => { await sql.end(); });

const send = (data) => handleUdpPacket(Buffer.isBuffer(data) ? data : Buffer.from(data), rinfo, { sql });

test('key ile JSON paket işlenir; geliş bilgisi (IP/port) arşivlenir, key arşive yazılmaz', async () => {
    const r = await send(JSON.stringify({ key: KEY, imei: '861234567890123', values: { volume: 5.5 } }));
    assert.equal(r, 'OK');
    const [m] = await sql`SELECT status, source, payload, connector_id FROM raw_messages WHERE device_id = ${deviceId} ORDER BY id DESC LIMIT 1`;
    assert.equal(m.status, 'processed');
    assert.equal(m.connector_id, keyedId);
    assert.equal(m.source.transport, 'udp');
    assert.equal(m.source.ip, '10.1.2.3');
    assert.equal(m.payload.key, undefined);
});

test('geçersiz key ya da anahtarsız paket (kabul kapalı) reddedilir', async () => {
    assert.match(await send(JSON.stringify({ key: 'yanlis-key-yanlis-key', imei: '1' })), /^ERR geçersiz key/);
    assert.match(await send('861234567890123|07|1|2'), /^ERR key yok/);
});

test('anahtarsız kabul açıkken JSON olmayan / ikili paket "error" olarak arşivlenir', async () => {
    [{ id: keylessId }] = await sql`
        INSERT INTO connectors (org_id, type, name, config)
        VALUES (${orgId}, 'udp', 'UDP anahtarsız', ${sql.json({ accept_keyless: true })}) RETURNING id`;
    assert.match(await send('merhaba dunya'), /^ERR Paket JSON değil/);
    assert.match(await send(Buffer.from([0x68, 0x05, 0x05, 0x68, 0xff])), /^ERR Paket ikili/);
    const rows = await sql`SELECT status, payload, error FROM raw_messages WHERE connector_id = ${keylessId} ORDER BY id`;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].status, 'error');
    assert.equal(rows[0].payload.text, 'merhaba dunya');
    assert.equal(rows[1].payload.hex, '68050568ff');
});

test('anahtarsız + ayraçlı biçim: ölçüm cihaza yazılır', async () => {
    await sql`UPDATE connectors SET config = ${sql.json({ accept_keyless: true, format: 'delimited', columns: 'imei|medium|-|volume' })} WHERE id = ${keylessId}`;
    const r = await send('861234567890123|07|99999999|42.125');
    assert.equal(r, 'OK');
    const [l] = await sql`SELECT value FROM device_latest dl JOIN metrics m ON m.id = dl.metric_id WHERE device_id = ${deviceId} AND m.code = 'volume'`;
    assert.equal(l.value, 42.125);
});

test('TCP: anahtarsız paket TCP entegrasyonuna gider (UDP entegrasyonuna değil), cevap ayarı bağlayıcıdan okunur', async () => {
    const { handleTcpPacket } = await import('../src/connectors/udp-listener.js');
    const tinfo = { address: '10.9.9.9', port: 51000 };
    let r = await handleTcpPacket(Buffer.from('cihaz-ilk-paket'), tinfo, { sql });
    assert.match(r.reply, /^ERR key yok .*TCP/);
    const [{ id: tcpId }] = await sql`
        INSERT INTO connectors (org_id, type, name, config)
        VALUES (${orgId}, 'tcp', 'TCP anahtarsız', ${sql.json({ accept_keyless: true, reply: true })}) RETURNING id`;
    r = await handleTcpPacket(Buffer.from('cihaz-ilk-paket'), tinfo, { sql });
    assert.equal(r.connector.id, tcpId);
    assert.equal(r.connector.config.reply, true);
    const [m] = await sql`SELECT status, payload, source FROM raw_messages WHERE connector_id = ${tcpId} ORDER BY id DESC LIMIT 1`;
    assert.equal(m.status, 'error');
    assert.equal(m.payload.text, 'cihaz-ilk-paket');
    assert.equal(m.source.transport, 'tcp');
    assert.equal(m.source.ip, '10.9.9.9');
});
