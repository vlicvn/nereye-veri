// Serbest yazılmış adreslerdeki ve yer adlarındaki apartman, site, plaza ve iş merkezi adlarını ayıklar:
// "149. Sk. No:2 Saray Apt B BL. K:1" → "Saray Apartmanı"
import { fold, keyOf, parseAddress } from '../src/lib/address.ts';

const TYPES = [
  [/^(apt|ap|apart(?:man|manı|mani)?)$/, 'Apartmanı'], [/^(sitesi|sit)$/, 'Sitesi'], [/^plaza(?:sı)?$/, 'Plaza'],
  [/^(rezidans|residence)$/, 'Residence'], [/^(iş ?merkezi|işmerkezi)$/, 'İş Merkezi'], [/^(iş ?hanı|işhanı)$/, 'İş Hanı'],
];
const MAX_WORDS = 3;
/** Adın önünde duran ve ada ait olmayan kelimeler */
const STOP = /^(mah\S*|mh|cad\S*|cd|sok\S*|sk|sokagi|blv|bulv\S*|bul|no|numara|kat|k|d|daire|blok|bl|a|b|c|ust\S*|alt\S*|yan\S*|kars\S*|arka\S*|on|onu|ici|merkez|mevkii|yolu|uzeri|ve|ile|koyu|ilce\S*|eski|tc|adsiz\S*)$/;
/** Tek başına ad olmayanlar: "Sanayi Sitesi" her şehirde var, yeri belirsiz */
const GENERIC = /^(oto|kucuk|san|sanayi|organize|toki|is|ticaret|carsi|pasaj|lojman\S*|kooperatif\S*|konut\S*|evleri|apart|otel|hotel|\d+)$/;

const titleCase = (s) =>
  s.toLocaleLowerCase('tr').replace(/(^|[\s.'’-])(\p{L})/gu, (_, a, b) => a + b.toLocaleUpperCase('tr'));

/** Yazıdaki binalar: [{ key, name }] */
export function buildingsIn(text) {
  const found = [];
  for (const part of text.replace(/([a-zçğıöşü])([A-ZÇĞİÖŞÜ])/gu, '$1 $2').split(/[,;:()/|+]|\s-\s|\.(?=\s|$)|\.(?=\p{L}{3})/u)) {
    const tokens = part.trim().split(/\s+/);
    for (let i = 1; i < tokens.length; i++) {
      const lower = (at) => (tokens[at] ?? '').toLocaleLowerCase('tr');
      const type = TYPES.find(([pattern]) => pattern.test(lower(i)) || pattern.test(`${lower(i)} ${lower(i + 1)}`))?.[1];
      if (!type) continue;
      let from = i;
      while (from > 0 && i - from < MAX_WORDS && !STOP.test(fold(tokens[from - 1])) && /^[\p{L}\d'’&]+$/u.test(tokens[from - 1])) from--;
      // Baştaki sayı kapı numarasıdır: "2 Saray Apt"
      while (from < i && /^\d/.test(tokens[from])) from++;
      const words = tokens.slice(from, i);
      if (words.length === 0 || words.every((w) => GENERIC.test(fold(w)))) continue;
      const key = keyOf(parseAddress(words.join(' ')).words.map((w) => ({ text: w.text })));
      if (key.length < 3) continue;
      found.push({ key, name: `${titleCase(words.join(' '))} ${type}` });
    }
  }
  return found;
}
