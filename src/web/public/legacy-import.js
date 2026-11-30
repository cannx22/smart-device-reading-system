// Eski sistem dökümü yükleme: tarayıcıda gzip sıkıştırma + 4 MB'lık parçalarla gönderim.
(function () {
  var form = document.getElementById('legacyForm');
  if (!form) return;
  var CHUNK = 4 * 1024 * 1024;
  var bar = document.getElementById('upBar');
  var msg = document.getElementById('upMsg');
  var box = document.getElementById('upBox');

  function setProgress(pct, text) {
    box.classList.remove('d-none');
    bar.style.width = pct + '%';
    bar.textContent = pct + '%';
    msg.textContent = text;
  }

  function sendChunk(id, index, blob) {
    var tries = 0;
    function attempt() {
      return fetch('/admin/legacy-import/chunk?upload=' + id + '&index=' + index, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-CSRF-Token': window.SDRS.csrf },
        body: blob
      }).then(function (r) {
        if (r.ok) return r.json();
        return r.json().catch(function () { return {}; }).then(function (j) { throw new Error(j.error || ('HTTP ' + r.status)); });
      }).catch(function (e) {
        if (++tries < 4) return new Promise(function (res) { setTimeout(res, 1500 * tries); }).then(attempt);
        throw e;
      });
    }
    return attempt();
  }

  form.addEventListener('submit', async function (e) {
    e.preventDefault();
    var file = form.querySelector('input[type=file]').files[0];
    if (!file) return;
    if (!/\.sql(\.gz)?$/i.test(file.name)) { alert('Dosya .sql veya .sql.gz olmalı.'); return; }
    if (!confirm('Aktarım başlatılsın mı?')) return;
    var btn = form.querySelector('button');
    btn.disabled = true;
    var id = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    try {
      // Sıkıştırılmamış .sql ise tarayıcıda gzip'le (destek yoksa olduğu gibi gönder)
      var compress = !/\.gz$/i.test(file.name);
      if (compress && typeof CompressionStream === 'undefined') throw new Error('Tarayıcınız sıkıştırmayı desteklemiyor; dosyayı .sql.gz olarak sıkıştırıp yükleyin.');
      // Okunan (sıkıştırılmamış) baytı ilerleme için say
      var readBytes = 0;
      var source = file.stream();
      if (compress) {
        source = source
          .pipeThrough(new TransformStream({ transform: function (c, ctl) { readBytes += c.byteLength; ctl.enqueue(c); } }))
          .pipeThrough(new CompressionStream('gzip'));
      }
      var reader = source.getReader();

      var parts = [], size = 0, index = 0, sent = 0;
      async function flush() {
        if (!size) return;
        var blob = new Blob(parts);
        parts = []; size = 0;
        await sendChunk(id, index++, blob);
        sent += blob.size;
        var pct = Math.min(99, Math.round((compress ? readBytes : sent) / file.size * 100));
        setProgress(pct, (compress ? 'Sıkıştırılıp yükleniyor' : 'Yükleniyor') + ' — ' + (sent / 1048576).toFixed(1) + ' MB gönderildi');
      }
      setProgress(0, compress ? 'Dosya sıkıştırılıyor...' : 'Yükleniyor...');
      for (;;) {
        var r = await reader.read();
        if (r.done) break;
        parts.push(r.value); size += r.value.byteLength;
        if (size >= CHUNK) await flush();
      }
      await flush();
      setProgress(100, 'Yükleme tamam, aktarım başlatılıyor...');
      await postJson('/admin/legacy-import/finish', {
        upload: id, filename: file.name,
        read_since: form.querySelector('[name=read_since]').value,
        with_readings: form.querySelector('[name=with_readings]').checked
      });
      msg.textContent = 'Aktarım arka planda başladı. Sayfa yenileniyor...';
      setTimeout(function () { location.reload(); }, 1500);
    } catch (err) {
      msg.textContent = 'Hata: ' + err.message;
      bar.classList.add('bg-danger');
      btn.disabled = false;
    }
  });

  // Çalışan aktarım varsa sayfayı 5 sn'de bir yenile
  if (document.querySelector('[data-running="1"]')) setTimeout(function () { location.reload(); }, 5000);
})();
