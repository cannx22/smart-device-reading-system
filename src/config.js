// Tüm ayarlar ortam değişkenlerinden okunur (Coolify → Environment Variables).
// Yerelde proje kökündeki .env dosyası varsa otomatik yüklenir.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const envFile = path.join(ROOT, '.env');
if (existsSync(envFile) && !process.env.SKIP_DOTENV) {
    process.loadEnvFile(envFile);
}

const env = (name, fallback) => {
    const v = process.env[name];
    return v === undefined || v === '' ? fallback : v;
};
const int = (name, fallback) => {
    const n = parseInt(env(name, ''), 10);
    return Number.isFinite(n) ? n : fallback;
};
const bool = (name, fallback) => {
    const v = env(name, '');
    return v === '' ? fallback : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
};

/** Dış adres: PUBLIC_URL > Coolify SERVICE_URL_APP > SERVICE_FQDN_APP > localhost */
function resolvePublicUrl() {
    let u = env('PUBLIC_URL', '') || env('SERVICE_URL_APP', '') || env('SERVICE_FQDN_APP', '');
    if (!u) u = `http://localhost:${env('PORT', '3000')}`;
    if (!/^https?:\/\//.test(u)) u = `https://${u}`;
    return u.replace(/\/$/, '');
}

export const config = {
    env: env('NODE_ENV', 'development'),
    port: int('PORT', 3000),
    host: env('HOST', '0.0.0.0'),

    // Dışarıdan erişilen adres (Coolify'ın verdiği alan adı). Entegrasyon sayfasında
    // cihazlara verilecek veri gönderme adresleri bununla oluşturulur.
    publicUrl: resolvePublicUrl(),

    databaseUrl: env('DATABASE_URL', 'postgres://postgres@localhost:5432/suplatform'),
    dbPoolSize: int('DB_POOL_SIZE', 10),

    // Oturum çerezlerini ve şifrelenmiş bağlayıcı sırlarını korur. Üretimde mutlaka
    // uzun rastgele bir değer verilmeli (Coolify: SERVICE_BASE64_64_APPSECRET gibi).
    appSecret: env('APP_SECRET', 'dev-secret-degistirin-dev-secret-degistirin'),
    sessionDays: int('SESSION_DAYS', 14),
    // Çerez "Secure" (yalnızca HTTPS) — varsayılan: dış adres https ise açık, http ise kapalı.
    // (Coolify'ın verdiği sslip.io adresi http olabilir; o durumda Secure çerez girişi bozar.)
    cookieSecure: bool('COOKIE_SECURE', resolvePublicUrl().startsWith('https://')),

    // İşçi (worker) ayarları
    mqttUrl: env('MQTT_URL', ''),                 // ör. mqtt://mqtt:1883 (docker-compose içindeki broker)
    mqttUsername: env('MQTT_USERNAME', ''),
    mqttPassword: env('MQTT_PASSWORD', ''),
    udpPort: int('UDP_PORT', 0),                  // 0 = kapalı; NB-IoT UDP dinleyicisi için ör. 5683
    tcpPort: int('TCP_PORT', 0),                  // 0 = kapalı; SIM kartlı cihazların ham TCP soketi için ör. 5050
    rawRetentionDays: int('RAW_RETENTION_DAYS', 30),

    // İlk açılışta yönetici yoksa bu bilgilerle oluşturulur
    bootstrapAdmin: {
        username: env('ADMIN_USERNAME', ''),
        password: env('ADMIN_PASSWORD', ''),
        orgSlug: env('ADMIN_ORG_SLUG', 'malatya'),
        orgName: env('ADMIN_ORG_NAME', 'Malatya Su İdaresi'),
    },

    logLevel: env('LOG_LEVEL', 'info'),
};

if (config.env === 'production' && config.appSecret.startsWith('dev-secret')) {
    console.warn('[UYARI] APP_SECRET üretimde varsayılan değerde! Ortam değişkenlerinden uzun rastgele bir değer verin.');
}
