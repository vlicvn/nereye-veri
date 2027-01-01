import { distanceM, type LngLat } from '../lib/geo.ts';
import {
  fold, keyOf, locateDoor, parseAddress, type DoorPoint, type StreetType, type Word,
} from '../lib/address.ts';
import type { ReadBytes } from './placeFile.ts';

/** scripts/address-file.mjs'in yazdığı dosyada ada göre arar; yalnızca ilgili bloklar okunur. */
type Kind = StreetType | 'yol' | 'il' | 'ilce' | 'mahalle' | 'koy';
type Row = {
  kind: Kind;
  name: string;
  hood: string;
  area: string;
  lat: number;
  lon: number;
  firstDoor: number;
  doorCount: number;
};
export type AddressHit = {
  name: string;
  detail: string;
  position: LngLat;
  /** Kapı istendiyse ne kadar kesin olduğu; istenmediyse yok */
  precision?: 'door' | 'near' | 'street' | 'area';
};

const PREFIX_BYTES = 8;
const SCALE = 1e5;
const MAX_CACHED_BLOCKS = 200;
/** Yazması sürerken "a…" gibi kısa başlangıçların okuyacağı en çok blok */
const MAX_PREFIX_BLOCKS = 24;
const MIN_PREFIX = 3;
const MAX_WORDS = 9;
const MAX_HITS = 6;
/** Aynı sokağın mahalle mahalle bölünmüş parçaları listede bir kez çıkar. */
const SAME_STREET_M = 1500;
/** Yazılan ilçe veya il, aynı adlı bir mahalleden önce gelir. */
const NAMED_AREA_KM = 500;
const isStreet = (kind: Kind) => !/^(il|ilce|mahalle|koy)$/.test(kind);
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
  private readonly cache = new Map<number, string[]>();

  private constructor(
    read: ReadBytes,
    header: { release: number; areas: string[]; doorsAt: number },
    index: Int32Array,
    keys: string[],
  ) {
    this.read = read;
    this.release = header.release;
    this.areas = header.areas;
    this.doorsAt = header.doorsAt;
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

  /** Adres yazımını çözer, sokağı veya yerleşimi bulur, istenmişse kapıyı yerleştirir. */
  async search(query: string, near?: LngLat): Promise<AddressHit[]> {
    const { words: all, door } = parseAddress(query);
    const words = all.slice(0, MAX_WORDS);
    const streetAt = words.findLastIndex((w) => w.street);
    const areaAt = words.findLastIndex((w) => w.area);
    // Tür yazıldıysa ad ondan hemen öncedir; yazılmadıysa her kelime grubu denenir, uzunu önce.
    const endAt = streetAt > 0 ? streetAt : areaAt > 0 ? areaAt : undefined;
    const typed = streetAt > 0 ? words[streetAt].street : undefined;
    for (let length = endAt ?? words.length; length > 0; length--) {
      const hits: { row: Row; distance: number }[] = [];
      const starts = endAt === undefined
        ? Array.from({ length: words.length - length + 1 }, (_, i) => i)
        : [endAt - length];
      for (const start of starts) {
        const end = start + length;
        const name = words.slice(start, end);
        if (name.some((w) => w.street || w.area)) continue;
        const rest = [...words.slice(0, start), ...words.slice(end)].filter((w) => !w.street && !w.area);
        // Son kelime yazılıyor olabilir; numara ya da tür geldiyse ad tamamlanmıştır.
        const isTyping = end === words.length && door === undefined;
        for (const row of await this.rows(keyOf(name), isTyping)) {
          if (typed ? row.kind !== typed : endAt !== undefined && isStreet(row.kind)) continue;
          if (!matches(fold(`${row.hood} ${row.area} ${row.name}`), rest)) continue;
          const isInArea = rest.length > 0 && matches(fold(row.area), rest);
          const distance =
            (near ? distanceM(near, [row.lon, row.lat]) / 1000 : 0) - (isInArea ? NAMED_AREA_KM : 0);
          hits.push({ row, distance });
        }
      }
      if (hits.length > 0) return this.rank(hits, door);
    }
    return [];
  }

  private async rank(
    hits: { row: Row; distance: number }[],
    door?: number,
  ): Promise<AddressHit[]> {
    const score = ({ row, distance }: { row: Row; distance: number }) =>
      distance - (door === undefined ? (HEAD_START_KM[row.kind] ?? 0) : Math.min(30, row.doorCount));
    const kept: { row: Row; distance: number }[] = [];
    for (const { row, distance } of hits.sort((a, b) => score(a) - score(b))) {
      if (kept.length === MAX_HITS) break;
      const isRepeat = kept.some(
        ({ row: k }) =>
          k.name === row.name && distanceM([k.lon, k.lat], [row.lon, row.lat]) < SAME_STREET_M,
      );
      if (!isRepeat) kept.push({ row, distance });
    }
    const found: { hit: AddressHit; rank: number }[] = [];
    for (const { row, distance } of kept) {
      const place = { name: row.name, detail: [row.hood, row.area].filter(Boolean).join(', ') };
      const center: LngLat = [row.lon, row.lat];
      if (door === undefined) {
        found.push({ hit: { ...place, position: center }, rank: found.length });
        continue;
      }
      const at = row.doorCount > 0 ? locateDoor(await this.doors(row), door) : undefined;
      const precision = at ? (at.exact ? 'door' : 'near') : isStreet(row.kind) ? 'street' : 'area';
      found.push({
        hit: {
          ...place,
          name: `${row.name} No: ${door}`,
          position: at ? [at.lon, at.lat] : center,
          precision,
        },
        rank: distance + LESS_CERTAIN_KM[precision],
      });
    }
    return found.sort((a, b) => a.rank - b.rank).map(({ hit }) => hit);
  }

  private async doors({ firstDoor, doorCount, lat, lon }: Row): Promise<DoorPoint[]> {
    const bytes = (await this.read(this.doorsAt + firstDoor * 6, doorCount * 6)).slice();
    const values = new Int16Array(bytes.buffer);
    return Array.from({ length: doorCount }, (_, i) => [
      values[i * 3], lat + values[i * 3 + 1] / SCALE, lon + values[i * 3 + 2] / SCALE,
    ]);
  }

  /** Anahtarı eşit olan, isTyping ise key ile başlayan satırlar. */
  private async rows(key: string, isTyping: boolean): Promise<Row[]> {
    if (key === '' || (isTyping && key.length < MIN_PREFIX)) return [];
    const isMatch = (candidate: string) => (isTyping ? candidate.startsWith(key) : candidate === key);
    // İlk anahtarı key'den küçük olan son blok: aranan satırlar onun içinde başlayabilir.
    let low = 0;
    let high = this.keys.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.keys[middle] < key) low = middle + 1;
      else high = middle;
    }
    const found: Row[] = [];
    const first = Math.max(0, low - 1);
    for (let b = first; b < this.keys.length; b++) {
      if (b > first && !isMatch(this.keys[b])) break;
      if (isTyping && b - first >= MAX_PREFIX_BLOCKS) break;
      for (const line of await this.block(b)) {
        if (isMatch(line.slice(0, line.indexOf('\t')))) found.push(this.parse(line));
      }
    }
    return found;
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
    const [, kind, name, hood, area, lat, lon, firstDoor, doorCount] = line.split('\t');
    return {
      kind: kind as Kind, name, hood, area: this.areas[Number(area)] ?? '',
      lat: Number(lat) / SCALE, lon: Number(lon) / SCALE,
      firstDoor: Number(firstDoor), doorCount: Number(doorCount),
    };
  }
}

/** Adın dışındaki kelimeler mahalle, ilçe ya da ilde geçmeli: "bağdat caddesi kadıköy" */
function matches(place: string, rest: Word[]): boolean {
  const parts = place.split(/[^a-z0-9]+/);
  return rest.every(({ text }) => parts.some((part) => part.startsWith(text)));
}
