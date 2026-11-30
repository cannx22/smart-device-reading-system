// Minimal Modbus TCP istemcisi (harici bağımlılık yok).
// Pompa istasyonu PLC'leri, elektromanyetik debimetreler, seviye/klor analizörleri,
// enerji analizörleri genellikle Modbus TCP (veya RS485→TCP çevirici) ile okunur.
//
// Desteklenen fonksiyonlar: 1 (coil), 2 (discrete input), 3 (holding), 4 (input register)
import net from 'node:net';

export class ModbusTcpClient {
    constructor({ host, port = 502, timeout = 5000 }) {
        this.host = host;
        this.port = port;
        this.timeout = timeout;
        this.tid = 0;
        this.pending = new Map();
        this.buffer = Buffer.alloc(0);
        this.socket = null;
    }

    connect() {
        return new Promise((resolve, reject) => {
            const s = net.createConnection({ host: this.host, port: this.port });
            const t = setTimeout(() => { s.destroy(); reject(new Error(`Bağlantı zaman aşımı ${this.host}:${this.port}`)); }, this.timeout);
            s.once('connect', () => { clearTimeout(t); this.socket = s; resolve(); });
            s.once('error', (e) => { clearTimeout(t); reject(e); });
            s.on('data', (d) => this.onData(d));
            s.on('close', () => {
                for (const p of this.pending.values()) p.reject(new Error('Bağlantı kapandı'));
                this.pending.clear();
            });
        });
    }

    onData(d) {
        this.buffer = Buffer.concat([this.buffer, d]);
        while (this.buffer.length >= 7) {
            const len = this.buffer.readUInt16BE(4);
            if (this.buffer.length < 6 + len) break;
            const frame = this.buffer.subarray(0, 6 + len);
            this.buffer = this.buffer.subarray(6 + len);
            const tid = frame.readUInt16BE(0);
            const p = this.pending.get(tid);
            if (!p) continue;
            this.pending.delete(tid);
            clearTimeout(p.timer);
            const fc = frame[7];
            if (fc & 0x80) p.reject(new Error(`Modbus istisna kodu ${frame[8]} (fonksiyon ${fc & 0x7f})`));
            else p.resolve(frame.subarray(8));
        }
    }

    request(unitId, fc, address, quantity) {
        if (!this.socket) return Promise.reject(new Error('Bağlı değil'));
        this.tid = (this.tid + 1) & 0xffff;
        const tid = this.tid;
        const req = Buffer.alloc(12);
        req.writeUInt16BE(tid, 0);
        req.writeUInt16BE(0, 2);       // protokol
        req.writeUInt16BE(6, 4);       // uzunluk
        req.writeUInt8(unitId, 6);
        req.writeUInt8(fc, 7);
        req.writeUInt16BE(address, 8);
        req.writeUInt16BE(quantity, 10);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { this.pending.delete(tid); reject(new Error('Modbus cevap zaman aşımı')); }, this.timeout);
            this.pending.set(tid, { resolve, reject, timer });
            this.socket.write(req);
        });
    }

    /** Register okur → Buffer (2*quantity bayt) */
    async readRegisters(unitId, fc, address, quantity) {
        const pdu = await this.request(unitId, fc, address, quantity);
        return pdu.subarray(1, 1 + pdu[0]);
    }

    /** Bit okur → boolean[] */
    async readBits(unitId, fc, address, quantity) {
        const pdu = await this.request(unitId, fc, address, quantity);
        const bytes = pdu.subarray(1, 1 + pdu[0]);
        return Array.from({ length: quantity }, (_, i) => Boolean(bytes[i >> 3] & (1 << (i & 7))));
    }

    close() {
        this.socket?.end();
        this.socket?.destroy();
        this.socket = null;
    }
}

const REG_COUNT = { u16: 1, i16: 1, u32: 2, i32: 2, f32: 2, u32le: 2, i32le: 2, f32le: 2, f64: 4 };

/** Register tamponunu veri tipine göre sayıya çevirir. "le" = düşük word önce (word swap). */
export function decodeRegisters(buf, type = 'u16') {
    const swap = (b) => (b.length === 4 ? Buffer.concat([b.subarray(2, 4), b.subarray(0, 2)]) : b);
    switch (type) {
        case 'u16': return buf.readUInt16BE(0);
        case 'i16': return buf.readInt16BE(0);
        case 'u32': return buf.readUInt32BE(0);
        case 'i32': return buf.readInt32BE(0);
        case 'f32': return buf.readFloatBE(0);
        case 'u32le': return swap(buf).readUInt32BE(0);
        case 'i32le': return swap(buf).readInt32BE(0);
        case 'f32le': return swap(buf).readFloatBE(0);
        case 'f64': return buf.readDoubleBE(0);
        default: throw new Error(`Bilinmeyen veri tipi: ${type}`);
    }
}

export const registerCount = (type) => REG_COUNT[type] ?? 1;
