/** Verinin günü (20270104): OSM dosyasının tarihi OSM_DATE ile verilir; yoksa Overture sürümünün günü. */
export function dataRelease(overtureVersion) {
  const day = (text) => Number((text ?? '').replace(/\D/g, '').slice(0, 8));
  return Math.max(day(overtureVersion), day(process.env.OSM_DATE));
}
