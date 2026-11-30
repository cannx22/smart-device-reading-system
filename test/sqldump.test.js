import './_helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseTuple, readDump } from '../src/legacy/sqldump.js';
import { legacyGeometryToGeoJson, legacyComm } from '../src/legacy/importer.js';

test('parseTuple: kaçış dizileri, NULL, sayılar, iç virgül', () => {
    const { values } = parseTuple("(1, 'O\\'Brien, Ali', NULL, 2.5, '', 'a''b', 'x\\\\y\\n')");
    assert.deepEqual(values, [1, "O'Brien, Ali", null, 2.5, '', "a'b", 'x\\y\n']);
});

test('readDump: çok satırlı ve tek satırlı INSERT, tablo filtresi', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sdrs-'));
    const f = path.join(dir, 'd.sql');
    writeFileSync(f, [
        '-- yorum',
        'CREATE TABLE `a` (`id` int);',
        'INSERT INTO `a` (`id`, `name`) VALUES',
        "(1, 'bir'),",
        "(2, 'iki; noktalı virgül');",
        "INSERT INTO `b` (`x`) VALUES (10), (20);",
        "INSERT INTO `a` (`id`, `name`) VALUES (3, 'üç');",
    ].join('\n'));
    const rows = [];
    for await (const r of readDump(f)) rows.push(r);
    assert.equal(rows.length, 5);
    assert.deepEqual(rows[1], { table: 'a', row: { id: 2, name: 'iki; noktalı virgül' } });
    assert.deepEqual(rows[3], { table: 'b', row: { x: 20 } });
    const only = [];
    for await (const r of readDump(f, { tables: new Set(['b']) })) only.push(r);
    assert.equal(only.length, 2);
});

test('Eski bina geometrisi → GeoJSON (enlem/boylam yer değiştirir, halka kapanır)', () => {
    const g = legacyGeometryToGeoJson('[[38.29,38.18],[38.30,38.18],[38.30,38.19]]');
    assert.equal(g.type, 'Polygon');
    assert.deepEqual(g.coordinates[0][0], [38.18, 38.29]);
    assert.equal(g.coordinates[0].length, 4);
    assert.equal(legacyGeometryToGeoJson('bozuk'), null);
});

test('Eski BVT durumu → haberleşme durumu', () => {
    const since = new Date('2026-11-04T00:00:00+03:00');
    const ok = legacyComm({ bvt_status: 'DATA_RECEIVED', bvt_read: 1, bvt_ever_read: 1, bvt_last_seen: '2026-11-30 12:29:00',
                            bvt_first_read_at: '2026-11-10 08:00:00', bvt_consumption: 105.767, bvt_message: 'x' }, since);
    assert.equal(ok.comm, 'ok');
    assert.equal(ok.volume, 105.767);
    assert.equal(ok.lastSeen.toISOString(), '2026-11-30T09:29:00.000Z');
    const old = legacyComm({ bvt_status: 'DATA_RECEIVED', bvt_read: 0, bvt_ever_read: 0, bvt_last_seen: '2026-10-01 10:00:00', bvt_consumption: 3 }, since);
    assert.equal(old.comm, 'never');
    assert.equal(old.lastSeen, null);
    const stale = legacyComm({ bvt_status: 'DATA_RECEIVED', bvt_read: 0, bvt_ever_read: 1, bvt_last_seen: '2026-11-10 10:00:00', bvt_consumption: 3 }, since);
    assert.equal(stale.comm, 'stale');
    assert.equal(stale.firstSeen.toISOString(), since.toISOString()); // ilk okunma anı bilinmiyor → başlangıç
    const err = legacyComm({ bvt_status: 'NOT_REGISTERED', bvt_read: 0, bvt_ever_read: 0 }, since);
    assert.equal(err.comm, 'error');
});
