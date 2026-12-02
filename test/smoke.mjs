// Duman testi: çalışan bir sunucuda tüm sayfaları gezer, durum kodu ve süreyi raporlar.
//   node test/smoke.mjs http://localhost:3000 admin admin12345
// Bağlantıları sayfalardan toplar (aynı sitedeki GET bağlantıları), 500'leri ve yavaş sayfaları listeler.
const [base = 'http://localhost:3000', user = 'admin', pass = 'admin12345', maxPages = '400'] = process.argv.slice(2);

let cookie = '';
async function req(path, opts = {}) {
    const t = Date.now();
    const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie, ...(opts.headers || {}) } });
    const set = res.headers.getSetCookie?.() || [];
    for (const c of set) {
        const kv = c.split(';')[0];
        if (kv.startsWith('sdrs_sid=')) cookie = kv;
    }
    const body = await res.text();
    return { status: res.status, ms: Date.now() - t, body, location: res.headers.get('location') };
}

const login = await req('/login', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: user, password: pass, next: '/' }).toString(),
});
if (login.status !== 302 || !cookie) { console.error('Giriş başarısız', login.status); process.exit(1); }

const seen = new Set();
const queue = ['/', '/map', '/map/data.json', '/map/signal.json', '/locations', '/devices', '/devices/export.csv', '/alarms', '/alarms/rules',
               '/zones', '/reports', '/gateways', '/integrations', '/live', '/live/feed.json?counts=1', '/live/feed.json?source=udp', '/admin', '/docs', '/api/v1/devices?limit=5', '/api/v1/openapi.json',
               '/api/v1/metrics', '/api/v1/locations?limit=5', '/api/v1/alarms'];
const results = [];
// Sınırsız sayfalama / filtre kombinasyonlarına dalmamak için aynı yol için en fazla 3 farklı sorgu
const perPath = new Map();
while (queue.length && results.length < Number(maxPages)) {
    const p = queue.shift();
    if (seen.has(p)) continue;
    seen.add(p);
    const r = await req(p);
    results.push({ p, ...r });
    if (r.status === 200 && /text\/html|<html/i.test(r.body.slice(0, 200))) {
        for (const m of r.body.matchAll(/href="(\/[^"#]*)"/g)) {
            const href = m[1].replace(/&amp;/g, '&');
            if (/^\/(vendor|public|logout|ingest)/.test(href) || /\.(csv)$/.test(href) && seen.size > 50) continue;
            const pathOnly = href.split('?')[0].replace(/\/\d+/g, '/:id');
            const n = perPath.get(pathOnly) || 0;
            if (n >= 3) continue;
            perPath.set(pathOnly, n + 1);
            if (!seen.has(href)) queue.push(href);
        }
    }
}
const bad = results.filter((r) => r.status >= 500 || (r.status >= 400 && r.status !== 403 && r.status !== 404));
const slow = results.filter((r) => r.ms > 1500).sort((a, b) => b.ms - a.ms);
const nf = results.filter((r) => r.status === 404);
console.log(`Gezilen: ${results.length} sayfa`);
console.log(`Durumlar: ${JSON.stringify(results.reduce((a, r) => ((a[r.status] = (a[r.status] || 0) + 1), a), {}))}`);
console.log(`En yavaş 8:`, results.slice().sort((a, b) => b.ms - a.ms).slice(0, 8).map((r) => `${r.ms}ms ${r.p}`).join('\n  '));
if (nf.length) console.log('404:', nf.map((r) => r.p).join(', '));
if (slow.length) console.log('YAVAŞ (>1,5 sn):', slow.map((r) => `${r.ms}ms ${r.p}`).join(', '));
if (bad.length) {
    console.log('HATALAR:');
    for (const b of bad) console.log(`  ${b.status} ${b.p} → ${b.body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 200)}`);
    process.exitCode = 1;
}
