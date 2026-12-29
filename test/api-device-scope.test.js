// Cihaza kısıtlı API anahtarı uçtan uca (gerçek PostgreSQL test veritabanı)
import { freshDb } from './_helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

let sql, app, orgId, d1, d2;
const KEY = 'sdrs_kisitli_test_anahtari_1234567890';
const FULL = 'sdrs_tam_yetkili_test_anahtari_12345';

before(async () => {
    sql = await freshDb();
    const { createOrganization } = await import('../src/core/orgs.js');
    const { sha256 } = await import('../src/lib/crypto.js');
    const { buildApp } = await import('../src/web/app.js');
    orgId = (await createOrganization(sql, { slug: 'apitest', name: 'API Test' })).id;
    const [{ id: typeId }] = await sql`SELECT id FROM device_types WHERE code = 'nbiot-water-meter'`;
    [{ id: d1 }] = await sql`INSERT INTO devices (org_id, device_type_id, serial_no) VALUES (${orgId}, ${typeId}, 'PAYLASILAN') RETURNING id`;
    [{ id: d2 }] = await sql`INSERT INTO devices (org_id, device_type_id, serial_no) VALUES (${orgId}, ${typeId}, 'GIZLI') RETURNING id`;
    await sql`INSERT INTO api_keys (org_id, name, prefix, key_hash, scopes, device_ids)
              VALUES (${orgId}, 'kisitli', 'sdrs_kisit', ${sha256(KEY)}, '{read}', ${[d1]})`;
    await sql`INSERT INTO api_keys (org_id, name, prefix, key_hash, scopes)
              VALUES (${orgId}, 'tam', 'sdrs_tam_y', ${sha256(FULL)}, '{read}')`;
    app = await buildApp({ logger: false });
});
after(async () => { await app?.close(); await sql.end(); });

const get = (url, key = KEY) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${key}` } });

test('kısıtlı anahtar: listede yalnızca izinli cihaz', async () => {
    const r = await get('/api/v1/devices');
    assert.equal(r.statusCode, 200);
    const body = r.json();
    assert.equal(body.total, 1);
    assert.equal(body.items[0].id, d1);
});

test('kısıtlı anahtar: izinli cihazın detayı/ölçümü açık, diğeri 404', async () => {
    assert.equal((await get(`/api/v1/devices/${d1}`)).statusCode, 200);
    assert.equal((await get(`/api/v1/devices/${d1}/measurements`)).statusCode, 200);
    assert.equal((await get(`/api/v1/devices/${d1}/consumption`)).statusCode, 200);
    assert.equal((await get(`/api/v1/devices/${d2}`)).statusCode, 404);
    assert.equal((await get(`/api/v1/devices/${d2}/measurements`)).statusCode, 404);
});

test('kısıtlı anahtar: konumlar kapalı, web sayfalarına erişemez', async () => {
    assert.equal((await get('/api/v1/locations')).statusCode, 403);
    const web = await get('/live/feed.json');
    assert.notEqual(web.statusCode, 200);
});

test('tam anahtar: eski davranış (tüm cihazlar)', async () => {
    const r = await get('/api/v1/devices', FULL);
    assert.equal(r.json().total, 2);
});
