// Konum sayfaları: daire kartı modalı (cihaz tak / sök / değiştir / su almış / not),
// daire süzme, toplu daire deseni, "konumumu kullan".
(function () {
  var LOC = window.LOC || {};
  var esc = window.escHtml;

  // ── "Konumumu kullan" (formdaki enlem/boylam alanlarını doldurur) ──
  document.querySelectorAll('[data-geo-fill]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var form = btn.closest('form');
      if (!navigator.geolocation) { alert('Tarayıcınız konum desteklemiyor.'); return; }
      btn.disabled = true;
      navigator.geolocation.getCurrentPosition(function (p) {
        form.querySelector('[name=latitude]').value = p.coords.latitude.toFixed(7);
        form.querySelector('[name=longitude]').value = p.coords.longitude.toFixed(7);
        btn.disabled = false;
      }, function (e) { alert('Konum alınamadı: ' + e.message); btn.disabled = false; }, { enableHighAccuracy: true, timeout: 15000 });
    });
  });

  // ── Toplu daire: özel desen alanı ──
  var pat = document.getElementById('bulkPattern');
  if (pat) pat.addEventListener('change', function () {
    document.getElementById('bulkCustomWrap').classList.toggle('d-none', pat.value !== 'custom');
  });

  // ── Daire süzme ──
  var filter = document.getElementById('unitFilter');
  if (filter) filter.addEventListener('input', function () {
    var q = filter.value.trim().toLowerCase();
    document.querySelectorAll('#unitGrid .unit-card').forEach(function (c) {
      c.style.display = !q || c.dataset.search.indexOf(q) >= 0 ? '' : 'none';
    });
  });

  // ── Daire modalı ──
  var grid = document.getElementById('unitGrid');
  if (!grid) return;
  var modalEl = document.getElementById('unitModal');
  var modal = null;
  var COMM = {
    ok: ['success', 'Veri geliyor'], stale: ['warning', 'Veri gecikmiş'],
    never: ['danger', 'Hiç veri yok'], error: ['danger', 'Hata']
  };

  function fmtDate(s) {
    if (!s) return '—';
    var d = new Date(s);
    return isNaN(d) ? '—' : d.toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  function typeById(id) { return (LOC.types || []).find(function (t) { return t.id === Number(id); }); }
  function isPoly(typeId) { var t = typeById(typeId); return t && t.decoder === 'polymeter-bvt'; }

  function typeOptions(selected) {
    var html = '', last = null;
    (LOC.types || []).forEach(function (t) {
      if (t.category !== last) {
        if (last !== null) html += '</optgroup>';
        last = t.category;
        html += '<optgroup label="' + esc(LOC.categoryLabels[t.category] || t.category) + '">';
      }
      html += '<option value="' + t.id + '"' + (t.id === Number(selected) ? ' selected' : '') + '>' + esc(t.name) + '</option>';
    });
    return html + (last !== null ? '</optgroup>' : '');
  }

  function idFields(prefix, typeId) {
    // Polymeter: 8 haneli sayaç no (DevEUI otomatik). Diğerleri: sayaç no + kimlik türü/değeri.
    var poly = isPoly(typeId);
    var h = '<div class="mb-2"><label class="form-label fw-semibold">Sayaç no' + (poly ? ' <span class="text-body-secondary fw-normal small">(8 hane)</span>' : '') + '</label>'
      + '<input id="' + prefix + 'Meter" class="form-control form-control-lg mono text-uppercase text-center" maxlength="' + (poly ? 8 : 40) + '"'
      + ' placeholder="' + (poly ? '40011010' : 'sayaç / seri no') + '" autocomplete="off" spellcheck="false" inputmode="' + (poly ? 'text' : 'text') + '"></div>';
    if (poly) {
      h += '<div class="small text-body-secondary mb-2 d-none" id="' + prefix + 'Preview">DevEUI: <code></code></div>';
    } else {
      h += '<div class="row g-2 mb-2"><div class="col-5"><label class="form-label small">Kimlik türü</label>'
        + '<select id="' + prefix + 'Kind" class="form-select form-select-sm"><option value="">—</option>'
        + '<option value="dev_eui">LoRaWAN DevEUI</option><option value="imei">IMEI (NB-IoT)</option>'
        + '<option value="mbus_secondary">M-Bus ikincil adres</option><option value="mbus_primary">M-Bus birincil adres</option>'
        + '<option value="external">Dış sistem kimliği</option></select></div>'
        + '<div class="col-7"><label class="form-label small">Kimlik değeri</label><input id="' + prefix + 'Value" class="form-control form-control-sm mono"></div></div>';
    }
    return h;
  }

  function bindIdFields(prefix) {
    var m = document.getElementById(prefix + 'Meter');
    var prev = document.getElementById(prefix + 'Preview');
    if (!m) return;
    m.addEventListener('input', function () {
      m.value = m.value.toUpperCase();
      if (prev) {
        var ok = /^[0-9A-F]{8}$/.test(m.value);
        prev.classList.toggle('d-none', !ok);
        if (ok) prev.querySelector('code').textContent = '000019C6' + m.value;
      }
    });
  }

  function readIdFields(prefix) {
    var data = { meter_number: (document.getElementById(prefix + 'Meter') || {}).value || '' };
    var k = document.getElementById(prefix + 'Kind'), v = document.getElementById(prefix + 'Value');
    if (k && v && k.value && v.value.trim()) { data.id_kind = k.value; data.id_value = v.value.trim(); }
    return data;
  }

  function showError(el, msg) {
    el.innerHTML = '<div class="alert alert-danger py-2 small mb-2"><i class="bi bi-x-circle me-1"></i>' + esc(msg) + '</div>';
  }

  function busy(btn, on, text) {
    btn.disabled = on;
    if (on) { btn.dataset.text = btn.innerHTML; btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>' + (text || 'Kaydediliyor'); }
    else if (btn.dataset.text) btn.innerHTML = btn.dataset.text;
  }

  function afterSave() { location.reload(); }

  function renderInstall(unit) {
    var body = '';
    if (!LOC.canTech) return '<div class="text-body-secondary">Bu dairede sayaç yok. Sayaç takmak için teknisyen yetkisi gerekir.</div>';
    body += '<div class="mb-2"><label class="form-label">Cihaz tipi</label><select id="instType" class="form-select">' + typeOptions(LOC.defType) + '</select></div>';
    body += '<div id="instIds">' + idFields('inst', LOC.defType) + '</div>';
    body += '<div class="mb-2"><label class="form-label small">Not <span class="text-body-secondary">(isteğe bağlı)</span></label><input id="instNotes" class="form-control" maxlength="500"></div>';
    body += '<div class="form-check form-switch mb-3 p-2 ps-5 border rounded border-primary-subtle bg-primary-subtle">'
      + '<input class="form-check-input" type="checkbox" role="switch" id="instWater"><label class="form-check-label fw-semibold text-primary" for="instWater">'
      + '<i class="bi bi-droplet-fill me-1"></i>Su almış</label></div>';
    body += '<div id="instResult"></div>';
    body += '<button class="btn btn-primary w-100 py-2" id="instBtn"><i class="bi bi-check2-circle me-1"></i>Sayacı tak</button>';
    return body;
  }

  function bindInstall(unit) {
    var typeSel = document.getElementById('instType');
    if (!typeSel) return;
    bindIdFields('inst');
    typeSel.addEventListener('change', function () {
      document.getElementById('instIds').innerHTML = idFields('inst', typeSel.value);
      bindIdFields('inst');
    });
    setTimeout(function () { var m = document.getElementById('instMeter'); if (m) m.focus(); }, 300);
    var btn = document.getElementById('instBtn');
    var res = document.getElementById('instResult');
    function submit() {
      var data = readIdFields('inst');
      data.type_id = Number(typeSel.value);
      data.notes = document.getElementById('instNotes').value;
      data.water_taken = document.getElementById('instWater').checked;
      if (isPoly(data.type_id) && !/^[0-9A-Fa-f]{8}$/.test(data.meter_number)) {
        showError(res, 'Sayaç no 8 haneli olmalı (örn. 40011010).'); return;
      }
      if (!data.meter_number && !data.id_value) { showError(res, 'Sayaç no ya da kimlik girin.'); return; }
      // Sık yanlış girilen aralık (fabrika / demo ID'leri) — onay iste
      var n = parseInt(data.meter_number, 10);
      if (isPoly(data.type_id) && n >= 40000000 && n <= 40005000 &&
          !confirm(data.meter_number + ' numarası şüpheli aralıkta (40000000–40005000). Sayacın üzerindeki numarayı tekrar kontrol ettiniz mi?')) return;
      busy(btn, true);
      window.postJson('/locations/' + unit.id + '/devices', data).then(afterSave).catch(function (e) { busy(btn, false); showError(res, e.message); });
    }
    btn.addEventListener('click', submit);
    var m = document.getElementById('instMeter');
    if (m) m.addEventListener('keydown', function (e) { if (e.key === 'Enter') submit(); });
  }

  function renderDevice(unit) {
    var d = unit.device, c = COMM[d.comm] || COMM.never;
    var code = (d.meter_number || d.serial || '').toUpperCase();
    var h = '';
    if (d.water) h += '<div class="alert alert-primary py-2 mb-2"><i class="bi bi-droplet-fill me-1"></i><strong>Su almış</strong> olarak işaretli</div>';
    h += '<div class="alert alert-' + c[0] + ' py-2 mb-3"><strong>' + c[1] + '</strong>' + (d.message ? ' — ' + esc(d.message) : '') + '</div>';
    h += '<table class="table table-sm mb-3">'
      + '<tr><th class="w-50 text-body-secondary fw-normal">Sayaç no</th><td><code class="fs-6">' + esc(code || '—') + '</code></td></tr>'
      + '<tr><th class="text-body-secondary fw-normal">Tip</th><td>' + esc(d.type_name || '') + '</td></tr>'
      + '<tr><th class="text-body-secondary fw-normal">Son endeks</th><td><strong>' + (d.volume !== null && d.volume !== undefined ? window.fmtNum(d.volume, 3) + ' m³' : '—') + '</strong></td></tr>'
      + '<tr><th class="text-body-secondary fw-normal">Son veri</th><td>' + fmtDate(d.last_seen) + '</td></tr>'
      + '</table>';
    if (LOC.canTech) {
      h += '<div class="form-check form-switch mb-3"><input class="form-check-input" type="checkbox" role="switch" id="devWater"' + (d.water ? ' checked' : '') + '>'
        + '<label class="form-check-label fw-semibold text-primary" for="devWater"><i class="bi bi-droplet-fill me-1"></i>Su almış</label></div>';
      h += '<label class="form-label small">Not</label><div class="input-group input-group-sm mb-3"><input id="devNotes" class="form-control" value="' + esc(d.notes || '') + '" placeholder="Not ekleyin">'
        + '<button class="btn btn-outline-secondary" id="devNotesBtn" title="Kaydet"><i class="bi bi-check-lg"></i></button></div>';
      h += '<div id="devResult"></div>';
      h += '<div class="d-flex flex-wrap gap-2 mb-2">'
        + '<button class="btn btn-sm btn-outline-warning flex-grow-1" data-panel="fix"><i class="bi bi-pencil me-1"></i>Sayaç no düzelt</button>'
        + '<button class="btn btn-sm btn-outline-primary flex-grow-1" data-panel="replace"><i class="bi bi-arrow-left-right me-1"></i>Değiştir</button>'
        + '<button class="btn btn-sm btn-outline-danger" id="devRemove"><i class="bi bi-box-arrow-up me-1"></i>Sök</button></div>';
      h += '<div class="border rounded p-2 mb-2 d-none" id="panel-fix"><div class="small text-body-secondary mb-1">Yanlış girilen numarayı düzeltin. Eski numaranın ölçümleri bu sayaca ait sayılmaz.</div>'
        + '<input id="fixMeter" class="form-control mono text-uppercase text-center mb-2" value="' + esc(code) + '" maxlength="40">'
        + '<button class="btn btn-warning btn-sm w-100" id="fixBtn">Kaydet</button></div>';
      h += '<div class="border rounded p-2 mb-2 d-none" id="panel-replace"><div class="small text-body-secondary mb-1">Eski sayaç sökülür, yenisi aynı daireye takılır.</div>'
        + '<select id="repType" class="form-select form-select-sm mb-2">' + typeOptions(d.type_id) + '</select>'
        + '<div id="repIds">' + idFields('rep', d.type_id) + '</div>'
        + '<button class="btn btn-primary btn-sm w-100" id="repBtn">Yeni sayacı tak</button></div>';
    }
    h += '<a href="/devices/' + d.id + '" class="btn btn-outline-secondary btn-sm w-100 mt-1"><i class="bi bi-box-arrow-up-right me-1"></i>Cihaz sayfası (grafik, sinyal, geçmiş)</a>';
    return h;
  }

  function bindDevice(unit) {
    var d = unit.device;
    var res = document.getElementById('devResult');
    if (!res) return;
    var water = document.getElementById('devWater');
    water.addEventListener('change', function () {
      water.disabled = true;
      window.postJson('/devices/' + d.id + '/flag', { flag: 'water_taken', value: water.checked })
        .then(afterSave).catch(function (e) { water.checked = !water.checked; water.disabled = false; showError(res, e.message); });
    });
    document.getElementById('devNotesBtn').addEventListener('click', function () {
      var b = this; busy(b, true, '');
      window.postJson('/devices/' + d.id + '/notes', { notes: document.getElementById('devNotes').value })
        .then(afterSave).catch(function (e) { busy(b, false); showError(res, e.message); });
    });
    document.querySelectorAll('[data-panel]').forEach(function (b) {
      b.addEventListener('click', function () {
        var target = document.getElementById('panel-' + b.dataset.panel);
        var show = target.classList.contains('d-none');
        ['fix', 'replace'].forEach(function (p) { document.getElementById('panel-' + p).classList.add('d-none'); });
        if (show) target.classList.remove('d-none');
      });
    });
    document.getElementById('devRemove').addEventListener('click', function () {
      if (!confirm('Sayaç sökülsün mü? (Cihaz kaydı silinmez, "söküldü" olarak saklanır.)')) return;
      var b = this; busy(b, true, '');
      window.postJson('/devices/' + d.id + '/remove', {}).then(afterSave).catch(function (e) { busy(b, false); showError(res, e.message); });
    });
    var fixM = document.getElementById('fixMeter');
    fixM.addEventListener('input', function () { fixM.value = fixM.value.toUpperCase(); });
    document.getElementById('fixBtn').addEventListener('click', function () {
      var b = this; busy(b, true);
      window.postJson('/devices/' + d.id + '/meter-number', { meter_number: fixM.value.trim() })
        .then(afterSave).catch(function (e) { busy(b, false); showError(res, e.message); });
    });
    var repType = document.getElementById('repType');
    bindIdFields('rep');
    repType.addEventListener('change', function () { document.getElementById('repIds').innerHTML = idFields('rep', repType.value); bindIdFields('rep'); });
    document.getElementById('repBtn').addEventListener('click', function () {
      var data = readIdFields('rep'); data.type_id = Number(repType.value);
      if (!data.meter_number && !data.id_value) { showError(res, 'Yeni sayacın numarasını girin.'); return; }
      var b = this; busy(b, true);
      window.postJson('/devices/' + d.id + '/replace', data).then(afterSave).catch(function (e) { busy(b, false); showError(res, e.message); });
    });
  }

  function open(card) {
    var unit = JSON.parse(card.dataset.unit);
    document.getElementById('unitModalTitle').innerHTML = '<i class="bi bi-door-closed me-2"></i>' + esc(unit.name);
    var body = document.getElementById('unitModalBody');
    body.innerHTML = unit.device ? renderDevice(unit) : renderInstall(unit);
    if (unit.device) bindDevice(unit); else bindInstall(unit);
    if (!modal) modal = new bootstrap.Modal(modalEl);
    modal.show();
  }

  grid.addEventListener('click', function (e) { var c = e.target.closest('.unit-card'); if (c) open(c); });
  grid.addEventListener('keydown', function (e) { if (e.key === 'Enter') { var c = e.target.closest('.unit-card'); if (c) open(c); } });
})();
