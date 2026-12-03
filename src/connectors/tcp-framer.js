// ═══════════════════════════════════════════════════════════════════════
// TCP AKIŞINI PAKETLERE BÖLME — TCP bir bayt akışıdır; cihazın "bir mesajı"
// birden fazla parça halinde gelebilir ya da birkaç mesaj tek parçada birleşebilir.
//
// Kural:
//   • Tampon yazdırılabilir metinse her satır (\n, \r\n) ayrı bir pakettir.
//   • Satır sonu gelmeyen metin ya da ikili (HEX) veri: kısa bir sessizlikten
//     (varsayılan 500 ms) sonra tek paket olarak verilir.
//   • Bağlantı kapanınca tamponda kalan veri verilir.
//   • Tampon çok büyürse (64 KB) beklemeden verilir.
// ═══════════════════════════════════════════════════════════════════════

const isPrintable = (text) => !/[\u0000-\u0008\u000e-\u001f�]/.test(text.replace(/[\r\n]/g, ''));

/**
 * @param {(buf: Buffer) => void} onPacket  her paket için çağrılır (boş paketler atlanır)
 * @param {{ idleMs?: number, maxBytes?: number }} [opts]
 */
export function createTcpFramer(onPacket, { idleMs = 500, maxBytes = 64 * 1024 } = {}) {
    let buf = Buffer.alloc(0);
    let timer = null;

    const emit = (b) => { if (b.length) onPacket(b); };

    function flush() {
        if (timer) { clearTimeout(timer); timer = null; }
        const b = buf;
        buf = Buffer.alloc(0);
        // sondaki satır sonu karakterlerini at
        let end = b.length;
        while (end > 0 && (b[end - 1] === 0x0a || b[end - 1] === 0x0d)) end--;
        emit(b.subarray(0, end));
    }

    function push(chunk) {
        buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
        if (isPrintable(buf.toString('utf8'))) {
            let nl;
            while ((nl = buf.indexOf(0x0a)) !== -1) {
                let end = nl;
                if (end > 0 && buf[end - 1] === 0x0d) end--;
                emit(buf.subarray(0, end));
                buf = buf.subarray(nl + 1);
            }
        }
        if (timer) { clearTimeout(timer); timer = null; }
        if (buf.length >= maxBytes) return flush();
        if (buf.length) timer = setTimeout(flush, idleMs);
    }

    return { push, flush };
}
