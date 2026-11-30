// PostgreSQL bağlantısı (postgres.js). Sorgular etiketli şablonla yazılır:
//   await sql`SELECT * FROM devices WHERE id = ${id}`
// Değerler otomatik parametrelenir (SQL enjeksiyonu olmaz).
import postgres from 'postgres';
import { config } from './config.js';

export const sql = postgres(config.databaseUrl, {
    max: config.dbPoolSize,
    idle_timeout: 30,
    connect_timeout: 15,
    onnotice: () => {},
    types: {
        // BIGINT (COUNT(*), BIGSERIAL) değerlerini JS sayısı olarak döndür
        bigint: { to: 20, from: [20], serialize: (x) => x.toString(), parse: (x) => Number(x) },
    },
    transform: { undefined: null },
});

/** Bir işlemi transaction içinde çalıştırır. */
export const tx = (fn) => sql.begin(fn);

/** Uygulama kapanırken bağlantıları kapatır. */
export const closeDb = () => sql.end({ timeout: 5 });
