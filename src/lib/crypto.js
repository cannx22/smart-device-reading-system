// Kriptografi yardımcıları — yalnızca Node'un yerleşik crypto modülü kullanılır.
import crypto from 'node:crypto';
import { config } from '../config.js';

/** URL-güvenli rastgele anahtar (oturum, ingest token, API anahtarı). */
export const randomToken = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');

/** Token'ların veritabanında saklanan özeti. */
export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

/** İki string'i zamanlama saldırısına dayanıklı karşılaştırır. */
export function safeEqual(a, b) {
    const ba = Buffer.from(String(a));
    const bb = Buffer.from(String(b));
    return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

const key = () => crypto.createHash('sha256').update('secrets:' + config.appSecret).digest();

/** Bağlayıcı sırlarını (token, şifre) AES-256-GCM ile şifreler. */
export function encryptJson(obj) {
    if (!obj || Object.keys(obj).length === 0) return null;
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
    const enc = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
    return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), enc.toString('base64')].join('.');
}

export function decryptJson(s) {
    if (!s) return {};
    const [v, iv, tag, data] = String(s).split('.');
    if (v !== 'v1') throw new Error('Bilinmeyen şifreleme sürümü');
    const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8'));
}
