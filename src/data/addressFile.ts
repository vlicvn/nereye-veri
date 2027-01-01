import { distanceM, type LngLat } from '../lib/geo.ts';
import {
  fold, isOneEditAway, keyOf, locateDoor, oneEditSpellings, parseQuery, type DoorPoint, type StreetType, type Word,
} from '../lib/address.ts';
import type { ReadBytes } from './placeFile.ts';

/** scripts/address-file.mjs'in yazdığı dosyada ada göre arar; yalnızca ilgili bloklar okunur. */
type Kind = StreetType | 'yol' | 'il' | 'ilce' | 'mahalle' | 'koy' | 'bina';
type Row = {
  kind: Kind;
  name: string;
  hood: string;
  area: string;
  lat: number;
  lon: number;
  firstDoor: number;
  doorCount: number;
  /** Yerleşimin sokakları, önemlisi önce */
  firstStreet: number;
  streetCount: number;
  /** Adının yalnızca sonu yazılarak bulundu. */
  isShort?: boolean;
};
type Found = { row: Row; distance: number; matched: number };
export type AddressHit = {
  name: string;
  detail: string;
  position: LngLat;
  /** Kapı istendiyse ne kadar kesin olduğu; istenmediyse yok */
  precision?: 'door' | 'near' | 'street' | 'area';
  isStreet: boolean;
};

/** Yazıda geçen yerleşim; used: adını ve ilçesini anlatan kelimelerin sırası */
export type Area = {
  kind: 'il' | 'ilce' | 'mahalle' | 'koy';
  name: string;
  detail: string;
  position: LngLat;
  used: number[];
};

const PREFIX_BYTES = 8;
const SCALE = 1e5;
const MAX_CACHED_BLOCKS = 200;
/** Yazması sürerken "a…" gibi kısa başlangıçların okuyacağı en çok blok */
const MAX_PREFIX_BLOCKS = 24;
const MIN_PREFIX = 3;
const MAX_WORDS = 9;
const MAX_STREET_WORDS = 6;
const MAX_HITS = 20;
/** Adın tamamıyla bu kadar sonuç çıkmadıysa bir kısmıyla bulunanlar da eklenir. */
const ENOUGH_HITS = 5;
/** "no:" yazınca sokağın gösterilen kapıları; başka sokaklar da bulunduysa daha azı */
const MAX_DOORS = 40;
const FEW_DOORS = 8;
/** Yerleşimde istenen kapı için bakılan sokak */
const MAX_STREETS_READ = 80;
/** Bir kısa adın götürdüğü en çok tam ad: "hilmi" → "tunalıhilmi", … */
const MAX_FULL_NAMES = 24;
/** Kısa adla bulunan, tam adı yazılandan sonra gelir. */
const SHORT_NAME_KM = 10;
const MIN_LOOSE = 4;
const MAX_AREA_WORDS = 4;
/** Aynı ilçede bundan yakın iki kayıt aynı mahalledir. */
const SAME_AREA_M = 2000;
/** Türü yazılmamış mahalle ya da köy bundan uzaksa kelime büyük olasılıkla sokak adıdır. */
const GUESSED_AREA_KM = 60;
const ROWS_PER_BLOCK = 64;
/** Aynı sokağın mahalle mahalle bölünmüş parçaları listede bir kez çıkar. */
const SAME_STREET_M = 1500;
/** Yazılan ilçe veya il, aynı adlı bir mahalleden önce gelir. */
const NAMED_AREA_KM = 500;
const BUILDING = /^(apt|ap|apartman|apartmani|site|sitesi|plaza|residence|rezidans|blok)$/;
const isPlace = (kind: Kind) => /^(il|ilce|mahalle|koy)$/.test(kind);
const isStreet = (kind: Kind) => !isPlace(kind) && kind !== 'bina';
/** Yerleşimin büyüklüğü, yakınlık sıralamasında km cinsinden öncelik */
const HEAD_START_KM: Partial<Record<Kind, number>> = { il: 3000, ilce: 600, mahalle: 20, koy: 20 };

/** Kapısı bilinen adres, bu kadar km uzakta olsa da yalnızca sokağı bilinenden önce gelir. */
const LESS_CERTAIN_KM = { door: 0, near: 2, street: 15, area: 15 };

export class AddressFile {
  readonly release: number;
  private readonly read: ReadBytes;
  private readonly areas: string[];
  private readonly keys: string[];
  private readonly index: Int32Array;
  private readonly doorsAt: number;
  /** Eski dosyalarda yoktur. */
  private readonly streetsAt?: number;
  private readonly cache = new Map<number, string[]>();

  private constructor(
    read: ReadBytes,
    header: { release: number; areas: string[]; doorsAt: number; streetsAt?: number },
    index: Int32Array,
    keys: string[],
  ) {
    this.read = read;
    this.release = header.release;
    this.areas = header.areas;
    this.doorsAt = header.doorsAt;
    this.streetsAt = header.streetsAt;
    this.index = index;
    this.keys = keys;
  }

  static async open(read: ReadBytes): Promise<AddressFile> {
    const prefix = await read(0, PREFIX_BYTES);
    if (String.fromCharCode(...prefix.subarray(0, 4)) !== 'NAVA') throw new Error('Adres dosyası bozuk');
    const jsonLength = new DataView(prefix.buffer, prefix.byteOffset).getUint32(4, true);
    const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    const header = JSON.parse(text(await read(PREFIX_BYTES, jsonLength)));
    const at = PREFIX_BYTES + jsonLength;
    const index = (await read(at, header.blocks * 8)).slice();
    const keys = text(await read(at + header.blocks * 8, header.keysLength)).trimEnd().split('\n');
    return new AddressFile(read, header, new Int32Array(index.buffer), keys);
  }

  /**
   * Adres yazımını çözer, sokağı veya yerleşimi bulur, istenmişse kapıyı yerleştirir. Yerleşimin sokakları
   * ve numarası yazılmakta olan kapılar da listeye girer. isLoose bir harflik hatayı hoş görür; yavaştır.
   */
  async search(query: string, near?: LngLat, isLoose = false): Promise<AddressHit[]> {
    const { words: all, door, wantsDoor } = parseQuery(query, isLoose);
    const kept: Found[] = [];
    const streetsAt = all.flatMap((w, i) => (w.street && i > 0 ? [i] : []));
    if (streetsAt.length > 0) {
      // Birden çok sokak yazıldıysa kapı sonuncusundadır: "Hukukçular Caddesi, Aydınlık Sk. 18"
      for (const at of streetsAt.reverse()) {
        const hits = await this.streetBefore(all, at, near, isLoose);
        this.keepNearest(kept, hits, door !== undefined);
        if (kept.length > 0) break;
      }
    } else {
      await this.searchUntyped(kept, all.slice(0, MAX_WORDS), { near, isLoose, door, wantsDoor });
    }
    if (kept.length === 0) return [];
    return door === undefined ? this.list(kept, wantsDoor) : this.locate(kept, door);
  }

  /**
   * Yazıda geçen il, ilçe, mahalle ya da köy: en çok kelimeyi açıklayanlar, yakını önce. İlçesi yazılmamış
   * "Yeni Mahalle" gibi adlarda hepsi döner. Sokak ve apartman adının son kelimesi yerleşim sayılmaz.
   */
  async findAreas(words: Word[], near?: LngLat): Promise<Area[]> {
    const isFree = (i: number) =>
      !words[i].street && !words[i].area && !BUILDING.test(words[i].text) &&
      !words[i + 1]?.street && !BUILDING.test(words[i + 1]?.text ?? '');
    const free = words.flatMap((_, i) => (isFree(i) ? [i] : []));
    let found: { row: Row; used: number[]; explained: number; isNamed: boolean; score: number }[] = [];
    let most = 0;
    for (const start of free) {
      for (let length = 1; length <= MAX_AREA_WORDS && free.includes(start + length - 1); length++) {
        const own = Array.from({ length }, (_, i) => start + i);
        const type = words[start + length];
        const key = keyOf(own.map((i) => words[i]));
        // "yenimahalle" bitişik de yazılır.
        const joined = key.match(/^(.{2,})mahalle(si)?$/)?.[1];
        const isNamed = type?.area === true || joined !== undefined;
        const rows = (await this.rows(key, false)).filter((row) => !isNamed || !/^il/.test(row.kind));
        // "Yeni Mahalle" Ankara'nın Yenimahalle ilçesi de olabilir.
        if (joined) rows.push(...(await this.rows(joined, false)), ...(await this.rows(key, false)).filter((row) => /^il/.test(row.kind)));
        else if (isNamed) rows.push(...(await this.rows(key + type.text, false)));
        for (const row of rows) {
          if (!isPlace(row.kind) || row.isShort) continue;
          const parts = fold(`${row.hood} ${row.area}`).split(/[^a-z0-9]+/);
          const used = [...own, ...free.filter((i) => !own.includes(i) && parts.some((p) => p.startsWith(words[i].text)))];
          const distance = near ? distanceM(near, [row.lon, row.lat]) / 1000 : 0;
          const isGuess = !isNamed && used.length === 1 && /^(mahalle|koy)$/.test(row.kind);
          if (isGuess && distance > GUESSED_AREA_KM) continue;
          const explained = used.length + (isNamed ? 1.5 : 0);
          if (explained < most) continue;
          most = explained;
          // Türü yazılmışsa büyüklük değil yakınlık belirler: yoksa uzaktaki ilçe yandaki mahalleyi geçer.
          const headStart = isNamed ? 0 : (HEAD_START_KM[row.kind] ?? 0);
          found.push({ row, used, explained, isNamed, score: headStart - distance });
        }
      }
    }
    found = found.filter(({ explained }) => explained === most).sort((a, b) => b.score - a.score);
    if (found.length > 1 && found[0].isNamed) {
      // Yazılan il ya da ilçede bu adda kayıtlı mahalle yoksa il ya da ilçenin kendisi geçerlidir.
      const city = await this.cityIn(words, free.filter((i) => !found[0].used.includes(i)));
      if (city) return [{ ...city, used: [...found[0].used, ...city.used] }];
    }
    // Türü yazılmamışsa tek bir yer kastedilir: "osmangazi" ilçedir, aynı adlı mahalleler değil.
    if (!found[0]?.isNamed) found.splice(1);
    // Aynı mahalle iki adla kayıtlı olabilir: "Yeni Mahallesi", "Yeni Mahalle Mahallesi".
    const isSame = (a: Row, b: Row) =>
      a.area === b.area && distanceM([a.lon, a.lat], [b.lon, b.lat]) < SAME_AREA_M;
    found = found.filter(({ row }, i) => !found.slice(0, i).some((other) => isSame(other.row, row)));
    return found.map(({ row, used }) => ({ ...hitOf(row), kind: row.kind as Area['kind'], used }));
  }

  /** Bu kelimelerden il ya da ilçe adı olan; sokak ve apartman adının parçası olan kelime sayılmaz. */
  private async cityIn(words: Word[], indexes: number[]): Promise<Area | undefined> {
    for (const i of indexes) {
      const next = words.slice(i).find((w) => w.street || w.area || BUILDING.test(w.text));
      if (next && !next.area) continue;
      const rows = (await this.rows(words[i].text, false)).filter((row) => /^il/.test(row.kind) && !row.isShort);
      const row = rows.find(({ kind }) => kind === 'il') ?? rows[0];
      if (row) return { ...hitOf(row), kind: row.kind as Area['kind'], used: [i] };
    }
    return undefined;
  }

  /** Adı bu kelimeler olan apartman, site ve plazalar */
  async findBuildings(words: string[]): Promise<AddressHit[]> {
    const rows = await this.rows(words.join(''), false, true);
    return rows.filter(({ kind, isShort }) => kind === 'bina' && !isShort).map((row) => hitOf(row));
  }

  /**
   * Türü yazılmış sokak: adı türden hemen öncedir, uzunu önce denenir. Kalan kelimelerden mahalleyi, ilçeyi
   * ya da ili en çok tutan satırlar kalır; "Onat Plaza" gibi adreste geçmeyenler aramayı bozmaz.
   */
  private async streetBefore(words: Word[], at: number, near: LngLat | undefined, isLoose: boolean): Promise<Found[]> {
    const from = words.slice(0, at).findLastIndex((w) => w.street || w.area) + 1;
    let otherKind: Found[] = [];
    for (let start = Math.max(from, at - MAX_STREET_WORDS); start < at; start++) {
      const rows = await (isLoose ? this.looseRows : this.rows).call(this, keyOf(words.slice(start, at)), false);
      const streets = rows.filter((row) => isStreet(row.kind));
      const rest = [...words.slice(0, start), ...words.slice(at + 1)].filter((w) => !w.street && !w.area);
      const sameKind = bestPlaced(streets.filter((row) => row.kind === words[at].street), rest, near, isLoose);
      if (sameKind.length > 0) return sameKind;
      // "Cadde" diye bilinen yer haritada sokak olabilir.
      if (otherKind.length === 0) otherKind = bestPlaced(streets, rest, near, isLoose);
    }
    return otherKind;
  }

  private async searchUntyped(
    kept: Found[],
    words: Word[],
    { near, isLoose, door, wantsDoor }: { near?: LngLat; isLoose: boolean; door?: number; wantsDoor: boolean },
  ) {
    const areaAt = words.findLastIndex((w) => w.area);
    // Tür yazıldıysa ad ondan hemen öncedir; yazılmadıysa her kelime grubu denenir, uzunu önce.
    const endAt = areaAt > 0 ? areaAt : undefined;
    for (let length = endAt ?? words.length; length > 0; length--) {
      const hits: Found[] = [];
      const starts = endAt === undefined
        ? Array.from({ length: words.length - length + 1 }, (_, i) => i)
        : [endAt - length];
      for (const start of starts) {
        const end = start + length;
        const name = words.slice(start, end);
        if (name.some((w) => w.area)) continue;
        const rest = [...words.slice(0, start), ...words.slice(end)].filter((w) => !w.area);
        const key = keyOf(name);
        // Son kelime yazılıyor olabilir; numara ya da tür geldiyse ad tamamlanmıştır.
        const isTyping = end === words.length && door === undefined && !wantsDoor;
        const rows = (await (isLoose ? this.looseRows(key, isTyping) : this.rows(key, isTyping)))
          .filter((row) => endAt === undefined || !isStreet(row.kind));
        // Türü belli olmayan yazıda kalan kelimelerin hepsi tutmalı; yoksa işletme adları adres sanılır.
        hits.push(...bestPlaced(rows, rest, near, isLoose).filter(({ matched }) =>
          matched === rest.length || (endAt !== undefined && rest.length > 0)));
      }
      this.keepNearest(kept, hits, door !== undefined);
      if (kept.length >= (door === undefined ? ENOUGH_HITS : 1)) break;
    }
  }

  /** Yakından uzağa ekler; aynı sokağın parçaları bir kez alınır. */
  private keepNearest(kept: Found[], hits: Found[], hasDoor: boolean) {
    const score = ({ row, distance }: Found) =>
      distance - (hasDoor ? Math.min(30, row.doorCount) : (HEAD_START_KM[row.kind] ?? 0));
    for (const hit of hits.sort((a, b) => score(a) - score(b))) {
      if (kept.length === MAX_HITS) break;
      if (!kept.some(({ row }) => isRepeat(row, hit.row))) kept.push(hit);
    }
  }

  /** Numara yazılmadı: bulunanlar, en yakın yerleşimin sokakları, "no:" yazıldıysa ilk sokağın kapıları. */
  private async list(kept: Found[], wantsDoor: boolean): Promise<AddressHit[]> {
    const rows = kept.map(({ row }) => row);
    const settlement = rows.find(({ streetCount }) => streetCount > 0);
    if (settlement && (wantsDoor || settlement === rows[0])) {
      for (const street of await this.streetsOf(settlement, MAX_HITS)) {
        if (!rows.some((row) => isRepeat(row, street))) rows.push(street);
      }
    }
    const hits = rows.map((row) => hitOf(row));
    const at = rows.findIndex(({ doorCount }) => doorCount > 0);
    if (!wantsDoor || at < 0) return hits;
    const doors = (await this.doors(rows[at])).slice(0, rows.length === 1 ? MAX_DOORS : FEW_DOORS);
    hits.splice(at + 1, 0, ...doors.map((point) => doorHit(rows[at], point)));
    return hits;
  }

  private async locate(kept: Found[], door: number): Promise<AddressHit[]> {
    const found: { hit: AddressHit; row: Row; rank: number }[] = [];
    for (const { row, distance } of kept) {
      const at = row.doorCount > 0 ? locateDoor(await this.doors(row), door) : undefined;
      const precision = at ? (at.exact ? 'door' : 'near') : isStreet(row.kind) ? 'street' : 'area';
      const position: LngLat = at ? [at.lon, at.lat] : [row.lon, row.lat];
      found.push({
        hit: { ...hitOf(row), name: `${row.name} No: ${door}`, position, precision },
        row,
        rank: distance + LESS_CERTAIN_KM[precision],
      });
    }
    found.sort((a, b) => a.rank - b.rank);
    const [{ row: best }] = found;
    const hits = found.map(({ hit }) => hit);
    // Numara yazılıyor olabilir: "no:1" → 1, 10, 11, 12 …
    const longer = best.doorCount > 0
      ? (await this.doors(best)).filter(([no]) => no !== door && String(no).startsWith(String(door)))
      : [];
    hits.splice(1, 0, ...longer.slice(0, FEW_DOORS).map((point) => doorHit(best, point)));
    // Köy ya da mahallede bu numaranın bulunduğu sokaklar
    for (const street of await this.streetsOf(best, MAX_STREETS_READ)) {
      if (hits.length >= MAX_HITS) break;
      if (street.doorCount === 0) continue;
      const point = (await this.doors(street)).find(([no]) => no === door);
      if (point) hits.push(doorHit(street, point));
    }
    return hits;
  }

  private async streetsOf({ firstStreet, streetCount }: Row, limit: number): Promise<Row[]> {
    if (this.streetsAt === undefined || streetCount === 0) return [];
    const count = Math.min(limit, streetCount);
    const bytes = (await this.read(this.streetsAt + firstStreet * 4, count * 4)).slice();
    const streets: Row[] = [];
    for (const at of new Int32Array(bytes.buffer)) {
      const lines = await this.block(Math.floor(at / ROWS_PER_BLOCK));
      streets.push(this.parse(lines[at % ROWS_PER_BLOCK]));
    }
    return streets;
  }

  private async doors({ firstDoor, doorCount, lat, lon }: Row): Promise<DoorPoint[]> {
    const bytes = (await this.read(this.doorsAt + firstDoor * 6, doorCount * 6)).slice();
    const values = new Int16Array(bytes.buffer);
    return Array.from({ length: doorCount }, (_, i) => [
      values[i * 3], lat + values[i * 3 + 1] / SCALE, lon + values[i * 3 + 2] / SCALE,
    ]);
  }

  /** Anahtarı eşit olan, isTyping ise key ile başlayan satırlar; kısa adlar tam adlarıyla. */
  private async rows(key: string, isTyping: boolean, hasBuildings = false): Promise<Row[]> {
    if (key === '' || (isTyping && key.length < MIN_PREFIX)) return [];
    const isMatch = (candidate: string) => (isTyping ? candidate.startsWith(key) : candidate === key);
    const found: Row[] = [];
    const fullNames = new Set<string>();
    const first = this.firstBlock(key);
    for (let b = first; b < this.keys.length; b++) {
      if (b > first && !isMatch(this.keys[b])) break;
      if (isTyping && b - first >= MAX_PREFIX_BLOCKS) break;
      for (const line of await this.block(b)) {
        if (!isMatch(keyIn(line))) continue;
        const fullName = fullNameIn(line);
        // Binalar yalnızca istenince: "saray" araması apartmanlarla dolmasın.
        if (fullName === undefined) {
          if (hasBuildings || !isBuilding(line)) found.push(this.parse(line));
        } else if (fullNames.size < MAX_FULL_NAMES && !isMatch(fullName)) fullNames.add(fullName);
      }
    }
        for (const fullName of fullNames) {
      for (const line of await this.linesOf(fullName)) found.push({ ...this.parse(line), isShort: true });
    }
    return found;
  }

  /** Tam adı bu olan satırlar; kısa ad kayıtları izlenmez. */
  private async linesOf(key: string): Promise<string[]> {
    const lines: string[] = [];
    const first = this.firstBlock(key);
    for (let b = first; b < this.keys.length && (b === first || this.keys[b] === key); b++) {
      lines.push(...(await this.block(b)).filter((l) => keyIn(l) === key && fullNameIn(l) === undefined));
    }
    return lines;
  }

  /** Bir harfi yanlış yazılmış ad: düzeltilmiş yazımlardan dosyada bulunanlar. */
  private async looseRows(key: string, isTyping: boolean): Promise<Row[]> {
    const exact = await this.rows(key, isTyping);
    if (exact.length > 0 || key.length < MIN_LOOSE || /^\d/.test(key)) return exact;
    const byBlock = new Map<number, string[]>();
    for (const spelling of oneEditSpellings(key)) {
      const b = this.firstBlock(spelling);
      // Yazım iki bloğun sınırındaysa sonraki blokta başlar.
      for (const at of this.keys[b + 1]?.startsWith(spelling) ? [b, b + 1] : [b]) {
        byBlock.set(at, [...(byBlock.get(at) ?? []), spelling]);
      }
    }
    const known = new Set<string>();
    for (const [b, spellings] of byBlock) {
      const keys = (await this.block(b)).map(keyIn);
      for (const spelling of spellings) {
        if (keys.some((k) => (isTyping ? k.startsWith(spelling) : k === spelling))) known.add(spelling);
      }
    }
    const found: Row[] = [];
    for (const spelling of known) found.push(...(await this.rows(spelling, isTyping)));
    return found;
  }

  /** İlk anahtarı key'den küçük olan son blok: aranan satırlar onun içinde başlayabilir. */
  private firstBlock(key: string): number {
    let low = 0;
    let high = this.keys.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.keys[middle] < key) low = middle + 1;
      else high = middle;
    }
    return Math.max(0, low - 1);
  }

  private async block(b: number): Promise<string[]> {
    const rows =
      this.cache.get(b) ??
      new TextDecoder().decode(await this.read(this.index[b * 2], this.index[b * 2 + 1])).split('\n');
    this.cache.delete(b);
    this.cache.set(b, rows);
    if (this.cache.size > MAX_CACHED_BLOCKS) this.cache.delete(this.cache.keys().next().value!);
    return rows;
  }

  private parse(line: string): Row {
    const [, kind, name, hood, area, lat, lon, firstDoor, doorCount, firstStreet, streetCount] = line.split('\t');
    return {
      kind: kind as Kind, name, hood, area: this.areas[Number(area)] ?? '',
      lat: Number(lat) / SCALE, lon: Number(lon) / SCALE,
      firstDoor: Number(firstDoor), doorCount: Number(doorCount),
      firstStreet: Number(firstStreet ?? 0), streetCount: Number(streetCount ?? 0),
    };
  }
}

const keyIn = (line: string) => line.slice(0, line.indexOf('\t'));
/** "hilmi⇥=⇥tunalihilmi": kısa ad kaydı */
const isBuilding = (line: string) => line.startsWith('bina\t', line.indexOf('\t') + 1);
const fullNameIn = (line: string) => /^[^\t]*\t=\t(.*)$/.exec(line)?.[1];

const isRepeat = (a: Row, b: Row) =>
  a.name === b.name && distanceM([a.lon, a.lat], [b.lon, b.lat]) < SAME_STREET_M;

const hitOf = ({ kind, name, hood, area, lat, lon }: Row): AddressHit => ({
  isStreet: isStreet(kind),
  name, detail: [hood, area].filter(Boolean).join(', '), position: [lon, lat],
});
const doorHit = (row: Row, [no, lat, lon]: DoorPoint): AddressHit => ({
  ...hitOf(row), name: `${row.name} No: ${no}`, position: [lon, lat], precision: 'door',
});

/** Adın dışındaki kelimelerden en çoğunu tutan satırlar: "bağdat caddesi kadıköy" → Kadıköy'deki */
function bestPlaced(rows: Row[], rest: Word[], near: LngLat | undefined, isLoose: boolean): Found[] {
  const found = rows.map((row) => {
    const isInArea = rest.length > 0 && countMatches(fold(row.area), rest, isLoose) > 0;
    return {
      row,
      matched: countMatches(fold(`${row.hood} ${row.area} ${row.name}`), rest, isLoose),
      distance:
        (near ? distanceM(near, [row.lon, row.lat]) / 1000 : 0) -
        (isInArea ? NAMED_AREA_KM : 0) + (row.isShort ? SHORT_NAME_KM : 0),
    };
  });
  const most = Math.max(0, ...found.map(({ matched }) => matched));
  return found.filter(({ matched }) => matched === most);
}

function countMatches(place: string, rest: Word[], isLoose: boolean): number {
  const parts = place.split(/[^a-z0-9]+/);
  return rest.filter(({ text }) =>
    parts.some(
      (part) =>
        part.startsWith(text) ||
        (isLoose && text.length >= MIN_LOOSE &&
          [-1, 0, 1].some((extra) => isOneEditAway(text, part.slice(0, text.length + extra)))),
    )).length;
}
