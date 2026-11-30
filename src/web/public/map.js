// Harita sayfası — binalar, tesisler, gateway'ler, alan seçimi, RSSI ısı haritası
(function () {
  var esc = window.escHtml;
  var data = { buildings: [], facilities: [], gateways: [] };
  var drawing = false, heatOn = false;
  var areaPts = null, areaLayer = null, drawPts = [], drawTemp = null;

  var map = L.map('mapBox', { preferCanvas: true }).setView([38.355, 38.31], 13);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 20, attribution: '&copy; OpenStreetMap katkıda bulunanlar'
  }).addTo(map);
  setTimeout(function () { map.invalidateSize(); }, 300);
  window.addEventListener('resize', function () { map.invalidateSize(); });

  var renderer = L.canvas({ padding: 0.3 });
  var lyBuildings = L.featureGroup().addTo(map);
  var lyFacilities = L.featureGroup().addTo(map);
  var lyGateways = L.featureGroup().addTo(map);
  var lyHeat = L.featureGroup();

  var $ = function (id) { return document.getElementById(id); };
  var KIND = { pump_station: 'Pompa istasyonu', reservoir: 'Depo', well: 'Kuyu', treatment_plant: 'Arıtma tesisi', valve_chamber: 'Vana odası', facility: 'Tesis', point: 'Ölçüm noktası' };
  var KIND_ICON = { pump_station: 'bi-fan', reservoir: 'bi-bucket', well: 'bi-moisture', treatment_plant: 'bi-funnel', valve_chamber: 'bi-sliders', facility: 'bi-building-gear', point: 'bi-geo' };

  function fmt(v, d) { return window.fmtNum(v, d); }

  // ── Filtre ───────────────────────────────────────────────
  function visibleBuildings() {
    var q = $('searchBox').value.trim().toLocaleLowerCase('tr');
    var onlyNotDone = $('lyNotDone').checked;
    return data.buildings.filter(function (b) {
      if (b.lat === null || b.lng === null) return false;
      if (q && (b.name || '').toLocaleLowerCase('tr').indexOf(q) === -1) return false;
      if (onlyNotDone && !b.not_done) return false;
      return true;
    });
  }

  function buildingColor(b) { return $('lyNotDone').checked && b.not_done ? '#212529' : b.color; }

  function buildingPopup(b) {
    var unread = b.total - b.ok;
    var h = '<div class="fw-semibold mb-1">' + esc(b.name) + '</div>';
    if (b.total) {
      h += '<div class="small mb-2">' + b.total + ' cihaz · <span class="text-success fw-semibold">' + b.ok + ' veri gelen</span>';
      if (b.stale) h += ' · <span style="color:#fd7e14" class="fw-semibold">' + b.stale + ' gecikmiş</span>';
      if (b.never + b.error) h += ' · <span class="text-danger fw-semibold">' + (b.never + b.error) + ' veri yok</span>';
      h += '</div>';
      h += '<div class="progress mb-2" style="height:6px"><div class="progress-bar bg-success" style="width:' + Math.round(b.ok / b.total * 100) + '%"></div></div>';
      if (unread) h += '<div class="small text-body-secondary mb-2">Okunmayan oranı: %' + (Math.round(unread / b.total * 1000) / 10) + '</div>';
      if (b.water_taken) h += '<div class="small text-primary mb-2"><i class="bi bi-droplet-fill me-1"></i>' + b.water_taken + ' sayaç "su almış"</div>';
    } else {
      h += '<div class="small text-body-secondary mb-2">Bu binada takılı cihaz yok.</div>';
    }
    if (b.not_done) h += '<div class="small mb-2"><span class="badge text-bg-dark">Montaj tamamlanmadı</span></div>';
    h += '<a class="btn btn-primary btn-sm w-100 text-white" href="/locations/' + b.id + '">Konumu aç</a>';
    return h;
  }

  function renderBuildings() {
    lyBuildings.clearLayers();
    var list = visibleBuildings();
    list.forEach(function (b) {
      var c = buildingColor(b);
      if (b.geometry) {
        L.geoJSON(b.geometry, { renderer: renderer, interactive: !drawing, style: { color: c, weight: 2, fillColor: c, fillOpacity: 0.3 } })
          .bindPopup(function () { return buildingPopup(b); }).addTo(lyBuildings);
      }
      L.circleMarker([b.lat, b.lng], { renderer: renderer, interactive: !drawing, radius: 7, color: '#fff', weight: 1.5, fillColor: c, fillOpacity: 0.95 })
        .bindTooltip(esc(b.name)).bindPopup(function () { return buildingPopup(b); }).addTo(lyBuildings);
    });
    $('countBadge').textContent = list.length.toLocaleString('tr-TR') + ' bina · ' + data.facilities.length + ' tesis · ' + data.gateways.length + ' gateway';
  }

  function facilityPopup(f) {
    var h = '<div class="fw-semibold"><i class="bi ' + (KIND_ICON[f.kind] || 'bi-geo') + ' me-1"></i>' + esc(f.name) + '</div>'
      + '<div class="small text-body-secondary mb-2">' + esc(KIND[f.kind] || f.kind) + '</div>';
    if (!f.devices.length) h += '<div class="small text-body-secondary mb-2">Cihaz yok.</div>';
    f.devices.forEach(function (d) {
      h += '<div class="small fw-semibold mt-1"><span class="dot dot-' + d.comm + ' me-1"></span><a href="/devices/' + d.id + '">' + esc(d.name || ('#' + d.id)) + '</a></div>';
      if (d.values.length) {
        h += '<table class="table table-sm small">';
        d.values.forEach(function (v) {
          var val = v.kind === 'state' ? (v.value ? 'Evet' : 'Hayır') : fmt(v.value, v.decimals) + (v.unit ? ' ' + esc(v.unit) : '');
          h += '<tr><td class="text-body-secondary">' + esc(v.name) + '</td><td class="text-end fw-semibold">' + val + '</td></tr>';
        });
        h += '</table>';
      }
    });
    h += '<a class="btn btn-primary btn-sm w-100 text-white" href="/locations/' + f.id + '">Konumu aç</a>';
    return h;
  }

  function renderFacilities() {
    lyFacilities.clearLayers();
    data.facilities.forEach(function (f) {
      if (f.lat === null || f.lng === null) return;
      var bad = f.devices.some(function (d) { return d.comm !== 'ok'; });
      var icon = L.divIcon({ className: '', html: '<div class="fac-icon" style="' + (bad ? 'background:#dc3545' : '') + '"><i class="bi ' + (KIND_ICON[f.kind] || 'bi-geo') + '"></i></div>', iconSize: [26, 26], iconAnchor: [13, 13], popupAnchor: [0, -14] });
      L.marker([f.lat, f.lng], { icon: icon, interactive: !drawing, zIndexOffset: 800 }).bindTooltip(esc(f.name)).bindPopup(function () { return facilityPopup(f); }).addTo(lyFacilities);
    });
  }

  function gatewayPopup(g) {
    return '<div class="fw-semibold" style="color:var(--sdrs-gateway)"><i class="bi bi-router me-1"></i>' + esc(g.name || 'Gateway') + '</div>'
      + '<table class="table table-sm small"><tr><td class="text-body-secondary">Kimlik</td><td><code>' + esc((g.identifier || '').toUpperCase()) + '</code></td></tr>'
      + '<tr><td class="text-body-secondary">Duyduğu cihaz</td><td>' + g.devices + '</td></tr>'
      + '<tr><td class="text-body-secondary">Konum</td><td>' + (g.location_source === 'estimated' ? '<span class="badge text-bg-warning">tahmini</span>' : 'girilmiş') + '</td></tr>'
      + (g.notes ? '<tr><td class="text-body-secondary">Not</td><td>' + esc(g.notes) + '</td></tr>' : '')
      + '</table><a class="btn btn-sm btn-outline-primary w-100" href="/gateways">Gateway\'ler</a>';
  }

  function renderGateways() {
    lyGateways.clearLayers();
    data.gateways.forEach(function (g) {
      var icon = L.divIcon({ className: '', html: '<div class="gw-icon' + (g.location_source === 'estimated' ? ' estimated' : '') + '"><i class="bi bi-router"></i></div>', iconSize: [26, 26], iconAnchor: [13, 13], popupAnchor: [0, -14] });
      L.marker([g.lat, g.lng], { icon: icon, interactive: !drawing, zIndexOffset: 1000 }).bindTooltip(esc(g.name || g.identifier)).bindPopup(gatewayPopup(g)).addTo(lyGateways);
    });
  }

  function toggleLayers() {
    var show = function (layer, on) { if (on && !map.hasLayer(layer)) layer.addTo(map); if (!on && map.hasLayer(layer)) map.removeLayer(layer); };
    show(lyBuildings, $('lyBuildings').checked && !heatOn);
    show(lyFacilities, $('lyFacilities').checked && !drawing);
    show(lyGateways, $('lyGateways').checked && !drawing);
    show(lyHeat, heatOn);
  }

  function renderAll() {
    renderBuildings(); renderFacilities(); renderGateways(); toggleLayers(); updateSelection();
    if (heatOn) renderHeat();
  }

  // ── Veri ─────────────────────────────────────────────────
  function load(fit) {
    var r = $('regionSel').value;
    return fetch('/map/data.json' + (r ? '?region=' + r : ''), { headers: { Accept: 'application/json' } })
      .then(function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
      .then(function (d) {
        data = d;
        renderAll();
        if (fit) {
          var b = L.featureGroup([lyBuildings, lyFacilities, lyGateways].filter(function (l) { return l.getLayers().length; })).getBounds();
          if (b.isValid()) map.fitBounds(b, { padding: [20, 20], maxZoom: 17 });
        }
      })
      .catch(function () { $('countBadge').textContent = 'Yüklenemedi'; });
  }

  // ── Alan seçimi ──────────────────────────────────────────
  function pointInPoly(lat, lng, poly) {
    var inside = false;
    for (var i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      var yi = poly[i].lat, xi = poly[i].lng, yj = poly[j].lat, xj = poly[j].lng;
      if (((yi > lat) !== (yj > lat)) && (lng < (xj - xi) * (lat - yi) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
  }

  function updateSelection() {
    var regionSel = $('regionSel');
    var hasSel = !!areaPts || !!regionSel.value;
    $('btnClearSel').classList.toggle('d-none', !hasSel);
    var panel = $('selPanel');
    if (!hasSel) { panel.classList.add('d-none'); return; }
    var list = visibleBuildings();
    if (areaPts) list = list.filter(function (b) { return pointInPoly(b.lat, b.lng, areaPts); });
    var s = { b: list.length, total: 0, ok: 0, stale: 0, never: 0 };
    list.forEach(function (b) { s.total += b.total; s.ok += b.ok; s.stale += b.stale; s.never += b.never + b.error; });
    var pct = s.total ? Math.round(s.ok / s.total * 100) : 0;
    var title = [];
    if (regionSel.value) title.push(regionSel.options[regionSel.selectedIndex].text);
    if (areaPts) title.push('Çizilen alan');
    $('selTitle').textContent = title.join(' · ');
    var box = function (v, l, cls) { return '<div class="stat"><div class="v ' + (cls || '') + '">' + v.toLocaleString('tr-TR') + '</div><div class="l">' + l + '</div></div>'; };
    $('selNumbers').innerHTML = box(s.b, 'Bina') + box(s.total, 'Cihaz', 'text-primary') + box(s.ok, 'Veri gelen', 'text-success')
      + box(s.stale, 'Gecikmiş', 'text-warning') + box(s.never, 'Veri yok', 'text-danger') + box(pct, 'Veri gelen %', 'text-success');
    $('selProgress').style.width = pct + '%';
    var rows = list.filter(function (b) { return b.total; }).sort(function (a, b) {
      return (b.total - b.ok) - (a.total - a.ok) || a.name.localeCompare(b.name, 'tr');
    });
    $('selList').innerHTML = rows.slice(0, 500).map(function (b) {
      var u = b.total - b.ok;
      return '<tr><td>' + esc(b.name) + '</td><td class="text-end">' + b.total + '</td><td class="text-end text-success">' + b.ok + '</td>'
        + '<td class="text-end text-danger">' + u + '</td><td class="text-end">' + (b.total ? Math.round(u / b.total * 100) : 0) + '</td>'
        + '<td><a href="/locations/' + b.id + '" target="_blank"><i class="bi bi-box-arrow-up-right"></i></a></td></tr>';
    }).join('') || '<tr><td colspan="6" class="text-center text-body-secondary">Bu seçimde cihazlı bina yok.</td></tr>';
    panel.classList.remove('d-none');
  }

  function setDrawUi(on) {
    $('btnDraw').classList.toggle('d-none', on);
    $('btnDrawFinish').classList.toggle('d-none', !on);
    $('btnDrawUndo').classList.toggle('d-none', !on);
    $('drawHint').classList.toggle('d-none', !on);
    $('mapBox').classList.toggle('drawing', on);
  }
  function redrawTemp() {
    if (drawTemp) map.removeLayer(drawTemp);
    drawTemp = L.layerGroup();
    if (drawPts.length > 1) L.polyline(drawPts, { color: '#2563eb', weight: 2, dashArray: '6 4', interactive: false }).addTo(drawTemp);
    drawPts.forEach(function (p) { L.circleMarker(p, { radius: 5, color: '#2563eb', fillColor: '#fff', fillOpacity: 1, weight: 2, interactive: false }).addTo(drawTemp); });
    drawTemp.addTo(map);
  }
  function clearArea() { if (areaLayer) { map.removeLayer(areaLayer); areaLayer = null; } areaPts = null; }
  function startDraw() {
    clearArea(); map.closePopup(); drawing = true; drawPts = [];
    map.doubleClickZoom.disable(); setDrawUi(true); renderAll();
  }
  function stopDraw() {
    drawing = false; if (drawTemp) { map.removeLayer(drawTemp); drawTemp = null; }
    map.doubleClickZoom.enable(); setDrawUi(false);
  }
  function finishDraw() {
    var pts = drawPts.filter(function (p, i) { return i === 0 || map.latLngToContainerPoint(p).distanceTo(map.latLngToContainerPoint(drawPts[i - 1])) > 3; });
    if (pts.length < 3) { alert('Alan için en az 3 köşe gerekli.'); return; }
    stopDraw();
    areaPts = pts;
    areaLayer = L.polygon(pts, { color: '#2563eb', weight: 2, dashArray: '6 4', fillOpacity: 0.06, interactive: false }).addTo(map);
    renderAll();
  }
  map.on('click', function (e) { if (drawing) { drawPts.push(e.latlng); redrawTemp(); } });
  map.on('dblclick', function () { if (drawing) finishDraw(); });
  $('btnDraw').addEventListener('click', startDraw);
  $('btnDrawFinish').addEventListener('click', finishDraw);
  $('btnDrawUndo').addEventListener('click', function () { drawPts.pop(); redrawTemp(); });
  $('btnClearSel').addEventListener('click', function () {
    if (drawing) stopDraw();
    clearArea();
    if ($('regionSel').value) { $('regionSel').value = ''; load(true); } else renderAll();
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && drawing) { stopDraw(); renderAll(); } });
  $('btnToggleList').addEventListener('click', function () {
    var w = $('selListWrap'); w.classList.toggle('d-none');
    this.textContent = w.classList.contains('d-none') ? 'Binaları göster' : 'Binaları gizle';
  });

  // ── Filtre olayları ──────────────────────────────────────
  var t = null;
  $('searchBox').addEventListener('input', function () { clearTimeout(t); t = setTimeout(renderAll, 200); });
  $('regionSel').addEventListener('change', function () { load(true); });
  ['lyBuildings', 'lyFacilities', 'lyGateways'].forEach(function (id) { $(id).addEventListener('change', toggleLayers); });
  $('lyNotDone').addEventListener('change', renderAll);

  // ── RSSI ısı haritası ────────────────────────────────────
  var heat = null, heatGw = '';
  function rssiColor(r) {
    var x = Math.max(0, Math.min(1, (r + 125) / 35));
    return 'hsl(' + Math.round(x * 120) + ', 85%, 42%)';
  }
  function rssiLabel(r) { return r >= -100 ? 'İyi' : r >= -112 ? 'Orta' : r >= -120 ? 'Zayıf' : 'Çok zayıf'; }

  function heatPopup(b, s) {
    return '<div class="fw-semibold mb-1">' + esc(b.name) + '</div>'
      + '<div class="mb-2"><span class="badge" style="background:' + rssiColor(s.avg_rssi) + '">' + rssiLabel(s.avg_rssi) + '</span> ortalama <strong>' + s.avg_rssi + ' dBm</strong></div>'
      + '<table class="table table-sm small"><tr><td class="text-body-secondary">Sinyali olan cihaz</td><td>' + s.meters + '</td></tr>'
      + '<tr><td class="text-body-secondary">En iyi / en kötü</td><td>' + s.max_rssi + ' / ' + s.min_rssi + ' dBm</td></tr>'
      + '<tr><td class="text-body-secondary">Ortalama SNR</td><td>' + (s.avg_snr === null ? '—' : s.avg_snr + ' dB') + '</td></tr></table>'
      + '<div class="small fw-semibold mb-1">Bu binayı duyan gateway\'ler</div><div class="small text-body-secondary" id="heatBlock">Yükleniyor…</div>'
      + '<a class="btn btn-primary btn-sm w-100 text-white mt-2" href="/locations/' + b.id + '">Konumu aç</a>';
  }

  function loadHeatBlock(id) {
    fetch('/map/signal-block.json?location_id=' + id).then(function (r) { return r.json(); }).then(function (d) {
      var el = $('heatBlock'); if (!el) return;
      var items = d.items || [];
      if (!items.length) { el.textContent = 'Veri yok.'; return; }
      el.innerHTML = '<table class="table table-sm mb-0">' + items.map(function (g) {
        return '<tr><td>' + (g.name ? '<span class="fw-semibold" style="color:var(--sdrs-gateway)">' + esc(g.name) + '</span><br>' : '')
          + '<code style="font-size:.7rem">' + esc(g.gateway_ref.toUpperCase()) + '</code></td><td class="text-end text-nowrap">' + g.devices + ' cihaz<br>'
          + '<span class="fw-semibold" style="color:' + rssiColor(g.avg_rssi) + '">' + g.avg_rssi + ' dBm</span></td></tr>';
      }).join('') + '</table>';
    }).catch(function () {});
  }

  function renderHeat() {
    lyHeat.clearLayers();
    if (!heat) return;
    var byId = {};
    visibleBuildings().forEach(function (b) { byId[b.id] = b; });
    var shown = 0;
    heat.buildings.forEach(function (s) {
      var b = byId[s.building_id];
      if (!b) return;
      var c = rssiColor(s.avg_rssi);
      L.circle([b.lat, b.lng], { renderer: renderer, radius: 70, stroke: false, fillColor: c, fillOpacity: 0.32, interactive: false }).addTo(lyHeat);
      L.circleMarker([b.lat, b.lng], { renderer: renderer, radius: 7, color: '#fff', weight: 2, fillColor: c, fillOpacity: 0.95 })
        .bindTooltip(esc(b.name) + ': ' + s.avg_rssi + ' dBm')
        .bindPopup(function () { return heatPopup(b, s); }, { maxWidth: 300 })
        .on('popupopen', function () { loadHeatBlock(b.id); })
        .addTo(lyHeat);
      shown++;
    });
    var c = heat.coverage || {};
    $('heatInfo').innerHTML = 'Sinyal verisi olan cihaz: <strong>' + fmt(c.with_signal) + '</strong> / ' + fmt(c.reporting) + ' (veri gönderen)'
      + ' · Haritadaki bina: <strong>' + shown + '</strong>'
      + (c.last_ts ? ' · Son sinyal: ' + new Date(c.last_ts).toLocaleString('tr-TR') : '')
      + (!c.with_signal ? '<br><span class="text-primary">Henüz sinyal verisi yok. Sinyal; BVT bağlayıcısının sinyal turu, ChirpStack ve RSSI içeren veri kaynaklarından gelir.</span>' : '');
  }

  function fillHeatSelect() {
    var sel = $('heatGw');
    sel.innerHTML = '<option value="">Tüm gateway\'ler (cihaz başına en iyi sinyal)</option>' + heat.gateways.map(function (g) {
      return '<option value="' + esc(g.gateway_ref) + '">' + esc(g.name ? g.name + ' — ' : '') + esc(g.gateway_ref.toUpperCase())
        + ' (' + g.devices + ' cihaz, ort. ' + g.avg_rssi + ' dBm)' + (g.gateway_id ? '' : ' · kayıtlı değil') + '</option>';
    }).join('');
    sel.value = heatGw;
  }

  function loadHeat(fit) {
    $('heatInfo').textContent = 'Yükleniyor…';
    fetch('/map/signal.json' + (heatGw ? '?gateway=' + encodeURIComponent(heatGw) : ''))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d.error) { $('heatInfo').textContent = d.error; return; }
        heat = d; fillHeatSelect(); renderHeat();
        if (fit && lyHeat.getLayers().length) { var b = lyHeat.getBounds(); if (b.isValid()) map.fitBounds(b, { padding: [20, 20] }); }
      })
      .catch(function () { $('heatInfo').textContent = 'Yüklenemedi.'; });
  }

  function setHeat(on) {
    heatOn = on;
    $('heatPanel').classList.toggle('d-none', !on);
    $('legendNormal').classList.toggle('opacity-50', on);
    $('btnHeat').classList.toggle('btn-danger', on);
    $('btnHeat').classList.toggle('btn-outline-danger', !on);
    map.closePopup();
    toggleLayers();
    if (on) loadHeat(true);
  }

  if ($('btnHeat')) {
    $('btnHeat').addEventListener('click', function () { setHeat(!heatOn); });
    $('btnHeatClose').addEventListener('click', function () { setHeat(false); });
    $('heatGw').addEventListener('change', function () { heatGw = this.value; loadHeat(true); });
  }

  load(true);
  // Durum renklerini her 2 dakikada tazele (açık popup varken dokunma)
  setInterval(function () { if (!drawing && !(map._popup && map.hasLayer(map._popup))) load(false); }, 120000);
})();
