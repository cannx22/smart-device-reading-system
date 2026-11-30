// phpMyAdmin / mysqldump SQL dökümünü akış halinde (stream) okur ve
// INSERT satırlarını { table, columns, row } nesnelerine çevirir.
// 400 MB'lık dökümü belleğe almadan satır satır işler.
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import readline from 'node:readline';

/**
 * Tek bir değer listesini "(1, 'a\'b', NULL, 2.5)" ayrıştırır.
 * @returns {Array<string|number|null>}
 */
export function parseTuple(s, start = 0) {
    const out = [];
    let i = start;
    if (s[i] !== '(') throw new Error('Tuple "(" ile başlamalı');
    i++;
    while (i < s.length) {
        while (s[i] === ' ') i++;
        if (s[i] === "'") {
            // Tırnaklı metin — MySQL kaçış dizileri
            let str = '';
            i++;
            while (i < s.length) {
                const c = s[i];
                if (c === '\\') {
                    const n = s[i + 1];
                    str += n === 'n' ? '\n' : n === 'r' ? '\r' : n === 't' ? '\t' : n === '0' ? '\0' : n === 'Z' ? '\x1a' : n;
                    i += 2;
                } else if (c === "'" && s[i + 1] === "'") {
                    str += "'";
                    i += 2;
                } else if (c === "'") {
                    i++;
                    break;
                } else {
                    str += c;
                    i++;
                }
            }
            out.push(str);
        } else {
            let j = i;
            while (j < s.length && s[j] !== ',' && s[j] !== ')') j++;
            const tok = s.slice(i, j).trim();
            out.push(tok === 'NULL' ? null : tok === '' ? null : Number(tok));
            i = j;
        }
        while (s[i] === ' ') i++;
        if (s[i] === ',') { i++; continue; }
        if (s[i] === ')') return { values: out, end: i + 1 };
        throw new Error(`Beklenmeyen karakter "${s[i]}" (konum ${i})`);
    }
    throw new Error('Tuple kapanmadı');
}

const INSERT_RE = /^INSERT INTO `([^`]+)` \(([^)]+)\) VALUES\s*(.*)$/;

/**
 * Dökümdeki satırları sırayla verir.
 * @param {string} file
 * @param {object} [opts]
 * @param {Set<string>} [opts.tables] yalnızca bu tablolar
 * @returns {AsyncGenerator<{table: string, row: object}>}
 */
export async function* readDump(file, { tables = null } = {}) {
    // .gz uzantılı sıkıştırılmış dökümler doğrudan okunur
    let input = createReadStream(file, { highWaterMark: 1 << 20 });
    if (/\.gz$/i.test(file)) input = input.pipe(createGunzip());
    input.setEncoding('utf8');
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    let table = null;
    let columns = null;
    for await (const line of rl) {
        if (table === null) {
            if (!line.startsWith('INSERT INTO')) continue;
            const m = INSERT_RE.exec(line);
            if (!m) continue;
            if (tables && !tables.has(m[1])) continue;
            table = m[1];
            columns = m[2].split(',').map((c) => c.trim().replace(/`/g, ''));
            const rest = m[3].trim();
            if (!rest) continue; // değerler sonraki satırlarda
            // Tek satırlık INSERT: (..),(..);
            let pos = 0;
            while (pos < rest.length && rest[pos] === '(') {
                const { values, end } = parseTuple(rest, pos);
                yield { table, row: toRow(columns, values) };
                pos = end;
                while (rest[pos] === ',' || rest[pos] === ' ') pos++;
            }
            if (rest.endsWith(';')) table = null;
            continue;
        }
        // Çok satırlı INSERT: her satır "(...)," veya son satır "(...);"
        const t = line.trimStart();
        if (!t.startsWith('(')) { table = null; continue; }
        const { values, end } = parseTuple(t, 0);
        yield { table, row: toRow(columns, values) };
        if (t[end] === ';') table = null;
    }
}

function toRow(columns, values) {
    const row = {};
    for (let i = 0; i < columns.length; i++) row[columns[i]] = values[i] ?? null;
    return row;
}
