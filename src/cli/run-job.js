// Bir sistem işini ya da bağlayıcıyı elle çalıştırır.
//   npm run job -- status.refresh
//   npm run job -- consumption.daily
//   npm run job -- consumption.backfill [gün=400]   (eski veriler için geriye dönük günlük tüketim)
//   npm run job -- alarms.periodic
//   npm run job -- retention
//   npm run job -- connector 3          (3 numaralı bağlayıcıyı çalıştır)
import { sql, closeDb } from '../db.js';
import { SYSTEM_JOBS, runSystemJob, computeDailyConsumption } from '../core/jobs.js';
import { runConnector } from '../connectors/index.js';

const [name, arg] = process.argv.slice(2);
try {
    let res;
    if (name === 'connector') {
        res = await runConnector(parseInt(arg, 10), { log: (m) => console.log(m) });
    } else if (name === 'consumption.backfill') {
        res = await computeDailyConsumption(sql, { days: parseInt(arg, 10) || 400 });
    } else if (SYSTEM_JOBS[name]) {
        res = await runSystemJob(name);
    } else {
        console.log('İşler:', [...Object.keys(SYSTEM_JOBS), 'consumption.backfill [gün]', 'connector <id>'].join(', '));
        process.exitCode = 1;
    }
    if (res) console.log(JSON.stringify(res, null, 2));
} catch (e) {
    console.error('Hata:', e.message);
    process.exitCode = 1;
} finally {
    await closeDb();
}
