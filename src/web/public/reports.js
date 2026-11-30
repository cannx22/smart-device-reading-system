// Rapor grafiği
(function () {
  var el = document.getElementById('reportChart');
  if (!el) return;
  var c = JSON.parse(el.dataset.chart);
  var labels = c.labels.map(function (l) {
    return /^\d{4}-\d{2}-\d{2}$/.test(l) ? new Date(l + 'T12:00:00').toLocaleDateString('tr-TR', { day: '2-digit', month: '2-digit' }) : l;
  });
  new Chart(el, {
    type: c.type || 'bar',
    data: { labels: labels, datasets: [{ label: c.label, data: c.values, backgroundColor: '#0b6bcb', borderColor: '#0b6bcb', borderRadius: 4 }] },
    options: {
      maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: { y: { beginAtZero: true, ticks: { callback: function (v) { return v.toLocaleString('tr-TR'); } } } }
    }
  });
})();
