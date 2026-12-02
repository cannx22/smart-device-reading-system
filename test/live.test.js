// Canlı veri: paket inceleme ve özet (veritabanı gerektirmez)
import './_helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectPacket } from '../src/connectors/udp-listener.js';
import { summarize, sourceOfType, LIVE_SOURCES } from '../src/web/routes/live.js';

test('UDP paketi: JSON, düz metin ve ikili veri ayrılır', () => {
    const src = '{"key":"abc","imei":"1","values":{"volume":1.5}}';
    const j = inspectPacket(Buffer.from(src));
    assert.equal(j.json.key, 'abc');
    assert.equal(j.bytes, Buffer.byteLength(src));

    const t = inspectPacket(Buffer.from('861234567890123|07|12345678|123.456\n'));
    assert.equal(t.json, null);
    assert.match(t.text, /^861234567890123\|07/);

    const b = inspectPacket(Buffer.from([0x68, 0x01, 0x00, 0xff, 0x16]));
    assert.equal(b.text, null);
    assert.equal(b.json, null);
    assert.equal(b.hex, '680100ff16');

    const bad = inspectPacket(Buffer.from('{bozuk json'));
    assert.equal(bad.json, null);
    assert.equal(bad.text, '{bozuk json');
});

test('özet: değerler, ayraçlı satır, metin, HEX', () => {
    assert.equal(summarize({ values: { volume: 12.3456789, battery_pct: 90 } }), 'volume=12.346  battery_pct=90');
    assert.equal(summarize({ format: 'delimited', line: 'a|b|c' }), 'a|b|c');
    assert.equal(summarize({ text: 'merhaba' }), 'merhaba');
    assert.match(summarize({ hex: 'ab'.repeat(100) }), /^HEX (ab){40}…$/);
    assert.equal(summarize({ series: [{}, {}] }), '2 örnek (series)');
    assert.equal(summarize(null, 'çözülemedi'), 'çözülemedi');
    assert.equal(summarize({ object: { volume: 2 } }), 'volume=2');
});

test('bağlayıcı tipi → canlı veri sekmesi', () => {
    assert.equal(sourceOfType('mqtt'), 'mqtt');
    assert.equal(sourceOfType('udp'), 'udp');
    assert.equal(sourceOfType('http-push'), 'http');
    assert.equal(sourceOfType('chirpstack'), 'http');
    assert.equal(sourceOfType('bvt-polymeter'), 'pull');
    assert.equal(sourceOfType(undefined), 'other');
    assert.ok(LIVE_SOURCES.pull.types.includes('modbus-tcp'));
});
