// Gateway sayfası haritası
(function () {
  var el = document.getElementById('gwMap');
  if (!el || !window.L) return;
  var gws = JSON.parse(el.dataset.gateways || '[]');
  var editable = el.dataset.editable === '1';
  var map = L.map(el).setView([38.355, 38.31], 12);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 20, attribution: '&copy; OpenStreetMap' }).addTo(map);
  setTimeout(function () { map.invalidateSize(); }, 250);

  var icon = function (est, color) {
    return L.divIcon({ className: '', iconSize: [26, 26], iconAnchor: [13, 13], popupAnchor: [0, -14],
      html: '<div class="gw-icon' + (est ? ' est' : '') + '"' + (color ? ' style="background:' + color + ';box-shadow:0 0 0 2px ' + color + '"' : '') + '><i class="bi bi-router"></i></div>' });
  };
  var group = L.featureGroup().addTo(map);
  gws.forEach(function (g) {
    L.marker([g.lat, g.lng], { icon: icon(g.est) })
      .bindPopup('<div class="fw-semibold">' + escHtml(g.name || 'Gateway') + (g.est ? ' <span class="badge text-bg-warning">tahmini</span>' : '') + '</div>'
        + '<code>' + escHtml(g.identifier.toUpperCase()) + '</code><div class="small mt-1">' + g.devices + ' cihaz'
        + (g.rssi !== null && g.rssi !== undefined ? ' · ort. ' + g.rssi + ' dBm' : '') + '</div>')
      .addTo(group);
  });
  if (group.getLayers().length) {
    var b = group.getBounds();
    if (b.isValid()) map.fitBounds(b, { padding: [30, 30], maxZoom: 15 });
  }

  document.querySelectorAll('[data-focus]').forEach(function (a) {
    a.addEventListener('click', function (e) {
      e.preventDefault();
      var p = a.dataset.focus.split(',');
      map.setView([+p[0], +p[1]], 17);
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  });

  if (!editable) return;
  var lat = document.getElementById('gwLat'), lng = document.getElementById('gwLng');
  var pick = null;
  function updatePick(pan) {
    var la = parseFloat(String(lat.value).replace(',', '.')), lo = parseFloat(String(lng.value).replace(',', '.'));
    if (!isFinite(la) || !isFinite(lo)) { if (pick) { map.removeLayer(pick); pick = null; } return; }
    if (!pick) pick = L.marker([la, lo], { icon: icon(false, '#2563eb'), zIndexOffset: 1000 }).addTo(map);
    else pick.setLatLng([la, lo]);
    if (pan) map.setView([la, lo], Math.max(map.getZoom(), 16));
  }
  map.on('click', function (e) {
    lat.value = e.latlng.lat.toFixed(7);
    lng.value = e.latlng.lng.toFixed(7);
    updatePick(false);
  });
  [lat, lng].forEach(function (i) { i.addEventListener('change', function () { updatePick(true); }); });
  updatePick(true);
  var btn = document.getElementById('btnMyLoc');
  if (btn) btn.addEventListener('click', function () {
    if (!navigator.geolocation) return alert('Tarayıcınız konum desteklemiyor.');
    navigator.geolocation.getCurrentPosition(function (p) {
      lat.value = p.coords.latitude.toFixed(7); lng.value = p.coords.longitude.toFixed(7); updatePick(true);
    }, function (err) { alert('Konum alınamadı: ' + err.message); }, { enableHighAccuracy: true, timeout: 15000 });
  });
})();
