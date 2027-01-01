// Yer verisini hazırlar: OpenStreetMap (.cache/osm) + Overture Maps → assets/places.db
// Çalıştırma: npm run places      (Overture'ın son aylık sürümünü kendisi bulur ve indirir)
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DuckDBInstance } from '@duckdb/node-api';
import { dataRelease } from './release.mjs';
import { encodePlaceFile, SCALE } from './place-file.mjs';

const root = new URL('../', import.meta.url);
const path = (relative) => fileURLToPath(new URL(relative, root)).replaceAll('\\', '/');

/** Overture sınıfı → kategori */
const CLASSES = {
  fuel: ['gas_station', 'fueling_station'],
  charging: ['ev_charging_station'],
  parking: ['parking', 'parking_lot', 'parking_garage'],
  food: [
    'restaurant', 'fast_food_restaurant', 'food_court', 'food_truck_stand', 'food_and_drink', 'bakery',
    'delicatessen', 'diner', 'bagel_shop', 'sandwich_shop', 'gastropub', 'bistro',
  ],
  cafe: ['cafe', 'coffee_shop', 'smoothie_juice_bar', 'dessert_shop', 'ice_cream_shop', 'donut_shop'],
  market: ['grocery_store', 'organic_grocery_store', 'convenience_store', 'superstore', 'food_and_beverage_store'],
  pharmacy: ['pharmacy', 'pharmacy_and_drug_store'],
  hospital: ['hospital', 'emergency_department'],
  bank: ['bank', 'atm', 'bank_or_credit_union'],
  hotel: ['hotel', 'lodging', 'hostel', 'lodge', 'service_apartment'],
  repair: ['automotive_repair', 'tire_dealer_and_repair', 'tire_shop', 'auto_body_shop', 'truck_repair', 'towing_service'],
  wash: ['car_wash', 'auto_detailing'],
  mosque: ['muslim_place_of_worship'],
  toilet: ['public_restroom'],
  rest: ['rest_stop'],
};
const LABELS = {
  fuel: 'Benzinlik', charging: 'Şarj', parking: 'Otopark', rest: 'Dinlenme', repair: 'Tamir / Lastik',
  wash: 'Oto yıkama', mosque: 'Cami', toilet: 'Tuvalet',
};
const MIN_CONFIDENCE = 0.5;
/** Adsız OSM kaydı bu mesafedeki (m) adlı kaydın aynısı sayılır. */
const SAME_PLACE_M = { fuel: 120, charging: 60, parking: 50, mosque: 60, hospital: 120 };
const SAME_PLACE_DEFAULT_M = 30;
const SAME_NAME_M = 120;
const STREET_WITHIN_M = 200;
/** Uzaktan bakınca her ~4 km'de en önemli yer gösterilir. */
const OVERVIEW_CELL = 0.04;
const OVERVIEW_FROM_ROWS = 2000;

const distance = (a, b) =>
  Math.hypot((a.lat - b.lat) * 111195, (a.lon - b.lon) * 111195 * Math.cos((a.lat * Math.PI) / 180));

class Grid {
  cells = new Map();
  constructor(size) {
    this.size = size;
  }
  key = (x, y) => x * 1e5 + y;
  add(p) {
    const k = this.key(Math.floor(p.lon / this.size), Math.floor(p.lat / this.size));
    const cell = this.cells.get(k);
    if (cell) cell.push(p);
    else this.cells.set(k, [p]);
  }
  /** Yakından uzağa */
  near(p, radius) {
    const x = Math.floor(p.lon / this.size);
    const y = Math.floor(p.lat / this.size);
    const found = [];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const q of this.cells.get(this.key(x + dx, y + dy)) ?? []) {
          const d = distance(p, q);
          if (d <= radius) found.push({ q, d });
        }
      }
    }
    return found.sort((a, b) => a.d - b.d).map(({ q }) => q);
  }
}

// ---- adlar
const GENERIC =
  /^(otopark|otoparki|katli|acik|kapali|restoran|restaurant|restorant|lokanta|lokantasi|cafe|kafe|kahve|petrol|akaryakit|istasyonu|istasyon|benzinlik|market|marketi|supermarket|eczane|eczanesi|otel|hotel|oteli|cami|camii|hastane|hastanesi|sube|subesi|ve|and|the|oto|servis|servisi|sarj|bankasi|banka|atm)$/;
const fold = (s) =>
  s.toLocaleLowerCase('tr').replace(/ı/g, 'i').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const words = (s) => fold(s).split(/[^a-z0-9]+/).filter(Boolean);
function sameName(a, b) {
  const [x, y] = [words(a), words(b)];
  if (x.join('') === y.join('')) return true;
  const key = x.filter((w) => w.length > 2 && !GENERIC.test(w));
  const other = new Set(y.filter((w) => w.length > 2 && !GENERIC.test(w)));
  const shared = key.filter((w) => other.has(w)).length;
  return shared > 0 && shared >= Math.min(key.length, other.size) / 2;
}
const titleCase = (s) =>
  s.toLocaleLowerCase('tr').replace(/(^|[\s./(&-])(\p{L})/gu, (_, a, b) => a + b.toLocaleUpperCase('tr'));
function cleanName(raw) {
  let name = raw.replace(/[\t\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  // "X Gıda Turizm San. ve Tic. Ltd. Şti." → "X Gıda Turizm"
  if (/(ltd|limited|anonim|a\.\s?ş|şti|şirketi)/i.test(name)) {
    name = name.replace(/\s+(san(ayi)?\b|tic(aret)?\b|ltd|limited|anonim|a\.\s?ş).*$/iu, '') || name;
  }
  if (name.length > 12 && name === name.toLocaleUpperCase('tr')) name = titleCase(name);
  return name.length > 64 ? `${name.slice(0, 62).trim()}…` : name;
}
const cleanDetail = (parts) => {
  const text = [...new Set(parts.map((p) => (p ?? '').replace(/[\t\r\n]+/g, ' ').trim()).filter(Boolean))].join(', ');
  return text.length > 80 ? `${text.slice(0, 78).trim()}…` : text;
};
/** "+90 312 445 12 34" → "3124451234"; kısa ve yabancı numaralar olduğu gibi */
function cleanPhone(raw) {
  const digits = (raw ?? '').split(/[;,/]/)[0].replace(/[^\d+]/g, '');
  const local = digits.replace(/^(\+|00)?90(?=\d{10}$)|^0(?=\d{10}$)/, '');
  return /^(\d{10}|444\d{4}|\+\d{8,15})$/.test(local) ? local : '';
}
/** "https://www.ornek.com.tr/" → "ornek.com.tr" */
function cleanSite(raw) {
  const site = (raw ?? '').split(/[;\s]/)[0].replace(/^https?:\/\//i, '').replace(/^www\./i, '')
    .replace(/[?#].*$/, '').replace(/\/+$/, '');
  return site.length <= 44 && /^[^/]+\.[a-z]{2,}(\/|$)/i.test(site) ? site : '';
}
const cleanHours = (raw) => (raw ?? '').length <= 80 ? (raw ?? '') : '';
function streetName(raw) {
  const text = raw.split(/mah(?:allesi)?\b\.?|mh\b\.?|[,:/]/iu).pop().trim();
  const street = text
    .replace(/\b(cad|cd)\b\.?$/iu, 'Caddesi')
    .replace(/\b(blv|bulv)\b\.?$/iu, 'Bulvarı')
    .replace(/\b(sok|sk)\b\.?$/iu, 'Sokak');
  return /^\S+$/.test(street) ? undefined : titleCase(street);
}

// ---- Overture
await mkdir(path('.cache/'), { recursive: true });
const db = await (await DuckDBInstance.create(':memory:')).connect();
const catalog = await (await fetch('https://stac.overturemaps.org/catalog.json')).json();
const source = path(`.cache/overture-places-${catalog.latest}.parquet`);
const isCached = await access(source).then(() => true, () => false);
if (!isCached) {
  console.log(`Overture ${catalog.latest} indiriliyor (birkaç dakika)…`);
  await db.run("INSTALL httpfs; LOAD httpfs; SET s3_region = 'us-west-2'; SET http_timeout = 60000;");
  await db.run(`COPY (
    SELECT bbox.xmin AS lon, bbox.ymin AS lat, confidence AS conf, names.primary AS name,
      names.common['tr'] AS name_tr, brand.names.primary AS brand, addresses[1].freeform AS addr,
      addresses[1].locality AS loc, basic_category AS bc, taxonomy.primary AS tp, operating_status AS st,
      phones[1] AS phone, websites[1] AS site
    FROM read_parquet('s3://overturemaps-us-west-2/release/${catalog.latest}/theme=places/type=place/*')
    WHERE bbox.xmin BETWEEN 25.5 AND 44.9 AND bbox.ymin BETWEEN 35.7 AND 42.2 AND addresses[1].country = 'TR'
  ) TO '${source}' (FORMAT parquet, COMPRESSION zstd)`);
}
const query = async (sql) => (await db.runAndReadAll(sql)).getRowObjectsJS();
const classOf = new Map(Object.entries(CLASSES).flatMap(([id, names]) => names.map((n) => [n, id])));
const quoted = [...classOf.keys()].map((n) => `'${n}'`).join();
const overture = await query(`SELECT * FROM '${source}'
  WHERE coalesce(st, 'open') = 'open' AND name IS NOT NULL AND (
    (conf >= ${MIN_CONFIDENCE} AND (tp IN (${quoted}) OR bc IN (${quoted})))
    OR regexp_matches(name, '(?i)(araç şarj|şarj ist|charging station)') OR (conf >= 0.5 AND name ILIKE '%otopark%'))`);

const byCategory = Object.fromEntries(Object.keys(CLASSES).map((id) => [id, []]));
for (const r of overture) {
  let id = classOf.get(r.tp) ?? classOf.get(r.bc);
  if (/araç şarj|şarj ist|charging station/i.test(r.name)) {
    if (/solar|energy|dealer|manufacturer/.test(r.tp ?? '')) continue;
    id = 'charging';
  } else if (!id || id === 'repair') {
    if (/otopark/i.test(r.name)) id = 'parking';
  }
  if (!id) continue;
  // Tüp ve su bayileri de "gaz istasyonu" diye işaretlenmiş.
  if (id === 'fuel' && /t[üu]p|do[ğg]al\s?gaz|su bayi/i.test(r.name)) continue;
  if (id === 'hotel' && /yurd|sitesi|apartman|konut/i.test(r.name)) continue;
  let name = cleanName(r.name_tr ?? r.name);
  if (id === 'fuel' && r.brand && !fold(name).includes(fold(r.brand))) name = `${r.brand} ${name}`;
  byCategory[id].push({
    lat: r.lat, lon: r.lon, name, detail: cleanDetail([r.addr, r.loc]), loc: r.loc ?? undefined,
    score: r.conf + (r.brand ? 0.2 : 0), phone: cleanPhone(r.phone), site: cleanSite(r.site), hours: '',
  });
}

// ---- birleştirme
const layers = {};
const unnamed = [];
for (const [id, rows] of Object.entries(byCategory)) {
  const grid = new Grid(0.002);
  const kept = [];
  const keep = (p) => {
    grid.add(p);
    kept.push(p);
  };
  for (const p of rows.sort((a, b) => b.score - a.score)) {
    if (!grid.near(p, SAME_NAME_M).some((q) => sameName(p.name, q.name))) keep(p);
  }
  const text = await readFile(path(`.cache/osm/${id}.tsv`), 'utf8');
  let matched = 0;
  for (const line of text.split('\n').filter(Boolean)) {
    const [lat, lon, name, detail = '', phone, site, hours] = line.split('\t');
    const contacts = { phone: cleanPhone(phone), site: cleanSite(site), hours: cleanHours(hours) };
    const p = { lat: lat / SCALE, lon: lon / SCALE, name, detail, ...contacts, score: name ? 0.75 : 0.3 };
    const twin = name
      ? grid.near(p, SAME_NAME_M).find((q) => sameName(name, q.name))
      : grid.near(p, SAME_PLACE_M[id] ?? SAME_PLACE_DEFAULT_M).find((q) => !q.hasOsm);
    if (twin) {
      matched++;
      twin.hasOsm = true;
      twin.score += 0.1;
      for (const key of ['phone', 'site', 'hours']) twin[key] ||= contacts[key];
      // "24 saat, LPG, Ücretli" gibi bilgiler adresin önüne gelir.
      twin.detail = cleanDetail([...detail.split(', ').filter((d) => !twin.detail.includes(d)), twin.detail]);
    } else if (name) {
      keep({ ...p, name: cleanName(name), hasOsm: true });
    } else if (LABELS[id]) {
      const place = { ...p, id, hasOsm: true };
      keep(place);
      unnamed.push(place);
    }
  }
  layers[id] = kept;
  console.log(id.padEnd(9), 'toplam', kept.length, '| Overture', rows.length, '| eşleşen OSM', matched);
}

// ---- adı hiçbir kaynakta olmayanlar: bulunduğu cadde, yoksa ilçe
const wantedCells = new Grid(0.002);
for (const p of unnamed) {
  for (const dx of [-1, 0, 1]) {
    for (const dy of [-1, 0, 1]) {
      const k = wantedCells.key(Math.floor(p.lon / 0.002) + dx, Math.floor(p.lat / 0.002) + dy);
      if (!wantedCells.cells.has(k)) wantedCells.cells.set(k, []);
    }
  }
}
const localities = new Grid(0.05);
const addresses = await query(`SELECT lon, lat, loc, regexp_extract(addr,
    '(?i)((?:[\\p{L}\\d.''’-]+\\s+){1,4}(?:caddesi|cad|cd|bulvarı|blv|bulv|sokağı|sokak|sok|sk|yolu))(?:[^\\p{L}]|$)', 1) AS street
  FROM '${source}' WHERE addr IS NOT NULL OR loc IS NOT NULL`);
for (const r of addresses) {
  const k = wantedCells.key(Math.floor(r.lon / 0.002), Math.floor(r.lat / 0.002));
  if (r.street) wantedCells.cells.get(k)?.push(r);
  if (r.loc) {
    const cell = localities.key(Math.floor(r.lon / 0.05), Math.floor(r.lat / 0.05));
    if ((localities.cells.get(cell)?.length ?? 0) < 20) localities.add(r);
  }
}
let withStreet = 0;
for (const p of unnamed) {
  let where;
  for (const q of wantedCells.near(p, STREET_WITHIN_M)) if ((where = streetName(q.street))) break;
  if (where) withStreet++;
  const loc = localities.near(p, 6000)[0]?.loc;
  where ??= loc;
  p.name = where ? `${LABELS[p.id]} · ${where}` : '';
  p.detail = cleanDetail([p.detail, loc === where ? '' : loc]);
}
console.log(`adsız ${unnamed.length}: ${withStreet} caddesiyle, ${unnamed.filter((p) => !p.name).length} adsız kaldı`);

// ---- yazma
const output = {};
for (const [id, rows] of Object.entries(layers)) {
  for (const p of rows) {
    p.columns = [p.name, p.detail, p.phone, p.site, p.hours];
    while (!p.columns.at(-1) && p.columns.length > 2) p.columns.pop();
  }
  output[id] = rows;
  if (rows.length < OVERVIEW_FROM_ROWS) continue;
  const best = new Map();
  for (const p of rows) {
    const k = `${Math.floor(p.lon / OVERVIEW_CELL)}:${Math.floor(p.lat / OVERVIEW_CELL)}`;
    if ((best.get(k)?.score ?? -1) < p.score) best.set(k, p);
  }
  output[`${id}~`] = [...best.values()];
}
const cameras = (await readFile(path('.cache/osm/cameras.tsv'), 'utf8')).split('\n').filter(Boolean);
output.cameras = cameras.map((line) => {
  const [lat, lon, ...columns] = line.split('\t');
  return { lat: lat / SCALE, lon: lon / SCALE, columns };
});
const release = dataRelease(catalog.latest);
const bytes = encodePlaceFile(release, output);
await mkdir(path('assets/'), { recursive: true });
await writeFile(path('assets/places.db'), bytes);
const total = Object.values(layers).reduce((n, rows) => n + rows.length, 0);
console.log(`${total} yer, ${(bytes.length / 1e6).toFixed(1)} MB, sürüm ${release}`);
