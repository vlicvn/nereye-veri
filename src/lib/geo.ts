export type LngLat = [longitude: number, latitude: number];

const EARTH_RADIUS_M = 6371008.8;
const RAD = Math.PI / 180;

export function distanceM(a: LngLat, b: LngLat): number {
  const dLat = (b[1] - a[1]) * RAD;
  const dLon = (b[0] - a[0]) * RAD;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** a'dan b'ye pusula yönü (0–360). */
export function bearing(a: LngLat, b: LngLat): number {
  const dx = (b[0] - a[0]) * Math.cos(((a[1] + b[1]) / 2) * RAD);
  return (Math.atan2(dx, b[1] - a[1]) / RAD + 360) % 360;
}

/** p noktasından verilen yönde meters kadar ileri */
export function offsetPoint(p: LngLat, direction: number, meters: number): LngLat {
  const north = (meters * Math.cos(direction * RAD)) / EARTH_RADIUS_M / RAD;
  const east = (meters * Math.sin(direction * RAD)) / EARTH_RADIUS_M / RAD;
  return [p[0] + east / Math.cos(p[1] * RAD), p[1] + north];
}

/** İki yön arasındaki fark (0–180). */
export function angleBetween(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/** p noktasının a-b parçasına uzaklığı ve parça üzerindeki konumu (t: 0..1). */
export function projectToSegment(p: LngLat, a: LngLat, b: LngLat): { distance: number; t: number } {
  const kx = EARTH_RADIUS_M * RAD * Math.cos(p[1] * RAD);
  const ky = EARTH_RADIUS_M * RAD;
  const ax = (a[0] - p[0]) * kx;
  const ay = (a[1] - p[1]) * ky;
  const dx = (b[0] - a[0]) * kx;
  const dy = (b[1] - a[1]) * ky;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
  return { distance: Math.hypot(ax + t * dx, ay + t * dy), t };
}

/** Valhalla'nın sıkıştırılmış rota çizgisini açar (6 ondalık hassasiyet). */
export function decodePolyline(encoded: string, precision = 6): LngLat[] {
  const factor = 10 ** precision;
  const points: LngLat[] = [];
  let i = 0;
  let lat = 0;
  let lon = 0;
  const next = () => {
    let result = 0;
    let shift = 0;
    let byte: number;
    do {
      byte = encoded.charCodeAt(i++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < encoded.length) {
    lat += next();
    lon += next();
    points.push([lon / factor, lat / factor]);
  }
  return points;
}

export function formatDistance(m: number): string {
  // Yuvarlanınca 1000 m ve 10,0 km çıkmasın.
  if (m < 995) return `${Math.round(m / 10) * 10} m`;
  const km = m / 1000;
  return `${km < 9.95 ? km.toFixed(1).replace('.', ',') : Math.round(km)} km`;
}

export function formatDuration(seconds: number): string {
  const min = Math.max(1, Math.round(seconds / 60));
  return min < 60 ? `${min} dk` : `${Math.floor(min / 60)} sa ${min % 60} dk`;
}

export function formatClock(at: number): string {
  const time = new Date(at);
  return [time.getHours(), time.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':');
}

/** from anından (verilmezse şimdi) seconds sonra saatin kaç olacağı. */
export const formatArrival = (seconds: number, from = Date.now()) => formatClock(from + seconds * 1000);

/** Gece yarısını geçen varışta gün de yazar: "00:20 (+1 gün)" */
export function formatArrivalDay(seconds: number, from = Date.now(), now = Date.now()): string {
  const midnight = (at: number) => new Date(at).setHours(0, 0, 0, 0);
  const days = Math.round((midnight(from + seconds * 1000) - midnight(now)) / 86400000);
  return `${formatArrival(seconds, from)}${days > 0 ? ` (+${days} gün)` : ''}`;
}
