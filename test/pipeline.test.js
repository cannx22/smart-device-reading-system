// Veri hattının uçtan uca testi (gerçek PostgreSQL test veritabanı)
import { freshDb } from './_helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

let sql, ingest, computeDailyConsumption, refreshCommStatus, evaluatePeriodicRules, createOrganization;
let orgId, typeId, deviceId;

before(async () => {
    sql = await freshDb();
    ({ ingest } = await import('../src/core/pipeline.js'));
    ({ computeDailyConsumption, refreshCommStatus } = await import('../src/core/jobs.js'));
    ({ evaluatePeriodicRules } = await import('../src/core/alarms.js'));
    ({ createOrganization } = await import('../src/core/orgs.js'));
    const org = await createOrganization(sql, { slug: 'test', name: 'Test Belediyesi' });
    orgId = org.id;
    [{ id: typeId }] = await sql`SELECT id FROM device_types WHERE code = 'nbiot-water-meter'`;
    [{ id: deviceId }] = await sql`INSERT INTO devices (org_id, device_type_id, serial_no) VALUES (${orgId}, ${typeId}, 'S1') RETURNING id`;
    await sql`INSERT INTO device_identifiers (device_id, org_id, kind, value) VALUES (${deviceId}, ${orgId}, 'imei', '861234567890123')`;
});
after(async () => { await sql.end(); });

test('ölçüm yazılır, son değer ve haberleşme durumu güncellenir', async () => {
    const s = await ingest({ orgId, messages: [
        { refs: [{ kind: 'imei', value: '861234567890123' }], ts: new Date(Date.now() - 3600_000).toISOString(), values: { volume: 10.5, battery_pct: 90 } },
        { refs: [{ kind: 'imei', value: '861234567890123' }], ts: new Date().toISOString(), values: { volume: 10.8 } },
    ] });
    assert.equal(s.matched, 2);
    assert.equal(s.measurements, 3);
    const [d] = await sql`SELECT comm_status, last_seen_at, first_seen_at FROM devices WHERE id = ${deviceId}`;
    assert.equal(d.comm_status, 'ok');
    assert.ok(d.first_seen_at <= d.last_seen_at);
    const [l] = await sql`SELECT value FROM device_latest dl JOIN metrics m ON m.id = dl.metric_id WHERE device_id = ${deviceId} AND m.code = 'volume'`;
    assert.equal(l.value, 10.8);
});

test('aynı ölçüm iki kez gelirse çoğaltılmaz; eski zamanlı veri son değeri ezmez', async () => {
    const ts = new Date(Date.now() - 7200_000).toISOString();
    const msg = { refs: ['imei:861234567890123'], ts, values: { volume: 10.1 } };
    await ingest({ orgId, messages: [msg] });
    const s = await ingest({ orgId, messages: [msg] });
    assert.equal(s.measurements, 0);
    const [l] = await sql`SELECT value FROM device_latest dl JOIN metrics m ON m.id = dl.metric_id WHERE device_id = ${deviceId} AND m.code = 'volume'`;
    assert.equal(l.value, 10.8);
});

test('bilinmeyen cihaz "eşleşmedi" olarak arşivlenir; otomatik kayıt açıksa cihaz oluşur', async () => {
    const s1 = await ingest({ orgId, messages: [{ refs: ['imei:999999999999999'], values: { volume: 1 } }] });
    assert.equal(s1.unmatched, 1);
    const [r] = await sql`SELECT status, device_ref FROM raw_messages WHERE device_ref = 'imei:999999999999999'`;
    assert.equal(r.status, 'unmatched');

    const [conn] = await sql`INSERT INTO connectors (org_id, type, name, auto_register, default_device_type_id)
                             VALUES (${orgId}, 'http-push', 'T', true, ${typeId}) RETURNING *`;
    const s2 = await ingest({ orgId, connector: conn, messages: [{ refs: ['imei:999999999999999'], values: { volume: 2 } }] });
    assert.equal(s2.registered, 1);
    assert.equal(s2.matched, 1);
    const [dev] = await sql`SELECT d.connector_id FROM devices d JOIN device_identifiers i ON i.device_id = d.id WHERE i.value = '999999999999999'`;
    assert.equal(dev.connector_id, conn.id);
});

test('kimliksiz mesaj hata olarak işaretlenir; gelecekten veri yok sayılır', async () => {
    const s = await ingest({ orgId, messages: [{ refs: [], values: { volume: 1 } }] });
    assert.equal(s.errors, 1);
    const future = new Date(Date.now() + 86400_000).toISOString();
    const s2 = await ingest({ orgId, messages: [{ refs: ['imei:861234567890123'], ts: future, values: { volume: 99 } }] });
    assert.equal(s2.measurements, 0);
});

test('cihaz alarm biti alarm açar, 0 olunca kapatır; eşik kuralı çalışır', async () => {
    await ingest({ orgId, messages: [{ refs: ['imei:861234567890123'], values: { alarm_leak: 1 } }] });
    let [a] = await sql`SELECT status FROM alarms WHERE device_id = ${deviceId} AND code = 'flag:alarm_leak'`;
    assert.equal(a.status, 'open');
    await ingest({ orgId, messages: [{ refs: ['imei:861234567890123'], values: { alarm_leak: 1 } }] });
    [a] = await sql`SELECT occurrences FROM alarms WHERE device_id = ${deviceId} AND code = 'flag:alarm_leak' AND status = 'open'`;
    assert.equal(a.occurrences, 2);
    await ingest({ orgId, messages: [{ refs: ['imei:861234567890123'], values: { alarm_leak: 0 } }] });
    [a] = await sql`SELECT status FROM alarms WHERE device_id = ${deviceId} AND code = 'flag:alarm_leak'`;
    assert.equal(a.status, 'closed');

    // Varsayılan "Düşük pil" kuralı (eşik 15)
    await ingest({ orgId, messages: [{ refs: ['imei:861234567890123'], values: { battery_pct: 9 } }] });
    const [b] = await sql`SELECT a.status, r.name FROM alarms a JOIN alarm_rules r ON r.id = a.rule_id WHERE a.device_id = ${deviceId} AND r.name = 'Düşük pil'`;
    assert.equal(b.status, 'open');
});

test('sinyal kalitesi: son paketin gateway listesi saklanır, yenisi eskisinin yerini alır', async () => {
    await ingest({ orgId, messages: [{ refs: ['imei:861234567890123'], values: { rssi: -100 },
        radio: { gateways: [{ id: 'AA11223344556677', rssi: -100, snr: 3 }, { id: 'bb11223344556677', rssi: -115, snr: -5 }], sf: 9 } }] });
    let rows = await sql`SELECT gateway_ref, rssi FROM link_quality WHERE device_id = ${deviceId} ORDER BY rssi DESC`;
    assert.deepEqual(rows.map((r) => r.gateway_ref), ['aa11223344556677', 'bb11223344556677']);
    await ingest({ orgId, messages: [{ refs: ['imei:861234567890123'], values: { rssi: -90 }, radio: { gateways: [{ id: 'cc11223344556677', rssi: -90 }] } }] });
    rows = await sql`SELECT gateway_ref FROM link_quality WHERE device_id = ${deviceId}`;
    assert.deepEqual(rows.map((r) => r.gateway_ref), ['cc11223344556677']);
});

test('yalnız durum mesajı: veri göndermiş cihaz "hiç veri yok" olamaz, gecikmiş olur', async () => {
    await ingest({ orgId, messages: [{ refs: ['imei:861234567890123'], comm: { status: 'never', message: 'Join oldu, veri yok' } }] });
    const [d] = await sql`SELECT comm_status, comm_message FROM devices WHERE id = ${deviceId}`;
    assert.equal(d.comm_status, 'stale');
    assert.equal(d.comm_message, 'Join oldu, veri yok');
});

test('günlük tüketim: gün sınırı ve önceki günün son değeri', async () => {
    const [{ id: dev2 }] = await sql`INSERT INTO devices (org_id, device_type_id, serial_no) VALUES (${orgId}, ${typeId}, 'S2') RETURNING id`;
    await sql`INSERT INTO device_identifiers (device_id, org_id, kind, value) VALUES (${dev2}, ${orgId}, 'serial', 's2')`;
    const day = (d, h) => {
        const x = new Date();
        x.setUTCDate(x.getUTCDate() - d);
        x.setUTCHours(h - 3, 0, 0, 0); // Türkiye saatiyle h:00
        return x.toISOString();
    };
    await ingest({ orgId, messages: [
        { refs: ['serial:s2'], ts: day(2, 8), values: { volume: 100 } },
        { refs: ['serial:s2'], ts: day(2, 20), values: { volume: 100.4 } },
        { refs: ['serial:s2'], ts: day(1, 9), values: { volume: 100.9 } },
        { refs: ['serial:s2'], ts: day(1, 21), values: { volume: 101.2 } },
    ] });
    await computeDailyConsumption(sql, { days: 5 });
    const rows = await sql`SELECT day, consumption FROM daily_consumption WHERE device_id = ${dev2} ORDER BY day`;
    assert.equal(rows.length, 2);
    assert.ok(Math.abs(rows[0].consumption - 0.4) < 1e-9);
    assert.ok(Math.abs(rows[1].consumption - 0.8) < 1e-9);   // 101.2 − 100.4 (önceki günün son değeri)
});

test('durum tazeleme: süresi geçen cihaz gecikmiş olur; veri yok kuralı alarm açar', async () => {
    await sql`UPDATE devices SET last_seen_at = now() - interval '30 days', comm_status = 'ok' WHERE id = ${deviceId}`;
    const r = await refreshCommStatus(sql);
    assert.ok(r.changed >= 1);
    const [d] = await sql`SELECT comm_status FROM devices WHERE id = ${deviceId}`;
    assert.equal(d.comm_status, 'stale');
    const s = await evaluatePeriodicRules(sql, orgId);
    assert.ok(s.raised >= 1);
});

test('kurum izolasyonu: başka kurumun kimliği eşleşmez', async () => {
    const other = await createOrganization(sql, { slug: 'diger', name: 'Diğer' });
    const s = await ingest({ orgId: other.id, messages: [{ refs: ['imei:861234567890123'], values: { volume: 1 } }] });
    assert.equal(s.matched, 0);
    assert.equal(s.unmatched, 1);
});
