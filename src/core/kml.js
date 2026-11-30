// KML okuyucu (harici bağımlılık yok). Belediyeden gelen MAKS bina / numarataj
// KML dosyalarındaki Placemark'ları { name, fields, polygon, point } nesnelerine çevirir.
// KML koordinat sırası: boylam,enlem[,yükseklik] — GeoJSON ile aynı.

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s) => String(s ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
        if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
        return ENT[e.toLowerCase()] ?? m;
    })
    .trim();

function parseCoords(text) {
    const pts = [];
    for (const tok of String(text).trim().split(/\s+/)) {
        const [lng, lat] = tok.split(',').map(Number);
        if (Number.isFinite(lng) && Number.isFinite(lat)) pts.push([lng, lat]);
    }
    return pts;
}

/** KML metnindeki tüm Placemark'ları döndürür. */
export function parseKml(text) {
    const out = [];
    const re = /<Placemark\b[\s\S]*?<\/Placemark>/g;
    let m;
    while ((m = re.exec(text))) {
        const pm = m[0];
        const fields = {};
        for (const f of pm.matchAll(/<SimpleData\s+name="([^"]*)"\s*>([\s\S]*?)<\/SimpleData>/g)) fields[decode(f[1])] = decode(f[2]);
        for (const f of pm.matchAll(/<Data\s+name="([^"]*)"\s*>[\s\S]*?<value>([\s\S]*?)<\/value>[\s\S]*?<\/Data>/g)) fields[decode(f[1])] = decode(f[2]);
        const name = decode(/<name>([\s\S]*?)<\/name>/.exec(pm)?.[1] ?? '');

        let polygon = null;
        const outer = /<outerBoundaryIs>[\s\S]*?<coordinates>([\s\S]*?)<\/coordinates>/.exec(pm);
        if (outer) {
            const ring = parseCoords(outer[1]);
            if (ring.length >= 3) {
                const [f, l] = [ring[0], ring[ring.length - 1]];
                if (f[0] !== l[0] || f[1] !== l[1]) ring.push([...f]);
                polygon = { type: 'Polygon', coordinates: [ring] };
            }
        }
        let point = null;
        const pt = /<Point>[\s\S]*?<coordinates>([\s\S]*?)<\/coordinates>/.exec(pm);
        if (pt) point = parseCoords(pt[1])[0] ?? null;
        out.push({ name, fields, polygon, point });
    }
    return out;
}

/** Çokgenin ağırlık merkezi (köşe ortalaması) → [lat, lng] */
export function polygonCenter(polygon) {
    const ring = polygon.coordinates[0].slice(0, -1);
    const lng = ring.reduce((a, p) => a + p[0], 0) / ring.length;
    const lat = ring.reduce((a, p) => a + p[1], 0) / ring.length;
    return [lat, lng];
}

/** MAKS bina kaydı için görünen ad (eski panelle aynı kural). */
export function buildingName(p, code) {
    const f = p.fields;
    if (f['Bina Adı']) return f['Bina Adı'];
    if (f.building_block && f.building_block !== '0') return `Blok ${f.building_block}`;
    if (p.name) return p.name;
    return `Bina #${code}`;
}
