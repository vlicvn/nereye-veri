/** Türkçe adres yazımını çözer. Hem uygulama hem scripts/build-addresses.mjs kullanır. */
export type StreetType = 'cadde' | 'sokak' | 'bulvar';
export type Word = { text: string; street?: StreetType; area?: boolean };
export type ParsedAddress = {
  words: Word[];
  /** Kapı numarası (harf ve daire ayrılmış): "No:39/C" → 39 */
  door?: number;
};

const LETTERS: Record<string, string> = {
  ı: 'i', İ: 'i', I: 'i', ş: 's', Ş: 's', ç: 'c', Ç: 'c', ğ: 'g', Ğ: 'g',
  ü: 'u', Ü: 'u', û: 'u', Û: 'u', ö: 'o', Ö: 'o', â: 'a', Â: 'a', î: 'i', Î: 'i',
};
/** Küçük harf ve Türkçe harfsiz yazım: "Şişli" → "sisli" */
export const fold = (text: string) =>
  text.replace(/[ıİIşŞçÇğĞüÜûÛöÖâÂîÎ]/g, (ch) => LETTERS[ch]).toLowerCase();

const STREET_WORDS: Record<string, StreetType> = {
  cadde: 'cadde', caddesi: 'cadde', cad: 'cadde', cadd: 'cadde', cd: 'cadde',
  sokak: 'sokak', sokagi: 'sokak', sok: 'sokak', sk: 'sokak',
  bulvar: 'bulvar', bulvari: 'bulvar', blv: 'bulvar', bulv: 'bulvar',
};
const AREA_WORDS = /^(mahalle|mahallesi|mah|mh|koy|koyu)$/;
const DOOR_WORDS = /^(no|numara|nu|num)$/;
const FLAT_WORDS = /^(d|daire|k|kat|blok)$/;
const isNumber = (token: string | undefined) => token !== undefined && /^\d/.test(token);

const tokensOf = (text: string) =>
  fold(text)
    .replace(/['’]/g, '')
    .replace(/(\d)\s*[/-]\s*(?=\d)/g, '$1-')
    .match(/\d+(?:-\d+)*(?:[/-]?[a-z])?(?![a-z0-9])|[a-z]+|\d+/g) ?? [];

/**
 * "Barbaros Mah. Begonya Sk. No:3/A Ataşehir" → kelimeler, türleri ve kapı numarası.
 * "no" yazılmadıysa sokak türünden sonraki ya da en sondaki sayı kapı numarası sayılır;
 * "1234 sokak" ise sokağın adıdır.
 */
export function parseAddress(text: string): ParsedAddress {
  const tokens = tokensOf(text);
  const words: Word[] = [];
  let door: number | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const next = tokens[i + 1];
    const namesStreet = next !== undefined && (next in STREET_WORDS || next === 'nolu');
    if (token === 'nolu' || (token === 'kapi' && DOOR_WORDS.test(next ?? ''))) continue;
    if (DOOR_WORDS.test(token) && isNumber(next)) {
      door = parseInt(next, 10);
      i++;
    } else if (door !== undefined && FLAT_WORDS.test(token) && (next === undefined || next.length < 4)) {
      i++;
    } else if (/^\d{5}$/.test(token) && !namesStreet && words.length > 0) {
      // posta kodu
    } else if (
      isNumber(token) && !namesStreet && door === undefined && words.length > 0 &&
      (words[words.length - 1].street || i === tokens.length - 1)
    ) {
      door = parseInt(token, 10);
    } else {
      words.push({ text: token, street: STREET_WORDS[token], area: AREA_WORDS.test(token) || undefined });
    }
  }
  return { words, door };
}

/** Yazılmakta olan ya da bir harfi yanlış tür: "cadd", "cadesi", "sokk" */
const TYPE_SPELLINGS: [string, Omit<Word, 'text'>][] = [
  ['caddesi', { street: 'cadde' }], ['cadde', { street: 'cadde' }],
  ['sokak', { street: 'sokak' }], ['sokagi', { street: 'sokak' }],
  ['bulvari', { street: 'bulvar' }], ['mahallesi', { area: true }], ['mahalle', { area: true }],
];
const MIN_TYPE_LETTERS = 4;

export type SearchQuery = ParsedAddress & {
  /** "no:" yazıldı, numara henüz yazılmadı */
  wantsDoor: boolean;
};

/** Arama kutusundaki yazı yarım olabilir; isLoose ise tür adındaki bir harflik hata da düzeltilir. */
export function parseQuery(text: string, isLoose = false): SearchQuery {
  const started = fold(text).replace(/[\s,]+(?:kapi\s*)?(?:n|no|nu|num|numara|numarasi|nolu)\s*[:.]?\s*$/, '');
  const wantsDoor = started !== '' && started !== fold(text);
  const { words, door } = parseAddress(wantsDoor ? started : text);
  return {
    door,
    wantsDoor: wantsDoor && door === undefined,
    words: words.map((word, i) => {
      if (i === 0 || word.street || word.area || word.text.length < MIN_TYPE_LETTERS) return word;
      const isLast = i === words.length - 1;
      const spelling = TYPE_SPELLINGS.find(
        ([name]) => (isLast && name.startsWith(word.text)) || (isLoose && isOneEditAway(word.text, name)),
      );
      return spelling ? { text: word.text, ...spelling[1] } : word;
    }),
  };
}

/** Tek harf fazla, eksik, yanlış ya da iki komşu harf yer değiştirmiş */
export function isOneEditAway(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const rest = (text: string, from: number) => text.slice(from);
  return (
    rest(a, i + 1) === rest(b, i + 1) || rest(a, i) === rest(b, i + 1) || rest(a, i + 1) === rest(b, i) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && rest(a, i + 2) === rest(b, i + 2))
  );
}

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz';
/** Bir harfi düzeltilmiş bütün yazımlar */
export function oneEditSpellings(key: string): string[] {
  const found = new Set<string>();
  for (let i = 0; i <= key.length; i++) {
    const [before, after] = [key.slice(0, i), key.slice(i)];
    if (after) found.add(before + after.slice(1));
    if (after.length > 1) found.add(before + after[1] + after[0] + after.slice(2));
    for (const letter of ALPHABET) {
      found.add(before + letter + after);
      if (after) found.add(before + letter + after.slice(1));
    }
  }
  found.delete(key);
  return [...found];
}

/** Boşluksuz anahtar: "Yeni Dodurga" ile "yenidodurga" aynıdır. */
export const keyOf = (words: Word[]) =>
  words.filter((w) => !w.street && !w.area).map((w) => w.text).join('');

export type DoorPoint = [door: number, lat: number, lon: number];

/** Kapının yeri: kayıtlıysa tam, değilse aynı sıradaki (tek/çift) komşu numaraların arası. */
export function locateDoor(
  doors: DoorPoint[],
  wanted: number,
): { lat: number; lon: number; exact: boolean } | undefined {
  let below: DoorPoint | undefined;
  let above: DoorPoint | undefined;
  for (const point of doors) {
    const [door, lat, lon] = point;
    if (door === wanted) return { lat, lon, exact: true };
    if ((door - wanted) % 2 !== 0) continue;
    if (door < wanted && door > (below?.[0] ?? -Infinity)) below = point;
    if (door > wanted && door < (above?.[0] ?? Infinity)) above = point;
  }
  if (below && above && above[0] - below[0] <= 40) {
    const t = (wanted - below[0]) / (above[0] - below[0]);
    return {
      lat: below[1] + t * (above[1] - below[1]),
      lon: below[2] + t * (above[2] - below[2]),
      exact: false,
    };
  }
  const closest = doors
    .filter(([door]) => Math.abs(door - wanted) <= 10)
    .sort((a, b) => Math.abs(a[0] - wanted) - Math.abs(b[0] - wanted))[0];
  return closest && { lat: closest[1], lon: closest[2], exact: false };
}

/** Yapıştırılan koordinat ya da harita bağlantısı: "39.92, 32.85", ".../@39.92,32.85,17z" */
export function parseCoordinates(text: string): [lon: number, lat: number] | undefined {
  const match = /(-?\d{1,2}\.\d{3,})\s*[,;\s]\s*(-?\d{1,3}\.\d{3,})/.exec(decodeURIComponentSafe(text));
  if (!match) return undefined;
  const [lat, lon] = [Number(match[1]), Number(match[2])];
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? [lon, lat] : undefined;
}

function decodeURIComponentSafe(text: string): string {
  return text.replace(/%2C/gi, ',').replace(/%20|\+/g, ' ');
}
