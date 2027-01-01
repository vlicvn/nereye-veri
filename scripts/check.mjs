// Yayından önce: dosyalar uygulamanın okuyucusuyla açılıyor mu, öncekine göre eksik mi? Özeti veri.json'a yazar.
// Sorun varsa hata verir; yayın yapılmaz, uygulama eldeki veriyle çalışmayı sürdürür.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { AddressFile } from '../src/data/addressFile.ts';
import { PlaceFile } from '../src/data/placeFile.ts';

/** Dosya biçimi değişirse artar; eski uygulamalar yeni biçimi indirmez. */
const FORMAT = 1;
const MAX_LOSS = 0.1;
/** İlk çalışmada karşılaştıracak özet yoktur. */
const LEAST = {
  fuel: 15000, charging: 1500, parking: 20000, food: 150000, cafe: 60000, pharmacy: 15000, hospital: 1500,
  mosque: 20000, market: 20000, cameras: 500, streets: 300000, buildings: 50000,
};
const WORLD = [-180, -90, 180, 90];

const root = new URL('../', import.meta.url);
const load = async (name) => {
  const bytes = await readFile(new URL(`assets/${name}`, root));
  const read = async (offset, length) => new Uint8Array(bytes.subarray(offset, offset + length));
  return { read, info: { name, size: bytes.length, md5: createHash('md5').update(bytes).digest('hex') } };
};
const previous = JSON.parse(await readFile(new URL('veri.json', root), 'utf8').catch(() => '{}'));
const [placesDb, addressesDb] = await Promise.all([load('places.db'), load('addresses.db')]);
const places = await PlaceFile.open(placesDb.read);
const addresses = await AddressFile.open(addressesDb.read);
assert.equal(places.release, addresses.release, 'iki dosyanın günü aynı olmalı');

const counts = {};
for (const layer of Object.keys(places.layers)) {
  if (!layer.endsWith('~')) counts[layer] = (await places.rows(layer, [WORLD])).length;
}
counts.streets = 0;
counts.buildings = 0;
for (let b = 0; b < addresses.keys.length; b++) {
  for (const line of await addresses.block(b)) {
    const kind = line.split('\t')[1];
    if (kind === 'bina') counts.buildings++;
    else if (kind !== '=') counts.streets++;
  }
}
console.table(counts);
for (const [name, least] of Object.entries(LEAST)) assert.ok(counts[name] >= least, `${name}: ${counts[name]}, en az ${least} olmalı`);
for (const [name, before] of Object.entries(previous.counts ?? {})) {
  assert.ok(counts[name] >= before * (1 - MAX_LOSS), `${name}: ${before} iken ${counts[name]} oldu`);
}
for (const [query, area] of [['bağdat caddesi kadıköy', 'İstanbul'], ['tunalı hilmi caddesi', 'Ankara'], ['bozüyük', 'Bilecik'],
  ['hilmi caddesi', 'Çankaya'], ['yeni dodurga no:', 'Bozüyük']]) {
  const hits = await addresses.search(query);
  assert.ok(hits.some((h) => h.detail.includes(area)), `"${query}" ${area} içinde bulunamadı`);
}

const { release } = places;
await writeFile(new URL('veri.json', root),
  `${JSON.stringify({ format: FORMAT, release, files: { places: placesDb.info, addresses: addressesDb.info }, counts }, null, 2)}\n`);
const change = (name) => {
  const gain = counts[name] - (previous.counts?.[name] ?? counts[name]);
  return gain === 0 ? '' : ` (${gain > 0 ? '+' : ''}${gain})`;
};
await writeFile(new URL('notlar.md', root), `${Object.keys(counts).map((name) => `- ${name}: ${counts[name]}${change(name)}`).join('\n')}

Kaynak ve lisans: © OpenStreetMap katkıda bulunanlar (ODbL 1.0), Overture Maps Foundation.
`);
console.log(`Sürüm ${release} denetlendi`);
