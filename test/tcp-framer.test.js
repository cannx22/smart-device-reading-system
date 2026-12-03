// TCP akışını paketlere bölme (veritabanı gerektirmez)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTcpFramer } from '../src/connectors/tcp-framer.js';

const collect = (opts) => {
    const out = [];
    const f = createTcpFramer((b) => out.push(b), opts);
    return { f, out, texts: () => out.map((b) => b.toString('utf8')) };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('metin: her satır ayrı paket (\\n ve \\r\\n), parça parça gelse de', () => {
    const { f, texts } = collect();
    f.push(Buffer.from('8612|07|1|2'));
    f.push(Buffer.from('.5\r\nikinci sa'));
    f.push(Buffer.from('tir\nucuncu\n'));
    assert.deepEqual(texts(), ['8612|07|1|2.5', 'ikinci satir', 'ucuncu']);
    f.flush();
});

test('satır sonu olmayan metin sessizlikten sonra tek paket', async () => {
    const { f, texts } = collect({ idleMs: 30 });
    f.push(Buffer.from('{"imei":"1",'));
    f.push(Buffer.from('"volume":2}'));
    assert.equal(texts().length, 0);
    await wait(60);
    assert.deepEqual(texts(), ['{"imei":"1","volume":2}']);
});

test('ikili veri satırlara bölünmez (içinde 0x0a olsa da)', async () => {
    const { f, out } = collect({ idleMs: 30 });
    f.push(Buffer.from([0x68, 0x0a, 0x0a, 0x68, 0x00]));
    f.push(Buffer.from([0x16]));
    await wait(60);
    assert.equal(out.length, 1);
    assert.equal(out[0].toString('hex'), '680a0a680016');
});

test('bağlantı kapanınca kalan veri verilir; boş satırlar atlanır', () => {
    const { f, texts } = collect();
    f.push(Buffer.from('\n\nson'));
    f.flush();
    f.flush();
    assert.deepEqual(texts(), ['son']);
});

test('tampon sınırı aşılınca beklemeden verilir', () => {
    const { f, out } = collect({ maxBytes: 8 });
    f.push(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9]));
    assert.equal(out.length, 1);
    assert.equal(out[0].length, 9);
});
