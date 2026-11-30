// Komut satırından kullanıcı oluşturur / şifre sıfırlar.
//   npm run create-admin -- <kullanıcı> <şifre> [kurum-slug] [rol=admin] [--superadmin]
import { sql, closeDb } from '../db.js';
import { migrate } from '../migrate.js';
import { createUser, createOrganization } from '../core/orgs.js';
import { hashPassword } from '../web/auth.js';

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const superadmin = process.argv.includes('--superadmin');
const [username, password, orgSlug = 'malatya', role = 'admin'] = args;
if (!username || !password || password.length < 8) {
    console.error('Kullanım: npm run create-admin -- <kullanıcı> <şifre (en az 8)> [kurum-slug] [rol] [--superadmin]');
    process.exit(1);
}
try {
    await migrate(sql);
    let [org] = await sql`SELECT * FROM organizations WHERE slug = ${orgSlug}`;
    if (!org) {
        org = await createOrganization(sql, { slug: orgSlug, name: orgSlug });
        console.log(`Kurum oluşturuldu: ${orgSlug}`);
    }
    const [ex] = await sql`SELECT id FROM users WHERE lower(username) = lower(${username})`;
    if (ex) {
        await sql`UPDATE users SET password_hash = ${await hashPassword(password)}, active = true,
                  is_superadmin = is_superadmin OR ${superadmin} WHERE id = ${ex.id}`;
        await sql`INSERT INTO memberships (user_id, org_id, role) VALUES (${ex.id}, ${org.id}, ${role})
                  ON CONFLICT (user_id, org_id) DO UPDATE SET role = EXCLUDED.role`;
        console.log(`"${username}" şifresi güncellendi, ${orgSlug} kurumunda rol: ${role}`);
    } else {
        await createUser(sql, { username, password, fullName: username, superadmin, orgId: org.id, role });
        console.log(`"${username}" oluşturuldu (${orgSlug}, ${role}${superadmin ? ', platform yöneticisi' : ''})`);
    }
} catch (e) {
    console.error('Hata:', e.message);
    process.exitCode = 1;
} finally {
    await closeDb();
}
