// assets/places.db biçimini yazar; okuyan taraf: src/data/placeFile.ts
//   8 bayt : "NAVP" + başlık uzunluğu (u32)
//   başlık : JSON { release, layers: { ad: [ilk blok, blok sayısı] } }, 4'e tamamlanmış
//   dizin  : blok başına 6 × i32 (güney, batı, kuzey, doğu ×1e5, konum, uzunluk)
//   bloklar: UTF-8 satırlar "enlem⇥boylam⇥sütun…"
import { Buffer } from 'node:buffer';

export const SCALE = 1e5;
const ROWS_PER_BLOCK = 96;

/** Yakın noktaları dosyada da yan yana getiren Hilbert sırası. */
function hilbert(lat, lon) {
  const n = 1 << 16;
  let x = Math.floor(((lon - 25) / 21) * n);
  let y = Math.floor(((lat - 35) / 21) * n);
  let d = 0;
  for (let s = n >> 1; s > 0; s >>= 1) {
    const rx = (x & s) > 0 ? 1 : 0;
    const ry = (y & s) > 0 ? 1 : 0;
    d += s * s * ((3 * rx) ^ ry);
    if (ry === 0) {
      if (rx === 1) [x, y] = [n - 1 - x, n - 1 - y];
      [x, y] = [y, x];
    }
  }
  return d;
}

/** layers: { ad: [{ lat, lon, columns, score? }] }. Blok içinde önemli yer önce gelir. */
export function encodePlaceFile(release, layers) {
  const index = [];
  const bodies = [];
  const header = { release, layers: {} };
  let offset = 0;
  for (const [name, rows] of Object.entries(layers)) {
    const first = index.length;
    const sorted = rows
      .map((row) => ({ ...row, key: hilbert(row.lat, row.lon) }))
      .sort((a, b) => a.key - b.key);
    for (let i = 0; i < sorted.length; i += ROWS_PER_BLOCK) {
      const block = sorted.slice(i, i + ROWS_PER_BLOCK).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
      const lats = block.map((r) => Math.round(r.lat * SCALE));
      const lons = block.map((r) => Math.round(r.lon * SCALE));
      const body = Buffer.from(block.map((r, k) => [lats[k], lons[k], ...r.columns].join('\t')).join('\n'));
      index.push([Math.min(...lats), Math.min(...lons), Math.max(...lats), Math.max(...lons), offset, body.length]);
      bodies.push(body);
      offset += body.length;
    }
    header.layers[name] = [first, index.length - first];
  }
  let json = JSON.stringify(header);
  json += ' '.repeat((4 - (Buffer.byteLength(json) % 4)) % 4);
  const jsonBytes = Buffer.from(json);
  const prefix = Buffer.alloc(8);
  prefix.write('NAVP', 0, 'latin1');
  prefix.writeUInt32LE(jsonBytes.length, 4);
  const start = prefix.length + jsonBytes.length + index.length * 24;
  const table = Buffer.from(Int32Array.from(index.flatMap(([a, b, c, d, at, n]) => [a, b, c, d, at + start, n])).buffer);
  return Buffer.concat([prefix, jsonBytes, table, ...bodies]);
}
