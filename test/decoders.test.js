import './_helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mbusFrame, le32, le16, manuf } from './_helpers.js';
import { decodeMbusFrame, decodeWmbusFrame, parseRecords, manufacturerCode } from '../src/decoders/mbus.js';
import { decodeGenericBody } from '../src/decoders/generic-json.js';
import { decodeChirpstackUplink } from '../src/decoders/chirpstack.js';
import { fromLastSeen, fromLastPacket } from '../src/decoders/polymeter.js';
import { decodeBody } from '../src/decoders/index.js';
import { mapValues, toNumber } from '../src/decoders/values.js';
import { normalizeIdentifier, polymeterDevEui, meterNumberFromDevEui, normalizeRefs } from '../src/lib/identifiers.js';

// ── M-Bus ───────────────────────────────────────────────────────────
// Kimlik 12345678, üretici "ABC", sürüm 1, ortam 0x07 (su), erişim 5, durum 0
const header = [0x78, 0x56, 0x34, 0x12, ...manuf('ABC'), 0x01, 0x07, 0x05, 0x00, 0x00, 0x00];

test('M-Bus: üretici kodu çözümü', () => {
    const [lo, hi] = manuf('KAM');
    assert.equal(manufacturerCode(lo | (hi << 8)), 'KAM');
});

test('M-Bus: hacim (litre çözünürlük, int32), debi, sıcaklık, tarih-saat', () => {
    const records = [
        0x04, 0x13, ...le32(123456),          // hacim, VIF 0x13 → 10^-3 m³ → 123,456 m³
        0x02, 0x3b, ...le16(1500),            // debi, VIF 0x3B → 10^-3 m³/h → 1,5 m³/h
        0x02, 0x5a, ...le16(185),             // akış sıcaklığı (int16), VIF 0x5A → 10^-1 °C → 18,5 °C
        0x04, 0x6d, 0x1e, 0x0a, 0x9e, 0x5b,   // tarih-saat F: 10:30, gün 30, ay 11, yıl 2026 (aşağıda hesap)
    ];
    // Yıl 26 → b2 üst 3 bit = 26 & 7 = 2 → 0x40, b3 üst 4 bit = (26 >> 3) = 3 → 0x30
    records.splice(records.length - 4, 4, 0x1e, 0x0a, 0x40 | 30, 0x30 | 11);
    const hex = mbusFrame([0x08, 0x01, 0x72, ...header, ...records]);
    const d = decodeMbusFrame(hex);
    assert.equal(d.id, '12345678');
    assert.equal(d.manufacturer, 'ABC');
    assert.equal(d.medium, 'water');
    assert.equal(d.values.volume, 123.456);
    assert.equal(d.values.flow, 1.5);
    assert.equal(d.values.water_temperature, 18.5);
    assert.equal(d.ts, '2026-11-30T10:30:00+03:00');
});

test('M-Bus: BCD hacim ve geçmiş (storage 1) değer yok sayılır', () => {
    const records = [
        0x0c, 0x13, 0x78, 0x56, 0x34, 0x12,   // BCD8 hacim 12345678 L → 12345,678 m³
        0x4c, 0x13, 0x00, 0x00, 0x10, 0x00,   // storage 1 (ay sonu değeri) — anlık değil
    ];
    const d = decodeMbusFrame(mbusFrame([0x08, 0x01, 0x72, ...header, ...records]));
    assert.equal(d.values.volume, 12345.678);
});

test('M-Bus: durum baytı düşük pil ve hata bayrakları', () => {
    const h = [...header];
    h[9] = 0x04 | 0x10; // düşük güç + geçici hata
    const d = decodeMbusFrame(mbusFrame([0x08, 0x01, 0x72, ...h, 0x04, 0x13, ...le32(1000)]));
    assert.equal(d.values.alarm_battery, 1);
    assert.equal(d.values.alarm_fault, 1);
    assert.equal(d.values.volume, 1);
});

test('M-Bus: enerji (Wh → kWh), güç (W → kW), ters akış VIFE', () => {
    const records = [
        0x04, 0x03, ...le32(5000000),         // enerji VIF 0x03 → Wh → 5000 kWh
        0x02, 0x2b, ...le16(2500),            // güç VIF 0x2B → W → 2,5 kW
        0x04, 0x93, 0x3c, ...le32(42000),     // hacim + VIFE 0x3C (ters yön) → 42 m³
    ];
    const d = decodeMbusFrame(mbusFrame([0x08, 0x01, 0x72, ...header, ...records]));
    assert.equal(d.values.energy, 5000);
    assert.equal(d.values.power, 2.5);
    assert.equal(d.values.volume_reverse, 42);
});

test('M-Bus: bozuk checksum ve yanlış başlık hata verir', () => {
    const hex = mbusFrame([0x08, 0x01, 0x72, ...header, 0x04, 0x13, ...le32(1)]);
    const bad = hex.slice(0, -4) + '0016';
    assert.throws(() => decodeMbusFrame(bad), /checksum/);
    assert.throws(() => decodeMbusFrame('1234'), /uzun çerçeve/);
});

test('M-Bus: dolgu (2F) ve üreticiye özel blok (0F) doğru işlenir', () => {
    const recs = parseRecords(Buffer.from([0x2f, 0x2f, 0x04, 0x13, ...le32(7000), 0x0f, 0x01, 0x02, 0x03]));
    assert.equal(recs.length, 1);
    assert.equal(recs[0].metric, 'volume');
    assert.equal(recs[0].scaled, 7);
});

test('wM-Bus: şifresiz kısa başlıklı çerçeve', () => {
    // L C M(2) ID(4) Ver Type CI=7A Acc Status Cfg(2)=0 | kayıtlar
    const body = [0x44, ...manuf('XYZ'), 0x21, 0x43, 0x65, 0x87, 0x02, 0x16, 0x7a, 0x01, 0x00, 0x00, 0x00,
                  0x2f, 0x2f, 0x04, 0x13, ...le32(99999)];
    const frame = Buffer.from([body.length, ...body]).toString('hex');
    const d = decodeWmbusFrame(frame);
    assert.equal(d.id, '87654321');
    assert.equal(d.manufacturer, 'XYZ');
    assert.equal(d.medium, 'cold_water');
    assert.equal(d.values.volume, 99.999);
});

test('wM-Bus: şifreli çerçeve anlaşılır hata verir', () => {
    const body = [0x44, ...manuf('XYZ'), 0x21, 0x43, 0x65, 0x87, 0x02, 0x16, 0x7a, 0x01, 0x00, 0x00, 0x05, 0x00, 0x00];
    assert.throws(() => decodeWmbusFrame(Buffer.from([body.length, ...body])), /AES/);
});

test('decodeBody mbus-hex: düz metin çoklu çerçeve, hatalı satır mesajda hata olarak döner', () => {
    const good = mbusFrame([0x08, 0x01, 0x72, ...header, 0x04, 0x13, ...le32(2500)]);
    const msgs = decodeBody('mbus-hex', `${good}\nZZZZ\n`);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].values.volume, 2.5);
    assert.deepEqual(msgs[0].refs[0], { kind: 'mbus_secondary', value: '12345678abc' });
    assert.ok(msgs[1].error);
});

// ── Genel JSON ─────────────────────────────────────────────────────
test('Genel JSON: kimlik biçimleri, takma adlar, çarpan, toplu ve series', () => {
    const msgs = decodeGenericBody({
        messages: [
            { device: 'imei:861234567890123', ts: '2026-11-30T10:00:00+03:00', values: { index: 12.5, bat: 87, leak: false } },
            { device: { dev_eui: '00-00-19-C6-40-00-23-81' }, values: { litres: 1500 } },
            { imei: '861234567890124', series: [{ ts: '2026-11-30T09:00:00Z', values: { pressure: 3.1 } }, { ts: '2026-11-30T10:00:00Z', values: { pressure: 3.3 } }] },
            { device: 'X1', values: { sayac: 100 } },
        ],
    }, { aliases: { sayac: 'volume' }, scale: { volume: 1 } });
    assert.deepEqual(msgs[0].refs, [{ kind: 'imei', value: '861234567890123' }]);
    assert.deepEqual(msgs[0].values, { volume: 12.5, battery_pct: 87, alarm_leak: 0 });
    assert.equal(msgs[1].values.volume, 1.5);
    assert.equal(msgs[2].series.length, 2);
    assert.equal(msgs[2].series[1].values.pressure, 3.3);
    assert.equal(msgs[3].values.volume, 100);
    assert.equal(normalizeRefs(msgs[1].refs)[0].value, '000019c640002381');
});

test('toNumber / mapValues: Türkçe ondalık ve açık/kapalı', () => {
    assert.equal(toNumber('12,5'), 12.5);
    assert.equal(toNumber('açık'), 1);
    assert.equal(toNumber('off'), 0);
    assert.equal(toNumber('abc'), null);
    assert.deepEqual(mapValues({ volume: '1,5', unknown_field: 3 }), { volume: 1.5 });
});

// ── ChirpStack ─────────────────────────────────────────────────────
test('ChirpStack v4 uplink: object, rxInfo en iyi sinyal, SF', () => {
    const m = decodeChirpstackUplink({
        time: '2026-11-30T07:06:48Z',
        deviceInfo: { devEui: '000019c640002381', deviceName: 'X', tags: { meter_id: '40002381' } },
        fCnt: 5, fPort: 10, data: 'QAAjgQwTAAIRlg==',
        object: { meter: { index_litre: 21196 }, battery: 90, leak: true },
        rxInfo: [{ gatewayId: '34fa40fffe2db235', rssi: -125, snr: -9.5 }, { gatewayId: '34fa40fffe2db1ca', rssi: -110, snr: 2 }],
        txInfo: { frequency: 868300000, modulation: { lora: { spreadingFactor: 12 } } },
    });
    assert.equal(m.values.volume, 21.196);
    assert.equal(m.values.battery_pct, 90);
    assert.equal(m.values.alarm_leak, 1);
    assert.equal(m.values.rssi, -110);
    assert.equal(m.radio.gateways.length, 2);
    assert.equal(m.radio.sf, 12);
    assert.equal(m.raw.data, '400023810c1300021196');
});

// ── Polymeter (BVT) ────────────────────────────────────────────────
test('Polymeter metersLastSeen: durumlar ve başlangıç tarihi kuralı', () => {
    const ok = fromLastSeen({ meter: '40002381', status: 'DATA_RECEIVED', devEUI: '000019C640002381', meterNumber: '40002381',
                              lastSeen: '2026-11-30T10:06:51+03:00', consumption: 21.29, message: 'Sayaç veri gönderiyor.' },
                            { ignoreBefore: '2026-11-04' });
    assert.equal(ok.values.volume, 21.29);
    assert.equal(ok.comm.status, 'ok');
    const old = fromLastSeen({ meter: '40002381', status: 'DATA_RECEIVED', lastSeen: '2026-10-01T10:00:00+03:00', consumption: 5 },
                             { ignoreBefore: '2026-11-04' });
    assert.equal(old.values, undefined);
    assert.equal(old.comm.status, 'never');
    const never = fromLastSeen({ meter: '00000101', status: 'NO_COMMUNICATION', devEUI: '000019C600000101', message: 'x' });
    assert.equal(never.comm.status, 'never');
    assert.ok(never.refs.some((r) => r.kind === 'dev_eui'));
});

test('Polymeter meterLastPacket: alarm bitleri, vana, sinyal', () => {
    const m = fromLastPacket({
        meter: '40002381', status: 'DATA_RECEIVED', lastSeen: '2026-11-30T10:06:51+03:00', consumption: 21.29, spreadingFactor: 12,
        devEUI: '000019C640002381', meterNumber: '40002381',
        gateways: [{ gatewayID: '34fa40fffe2db235', rssi: -125, snr: -18.2 }, { gatewayID: '34fa40fffe2db1ca', rssi: -122, snr: -8 }],
        decoded: {
            warning_bits: { battery_dead: '0', reverse_flow: '1', leakage_warning: '0', maximum_flow_rate: '0', pulse_malfunction: '0', valve_malfunction: '0' },
            penalty_bits: { magnetic_affected: '1', meter_cover_opened: '0', battery_cover_opened: '0', fitting_removed: '0', leakage_penalty: '0' },
            meter_status_bits: { ValveStatus: '1' },
        },
    });
    assert.equal(m.values.alarm_reverse_flow, 1);
    assert.equal(m.values.alarm_tamper, 1);
    assert.equal(m.values.alarm_leak, 0);
    assert.equal(m.values.valve_open, 1);
    assert.equal(m.values.rssi, -122);
    assert.equal(m.radio.gateways.length, 2);
});

// ── Kimlikler ──────────────────────────────────────────────────────
test('Kimlik normalizasyonu', () => {
    assert.equal(normalizeIdentifier('dev_eui', '00:00:19:C6:40:00:23:81'), '000019c640002381');
    assert.equal(normalizeIdentifier('dev_eui', '123'), null);
    assert.equal(normalizeIdentifier('imei', '86 1234 5678 90123'), '861234567890123');
    assert.equal(normalizeIdentifier('mbus_primary', '300'), null);
    assert.equal(polymeterDevEui('40002381'), '000019c640002381');
    assert.equal(meterNumberFromDevEui('000019C640002381'), '40002381');
});

// ── Ayraçlı metin (NB-IoT M-Bus okuyucu) ─────────────────────────────
import { decodeDelimitedLine, decodeDelimitedBody } from '../src/decoders/delimited.js';

test('Ayraçlı metin: su sayacı paketi (eski sistemdeki data → okuveri mantığı)', () => {
    const m = decodeDelimitedLine('866207050760812|07|70030910|00007764|00000000|00|0|0|0|0|0', { mediumFilter: '07' });
    assert.deepEqual(m.refs, [{ kind: 'meter_number', value: '70030910' }]);   // IMEI eşleştirmede kullanılmaz
    assert.equal(m.values.volume, 7764);
    assert.equal(m.raw.imei, '866207050760812');
    assert.equal(m.raw.medium, '07');
});

test('Ayraçlı metin: kalorimetre (04) paketi filtreyle yok sayılır, çarpan uygulanır, hatalı satır hata döner', () => {
    assert.equal(decodeDelimitedLine('863663062508495|04|20015040|60010000|01000000|00|26010000|00000000|1226|7325|0', { mediumFilter: '07' }), null);
    const scaled = decodeDelimitedLine('866207050760812|07|70030910|00007764', { scale: { volume: 0.01 } });
    assert.equal(scaled.values.volume, 77.64);
    const msgs = decodeDelimitedBody('866207050760812|07|70030910|00000057\n863663062508495|04|20015040|1\nbozuk\n', { mediumFilter: '07' });
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].values.volume, 57);
    assert.ok(msgs[1].error);
});

test('Ayraçlı metin: özel sütun düzeni ve ayraç', () => {
    const m = decodeDelimitedLine('SN-9;3,25;88', { delimiter: ';', columns: 'serial;pressure;battery_pct' });
    assert.deepEqual(m.refs, [{ kind: 'serial', value: 'SN-9' }]);
    assert.deepEqual(m.values, { pressure: 3.25, battery_pct: 88 });
});

// ── Esnek HTTP (GET / POST) ─────────────────────────────────────────
test('flex: GET parametreleri / düz JSON → kimlik + ölçüm', () => {
    const known = new Set(['volume', 'battery_pct', 'rssi']);
    const [m] = decodeBody('flex', { imei: '861234567890123', volume: '123,456', bat: '87', foo: 'x', ts: '2026-12-02T10:00:00+03:00' }, { known });
    assert.deepEqual(m.refs, [{ kind: 'imei', value: '861234567890123' }]);
    assert.deepEqual(m.values, { volume: 123.456, battery_pct: 87 });
    assert.equal(m.ts, '2026-12-02T10:00:00+03:00');
});

test('flex: metin gövde (anahtar=değer, JSON, ayraçlı) ve hatalar', () => {
    const known = new Set(['volume']);
    const [a] = decodeBody('flex', 'id=S-1&volume=5', { known });
    assert.deepEqual(a.refs, [{ kind: 'external', value: 'S-1' }]);
    assert.equal(a.values.volume, 5);
    const [b] = decodeBody('flex', '{"device":{"imei":"1"},"values":{"volume":2}}', { known });
    assert.equal(b.values.volume, 2);
    const [c] = decodeBody('flex', '861234567890123|07|111|9.5', { known, textFormat: 'delimited', columns: 'imei|medium|-|volume' });
    assert.equal(c.values.volume, 9.5);
    assert.throws(() => decodeBody('flex', 'rastgele metin', { known }), /Metin çözülemedi/);
    assert.throws(() => decodeBody('flex', Buffer.from([0x68, 0x00, 0xff]), { known }), /İkili/);
});
