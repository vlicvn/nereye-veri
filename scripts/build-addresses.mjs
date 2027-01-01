// Adres arama dosyasını hazırlar: sokaklar, kapı numaraları, mahalle, köy, ilçe, il → assets/addresses.db
// Kaynaklar: OpenStreetMap (npm run addresses:osm), Overture sınırları ve yer adresleri (npm run places indirir)
// Çalıştırma: npm run addresses
import { access, readdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DuckDBInstance } from '@duckdb/node-api';
import { keyOf, parseAddress } from '../src/lib/address.ts';
import { dataRelease } from './release.mjs';
import { buildingsIn } from './building-names.mjs';
import { encodeAddressFile } from './address-file.mjs';

const root = new URL('../', import.meta.url);
const path = (relative) => fileURLToPath(new URL(relative, root)).replaceAll('\\', '/');
const parquet = (await readdir(path('.cache/'))).filter((f) => /^overture-places-[\d.-]+\.parquet$/.test(f)).sort().at(-1);
if (!parquet) throw new Error('Önce "npm run places" çalıştır: Overture dosyası bulunamadı.');
const version = parquet.slice('overture-places-'.length, -'.parquet'.length);

/** Aynı ilçede aynı adlı parçalar bu kadar yakınsa aynı sokaktır; "1. Sokak" ise her mahallede ayrıdır. */
const SAME_STREET_M = { cadde: 1200, bulvar: 1200, sokak: 350, yol: 350 };
/** Yer adresindeki kapı, sokağa bundan uzaksa konumuna güvenilmez. */
const PLACE_TO_STREET_M = 150;
const DOOR_TO_STREET_M = 250;
const HOOD_WITHIN_M = 2500;
/** Haritada çizilmemiş sokak ancak bu kadar yer aynı adresi yazıyorsa eklenir. */
const MIN_WITNESSES = 2;
/** Aynı adı yazan yerler bu kadar yakınsa aynı binadır. */
const SAME_BUILDING_M = 150;
const TYPE_LABELS = { cadde: 'Caddesi', sokak: 'Sokak', bulvar: 'Bulvarı' };

const RAD = Math.PI / 180;
const M = 111195;
const distance = (a, b) => Math.hypot((a.lat - b.lat) * M, (a.lon - b.lon) * M * Math.cos(a.lat * RAD));
function toSegment(p, a, b) {
  const k = M * Math.cos(p.lat * RAD);
  const [ax, ay] = [(a.lon - p.lon) * k, (a.lat - p.lat) * M];
  const [dx, dy] = [(b.lon - a.lon) * k, (b.lat - a.lat) * M];
  const length = dx * dx + dy * dy;
  const t = length === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / length));
  return Math.hypot(ax + t * dx, ay + t * dy);
}
const toWay = (p, points) =>
  points.length === 1
    ? distance(p, points[0])
    : Math.min(...points.slice(1).map((b, i) => toSegment(p, points[i], b)));
const median = (values) => values.sort((a, b) => a - b)[values.length >> 1];
const titleCase = (s) =>
  s.toLocaleLowerCase('tr').replace(/(^|[\s./(&-])(\p{L})/gu, (_, a, b) => a + b.toLocaleUpperCase('tr'));

// ---- sınırlar
const db = await (await DuckDBInstance.create(':memory:')).connect();
await db.run('INSTALL spatial; LOAD spatial;');
const query = async (sql) => (await db.runAndReadAll(sql)).getRowObjectsJS();
const divisions = path(`.cache/divisions-${version}.parquet`);
const areasFile = path(`.cache/division-areas-${version}.parquet`);
if (!(await access(areasFile).then(() => true, () => false))) {
  console.log('Mahalle ve ilçe sınırları indiriliyor…');
  await db.run("INSTALL httpfs; LOAD httpfs; SET s3_region = 'us-west-2'; SET http_timeout = 60000;");
  const from = (type) => `read_parquet('s3://overturemaps-us-west-2/release/${version}/theme=divisions/type=${type}/*')
    WHERE country = 'TR' AND bbox.xmin BETWEEN 25 AND 45 AND bbox.ymin BETWEEN 35 AND 43`;
  await db.run(`COPY (SELECT subtype, class, names.primary AS name, [x.name for x in hierarchies[1]] AS path,
      ST_X(geometry) AS lon, ST_Y(geometry) AS lat FROM ${from('division')}) TO '${divisions}' (FORMAT parquet)`);
  await db.run(`COPY (SELECT subtype, division_id, names.primary AS name, ST_AsWKB(geometry) AS shape
      FROM ${from('division_area')} AND class = 'land') TO '${areasFile}' (FORMAT parquet)`);
}
/** "Türkiye, Bilecik, Bozüyük" → "Bozüyük, Bilecik"; merkez ilçede yalnızca il */
const areaName = (region, county) =>
  !county || county === region || county === `${region} Merkez` ? region : `${county}, ${region}`;

// Nokta hangi ilçe ve mahallede: bütün sokak parçaları ve numaralı yer adresleri tek seferde.
console.log('Sokaklar mahallelere yerleştiriliyor…');
await db.run(`CREATE TABLE way AS SELECT way, any_value(name) AS name, list(struct_pack(lat, lon) ORDER BY rowid) AS points
  FROM (SELECT *, row_number() OVER () AS rowid FROM read_csv('${path('.cache/osm/streets.tsv')}', delim='\t', header=true, quote='', all_varchar=false)) GROUP BY way`);
await db.run(`CREATE TABLE addr AS SELECT row_number() OVER () AS id, lat, lon, addr FROM '${path(`.cache/${parquet}`)}'
  WHERE conf >= 0.5 AND addr IS NOT NULL AND regexp_matches(addr, '\\d')
    AND regexp_matches(addr, '(?i)(cad|cd|sok|sk|bul|blv)')`);
// Apartman, site ve plaza adları: yerlerin adlarından ve adreslerinden, OpenStreetMap'teki binalardan
const named = [];
const collect = (text, lat, lon) => {
  for (const { key, name } of buildingsIn(text)) named.push({ key, name, lat, lon });
};
for (const { name, addr, lat, lon } of await query(`SELECT name, addr, lat, lon FROM '${path(`.cache/${parquet}`)}'
  WHERE conf >= 0.5 AND regexp_matches(coalesce(name, '') || ' ' || coalesce(addr, ''), '(?i)(\\bap|sit|plaza|re[sz]id|i[sş] ?(merkez|han))')`)) {
  const before = named.length;
  if (addr) collect(addr, lat, lon);
  // Adresi binayı söylemiyorsa yerin kendi adı bina olabilir; "Saray Apart Otel" değildir.
  if (named.length === before && name && !/otel|hotel|pansiyon|emlak|yönetici/i.test(name)) collect(name, lat, lon);
}
for (const line of (await readFile(path('.cache/osm/buildings.tsv'), 'utf8').catch(() => '')).split('\n').slice(1)) {
  const [name, lat, lon] = line.split('\t');
  if (lon) collect(name, Number(lat), Number(lon));
}
await writeFile(path('.cache/named.csv'), ['id,lat,lon', ...named.map((b, i) => `${i},${b.lat},${b.lon}`)].join('\n'));
await db.run(`CREATE TABLE named AS SELECT * FROM read_csv('${path('.cache/named.csv')}', header=true)`);
await db.run(`CREATE TABLE point AS
  SELECT 'w' || way AS id, ST_Point(points[(len(points) + 1) // 2].lon, points[(len(points) + 1) // 2].lat) AS at FROM way
  UNION ALL SELECT 'a' || id, ST_Point(lon, lat) FROM addr
  UNION ALL SELECT 'b' || id, ST_Point(lon, lat) FROM named`);
await db.run(`CREATE TABLE area AS SELECT subtype, name, ST_GeomFromWKB(shape) AS shape, ST_Area(ST_GeomFromWKB(shape)) AS size FROM '${areasFile}'`);
const placed = new Map();
for (const r of await query(`
  SELECT p.id, c.name AS county, g.name AS region, h.name AS hood FROM point p
  LEFT JOIN (SELECT p.id, any_value(a.name) AS name FROM point p JOIN (FROM area WHERE subtype = 'county') a ON ST_Contains(a.shape, p.at) GROUP BY p.id) c USING (id)
  LEFT JOIN (SELECT p.id, any_value(a.name) AS name FROM point p JOIN (FROM area WHERE subtype = 'region') a ON ST_Contains(a.shape, p.at) GROUP BY p.id) g USING (id)
  LEFT JOIN (SELECT p.id, arg_min(a.name, a.size) AS name FROM point p JOIN (FROM area WHERE subtype IN ('neighborhood', 'macrohood')) a ON ST_Contains(a.shape, p.at) GROUP BY p.id) h USING (id)`)) {
  placed.set(r.id, r);
}

// ---- yerleşimler
const rank = (d) => ({ region: 0, county: 1 })[d.subtype] ?? 2;
const areas = [];
const areaIds = new Map();
const areaId = (name) => {
  if (!areaIds.has(name)) areaIds.set(name, areas.push(name) - 1);
  return areaIds.get(name);
};
const rows = [];
const cellOf = (p) => `${Math.floor(p.lon / 0.04)}:${Math.floor(p.lat / 0.04)}`;
const hoodCells = new Map();
const seen = new Set();
const all = await query(`SELECT * FROM '${divisions}' WHERE subtype <> 'country' AND name IS NOT NULL`);
// İl ve ilçe, sınırının ortası yerine aynı adlı şehrin merkezinde gösterilir.
const centers = new Map(
  all.filter((d) => d.class === 'city' || d.class === 'town').flatMap((d) => [[`${d.name}|${d.path[1]}`, d]]),
);
for (const d of all.sort((a, b) => rank(a) - rank(b))) {
  const [, region = '', county = ''] = d.path;
  // Şehir ve merkez ilçe, aynı adlı il veya ilçe satırında zaten var.
  if (d.subtype === 'county' && d.name === `${region} Merkez`) continue;
  if (d.subtype === 'locality' && (d.name === region || d.name === county)) continue;
  if (d.subtype === 'region' || d.subtype === 'county') {
    const center = centers.get(`${d.name}|${region}`);
    if (center) [d.lat, d.lon] = [center.lat, center.lon];
  }
  const isHood = /hood$/.test(d.subtype);
  const kind = d.subtype === 'region' ? 'il' : d.subtype === 'county' ? 'ilce' : isHood ? 'mahalle' : 'koy';
  const bare = d.name.replace(/\s+(Mahallesi|Mah\.?|Köyü)$/i, '');
  const area = kind === 'il' ? '' : kind === 'ilce' ? region : areaName(region, county);
  const key = keyOf(parseAddress(bare).words.map((w) => ({ text: w.text })));
  const id = `${key}|${area}|${kind === 'il' || kind === 'ilce' ? kind : 'yer'}`;
  if (!key || seen.has(id)) continue;
  seen.add(id);
  const name = isHood ? `${bare} Mahallesi` : bare;
  const row = { key, kind, name, hood: '', area: areaId(area), lat: d.lat, lon: d.lon, weight: 1e6 };
  rows.push(row);
  if (kind === 'mahalle' || kind === 'koy') {
    const cell = cellOf(d);
    hoodCells.set(cell, [...(hoodCells.get(cell) ?? []), row]);
  }
}
const settlements = rows.length;
function nearestHood(p, area) {
  let best;
  let bestDistance = HOOD_WITHIN_M;
  for (const dx of [-0.04, 0, 0.04]) for (const dy of [-0.04, 0, 0.04]) {
    for (const row of hoodCells.get(cellOf({ lon: p.lon + dx, lat: p.lat + dy })) ?? []) {
      const d = distance(p, row);
      if (row.area === area && d < bestDistance) [best, bestDistance] = [row, d];
    }
  }
  return best?.name ?? '';
}

// ---- sokaklar: aynı ilçede aynı adlı, birbirine değen parçalar tek sokak
function splitName(text) {
  const { words, door } = parseAddress(text);
  const type = words.findLast((w) => w.street)?.street ?? 'yol';
  // "Atatürk Caddesi 5" adlı yolda sondaki sayı da adın parçasıdır.
  return { key: keyOf(words) + (door ?? ''), type };
}
const groups = new Map();
const byKey = new Map();
for (const { way, name, points } of await query('SELECT * FROM way')) {
  const { county, region, hood } = placed.get(`w${way}`) ?? {};
  const { key, type } = splitName(name);
  if (!region || !key) continue;
  const area = areaId(areaName(region, county));
  const id = `${key}|${type}|${area}`;
  const middle = points[points.length >> 1];
  const piece = { name, points, middle, hood: hood && `${hood.replace(/\s+(Mahallesi|Mah\.?)$/i, '')} Mahallesi` };
  groups.set(id, [...(groups.get(id) ?? []), piece]);
}
const mode = (values) => {
  const counts = new Map();
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).map(([v]) => v);
};
/** Birbirine yakın parçaları kümeler. */
function clusters(items, isNear) {
  const left = new Set(items);
  const result = [];
  for (const seed of left) {
    left.delete(seed);
    const group = [seed];
    for (const item of group) {
      for (const other of left) {
        if (!isNear(item, other)) continue;
        left.delete(other);
        group.push(other);
      }
    }
    result.push(group);
  }
  return result;
}
const central = (points) => {
  const at = { lat: median(points.map((p) => p.lat)), lon: median(points.map((p) => p.lon)) };
  return points.reduce((best, p) => (distance(p, at) < distance(best, at) ? p : best));
};
const index = (street) => {
  const id = `${street.key}|${street.kind}`;
  if (!byKey.has(id)) byKey.set(id, []);
  byKey.get(id).push(street);
  rows.push(street);
};
for (const [id, pieces] of groups) {
  const [key, type, area] = id.split('|');
  const touches = (a, b) =>
    a.points.some((p) => toWay(p, b.points) < SAME_STREET_M[type]) ||
    b.points.some((p) => toWay(p, a.points) < SAME_STREET_M[type]);
  for (const group of clusters(pieces, touches)) {
    const at = central(group.map((p) => p.middle));
    const hoods = mode(group.map((p) => p.hood));
    index({
      key, kind: type, name: mode(group.map((p) => p.name))[0], area: Number(area), lat: at.lat, lon: at.lon,
      hood: hoods.slice(0, 2).join(' / ') || nearestHood(at, Number(area)),
      weight: group.length, ways: group.map((p) => p.points), seen: new Map(),
    });
  }
}
console.log(`${settlements} yerleşim, ${rows.length - settlements} sokak`);

// ---- kapı numaraları
const findStreet = (key, type, p, within) => {
  let best;
  let bestDistance = within;
  for (const street of byKey.get(`${key}|${type}`) ?? []) {
    if (distance(p, street) > 30000) continue;
    for (const points of street.ways) {
      const d = toWay(p, points);
      if (d < bestDistance) [best, bestDistance] = [street, d];
    }
  }
  return best;
};
const addDoor = (street, door, p, isOsm) => {
  const at = street.seen.get(door) ?? { osm: [], places: [] };
  at[isOsm ? 'osm' : 'places'].push(p);
  street.seen.set(door, at);
};
let osmDoors = 0;
for (const line of (await readFile(path('.cache/osm/numbers.tsv'), 'utf8')).split('\n').slice(1)) {
  const [number, name, , lat, lon] = line.split('\t');
  const door = parseInt(number, 10);
  const { key, type } = splitName(name ?? '');
  const p = { lat: Number(lat), lon: Number(lon) };
  const street = door > 0 && findStreet(key, type, p, DOOR_TO_STREET_M);
  if (!street) continue;
  addDoor(street, door, p, true);
  osmDoors++;
}
let placeDoors = 0;
const unmatched = new Map();
for (const { id, addr, lat, lon } of await query('SELECT * FROM addr')) {
  // Sokak adı virgül, mahalle veya başka sokak türüyle sınırlıdır; numara ondan sonra gelir.
  const parts = addr.split(/[,;()]|\bmah(?:allesi|\.)?(?=\s|$)|\bmh\.?(?=\s|$)/i);
  const p = { lat, lon };
  for (let i = 0; i < parts.length; i++) {
    let { words, door } = parseAddress(parts[i]);
    if (!words.some((w) => w.street)) continue;
    // "Atatürk Cad., No: 5": numara sonraki parçada
    if (door === undefined && /^\s*(no|numara)?\s*[:.]?\s*\d/i.test(parts[i + 1] ?? '')) {
      door = parseInt(/\d+/.exec(parts[i + 1])[0], 10);
      if (door > 9999) door = undefined;
    }
    if (!(door > 0 && door < 5000)) continue;
    const typeAt = words.findLastIndex((w) => w.street);
    const type = words[typeAt].street;
    const from = words.slice(0, typeAt).findLastIndex((w) => w.street || w.area) + 1;
    const name = words.slice(from, typeAt);
    let street;
    for (let skip = 0; skip < name.length && !street; skip++) {
      street = findStreet(keyOf(name.slice(skip)), type, p, PLACE_TO_STREET_M);
    }
    const where = placed.get(`a${id}`);
    if (street) {
      addDoor(street, door, p, false);
      placeDoors++;
    } else if (name.length > 0 && name.length <= 4 && where?.region) {
      const original = parts[i].trim().split(/\s+(?=(?:cad|cd|sok|sk|bul|blv))/i)[0];
      const key = `${keyOf(name)}|${type}|${areaId(areaName(where.region, where.county))}`;
      unmatched.set(key, [...(unmatched.get(key) ?? []), { ...p, door, original, hood: where.hood }]);
    }
    break;
  }
}
// Haritada çizilmemiş ama birden çok yerin aynı adresi yazdığı sokaklar
let drawnFromPlaces = 0;
for (const [id, points] of unmatched) {
  const [key, type, area] = id.split('|');
  // İlçede bu sokak zaten çizili: uzaktaki kayıtların konumu yanlıştır, sahte sokak doğurmasın.
  if (groups.has(id)) continue;
  for (const group of clusters(points, (a, b) => distance(a, b) < 300)) {
    if (new Set(group.map((p) => `${p.lat}:${p.lon}`)).size < MIN_WITNESSES) continue;
    const at = central(group);
    const name = titleCase(mode(group.map((p) => p.original))[0]).replace(/^(\d+(?:[/-]\d+)?)\.?$/, '$1.');
    // Başında adres kalıntısı olan adlar alınmaz.
    if (keyOf(parseAddress(`${name} x`).words) !== `${key}x`) continue;
    const street = {
      key, kind: type, name: `${name} ${TYPE_LABELS[type]}`, area: Number(area), lat: at.lat, lon: at.lon,
      hood: mode(group.map((p) => p.hood && `${p.hood.replace(/\s+(Mahallesi|Mah\.?)$/i, '')} Mahallesi`))[0] ?? nearestHood(at, Number(area)),
      weight: 0, seen: new Map(),
    };
    for (const p of group) addDoor(street, p.door, p, false);
    rows.push(street);
    drawnFromPlaces++;
  }
}

// ---- iki kaynak aynı kapıyı ne kadar yakın gösteriyor
const gaps = [];
let doorTotal = 0;
for (const street of rows) {
  if (!street.seen) continue;
  street.doors = [...street.seen].sort((a, b) => a[0] - b[0]).map(([door, { osm, places }]) => {
    if (osm.length > 0 && places.length > 0) gaps.push(distance(central(osm), central(places)));
    const at = central(osm.length > 0 ? osm : places);
    return [door, at.lat, at.lon];
  });
  street.weight += street.doors.length;
  doorTotal += street.doors.length;
}
gaps.sort((a, b) => a - b);

// ---- yerleşimin sokakları ve adın sonundan arama
const MAX_STREETS = 300;
const bareKey = (name) => keyOf(parseAddress(name.replace(/\s+(Mahallesi|Mah\.?|Köyü)$/i, '')).words.map((w) => ({ text: w.text })));
const byPlace = new Map();
for (const row of rows) if (row.kind === 'mahalle' || row.kind === 'koy') byPlace.set(`${row.key}|${row.area}`, row);
let linked = 0;
for (const row of rows) {
  if (!row.seen) continue;
  const homes = new Set(row.hood.split(' / ').map((h) => byPlace.get(`${bareKey(h)}|${row.area}`)).filter(Boolean));
  for (const home of homes) (home.streets ??= []).push(row);
  if (homes.size > 0) linked++;
}
for (const row of rows) {
  if (row.streets) row.streets = row.streets.sort((a, b) => b.weight - a.weight).slice(0, MAX_STREETS);
  const words = parseAddress(row.name).words.filter((w) => !w.street && !w.area);
  // "Tunalı Hilmi Caddesi" → "hilmi"; sayı ve çok kısa kalanlar ad sayılmaz.
  row.shortKeys = [...new Set(words.slice(1).map((_, i) => keyOf(words.slice(i + 1))))]
    .filter((k) => k.length >= 4 && !/^\d/.test(k) && k !== row.key);
}
// ---- apartman, site ve plazalar: aynı adı yazan yakın kayıtlar tek bina
const sameName = new Map();
named.forEach((b, i) => {
  const { county, region, hood } = placed.get(`b${i}`) ?? {};
  if (!region) return;
  const area = areaId(areaName(region, county));
  const id = `${b.key}|${area}`;
  sameName.set(id, [...(sameName.get(id) ?? []), { ...b, area, hood: hood && `${hood.replace(/\s+(Mahallesi|Mah\.?)$/i, '')} Mahallesi` }]);
});
let buildings = 0;
for (const all of sameName.values()) {
  for (const group of clusters(all, (a, b) => distance(a, b) < SAME_BUILDING_M)) {
    const at = central(group);
    const [{ key, area }] = group;
    rows.push({
      key, kind: 'bina', name: mode(group.map((b) => b.name))[0], area, lat: at.lat, lon: at.lon,
      hood: mode(group.map((b) => b.hood))[0] ?? nearestHood(at, area), weight: group.length,
    });
    buildings++;
  }
}
console.log(`${named.length} kayıttan ${buildings} apartman, site ve plaza`);
console.log(`${linked} sokak ${[...byPlace.values()].filter((r) => r.streets).length} yerleşime bağlandı`);
console.log(`kapı no: OSM ${osmDoors}, yerlerden ${placeDoors}, tekil ${doorTotal}; haritada olmayan sokak ${drawnFromPlaces}`);
console.log(`iki kaynakta da olan ${gaps.length} kapı arasındaki fark: ortanca ${gaps[gaps.length >> 1]?.toFixed(0)} m, %90 ${gaps[Math.floor(gaps.length * 0.9)]?.toFixed(0)} m`);
const release = dataRelease(version);
const bytes = encodeAddressFile(release, areas, rows);
await writeFile(path('assets/addresses.db'), bytes);
console.log(`${rows.length} satır, ${areas.length} ilçe, ${(bytes.length / 1e6).toFixed(1)} MB`);
