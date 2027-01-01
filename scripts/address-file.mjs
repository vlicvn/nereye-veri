// assets/addresses.db biçimini yazar; okuyan taraf: src/data/addressFile.ts
//   8 bayt  : "NAVA" + başlık uzunluğu (u32)
//   başlık  : JSON { release, blocks, doorsAt, areas: ["Bozüyük, Bilecik", …] }, 4'e tamamlanmış
//   dizin   : blok başına 2 × i32 (konum, uzunluk)
//   anahtar : blokların ilk anahtarları, satır satır (başlıkta keysLength)
//   bloklar : anahtara göre sıralı satırlar "anahtar⇥tür⇥ad⇥mahalle⇥ilçe no⇥enlem⇥boylam⇥ilk kapı⇥kapı sayısı",
//             (tür "bina": apartman, site), yerleşimde ayrıca "⇥ilk sokak⇥sokak sayısı"; adın sonu için "hilmi⇥=⇥tunalihilmi"
//   kapılar : 3 × i16 (numara, sokağın noktasından enlem ve boylam farkı ×1e5)
//   sokaklar: i32 (blok × 64 + satır), yerleşim yerleşim, önemlisi önce (başlıkta streetsAt)
import { Buffer } from 'node:buffer';

const ROWS_PER_BLOCK = 64;
const SCALE = 1e5;
const pad4 = (buffer) => Buffer.concat([buffer, Buffer.alloc((4 - (buffer.length % 4)) % 4, ' ')]);

/** rows: [{ key, kind, name, hood, area, lat, lon, weight, doors: [[no, enlem, boylam]], streets: [satır], shortKeys: [anahtar] }] */
export function encodeAddressFile(release, areas, rows) {
  const shorts = new Map();
  for (const { key, shortKeys = [], weight } of rows) {
    for (const short of shortKeys) {
      const id = `${short}\t=\t${key}`;
      shorts.set(id, { key: short, line: id, weight: (shorts.get(id)?.weight ?? 0) + weight });
    }
  }
  const sorted = [...rows, ...shorts.values()]
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : b.weight - a.weight));
  const placeOf = new Map(sorted.map((row, i) => [row, i]));
  const streets = [];
  const index = [];
  const keys = [];
  const bodies = [];
  const doors = [];
  let offset = 0;
  for (let i = 0; i < sorted.length; i += ROWS_PER_BLOCK) {
    const block = sorted.slice(i, i + ROWS_PER_BLOCK).map((r) => {
      if (r.line) return r.line;
      const [lat, lon] = [Math.round(r.lat * SCALE), Math.round(r.lon * SCALE)];
      const first = doors.length / 3;
      for (const [door, doorLat, doorLon] of r.doors ?? []) {
        const offsets = [Math.round(doorLat * SCALE) - lat, Math.round(doorLon * SCALE) - lon];
        if (door < 1 || door > 32767 || offsets.some((d) => Math.abs(d) > 32767)) continue;
        doors.push(door, ...offsets);
      }
      const cells = [r.key, r.kind, r.name, r.hood, r.area, lat, lon, first, doors.length / 3 - first];
      if (r.streets?.length > 0) {
        cells.push(streets.length, r.streets.length);
        for (const street of r.streets) streets.push(placeOf.get(street));
      }
      return cells.join('\t');
    });
    const body = Buffer.from(block.join('\n'));
    keys.push(sorted[i].key);
    index.push(offset, body.length);
    bodies.push(body);
    offset += body.length;
  }
  const keyBytes = pad4(Buffer.from(keys.join('\n')));
  const header = (start) =>
    pad4(Buffer.from(JSON.stringify({
      release, blocks: keys.length, keysLength: keyBytes.length, doorsAt: start + offset, streetsAt: start + offset + doors.length * 2, areas,
    }).padEnd(0)));
  // Başlık kendi uzunluğunu içerdiği için konumlar sabitlenene kadar yeniden hesaplanır.
  let start = 0;
  let json = header(start);
  for (let next; (next = 8 + json.length + index.length * 4 + keyBytes.length) !== start; json = header(start)) start = next;
  const prefix = Buffer.alloc(8);
  prefix.write('NAVA', 0, 'latin1');
  prefix.writeUInt32LE(json.length, 4);
  const table = Buffer.from(Int32Array.from(index.map((v, i) => (i % 2 === 0 ? v + start : v))).buffer);
  return Buffer.concat([prefix, json, table, keyBytes, ...bodies,
    Buffer.from(Int16Array.from(doors).buffer), Buffer.from(Int32Array.from(streets).buffer)]);
}
