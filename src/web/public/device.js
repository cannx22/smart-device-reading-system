// Cihaz sayfası: zaman serisi grafiği, günlük tüketim, canlı sorgu (BVT)
(function () {
  var D = window.DEVICE || {};
  var esc = window.escHtml;
  var seriesChart = null, dailyChart = null;
  var range = '7d';

  function tickLabel(iso, r) {
    var d = new Date(iso);
    if (r === '24h') return d.toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
    if (r === '1y') return d.toLocaleDateString('tr-TR', { day: '2-digit', month: '2-digit', year: '2-digit' });
    return d.toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  function loadSeries() {
    var sel = document.getElementById('chartMetric');
    var canvas = document.getElementById('seriesChart');
    if (!sel || !canvas) return;
    var info = document.getElementById('chartInfo');
    info.textContent = 'Yükleniyor…';
    fetch('/devices/' + D.id + '/series.json?metric=' + encodeURIComponent(sel.value) + '&range=' + range, { headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j.error) { info.textContent = j.error; return; }
        var m = j.metric;
        var labels = j.points.map(function (p) { return tickLabel(p[0], range); });
        var data = j.points.map(function (p) { return p[1]; });
        var stepped = m.kind === 'state';
        if (seriesChart) seriesChart.destroy();
        seriesChart = new Chart(canvas, {
          type: 'line',
          data: { labels: labels, datasets: [{
            label: m.name + (m.unit ? ' (' + m.unit + ')' : ''), data: data, borderColor: '#0b6bcb',
            backgroundColor: 'rgba(11,107,203,.10)', fill: !stepped, stepped: stepped, tension: stepped ? 0 : 0.25,
            pointRadius: data.length > 150 ? 0 : 2, borderWidth: 2
          }] },
          options: {
            maintainAspectRatio: false, animation: false, interaction: { mode: 'index', intersect: false },
            plugins: { legend: { display: false }, tooltip: { callbacks: { label: function (c) {
              return ' ' + window.fmtNum(c.parsed.y, m.decimals) + (m.unit ? ' ' + m.unit : '');
            } } } },
            scales: { x: { ticks: { maxTicksLimit: 8, autoSkip: true } },
                      y: { beginAtZero: m.kind === 'state', ticks: { callback: function (v) { return Number(v).toLocaleString('tr-TR'); } } } }
          }
        });
        info.textContent = j.count
          ? j.count + ' okuma' + (j.aggregated ? ' (grafik ' + (range === '1y' ? 'günlük' : 'saatlik') + ' özetlenmiş)' : '')
          : 'Bu aralıkta okuma yok.';
      })
      .catch(function () { info.textContent = 'Grafik yüklenemedi.'; });
  }

  function loadDaily() {
    var canvas = document.getElementById('dailyChart');
    if (!canvas) return;
    var days = document.getElementById('dailyDays').value;
    var info = document.getElementById('dailyInfo');
    fetch('/devices/' + D.id + '/daily.json?days=' + days, { headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var rows = j.rows || [];
        if (dailyChart) dailyChart.destroy();
        dailyChart = new Chart(canvas, {
          type: 'bar',
          data: {
            labels: rows.map(function (r) { return new Date(r.day + 'T00:00:00').toLocaleDateString('tr-TR', { day: '2-digit', month: '2-digit' }); }),
            datasets: [{ label: 'Tüketim (m³)', data: rows.map(function (r) { return r.consumption; }),
              backgroundColor: rows.map(function (r) { return r.anomaly ? '#dc3545' : '#0b6bcb'; }), borderRadius: 3 }]
          },
          options: { maintainAspectRatio: false, animation: false, plugins: { legend: { display: false },
            tooltip: { callbacks: { label: function (c) {
              var r = rows[c.dataIndex];
              return r.anomaly === 'reverse' ? ' Endeks geriledi' : ' ' + window.fmtNum(c.parsed.y, 3) + ' m³ (' + window.fmtNum(c.parsed.y * 1000, 0) + ' L)';
            } } } },
            scales: { y: { beginAtZero: true } } }
        });
        var total = rows.reduce(function (s, r) { return s + (r.consumption || 0); }, 0);
        info.textContent = rows.length ? 'Toplam ' + window.fmtNum(total, 3) + ' m³ · ' + rows.length + ' gün. Kırmızı = endeks geriledi.' : 'Günlük tüketim henüz hesaplanmadı (saatlik iş hesaplar).';
      })
      .catch(function () { info.textContent = 'Yüklenemedi.'; });
  }

  if (D.chart) {
    document.getElementById('chartMetric').addEventListener('change', loadSeries);
    document.querySelectorAll('#chartRange [data-range]').forEach(function (b) {
      b.addEventListener('click', function () {
        document.querySelectorAll('#chartRange [data-range]').forEach(function (x) { x.classList.remove('active'); });
        b.classList.add('active');
        range = b.dataset.range;
        loadSeries();
      });
    });
    loadSeries();
  }
  if (D.hasCounter) {
    document.getElementById('dailyDays').addEventListener('change', loadDaily);
    loadDaily();
  }

  // ── Canlı sorgu ──
  var live = document.getElementById('liveBtn');
  if (live) live.addEventListener('click', function () {
    var out = document.getElementById('liveResult');
    live.disabled = true;
    live.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Sorgulanıyor';
    window.postJson('/devices/' + D.id + '/live', {})
      .then(function (j) {
        var p = j.packet, ok = p.status === 'DATA_RECEIVED';
        var h = '<div class="alert alert-' + (ok ? 'success' : 'warning') + ' alert-dismissible">'
          + '<button type="button" class="btn-close" data-bs-dismiss="alert"></button>'
          + '<strong>' + esc(p.status) + '</strong> — ' + esc(p.message || '');
        if (ok) {
          h += '<div class="small mt-1">Son paket: ' + new Date(p.lastSeen).toLocaleString('tr-TR') + ' · Endeks: <strong>' + window.fmtNum(p.consumption, 3) + ' m³</strong>'
            + (p.spreadingFactor ? ' · SF' + p.spreadingFactor : '') + '</div>';
          if (p.gateways.length) {
            h += '<div class="small mt-1">Gateway\'ler: ' + p.gateways.map(function (g) {
              return '<code>' + esc(String(g.gatewayID).toUpperCase()) + '</code> ' + g.rssi + ' dBm / ' + g.snr + ' dB';
            }).join(' · ') + '</div>';
          }
          var alarms = Object.keys(p.values || {}).filter(function (k) { return k.indexOf('alarm_') === 0 && p.values[k]; });
          h += '<div class="small mt-1">' + (alarms.length ? '<span class="text-danger fw-semibold">Alarm: ' + alarms.join(', ') + '</span>' : 'Alarm biti yok.') + '</div>';
        }
        h += '<div class="small mt-2"><a href="">Sayfayı yenile</a> — sonuç kaydedildi.</div></div>';
        out.innerHTML = h;
      })
      .catch(function (e) {
        out.innerHTML = '<div class="alert alert-danger alert-dismissible"><button type="button" class="btn-close" data-bs-dismiss="alert"></button>Canlı sorgu başarısız: ' + esc(e.message) + '</div>';
      })
      .finally(function () { live.disabled = false; live.innerHTML = '<i class="bi bi-broadcast me-1"></i>Canlı sorgula'; });
  });
})();
