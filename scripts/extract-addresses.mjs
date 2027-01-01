// Türkiye'deki sokakları, kapı numaralarını ve yerleşimleri OpenStreetMap dosyasından .cache/osm/ içine çıkarır.
// npm run addresses:osm -- turkey-latest.osm.pbf      (birkaç dakika sürer, ardından: npm run addresses)
import { mkdir, writeFile } from 'node:fs/promises';
import { createOSMStream } from 'osm-pbf-parser-node';

const file = process.argv[2];
if (!file) throw new Error('Kullanım: npm run addresses:osm -- turkey-latest.osm.pbf');

const PLACES = /^(city|town|village|hamlet|suburb|quarter|neighbourhood|isolated_dwelling|locality)$/;
const SKIPPED_ROADS = /^(proposed|construction|platform|bus_stop|raceway|corridor|elevator)$/;
const clean = (s) => (s ?? '').replace(/[\t\r\n]+/g, ' ').trim();

const streets = []; // [ad, [düğüm kimlikleri]]
const numbers = []; // [kapı no, sokak, mahalle, enlem, boylam] ya da düğüm kimliği
const settlements = [];
/** Adı yazılmış apartman, site ve plazalar: [ad, enlem, boylam] ya da düğüm kimliği */
const buildings = [];
const BUILDING_NAME = /(apartman|(^|\s)apt?(\.|\s|$)|sitesi|plaza|rezidans|residence|iş ?(merkezi|hanı))/i;
const wanted = new Map();
const want = (ref) => wanted.set(ref, undefined);

for await (const batch of createOSMStream(file, { withInfo: false })) {
  for (const item of Array.isArray(batch) ? batch : [batch]) {
    const { type, tags } = item;
    if (!tags || (type !== 'node' && type !== 'way')) continue;
    const name = clean(tags['name:tr'] ?? tags.name);
    if (type === 'node' && name && PLACES.test(tags.place ?? ''))
      settlements.push([name, tags.place, item.lat, item.lon]);
    if (type === 'way' && name && tags.highway && !SKIPPED_ROADS.test(tags.highway)) {
      const { refs } = item;
      const picked = [...new Set([refs[0], refs[refs.length >> 1], refs.at(-1)])];
      picked.forEach(want);
      streets.push([name, picked]);
    }
    const houseName = clean(tags['addr:housename']);
    const building = houseName ? (BUILDING_NAME.test(houseName) ? houseName : `${houseName} Apartmanı`)
      : name && BUILDING_NAME.test(name) && !tags.highway ? name : '';
    if (building) {
      if (type === 'node') buildings.push([building, item.lat, item.lon]);
      else {
        want(item.refs[0]);
        buildings.push([building, item.refs[0]]);
      }
    }
    const number = clean(tags['addr:housenumber']);
    const street = clean(tags['addr:street']);
    if (number && street) {
      const area = clean(tags['addr:neighbourhood'] ?? tags['addr:suburb'] ?? tags['addr:quarter']);
      if (type === 'node') numbers.push([number, street, area, item.lat, item.lon]);
      else {
        want(item.refs[0]);
        numbers.push([number, street, area, item.refs[0]]);
      }
    }
  }
}
console.log(`1. geçiş: ${streets.length} sokak parçası, ${numbers.length} kapı no, ${settlements.length} yerleşim, ${buildings.length} bina adı`);

for await (const batch of createOSMStream(file, { withInfo: false, withTags: false })) {
  for (const item of Array.isArray(batch) ? batch : [batch])
    if (item.type === 'node' && wanted.has(item.id)) wanted.set(item.id, [item.lat, item.lon]);
}

await mkdir(new URL('../.cache/osm/', import.meta.url), { recursive: true });
const save = (name, header, rows) =>
  writeFile(new URL(`../.cache/osm/${name}.tsv`, import.meta.url), [header, ...rows.map((r) => r.join('\t'))].join('\n'));

const pieces = streets.flatMap(([name, refs], id) =>
  refs.flatMap((ref) => (wanted.get(ref) ? [[id, name, ...wanted.get(ref)]] : [])),
);
await save('streets', 'way\tname\tlat\tlon', pieces);
await save('numbers', 'number\tstreet\tarea\tlat\tlon', numbers.flatMap((n) => {
  if (n.length === 5) return [n];
  const point = wanted.get(n[3]);
  return point ? [[...n.slice(0, 3), ...point]] : [];
}));
await save('settlements', 'name\tkind\tlat\tlon', settlements);
await save('buildings', 'name\tlat\tlon', buildings.flatMap((b) => {
  if (b.length === 3) return [b];
  const point = wanted.get(b[1]);
  return point ? [[b[0], ...point]] : [];
}));
console.log('yazıldı');
