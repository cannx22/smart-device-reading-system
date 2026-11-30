// Test yardımcıları: ayrı bir test veritabanı kullanılır (TEST_DATABASE_URL).
// Her test dosyası şemayı sıfırdan kurar.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://postgres@localhost:5499/suplatform_test';
process.env.SKIP_DOTENV = '1';
process.env.APP_SECRET = 'test-secret-test-secret-test-secret';

export async function freshDb() {
    const { sql } = await import('../src/db.js');
    const { migrate } = await import('../src/migrate.js');
    await sql`DROP SCHEMA public CASCADE`;
    await sql`CREATE SCHEMA public`;
    await sql`DROP TYPE IF EXISTS org_role`;
    await migrate(sql, () => {});
    return sql;
}

/** M-Bus uzun çerçevesi üretir (checksum dahil). body: C A CI ve sonrası (bayt dizisi) */
export function mbusFrame(bodyBytes) {
    const L = bodyBytes.length;
    let cs = 0;
    for (const b of bodyBytes) cs = (cs + b) & 0xff;
    return Buffer.from([0x68, L, L, 0x68, ...bodyBytes, cs, 0x16]).toString('hex');
}

/** 32 bit little-endian */
export const le32 = (n) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
export const le16 = (n) => [n & 0xff, (n >> 8) & 0xff];

/** Üretici kodu "ABC" → 2 bayt LE */
export function manuf(code) {
    const v = ((code.charCodeAt(0) - 64) << 10) | ((code.charCodeAt(1) - 64) << 5) | (code.charCodeAt(2) - 64);
    return le16(v);
}
