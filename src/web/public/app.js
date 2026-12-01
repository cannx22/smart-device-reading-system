// SDRS — ortak istemci betikleri
(function () {
  // Tema değiştirici
  document.querySelectorAll('[data-theme-toggle], #themeToggle').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var cur = document.documentElement.getAttribute('data-bs-theme') === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-bs-theme', cur);
      try { localStorage.setItem('sdrs-theme', cur); } catch (e) {}
      window.dispatchEvent(new Event('sdrs:theme'));
    });
  });

  // data-confirm="Emin misiniz?" olan form/butonlar için onay
  document.addEventListener('submit', function (e) {
    var msg = e.target.getAttribute('data-confirm');
    if (msg && !confirm(msg)) e.preventDefault();
  }, true);

  // Bootstrap ipuçları
  document.querySelectorAll('[data-bs-toggle="tooltip"]').forEach(function (el) { new bootstrap.Tooltip(el); });
})();

/** JSON POST yardımcı (CSRF başlığıyla) */
window.postJson = function (url, data) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': window.SDRS.csrf, Accept: 'application/json' },
    body: JSON.stringify(data || {})
  }).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (j) {
      if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
      return j;
    });
  });
};

window.escHtml = function (s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
};

window.fmtNum = function (v, d) {
  if (v === null || v === undefined || isNaN(v)) return '—';
  return Number(v).toLocaleString('tr-TR', { minimumFractionDigits: d || 0, maximumFractionDigits: d || 0 });
};
