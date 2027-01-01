// Türkiye'deki yerleri ve trafik kameralarını OpenStreetMap dosyasından .cache/osm/ içine çıkarır.
// 1. https://download.geofabrik.de/europe/turkey-latest.osm.pbf indir
// 2. npm run places:osm -- <indirilen dosya>      (birkaç dakika sürer)
// 3. npm run places                               (Overture ile birleştirip uygulama dosyasını yazar)
import { mkdir, writeFile } from 'node:fs/promises';
import { createOSMStream } from 'osm-pbf-parser-node';

const file = process.argv[2];
if (!file) throw new Error('Kullanım: npm run places:osm -- turkey-latest.osm.pbf');

const AMENITY = {
  fuel: 'fuel', charging_station: 'charging', parking: 'parking', restaurant: 'food',
  fast_food: 'food', food_court: 'food', cafe: 'cafe', pharmacy: 'pharmacy', hospital: 'hospital',
  bank: 'bank', atm: 'bank', car_wash: 'wash', toilets: 'toilet',
};
const SHOP = {
  supermarket: 'market', convenience: 'market', car_repair: 'repair', tyres: 'repair',
};
const TOURISM = { hotel: 'hotel', motel: 'hotel', guest_house: 'hotel', hostel: 'hotel' };
const ROAD = { services: 'rest', rest_area: 'rest' };

function categoryOf(t) {
  if (/^(private|no)$/.test(t.access ?? '')) return undefined;
  if (t.amenity === 'place_of_worship') return t.religion === 'muslim' ? 'mosque' : undefined;
  return AMENITY[t.amenity] ?? SHOP[t.shop] ?? TOURISM[t.tourism] ?? ROAD[t.highway];
}

function cameraKind(t) {
  if (t.highway === 'speed_camera' || t.enforcement === 'maxspeed') return 'speed';
  if (t.enforcement === 'average_speed') return 'average';
  if (t.enforcement === 'traffic_signals') return 'redlight';
  if (t.man_made === 'surveillance' && /^(traffic|street)$/.test(t['surveillance:zone'] ?? ''))
    return t['surveillance:zone'] === 'traffic' ? 'traffic' : undefined;
  return undefined;
}

function detailOf(category, t) {
  const parts = [];
  if (t.opening_hours === '24/7') parts.push('24 saat');
  if (category === 'fuel' && t['fuel:lpg'] === 'yes') parts.push('LPG');
  if (category === 'parking') {
    if (t.fee === 'no') parts.push('Ücretsiz');
    else if (t.fee && t.fee !== 'unknown') parts.push('Ücretli');
    if (/^\d+$/.test(t.capacity ?? '')) parts.push(`${t.capacity} araç`);
    if (/underground|multi-storey/.test(t.parking ?? '')) parts.push('Kapalı');
  }
  if (category === 'charging') {
    if (t['socket:type2_combo']) parts.push('CCS');
    if (t['socket:chademo']) parts.push('CHAdeMO');
    if (t['socket:type2'] || t['socket:type2_cable']) parts.push('Type 2');
  }
  for (const key of ['addr:street', 'addr:district', 'addr:city']) if (t[key]) parts.push(t[key]);
  return [...new Set(parts)].join(', ');
}

const clean = (s) => (s ?? '').replace(/[\t\r\n]+/g, ' ').trim();
const contactsOf = (t) => [
  t.phone ?? t['contact:phone'] ?? t['contact:mobile'],
  t.website ?? t['contact:website'],
  t.opening_hours === '24/7' ? '' : t.opening_hours,
].map(clean);
const number = (s) => (/^\d+$/.test(s ?? '') ? s : '');

const places = []; // { category, name, detail, lat, lon } ya da refs
const cameras = new Map(); // düğüm kimliği → { kind, limit, direction, lat, lon }
const wanted = new Map(); // düğüm kimliği → [lat, lon]

for await (const batch of createOSMStream(file, { withInfo: false })) {
  for (const item of Array.isArray(batch) ? batch : [batch]) {
    const { type, tags } = item;
    if (!tags) continue;
    if (type === 'relation' && tags.type === 'enforcement') {
      const kind = cameraKind(tags);
      for (const { type: memberType, ref, role } of item.members) {
        const isDevice = role === 'device' || (kind === 'average' && /^(from|to)$/.test(role));
        if (!kind || memberType !== 'node' || !isDevice) continue;
        const known = cameras.get(ref);
        if (known) {
          // Aynı direk hem hız hem ışık denetliyorsa hız bilgisi önceliklidir.
          if (known.kind === 'traffic') known.kind = kind;
          known.limit ||= number(tags.maxspeed);
        } else {
          cameras.set(ref, { kind, limit: number(tags.maxspeed), direction: '' });
          wanted.set(ref, undefined);
        }
      }
      continue;
    }
    if (type === 'node') {
      const kind = cameraKind(tags);
      if (kind) {
        cameras.set(item.id, {
          kind,
          limit: number(tags.maxspeed),
          direction: number(tags.direction),
          lat: item.lat,
          lon: item.lon,
        });
      }
    }
    if (type !== 'node' && type !== 'way') continue;
    const category = categoryOf(tags);
    if (!category) continue;
    const place = {
      category,
      name: clean(tags['name:tr'] ?? tags.name ?? tags.brand ?? tags.operator),
      detail: clean(detailOf(category, tags)),
      contacts: contactsOf(tags),
    };
    if (type === 'node') Object.assign(place, { lat: item.lat, lon: item.lon });
    else {
      place.refs = item.refs;
      for (const ref of item.refs) wanted.set(ref, undefined);
    }
    places.push(place);
  }
}
console.log(`1. geçiş: ${places.length} yer, ${cameras.size} kamera`);

for await (const batch of createOSMStream(file, { withInfo: false, withTags: false })) {
  for (const item of Array.isArray(batch) ? batch : [batch]) {
    if (item.type === 'node' && wanted.has(item.id)) wanted.set(item.id, [item.lat, item.lon]);
  }
}

for (const place of places) {
  if (!place.refs) continue;
  const points = [...new Set(place.refs)].map((ref) => wanted.get(ref)).filter(Boolean);
  if (points.length === 0) continue;
  place.lat = points.reduce((sum, p) => sum + p[0], 0) / points.length;
  place.lon = points.reduce((sum, p) => sum + p[1], 0) / points.length;
}
for (const [id, camera] of cameras) {
  if (camera.lat === undefined) [camera.lat, camera.lon] = wanted.get(id) ?? [];
}

/** Aynı yer hem nokta hem bina olarak girilmiş olabilir: 40 m içindeki aynı adlıları teke indir. */
function dedupe(sorted) {
  const kept = [];
  for (const p of sorted) {
    let duplicate = false;
    for (let i = kept.length - 1; i >= 0 && p.lat - kept[i].lat < 0.00036; i--) {
      const q = kept[i];
      if (Math.abs(p.lon - q.lon) < 0.00047 && (p.name === q.name || !p.name || !q.name)) {
        q.name ||= p.name;
        if (p.detail.length > q.detail.length) q.detail = p.detail;
        q.contacts = q.contacts.map((value, n) => value || p.contacts[n]);
        duplicate = true;
        break;
      }
    }
    if (!duplicate) kept.push(p);
  }
  return kept;
}

await mkdir(new URL('../.cache/osm/', import.meta.url), { recursive: true });
const save = (name, lines) =>
  writeFile(new URL(`../.cache/osm/${name}.tsv`, import.meta.url), lines.join('\n'));
const coordinate = (n) => Math.round(n * 1e5);
const byLat = (a, b) => a.lat - b.lat;

// Satır: enlem×1e5, boylam×1e5, ad, ayrıntı, telefon, site, çalışma saatleri.
for (const category of new Set(places.map((p) => p.category))) {
  const rows = dedupe(places.filter((p) => p.category === category && p.lat !== undefined).sort(byLat));
  await save(category, rows.map((p) => [coordinate(p.lat), coordinate(p.lon), p.name, p.detail, ...p.contacts].join('\t')));
  console.log(category, rows.length);
}
// Kamera satırı: enlem, boylam, tür, hız limiti, yön.
const rows = [...cameras.values()].filter((c) => c.lat !== undefined).sort(byLat);
await save('cameras', rows.map((c) => [coordinate(c.lat), coordinate(c.lon), c.kind, c.limit, c.direction].join('\t')));
console.log('kamera', rows.length, Object.groupBy ? Object.fromEntries(Object.entries(Object.groupBy(rows, (c) => c.kind)).map(([k, v]) => [k, v.length])) : '');
