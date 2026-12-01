// Chart.js görünümü — shadcn/ui grafik stiline uyarlama.
// chart.umd.js'den hemen sonra yüklenir (foot.ejs). Renkler theme.css belirteçlerinden okunur.
(function () {
  if (!window.Chart) return;
  var css = function (name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); };

  // Sayfa betiklerinin kullandığı eski sabit renkleri tema paletine çevir
  var LEGACY = { '#0b6bcb': '--chart-1', '#198754': '--success', '#fd7e14': '--sdrs-stale', '#dc3545': '--danger', '#6c757d': '--sdrs-never' };
  function mapColor(v) {
    if (typeof v === 'string' && LEGACY[v.toLowerCase()]) return css(LEGACY[v.toLowerCase()]);
    if (Array.isArray(v)) return v.map(mapColor);
    return v;
  }

  function apply() {
    var d = Chart.defaults;
    var fg = css('--foreground'), muted = css('--muted-foreground'), border = css('--border');
    d.font.family = css('--font-sans') || 'system-ui';
    d.font.size = 12;
    d.color = muted;
    d.borderColor = border;
    d.maintainAspectRatio = false;
    d.animation.duration = 450;
    d.elements.bar.borderRadius = 4;
    d.elements.bar.borderSkipped = 'start';
    d.elements.line.borderWidth = 2;
    d.elements.line.tension = 0.35;
    d.elements.point.radius = 0;
    d.elements.point.hoverRadius = 4;
    d.elements.point.hitRadius = 8;
    d.elements.arc.borderWidth = 2;
    d.elements.arc.borderColor = css('--card');
    d.interaction.mode = 'index';
    d.interaction.intersect = false;

    var p = d.plugins;
    p.legend.labels.usePointStyle = true;
    p.legend.labels.pointStyle = 'rectRounded';
    p.legend.labels.boxWidth = 8;
    p.legend.labels.boxHeight = 8;
    p.legend.labels.padding = 16;
    p.legend.labels.color = muted;
    p.tooltip.backgroundColor = css('--popover');
    p.tooltip.titleColor = fg;
    p.tooltip.bodyColor = muted;
    p.tooltip.footerColor = muted;
    p.tooltip.borderColor = border;
    p.tooltip.borderWidth = 1;
    p.tooltip.cornerRadius = 8;
    p.tooltip.padding = { x: 10, y: 8 };
    p.tooltip.boxPadding = 4;
    p.tooltip.usePointStyle = true;
    p.tooltip.titleFont = { weight: '600', size: 12 };
    p.tooltip.bodyFont = { size: 12 };
    p.tooltip.caretSize = 0;
    p.tooltip.caretPadding = 8;

    var s = d.scale;
    s.grid.color = border;
    s.grid.drawTicks = false;
    s.border.display = false;
    s.ticks.padding = 8;
    s.ticks.color = muted;
    ['category', 'time', 'timeseries'].forEach(function (k) {
      if (d.scales[k]) { d.scales[k].grid = Object.assign({}, d.scales[k].grid, { display: false }); }
    });
    if (d.scales.linear) d.scales.linear.ticks = Object.assign({}, d.scales.linear.ticks, { maxTicksLimit: 6 });
  }
  apply();

  // Yeni grafiklerde eski sabit renkleri tema rengine çevir
  Chart.register({
    id: 'sdrsTheme',
    beforeInit: function (chart) {
      (chart.config.data.datasets || []).forEach(function (ds) {
        ds.backgroundColor = mapColor(ds.backgroundColor);
        ds.borderColor = mapColor(ds.borderColor);
        if (ds.type === 'line' || chart.config.type === 'line') {
          ds.pointBackgroundColor = ds.borderColor;
        }
      });
    }
  });

  // Tema değişince açık grafikleri yeniden boya
  window.addEventListener('sdrs:theme', function () {
    apply();
    Object.values(Chart.instances || {}).forEach(function (c) {
      c.options.color = Chart.defaults.color;
      ['x', 'y'].forEach(function (k) {
        var sc = c.options.scales && c.options.scales[k];
        if (sc) { if (sc.grid) sc.grid.color = Chart.defaults.scale.grid.color; if (sc.ticks) sc.ticks.color = Chart.defaults.color; }
      });
      c.update('none');
    });
  });
})();
