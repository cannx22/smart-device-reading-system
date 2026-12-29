// Canlı veri sayfası: /live/feed.json'u 2 sn'de bir yoklar, yeni paketleri listenin başına ekler.
(function () {
  var L = window.LIVE || {};
  var state = { source: L.source || 'all', connector: L.connector || '', status: '', text: '', after: 0, paused: false, ticks: 0, busy: false, gen: 0 };
  var MAX_ROWS = 500, INTERVAL = 2000;

  var body = document.getElementById('liveBody');
  var info = document.getElementById('liveInfo');
  var liveState = document.getElementById('liveState');
  var connectorSel = document.getElementById('connectorSel');
  var statusSel = document.getElementById('statusSel');
  var textFilter = document.getElementById('textFilter');
  var btnPause = document.getElementById('btnPause');
  var hint = document.getElementById('sourceHint');
  var esc = window.escHtml;

  var STATUS = {
    processed: ['success', 'İşlendi'],
    unmatched: ['warning', 'Eşleşmedi'],
    error: ['danger', 'Hata'],
    ignored: ['secondary', 'Yok sayıldı']
  };
  var SRC_COLOR = { mqtt: 'primary', udp: 'info', tcp: 'warning', http: 'success', pull: 'secondary', other: 'secondary' };

  var HINTS = {
    udp: 'UDP: cihaz <code>' + esc(L.host) + ':5683</code> (UDP) adresine yollar. Key içermeyen ya da JSON olmayan paketlerin görünmesi için UDP entegrasyonunda <b>Anahtarsız paketleri kabul et</b> açık olmalı.',
    tcp: 'TCP: cihaz <code>' + esc(L.host) + ':5050</code> (TCP) adresine bağlanıp veri basar. Formatı bilinmeyen cihazların paketlerinin görünmesi için TCP entegrasyonunda <b>Anahtarsız paketleri kabul et</b> açık olmalı.',
    mqtt: 'MQTT: cihaz <code>' + esc(L.host) + ':1883</code> broker\'ına yayınlar; paketler yalnızca bir <b>MQTT abonesi</b> entegrasyonunun konusuna (topic) uyuyorsa görünür.',
    http: 'HTTP: cihaz entegrasyon sayfasında verilen <code>/ingest/&lt;token&gt;</code> adresine POST eder.',
    pull: 'Zamanlanmış okuma: sistem kaynağa kendisi gider (BVT, Modbus, HTTP API). Her çalışmada gelen kayıtlar burada görünür.'
  };

  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function hhmmss(iso) {
    var d = new Date(iso);
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }
  function ago(iso) {
    if (!iso) return 'veri yok';
    var s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
    if (s < 60) return s + ' sn önce';
    if (s < 3600) return Math.floor(s / 60) + ' dk önce';
    return Math.floor(s / 3600) + ' sa önce';
  }

  function rowHtml(it) {
    var st = STATUS[it.status] || ['secondary', it.status];
    var src = (L.sources && L.sources[it.source]) || it.source;
    var dev = it.device
      ? '<a href="/devices/' + it.device.id + '" onclick="event.stopPropagation()">' + esc(it.device.label) + '</a>'
      : (it.ref ? '<span class="text-body-secondary font-monospace">' + esc(it.ref) + '</span>' : '<span class="text-body-secondary">—</span>');
    var conn = it.connector
      ? '<a href="/integrations/' + it.connector.id + '" onclick="event.stopPropagation()">' + esc(it.connector.name) + '</a>'
      : '<span class="text-body-secondary">—</span>';
    var content = it.status === 'error' && it.error
      ? '<span class="text-danger">' + esc(it.error) + '</span><br><span class="font-monospace small text-body-secondary">' + esc(it.summary) + '</span>'
      : '<span class="font-monospace small">' + esc(it.summary) + '</span>';
    var from = it.from ? '<span class="font-monospace small">' + esc(it.from) + '</span>' : '<span class="text-body-secondary">—</span>';
    if (it.bytes) from += '<span class="text-body-secondary small"> · ' + it.bytes + ' B</span>';
    return '<td class="font-monospace small" title="' + esc(new Date(it.at).toLocaleString('tr-TR')) + '">' + hhmmss(it.at) + '</td>'
      + '<td><span class="badge text-bg-' + (SRC_COLOR[it.source] || 'secondary') + '">' + esc(src) + '</span></td>'
      + '<td class="small">' + conn + '</td>'
      + '<td class="td-wrap" style="max-width: 220px">' + from + '</td>'
      + '<td class="small">' + dev + '</td>'
      + '<td><span class="badge text-bg-' + st[0] + '">' + esc(st[1]) + '</span></td>'
      + '<td class="td-wrap live-content">' + content + '</td>';
  }

  function detailHtml(it) {
    return '<td colspan="7" class="live-detail-cell"><div class="row g-2">'
      + '<div class="col-lg-8"><div class="small fw-semibold mb-1">Ham içerik</div><pre class="code live-pre">' + esc(it.payload) + '</pre></div>'
      + '<div class="col-lg-4"><div class="small fw-semibold mb-1">Geliş bilgisi</div><pre class="code live-pre">'
      + esc(JSON.stringify(Object.assign({ id: it.id, zaman: new Date(it.at).toLocaleString('tr-TR'), entegrasyon_tipi: it.connector && it.connector.type }, it.meta || {}), null, 2))
      + '</pre>'
      + (it.status === 'error' || it.status === 'unmatched'
        ? '<button type="button" class="btn btn-sm btn-outline-primary mt-1 live-reprocess" data-id="' + it.id + '"><i class="bi bi-arrow-clockwise me-1"></i>Yeniden işle</button>'
          + '<div class="small text-body-secondary mt-1 live-reprocess-msg">Cihaz sonradan kaydedildiyse paket, geldiği zamanla cihaza yazılır.</div>'
        : '')
      + '</div></div></td>';
  }

  // Detaydaki "Yeniden işle" düğmesi
  body.addEventListener('click', function (e) {
    var btn = e.target.closest && e.target.closest('.live-reprocess');
    if (!btn) return;
    e.stopPropagation();
    btn.disabled = true;
    var msg = btn.parentNode.querySelector('.live-reprocess-msg');
    fetch('/live/reprocess', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': (window.SDRS && window.SDRS.csrf) || '' },
      body: JSON.stringify({ id: Number(btn.dataset.id) })
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (j.error) { msg.textContent = j.error; btn.disabled = false; return; }
      var it = j.item;
      if (j.ok && it) {
        msg.innerHTML = '<span class="text-success fw-semibold">İşlendi</span> → ' + esc(it.device ? it.device.label : '') + ' · ' + esc(it.summary);
        btn.remove();
      } else {
        msg.innerHTML = '<span class="text-danger">Hâlâ işlenemiyor:</span> ' + esc((it && it.error) || (j.result.errors || [])[0] || 'bilinmeyen neden');
        btn.disabled = false;
      }
    }).catch(function () { msg.textContent = 'İstek başarısız'; btn.disabled = false; });
  });

  function matchesText(tr) {
    if (!state.text) return true;
    return tr.dataset.search.indexOf(state.text) >= 0;
  }

  function addItems(items) {
    if (!items.length) return;
    var empty = body.querySelector('.live-empty');
    if (empty) empty.remove();
    var frag = document.createDocumentFragment();
    // items: yeniden eskiye
    items.forEach(function (it) {
      var tr = document.createElement('tr');
      tr.className = 'live-row live-new';
      tr.innerHTML = rowHtml(it);
      tr.dataset.search = (it.summary + ' ' + (it.ref || '') + ' ' + (it.from || '') + ' ' + (it.error || '') + ' ' + it.payload).toLocaleLowerCase('tr-TR');
      tr.style.display = matchesText(tr) ? '' : 'none';
      tr.addEventListener('click', function () {
        var next = tr.nextElementSibling;
        if (next && next.classList.contains('live-detail')) { next.remove(); return; }
        var d = document.createElement('tr');
        d.className = 'live-detail';
        d.innerHTML = detailHtml(it);
        tr.after(d);
      });
      frag.appendChild(tr);
      setTimeout(function () { tr.classList.remove('live-new'); }, 1500);
    });
    body.insertBefore(frag, body.firstChild);
    var rows = body.querySelectorAll('tr.live-row');
    for (var i = MAX_ROWS; i < rows.length; i++) {
      var n = rows[i].nextElementSibling;
      if (n && n.classList.contains('live-detail')) n.remove();
      rows[i].remove();
    }
  }

  function reset() {
    state.after = 0;
    state.gen++;
    body.innerHTML = '<tr class="live-empty"><td colspan="7"><div class="empty-state"><i class="bi bi-hourglass-split"></i>Veri bekleniyor…</div></td></tr>';
    if (HINTS[state.source]) { hint.innerHTML = HINTS[state.source]; hint.classList.remove('d-none'); }
    else hint.classList.add('d-none');
    filterConnectorOptions();
    syncUrl();
    poll(true);
  }

  function filterConnectorOptions() {
    Array.prototype.forEach.call(connectorSel.options, function (o) {
      if (!o.value) return;
      o.hidden = state.source !== 'all' && o.dataset.source !== state.source;
    });
    var sel = connectorSel.selectedOptions[0];
    if (sel && sel.hidden) { connectorSel.value = ''; state.connector = ''; }
  }

  function syncUrl() {
    var p = new URLSearchParams();
    if (state.source !== 'all') p.set('source', state.source);
    if (state.connector) p.set('connector', state.connector);
    history.replaceState(null, '', '/live' + (p.toString() ? '?' + p : ''));
  }

  function setLive(ok, text) {
    liveState.classList.toggle('is-paused', state.paused);
    liveState.classList.toggle('is-error', !ok);
    liveState.querySelector('.live-text').textContent = text;
  }

  function updateCounts(counts) {
    document.querySelectorAll('[data-count]').forEach(function (el) {
      var c = counts[el.dataset.count];
      el.textContent = c ? c.n : 0;
      el.title = 'Son 1 saatte ' + (c ? c.n : 0) + ' paket · son: ' + ago(c && c.last_at);
      el.className = 'badge rounded-pill ms-1 ' + (c && c.n ? 'text-bg-primary' : 'text-bg-secondary');
    });
  }

  function poll(force) {
    if (state.busy || (state.paused && !force)) return;
    state.busy = true;
    var wantCounts = force || state.ticks % 5 === 0;
    state.ticks++;
    var p = new URLSearchParams({ source: state.source, after: state.after });
    if (state.connector) p.set('connector', state.connector);
    if (state.status) p.set('status', state.status);
    if (wantCounts) p.set('counts', '1');
    var gen = state.gen;
    fetch('/live/feed.json?' + p, { headers: { Accept: 'application/json' } })
      .then(function (r) {
        if (r.status === 401 || r.redirected) { location.reload(); throw new Error('oturum'); }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (j) {
        if (gen !== state.gen) return;   // bu arada filtre değişti: eski sonucu atla
        if (j.items.length) {
          state.after = Math.max(state.after, j.items[0].id);
          addItems(j.items);
        } else {
          var es = body.querySelector('.live-empty .empty-state');
          if (es && !state.after) es.innerHTML = '<i class="bi bi-inbox"></i>Bu seçimde henüz paket yok. Yeni paket gelince burada belirecek.';
        }
        if (j.counts) updateCounts(j.counts);
        if (j.truncated) info.textContent = 'Çok hızlı veri: bazı paketler atlandı';
        else info.textContent = 'Son kontrol ' + new Date().toLocaleTimeString('tr-TR');
        setLive(true, state.paused ? 'Duraklatıldı' : 'Canlı');
      })
      .catch(function (e) {
        if (e.message !== 'oturum') { setLive(false, 'Bağlantı yok'); info.textContent = 'Hata: ' + e.message; }
      })
      .then(function () {
        state.busy = false;
        if (gen !== state.gen) poll(true);   // filtre değiştiyse yeni seçimi hemen yükle
      });
  }

  document.querySelectorAll('#sourceTabs [data-source]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      document.querySelectorAll('#sourceTabs .nav-link').forEach(function (b) { b.classList.remove('active'); });
      btn.classList.add('active');
      state.source = btn.dataset.source;
      reset();
    });
  });
  connectorSel.addEventListener('change', function () {
    state.connector = connectorSel.value;
    if (state.connector) {
      var src = connectorSel.selectedOptions[0].dataset.source;
      if (state.source !== 'all' && state.source !== src) {
        state.source = src;
        document.querySelectorAll('#sourceTabs .nav-link').forEach(function (b) { b.classList.toggle('active', b.dataset.source === src); });
      }
    }
    reset();
  });
  statusSel.addEventListener('change', function () { state.status = statusSel.value; reset(); });
  textFilter.addEventListener('input', function () {
    state.text = textFilter.value.trim().toLocaleLowerCase('tr-TR');
    body.querySelectorAll('tr.live-row').forEach(function (tr) {
      var show = matchesText(tr);
      tr.style.display = show ? '' : 'none';
      var n = tr.nextElementSibling;
      if (n && n.classList.contains('live-detail')) n.style.display = show ? '' : 'none';
    });
  });
  btnPause.addEventListener('click', function () {
    state.paused = !state.paused;
    btnPause.innerHTML = state.paused ? '<i class="bi bi-play-fill me-1"></i>Devam' : '<i class="bi bi-pause-fill me-1"></i>Duraklat';
    setLive(true, state.paused ? 'Duraklatıldı' : 'Canlı');
    if (!state.paused) poll(true);
  });
  document.getElementById('btnClear').addEventListener('click', function () {
    body.innerHTML = '<tr class="live-empty"><td colspan="7"><div class="empty-state"><i class="bi bi-hourglass-split"></i>Yeni paket bekleniyor…</div></td></tr>';
  });

  reset();
  setInterval(function () { if (!document.hidden) poll(false); }, INTERVAL);
})();
