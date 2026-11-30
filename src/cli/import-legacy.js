// Eski Malatya panelinin SQL dökümünü yeni sisteme aktarır.
//
// Kullanım:
//   npm run import:legacy -- --file /yol/loramalatya.sql [--org malatya] [--read-since 2026-11-04] [--no-readings]
//
//   --org          hedef kurumun kısa adı (slug). Yoksa önce arayüzden ya da ilk kurulumla oluşturun.
//   --read-since   bu tarihten eski "son veri"ler geçersiz sayılır (eski paneldeki BVT_READ_SINCE). "none" = kapalı.
//   --no-readings  4 milyonluk eski okuma geçmişini aktarma (yalnızca yapı + son durum).
import { sql, closeDb } from '../db.js';
import { migrate } from '../migrate.js';
import { importLegacy } from '../legacy/importer.js';

const args = process.argv.slice(2);
const opt = (name, def) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : def;
};
const file = opt('file');
if (!file) {
    console.error('Kullanım: npm run import:legacy -- --file loramalatya.sql [--org malatya] [--read-since 2026-11-04] [--no-readings]');
    process.exit(1);
}
const rs = opt('read-since', '2026-11-04');
const t0 = Date.now();
try {
    await migrate(sql);
    const stats = await importLegacy(sql, {
        file,
        orgSlug: opt('org', process.env.ADMIN_ORG_SLUG || 'malatya'),
        readSince: rs === 'none' ? null : `${rs}T00:00:00+03:00`,
        withReadings: !args.includes('--no-readings'),
    });
    console.log('\nAktarım tamamlandı:', JSON.stringify(stats, null, 2));
    console.log(`Süre: ${Math.round((Date.now() - t0) / 1000)} sn`);
    console.log('Sonraki adım: günlük tüketimi hesaplamak için →  npm run job -- consumption.backfill');
} catch (e) {
    console.error('Aktarım hatası:', e);
    process.exitCode = 1;
} finally {
    await closeDb();
}
