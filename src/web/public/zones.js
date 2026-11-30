// Bölgeler: liste haritası, çizim/düzenleme, detay haritası + su dengesi grafiği, sayaç arama
(function () {
  var esc = window.escHtml;
  function baseMap(id) {
    var m = L.map(id).setView([38.355, 38.31], 13);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 20, attribution: '&copy; OpenStreetMap' }).addTo(m);
    setTimeout(function () { m.invalidateSize(); }, 300);
    return m;
  }

  // ── Liste haritası ─────────────────────────────────────
  var listEl = document.getElementById('zonesMap');
  if (listEl) {
    var m1 = baseMap('zonesMap');
    var g1 = L.featureGroup().addTo(m1);
    JSON.parse(listEl.dataset.zones || '[]').forEach(function (z) {
      L.geoJSON(z.geometry, { style: { color: '#0b6bcb', weight: 2, fillOpacity: 0.12 } })
        .bindTooltip(esc(z.name), { sticky: true })
        .bindPopup('<div class="fw-semibold">' + esc(z.name) + '</div><div class="small mb-2">' + z.members + ' abone sayacı</div><a class="btn btn-sm btn-primary text-white w-100" href="/zones/' + z.id + '">Aç</a>')
        .addTo(g1);
    });
    if (g1.getLayers().length) m1.fitBounds(g1.getBounds(), { padding: [20, 20] });
  }

  // ── Çizim / düzenleme ──────────────────────────────────
  var editEl = document.getElementById('zoneEditMap');
  if (editEl) {
    var m2 = baseMap('zoneEditMap');
    var input = document.getElementById('geometryInput');
    var status = document.getElementById('zStatus');
    var poly = null, pts = [], temp = null, drawing = false;
    var btnDraw = document.getElementById('zDraw'), btnFinish = document.getElementById('zFinish'), btnUndo = document.getElementById('zUndo');

    // Bağlam için binaları soluk göster
    fetch('/map/data.json').then(function (r) { return r.json(); }).then(function (d) {
      var g = L.featureGroup();
      (d.buildings || []).forEach(function (b) {
        if (b.lat === null) return;
        L.circleMarker([b.lat, b.lng], { radius: 4, color: b.color, weight: 1, fillOpacity: 0.6, interactive: false }).addTo(g);
      });
      g.addTo(m2);
      if (!poly && g.getLayers().length) m2.fitBounds(g.getBounds(), { padding: [20, 20] });
    }).catch(function () {});

    function showPoly(geom) {
      if (poly) m2.removeLayer(poly);
      poly = L.geoJSON(geom, { style: { color: '#0b6bcb', weight: 3, fillOpacity: 0.15 } }).addTo(m2);
    }
    if (input.value) {
      try { showPoly(JSON.parse(input.value)); m2.fitBounds(poly.getBounds(), { padding: [30, 30] }); } catch (e) {}
    }
    function redraw() {
      if (temp) m2.removeLayer(temp);
      temp = L.layerGroup();
      if (pts.length > 1) L.polyline(pts, { color: '#2563eb', dashArray: '6 4', interactive: false }).addTo(temp);
      pts.forEach(function (p) { L.circleMarker(p, { radius: 5, color: '#2563eb', fillColor: '#fff', fillOpacity: 1, weight: 2, interactive: false }).addTo(temp); });
      temp.addTo(m2);
      status.textContent = pts.length + ' köşe';
    }
    function ui(on) {
      drawing = on;
      btnDraw.classList.toggle('d-none', on); btnFinish.classList.toggle('d-none', !on); btnUndo.classList.toggle('d-none', !on);
      editEl.style.cursor = on ? 'crosshair' : '';
      if (on) m2.doubleClickZoom.disable(); else m2.doubleClickZoom.enable();
    }
    btnDraw.addEventListener('click', function () { pts = []; ui(true); redraw(); });
    btnUndo.addEventListener('click', function () { pts.pop(); redraw(); });
    function finish() {
      var clean = pts.filter(function (p, i) { return i === 0 || m2.latLngToContainerPoint(p).distanceTo(m2.latLngToContainerPoint(pts[i - 1])) > 3; });
      if (clean.length < 3) { alert('En az 3 köşe gerekli.'); return; }
      var ring = clean.map(function (p) { return [Number(p.lng.toFixed(7)), Number(p.lat.toFixed(7))]; });
      ring.push(ring[0]);
      var geom = { type: 'Polygon', coordinates: [ring] };
      input.value = JSON.stringify(geom);
      if (temp) { m2.removeLayer(temp); temp = null; }
      showPoly(geom); ui(false);
      status.textContent = 'Sınır çizildi (' + clean.length + ' köşe). Kaydetmeyi unutmayın.';
    }
    btnFinish.addEventListener('click', finish);
    m2.on('click', function (e) { if (drawing) { pts.push(e.latlng); redraw(); } });
    m2.on('dblclick', function () { if (drawing) finish(); });
  }

  // ── Detay haritası ─────────────────────────────────────
  var zEl = document.getElementById('zoneMap');
  if (zEl) {
    var m3 = baseMap('zoneMap');
    var geom = JSON.parse(zEl.dataset.geometry || 'null');
    var g3 = L.featureGroup().addTo(m3);
    if (geom) L.geoJSON(geom, { style: { color: '#0b6bcb', weight: 3, fillOpacity: 0.1 } }).addTo(g3);
    JSON.parse(zEl.dataset.buildings || '[]').forEach(function (b) {
      L.circleMarker([b.lat, b.lng], { radius: 6, color: '#fff', weight: 1.5, fillColor: b.color, fillOpacity: 0.95 })
        .bindPopup('<div class="fw-semibold">' + esc(b.name) + '</div><div class="small mb-2">' + b.total + ' cihaz · ' + b.ok + ' veri gelen</div><a class="btn btn-sm btn-primary text-white w-100" href="/locations/' + b.id + '">Konumu aç</a>')
        .addTo(g3);
    });
    if (g3.getLayers().length) m3.fitBounds(g3.getBounds(), { padding: [20, 20] });
  }

  // ── Su dengesi grafiği ─────────────────────────────────
  var cEl = document.getElementById('balanceChart');
  if (cEl && window.Chart) {
    var days = JSON.parse(cEl.dataset.days || '[]');
    new Chart(cEl, {
      type: 'bar',
      data: {
        labels: days.map(function (d) { return new Date(d.day + 'T12:00:00').toLocaleDateString('tr-TR', { day: '2-digit', month: '2-digit' }); }),
        datasets: [
          { type: 'line', label: 'Bölgeye verilen (m³)', data: days.map(function (d) { return d.has_inlet ? d.supplied : null; }), borderColor: '#dc3545', backgroundColor: '#dc3545', tension: 0.25, spanGaps: false },
          { label: 'Sayaçların ölçtüğü (m³)', data: days.map(function (d) { return d.metered; }), backgroundColor: '#0b6bcb', borderRadius: 3 }
        ]
      },
      options: { maintainAspectRatio: false, interaction: { mode: 'index', intersect: false }, scales: { y: { beginAtZero: true } } }
    });
  }

  // ── Giriş/çıkış sayacı arama ───────────────────────────
  var s = document.getElementById('ioSearch');
  if (s) {
    var results = document.getElementById('ioResults'), hidden = document.getElementById('ioDeviceId'), submit = document.getElementById('ioSubmit');
    var timer = null;
    s.addEventListener('input', function () {
      hidden.value = ''; submit.disabled = true;
      clearTimeout(timer);
      var q = s.value.trim();
      if (q.length < 2) { results.innerHTML = ''; return; }
      timer = setTimeout(function () {
        fetch('/zones/device-search.json?q=' + encodeURIComponent(q)).then(function (r) { return r.json(); }).then(function (d) {
          results.innerHTML = (d.items || []).map(function (it) {
            return '<button type="button" class="list-group-item list-group-item-action small" data-id="' + it.id + '" data-label="' + esc(it.label) + '">'
              + '<strong>' + esc(it.label) + '</strong> <span class="text-body-secondary">' + esc(it.type_name) + (it.location_name ? ' · ' + esc(it.location_name) : '') + '</span></button>';
          }).join('') || '<div class="list-group-item small text-body-secondary">Sonuç yok</div>';
        });
      }, 250);
    });
    results.addEventListener('click', function (e) {
      var b = e.target.closest('[data-id]');
      if (!b) return;
      hidden.value = b.dataset.id; s.value = b.dataset.label; results.innerHTML = ''; submit.disabled = false;
    });
  }
})();
