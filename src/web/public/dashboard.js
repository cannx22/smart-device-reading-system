// Pano grafikleri
(function () {
  var css = getComputedStyle(document.documentElement);
  var c = document.getElementById('consumptionChart');
  if (c) {
    var rows = JSON.parse(c.dataset.series);
    new Chart(c, {
      type: 'bar',
      data: {
        labels: rows.map(function (r) { return new Date(r.day).toLocaleDateString('tr-TR', { day: '2-digit', month: '2-digit' }); }),
        datasets: [{ label: 'Tüketim (m³)', data: rows.map(function (r) { return r.m3; }), backgroundColor: '#0b6bcb', borderRadius: 4 }]
      },
      options: {
        maintainAspectRatio: false,
        plugins: { legend: { display: false }, tooltip: { callbacks: { afterLabel: function (ctx) { return rows[ctx.dataIndex].meters + ' sayaç'; } } } },
        scales: { y: { beginAtZero: true, ticks: { callback: function (v) { return v.toLocaleString('tr-TR'); } } } }
      }
    });
  }
  var p = document.getElementById('commChart');
  if (p) {
    new Chart(p, {
      type: 'doughnut',
      data: {
        labels: ['Veri geliyor', 'Gecikmiş', 'Hiç veri yok', 'Hata'],
        datasets: [{ data: JSON.parse(p.dataset.values), backgroundColor: ['#198754', '#fd7e14', '#6c757d', '#dc3545'], borderWidth: 0 }]
      },
      options: { maintainAspectRatio: false, cutout: '68%', plugins: { legend: { position: 'bottom', labels: { boxWidth: 12 } } } }
    });
  }
})();
