// Kurum ve kullanıcı oluşturma işlemleri.
import { config } from '../config.js';
import { hashPassword } from '../web/auth.js';
import { seedDefaultRules } from './alarms.js';

/** Yeni kurum oluşturur ve varsayılan alarm kurallarını ekler. */
export async function createOrganization(sql, { slug, name, timezone = 'Europe/Istanbul' }) {
    const [org] = await sql`
        INSERT INTO organizations (slug, name, timezone) VALUES (${slug}, ${name}, ${timezone}) RETURNING *`;
    await seedDefaultRules(sql, org.id);
    return org;
}

/** Kullanıcı oluşturur (veya varsa döndürür) ve kuruma üye yapar. */
export async function createUser(sql, { username, password, fullName = '', email = null, superadmin = false, orgId = null, role = 'viewer' }) {
    const [user] = await sql`
        INSERT INTO users (username, full_name, email, password_hash, is_superadmin)
        VALUES (${username}, ${fullName}, ${email}, ${await hashPassword(password)}, ${superadmin})
        RETURNING id, username, full_name, is_superadmin`;
    if (orgId) {
        await sql`INSERT INTO memberships (user_id, org_id, role) VALUES (${user.id}, ${orgId}, ${role})
                  ON CONFLICT (user_id, org_id) DO UPDATE SET role = EXCLUDED.role`;
    }
    return user;
}

/**
 * İlk kurulum: hiç kullanıcı yoksa ADMIN_USERNAME / ADMIN_PASSWORD ile platform
 * yöneticisi ve ADMIN_ORG_SLUG / ADMIN_ORG_NAME ile ilk kurum oluşturulur.
 */
export async function bootstrapAdmin(sql, log = console.log) {
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM users`;
    if (n > 0) return false;
    const b = config.bootstrapAdmin;
    if (!b.username || !b.password) {
        log('[ilk kurulum] Kullanıcı yok. ADMIN_USERNAME ve ADMIN_PASSWORD ortam değişkenlerini verip yeniden başlatın.');
        return false;
    }
    let [org] = await sql`SELECT * FROM organizations WHERE slug = ${b.orgSlug}`;
    if (!org) org = await createOrganization(sql, { slug: b.orgSlug, name: b.orgName });
    await createUser(sql, { username: b.username, password: b.password, fullName: 'Platform Yöneticisi', superadmin: true, orgId: org.id, role: 'admin' });
    log(`[ilk kurulum] Yönetici "${b.username}" ve kurum "${org.name}" oluşturuldu.`);
    return true;
}
