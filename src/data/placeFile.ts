import type { Bounds } from './table.ts';

/** scripts/place-file.mjs'in yazdığı dosyayı, yalnızca istenen bölgenin bloklarıyla okur. */
export type ReadBytes = (offset: number, length: number) => Promise<Uint8Array>;

const PREFIX_BYTES = 8;
const FIELDS = 6;
const SCALE = 1e5;
/** Bellekte tutulan en çok blok (~10 KB'lık parçalar) */
const MAX_CACHED_BLOCKS = 400;
/** Arası bundan kısa olan bloklar tek okumada alınır. */
const MAX_GAP_BYTES = 16384;
const MAX_READ_BYTES = 262144;

export class PlaceFile {
  readonly release: number;
  private readonly cache = new Map<number, string[]>();
  private readonly read: ReadBytes;
  private readonly layers: Record<string, [first: number, count: number]>;
  private readonly index: Int32Array;

  private constructor(
    read: ReadBytes,
    header: { release: number; layers: Record<string, [number, number]> },
    index: Int32Array,
  ) {
    this.read = read;
    this.release = header.release;
    this.layers = header.layers;
    this.index = index;
  }

  static async open(read: ReadBytes): Promise<PlaceFile> {
    const prefix = await read(0, PREFIX_BYTES);
    if (String.fromCharCode(...prefix.subarray(0, 4)) !== 'NAVP') throw new Error('Yer dosyası bozuk');
    const jsonLength = new DataView(prefix.buffer, prefix.byteOffset).getUint32(4, true);
    const header = JSON.parse(new TextDecoder().decode(await read(PREFIX_BYTES, jsonLength)));
    const blocks = Math.max(
      ...Object.values(header.layers as Record<string, [number, number]>).map(([a, n]) => a + n),
    );
    // slice: Int32Array 4'ün katı bir başlangıç ister.
    const bytes = (await read(PREFIX_BYTES + jsonLength, blocks * FIELDS * 4)).slice();
    return new PlaceFile(read, header, new Int32Array(bytes.buffer));
  }

  has(layer: string): boolean {
    return layer in this.layers;
  }

  /** Alanlardan en az birine değen blokların satırları; alan dışı satırlar da içerebilir. */
  async rows(layer: string, areas: Bounds[]): Promise<string[]> {
    const wanted = this.blocksIn(layer, areas);
    const missing = wanted.filter((b) => !this.cache.has(b));
    const fresh = new Map<number, string[]>();
    for (let i = 0; i < missing.length; ) {
      const start = this.offsetOf(missing[i]);
      let end = start + this.lengthOf(missing[i]);
      let next = i + 1;
      while (
        next < missing.length &&
        this.offsetOf(missing[next]) - end <= MAX_GAP_BYTES &&
        this.offsetOf(missing[next]) + this.lengthOf(missing[next]) - start <= MAX_READ_BYTES
      ) {
        end = this.offsetOf(missing[next]) + this.lengthOf(missing[next]);
        next++;
      }
      const bytes = await this.read(start, end - start);
      for (; i < next; i++) {
        const at = this.offsetOf(missing[i]) - start;
        const text = new TextDecoder().decode(bytes.subarray(at, at + this.lengthOf(missing[i])));
        fresh.set(missing[i], text.split('\n'));
      }
    }
    const result = wanted.flatMap((b) => fresh.get(b) ?? this.cache.get(b) ?? []);
    for (const b of wanted) {
      // Son kullanılan sona geçer; en eskiler baştan silinir.
      const rows = fresh.get(b) ?? this.cache.get(b);
      this.cache.delete(b);
      if (rows) this.cache.set(b, rows);
    }
    for (const b of this.cache.keys()) {
      if (this.cache.size <= MAX_CACHED_BLOCKS) break;
      this.cache.delete(b);
    }
    return result;
  }

  private offsetOf = (block: number) => this.index[block * FIELDS + 4];
  private lengthOf = (block: number) => this.index[block * FIELDS + 5];

  private blocksIn(layer: string, areas: Bounds[]): number[] {
    const range = this.layers[layer];
    if (!range) return [];
    const scaled = areas.map((bounds) => bounds.map((v) => v * SCALE));
    const { index } = this;
    const found: number[] = [];
    for (let b = range[0]; b < range[0] + range[1]; b++) {
      const at = b * FIELDS;
      const touches = scaled.some(
        ([west, south, east, north]) =>
          index[at] <= north && index[at + 2] >= south && index[at + 1] <= east && index[at + 3] >= west,
      );
      if (touches) found.push(b);
    }
    return found;
  }
}
