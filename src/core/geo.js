// Coğrafi yardımcılar (harici bağımlılık yok).
// GeoJSON koordinat sırası [boylam, enlem] — fonksiyonlar bunu dikkate alır.

/** Nokta çokgen halkasının içinde mi? (ışın atma) ring: [[lng, lat], ...] */
export function pointInRing(lat, lng, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
        if (((yi > lat) !== (yj > lat)) && (lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
}

/** Nokta bir GeoJSON Polygon / MultiPolygon içinde mi? (delikler dikkate alınır) */
export function pointInPolygon(lat, lng, geometry) {
    if (!geometry || lat === null || lng === null || lat === undefined || lng === undefined) return false;
    const g = geometry.type === 'Feature' ? geometry.geometry : geometry;
    if (!g) return false;
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
    for (const poly of polys) {
        if (!poly?.length || !pointInRing(lat, lng, poly[0])) continue;
        let inHole = false;
        for (let k = 1; k < poly.length; k++) if (pointInRing(lat, lng, poly[k])) { inHole = true; break; }
        if (!inHole) return true;
    }
    return false;
}

/** Halkanın alan ağırlık merkezi → {lat, lng} (dejenere halkada köşe ortalaması) */
export function ringCentroid(ring) {
    let a = 0, cx = 0, cy = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const f = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
        a += f;
        cx += (ring[j][0] + ring[i][0]) * f;
        cy += (ring[j][1] + ring[i][1]) * f;
    }
    if (Math.abs(a) < 1e-14) {
        const n = ring.length || 1;
        return { lng: ring.reduce((s, p) => s + p[0], 0) / n, lat: ring.reduce((s, p) => s + p[1], 0) / n };
    }
    a *= 0.5;
    return { lng: cx / (6 * a), lat: cy / (6 * a) };
}

/** GeoJSON geometrisinin temsil noktası (Point / Polygon / MultiPolygon) */
export function geometryPoint(geometry) {
    if (!geometry) return null;
    const g = geometry.type === 'Feature' ? geometry.geometry : geometry;
    if (!g?.coordinates) return null;
    if (g.type === 'Point') return { lng: g.coordinates[0], lat: g.coordinates[1] };
    if (g.type === 'Polygon' && g.coordinates[0]?.length) return ringCentroid(g.coordinates[0]);
    if (g.type === 'MultiPolygon' && g.coordinates[0]?.[0]?.length) return ringCentroid(g.coordinates[0][0]);
    return null;
}

/** Konumun koordinatı: lat/lng varsa o, yoksa geometrinin merkezi. */
export function locationPoint(loc) {
    if (Number.isFinite(loc?.latitude) && Number.isFinite(loc?.longitude)) return { lat: loc.latitude, lng: loc.longitude };
    return geometryPoint(loc?.geometry);
}

/** Geçerli bir GeoJSON Polygon mu? Halkayı kapatır, koordinatları doğrular. */
export function normalizePolygon(input) {
    let g = typeof input === 'string' ? JSON.parse(input) : input;
    if (g?.type === 'Feature') g = g.geometry;
    if (!g || g.type !== 'Polygon' || !Array.isArray(g.coordinates) || !Array.isArray(g.coordinates[0])) {
        throw new Error('Geçerli bir çokgen (GeoJSON Polygon) gerekli');
    }
    const ring = g.coordinates[0].map((p) => [Number(p[0]), Number(p[1])]);
    if (ring.some(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 180 || Math.abs(y) > 90)) {
        throw new Error('Çokgen koordinatları geçersiz');
    }
    const first = ring[0], last = ring[ring.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) ring.push([first[0], first[1]]);
    if (ring.length < 4) throw new Error('Çokgen için en az 3 köşe gerekli');
    return { type: 'Polygon', coordinates: [ring] };
}

/** İki nokta arası mesafe (metre, haversine) */
export function distanceM(a, b) {
    const R = 6371000, rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
}
