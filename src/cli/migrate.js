// Kullanım: npm run migrate
import { sql, closeDb } from '../db.js';
import { migrate } from '../migrate.js';

try {
    const n = await migrate(sql);
    console.log(n ? `${n} migration uygulandı.` : 'Veritabanı güncel.');
} catch (e) {
    console.error('Migration hatası:', e.message);
    process.exitCode = 1;
} finally {
    await closeDb();
}
