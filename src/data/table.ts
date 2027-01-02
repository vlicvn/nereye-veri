import { distanceM, type LngLat } from '../lib/geo.ts';

/** Enleme göre sıralı, salt okunur nokta tablosu. Sütunlar yalnızca gerektiğinde ayrıştırılır. */
export type Table = { lat: Int32Array; lon: Int32Array; rows: string[] };
export type Bounds = [west: number, south: number, east: number, north: number];

const SCALE = 1e5;

/** Dosya satırlarından ("enlem⇥boylam⇥sütun…") tablo kurar. */
export function tableFrom(unsorted: string[]): Table {
  const latOf = (row: string) => parseInt(row, 10);
  const rows = [...unsorted].sort((a, b) => latOf(a) - latOf(b));
  const lat = new Int32Array(rows.length);
  const lon = new Int32Array(rows.length);
  rows.forEach((row, i) => {
    const firstTab = row.indexOf('\t');
    lat[i] = Number(row.slice(0, firstTab));
    lon[i] = Number(row.slice(firstTab + 1, row.indexOf('\t', firstTab + 1)));
  });
  return { lat, lon, rows };
}

export const positionAt = (table: Table, i: number): LngLat => [
  table.lon[i] / SCALE,
  table.lat[i] / SCALE,
];

/** Koordinatlardan sonraki sütunlar. */
export const columnsAt = (table: Table, i: number): string[] => table.rows[i].split('\t').slice(2);

export function forEachInBounds(table: Table, bounds: Bounds, visit: (index: number) => void) {
  const [west, south, east, north] = bounds.map((v) => v * SCALE);
  let lo = 0;
  let hi = table.lat.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (table.lat[mid] < south) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < table.lat.length && table.lat[i] <= north; i++) {
    if (table.lon[i] >= west && table.lon[i] <= east) visit(i);
  }
}

/**
 * Haritada üst üste yığılmasın diye görünümü hücrelere böler, hücre başına en çok perCell satır
 * verir. Satırlar dosyadaki sırasıyla gelir: bir bölgenin en bilinen yerleri önce.
 */
export function sampleRows(rows: string[], bounds: Bounds, grid: number, perCell: number): string[] {
  const [west, south, east, north] = bounds.map((v) => v * SCALE);
  const counts = new Uint32Array(grid * grid);
  return rows.filter((row) => {
    const lat = parseInt(row, 10);
    const lon = parseInt(row.slice(row.indexOf('\t') + 1), 10);
    if (lat < south || lat > north || lon < west || lon > east) return false;
    const x = Math.min(grid - 1, Math.floor(((lon - west) / (east - west)) * grid));
    const y = Math.min(grid - 1, Math.floor(((lat - south) / (north - south)) * grid));
    return counts[y * grid + x]++ < perCell;
  });
}

export function boundsAround([lon, lat]: LngLat, radiusM: number): Bounds {
  const dLat = radiusM / 111195;
  const dLon = dLat / Math.cos((lat * Math.PI) / 180);
  return [lon - dLon, lat - dLat, lon + dLon, lat + dLat];
}

/** Yarıçap içindeki en yakın count nokta, yakından uzağa. */
export function nearestTo(
  table: Table,
  center: LngLat,
  radius: number,
  count: number,
): { index: number; distance: number }[] {
  const found: { index: number; distance: number }[] = [];
  forEachInBounds(table, boundsAround(center, radius), (index) => {
    const distance = distanceM(center, positionAt(table, index));
    if (distance <= radius) found.push({ index, distance });
  });
  return found.sort((a, b) => a.distance - b.distance).slice(0, count);
}
