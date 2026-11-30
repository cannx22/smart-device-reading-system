// Tanıtım verisi: su idaresinin farklı cihaz türlerini (pompa istasyonu, depo seviyesi,
// basınç kaydedici, klor analizörü, bölge giriş sayacı, abone sayaçları) ve 7 günlük
// gerçekçi ölçümleri AYRI bir "demo" kurumuna ekler. Gerçek kurumların verisine dokunmaz.
//
//   npm run seed:demo            (kurum: demo)
//   npm run seed:demo -- ornek   (kurum: ornek)
import { sql, closeDb } from '../db.js';
import { migrate } from '../migrate.js';
import { createOrganization } from '../core/orgs.js';
import { ingest } from '../core/pipeline.js';
import { computeDailyConsumption } from '../core/jobs.js';
import { rebuildPaths } from '../legacy/importer.js';

const slug = process.argv[2] || 'demo';
const rnd = (a, b) => a + Math.random() * (b - a);

try {
    await migrate(sql);
    let [org] = await sql`SELECT * FROM organizations WHERE slug = ${slug}`;
    if (org) {
        console.log(`"${slug}" kurumu zaten var — demo verisi yeniden eklenmeyecek.`);
        process.exit(0);
    }
    org = await createOrganization(sql, { slug, name: 'Demo Su İdaresi' });
    // Superadmin'leri demo kurumuna da yönetici yap
    await sql`INSERT INTO memberships (user_id, org_id, role) SELECT id, ${org.id}, 'admin' FROM users WHERE is_superadmin ON CONFLICT DO NOTHING`;
    const types = Object.fromEntries((await sql`SELECT code, id FROM device_types WHERE org_id IS NULL`).map((t) => [t.code, t.id]));

    const loc = async (parent, kind, name, lat, lng, extra = {}) => {
        const [r] = await sql`INSERT INTO locations (org_id, parent_id, kind, name, latitude, longitude, status)
                              VALUES (${org.id}, ${parent}, ${kind}, ${name}, ${lat}, ${lng}, ${extra.status ?? 'done'}) RETURNING id`;
        return r.id;
    };
    const dev = async (type, locationId, serial, idKind = 'serial') => {
        const [d] = await sql`INSERT INTO devices (org_id, device_type_id, location_id, serial_no, status, installed_at)
                              VALUES (${org.id}, ${types[type]}, ${locationId}, ${serial}, 'installed', now() - interval '30 days') RETURNING id`;
        await sql`INSERT INTO device_identifiers (device_id, org_id, kind, value) VALUES (${d.id}, ${org.id}, ${idKind}, ${serial.toLowerCase()})`;
        return { id: d.id, ref: `${idKind}:${serial.toLowerCase()}` };
    };

    const region = await loc(null, 'region', 'Merkez', 38.355, 38.31);
    const pump = await loc(region, 'pump_station', 'Kuzey Pompa İstasyonu', 38.372, 38.296);
    const tank = await loc(region, 'reservoir', 'Tepe Deposu (2.000 m³)', 38.381, 38.322);
    const well = await loc(region, 'well', 'Kuyu K-3', 38.341, 38.277);
    const plant = await loc(region, 'treatment_plant', 'İçme Suyu Arıtma', 38.392, 38.271);
    const valve = await loc(region, 'valve_chamber', 'DMA-1 Giriş Vana Odası', 38.359, 38.305);
    const hood = await loc(region, 'neighborhood', 'Yeşil Mahalle', 38.356, 38.312);

    const devices = {
        pump: await dev('pump-station', pump, 'PLC-KUZEY-1', 'modbus'),
        energy: await dev('energy-analyzer', pump, 'ENA-KUZEY-1', 'modbus'),
        tank: await dev('level-sensor', tank, 'LVL-TEPE-1', 'modbus'),
        well: await dev('em-flowmeter', well, 'EMF-K3', 'modbus'),
        quality: await dev('quality-analyzer', plant, 'QA-ARITMA-1', 'modbus'),
        inlet: await dev('bulk-meter-nbiot', valve, '861000000000001', 'imei'),
        pressure: await dev('pressure-logger', valve, '861000000000002', 'imei'),
        meters: [],
    };
    for (let b = 1; b <= 4; b++) {
        const bld = await loc(hood, 'building', `Blok ${b}`, 38.356 + b * 0.0006, 38.312 + (b % 2) * 0.0008);
        for (let u = 1; u <= 6; u++) {
            const unit = await loc(bld, 'unit', `Daire ${u}`, null, null);
            devices.meters.push(await dev(u % 3 === 0 ? 'mbus-water-meter' : 'nbiot-water-meter', unit, `8610000001${b}${String(u).padStart(3, '0')}`, 'imei'));
        }
    }
    await rebuildPaths(sql, org.id);
    // DMA bölgesi: mahalleyi çevreleyen çokgen, giriş sayacı inlet
    const [zone] = await sql`INSERT INTO zones (org_id, kind, name, geometry) VALUES (${org.id}, 'dma', 'DMA-1 Yeşil Mahalle',
        ${sql.json({ type: 'Polygon', coordinates: [[[38.310, 38.355], [38.315, 38.355], [38.315, 38.360], [38.310, 38.360], [38.310, 38.355]]] })}) RETURNING id`;
    await sql`INSERT INTO zone_devices (zone_id, device_id, role) VALUES (${zone.id}, ${devices.inlet.id}, 'inlet')`;
    await sql`UPDATE devices SET zone_id = ${zone.id} WHERE id = ANY(${devices.meters.map((m) => m.id)}::int[])`;

    // 7 gün, 15 dakikalık (abone sayaçları saatlik) simülasyon
    const msgs = [];
    const now = Date.now();
    const meterIdx = devices.meters.map(() => rnd(50, 400));
    let inletIdx = 120000, energyIdx = 85000, hours = 12000, wellIdx = 640000;
    const start = Math.floor((now - 7 * 86400_000) / 3600_000) * 3600_000; // saat başına hizala
    for (let t = start; t <= now; t += 15 * 60_000) {
        const ts = new Date(t).toISOString();
        const hour = new Date(t).getHours();
        const demand = 0.35 + 0.65 * Math.max(0, Math.sin(((hour - 5) / 24) * Math.PI * 2)) ** 2; // sabah/akşam tepe
        const running = demand > 0.45 ? 1 : 0;
        const flow = running ? rnd(78, 92) : 0;
        energyIdx += running ? rnd(9, 11) : 0.1;
        hours += running ? 0.25 : 0;
        msgs.push({ refs: [devices.pump.ref], ts, values: { pump_running: running, flow, pressure: running ? rnd(6.1, 6.6) : rnd(4.8, 5.2), power: running ? rnd(37, 41) : 0.2, current: running ? rnd(68, 74) : 0, voltage: rnd(395, 405), frequency: 50, operating_hours: hours } });
        msgs.push({ refs: [devices.energy.ref], ts, values: { energy: energyIdx, power: running ? rnd(37, 41) : 0.3, voltage: rnd(395, 405), current: running ? rnd(68, 74) : 0.4, power_factor: rnd(0.86, 0.93) } });
        const level = 3.2 + 1.4 * Math.sin((t / 86400_000) * Math.PI * 2) + rnd(-0.05, 0.05);
        msgs.push({ refs: [devices.tank.ref], ts, values: { level, level_pct: (level / 6) * 100, water_temperature: rnd(11, 13) } });
        wellIdx += rnd(10, 12);
        msgs.push({ refs: [devices.well.ref], ts, values: { volume: wellIdx, flow: rnd(40, 48), pressure: rnd(2.1, 2.4) } });
        msgs.push({ refs: [devices.quality.ref], ts, values: { chlorine: rnd(0.35, 0.6), turbidity: rnd(0.2, 0.6), ph: rnd(7.1, 7.5), conductivity: rnd(420, 480), water_temperature: rnd(11, 13) } });
        // Bölge girişi = 24 abonenin toplam çekişi (~0,48·talep m³/h) + şebeke kaybı (~%20, gece de süren 0,08 m³/h)
        const dmaFlow = 0.48 * demand * rnd(0.97, 1.03) + 0.08;
        inletIdx += dmaFlow / 4;
        msgs.push({ refs: [devices.inlet.ref], ts, values: { volume: inletIdx, flow: dmaFlow, pressure: rnd(3.6, 4.2) - demand * 0.8 } });
        msgs.push({ refs: [devices.pressure.ref], ts, values: { pressure: rnd(3.3, 3.9) - demand * 0.9, battery_pct: 78 } });
        if (new Date(t).getMinutes() === 0) {
            devices.meters.forEach((m, i) => {
                meterIdx[i] += (demand * rnd(0.01, 0.03)) + (i === 4 ? 0.012 : 0); // 5. sayaçta sürekli kaçak (~12 L/saat → gece alarmı)
                msgs.push({ refs: [m.ref], ts, values: { volume: meterIdx[i], battery_pct: 92 - i, rssi: rnd(-115, -85) } });
            });
        }
    }
    const s = await ingest({ orgId: org.id, messages: msgs, storeRaw: 'none' });
    await computeDailyConsumption(sql, { days: 8 });
    console.log(`Demo kurumu "${slug}" oluşturuldu: ${s.matched} mesaj, ${s.measurements} ölçüm.`);
    console.log('Arayüzde üst menüdeki kurum seçiciden "Demo Su İdaresi"ni seçin.');
} catch (e) {
    console.error('Hata:', e);
    process.exitCode = 1;
} finally {
    await closeDb();
}
