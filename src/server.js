// Web + API sunucusu. Başlarken veritabanını günceller (migration) ve
// hiç kullanıcı yoksa ortam değişkenlerindeki bilgilerle ilk yöneticiyi oluşturur.
import { config } from './config.js';
import { sql, closeDb } from './db.js';
import { migrate } from './migrate.js';
import { buildApp } from './web/app.js';
import { bootstrapAdmin } from './core/orgs.js';

await migrate(sql, (m) => console.log(m));
await bootstrapAdmin(sql, (m) => console.log(m));

const app = await buildApp();
await app.listen({ port: config.port, host: config.host });
app.log.info(`SDRS çalışıyor → ${config.publicUrl}`);

for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, async () => {
        await app.close();
        await closeDb();
        process.exit(0);
    });
}
