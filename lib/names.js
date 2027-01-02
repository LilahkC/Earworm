// Japanese artist names → English, for the answer choices, reveals and tracklist.
//  1. MusicBrainz (free public music database): the artist's English name, or else its
//     romanized name ("Utada, Hikaru" → "Hikaru Utada").
//  2. Names written only in kana: romanized here if MusicBrainz has nothing (あいみょん → Aimyon).
// Answers are remembered in .data/artist-names.json, so each name is looked up only once ever.
import fs from 'node:fs';
import path from 'node:path';
import { sleep } from './util.js';
import { DATA_DIR, KUROMOJI_DICT } from './paths.js';

const JAPANESE = /[぀-ヿ㐀-䶿一-鿿ｦ-ﾟ]/;
const LATIN = /^[\p{Script=Latin}\p{N}\p{P}\p{Zs}\p{S}]+$/u;
export const isJapanese = (s) => JAPANESE.test(s || '');

const FILE = path.join(DATA_DIR, '.data', 'artist-names.json');
const known = new Map();
try {
  for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(FILE, 'utf8')))) known.set(k, v);
} catch { /* first run */ }

let saveTimer = null;
function remember(name, english) {
  known.set(name, english);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      fs.writeFileSync(FILE, JSON.stringify(Object.fromEntries(known), null, 1));
    } catch { /* not critical */ }
  }, 1000);
  saveTimer.unref?.();
}

// MusicBrainz allows about one request per second per client: queue them.
let queue = Promise.resolve();
let last = 0;
function musicBrainz(url) {
  const run = queue.then(async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const wait = last + 1100 - Date.now();
      if (wait > 0) await sleep(wait);
      last = Date.now();
      const res = await fetch(url, { headers: { 'User-Agent': 'Earworm/1.0 (multiplayer music quiz)', Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
      if (res.status === 503) {
        await sleep(1500 * (attempt + 1)); // busy / rate limited: back off
        continue;
      }
      return res.ok ? res.json() : null;
    }
    return null;
  });
  queue = run.catch(() => null);
  return run;
}

function fromMusicBrainz(artist, name) {
  if (!artist || artist.score < 90) return null;
  const aliases = artist.aliases || [];
  const english = aliases.find((a) => a.locale === 'en' && a.primary) || null;
  if (english && LATIN.test(english.name)) return english.name;
  const sort = artist['sort-name'];
  if (sort && LATIN.test(sort)) {
    // "Utada, Hikaru" → "Hikaru Utada" for people; groups are sorted under their own name
    const m = artist.type === 'Person' && sort.match(/^([^,]+),\s*(.+)$/);
    return m ? `${m[2]} ${m[1]}` : sort;
  }
  const anyEnglish = aliases.find((a) => (a.locale === 'en' || a.type === 'Artist name') && LATIN.test(a.name));
  return anyEnglish?.name || (LATIN.test(artist.name) && artist.name !== name ? artist.name : null);
}

const pending = new Map();

/** The English name of an artist (unchanged if it isn't Japanese or nothing better is found). */
export function toEnglish(name) {
  if (!isJapanese(name)) return Promise.resolve(name);
  if (known.has(name)) return Promise.resolve(known.get(name));
  if (!pending.has(name)) {
    pending.set(
      name,
      (async () => {
        let english = null;
        try {
          const q = encodeURIComponent(`artist:"${name.replace(/"/g, '')}"`);
          const r = await musicBrainz(`https://musicbrainz.org/ws/2/artist/?query=${q}&fmt=json&limit=3`);
          const exact = (r?.artists || []).find((a) => a.name === name || (a.aliases || []).some((x) => x.name === name));
          english = fromMusicBrainz(exact || r?.artists?.[0], name);
        } catch { /* offline or busy */ }
        english ||= romanizeKana(name);
        if (!english) english = await toRomaji(name).catch(() => null); // kanji names MusicBrainz doesn't know
        if (english) remember(name, english);
        pending.delete(name);
        return english || name;
      })(),
    );
  }
  return pending.get(name);
}

/** Already-known English name, without waiting. */
export const knownEnglish = (name) => known.get(name) || null;

/**
 * The name another service writes in Latin letters for a Japanese one (Deezer's
 * "Ikuno Dictus (CV: Masumi Tazawa)" for "イクノディクタス (CV. 田澤茉純)"): the name players see,
 * so the right answer's artist is written like the others.
 */
export function learnEnglish(name, english) {
  if (isJapanese(name) && english && LATIN.test(english) && !isJapanese(english) && known.get(name) !== english) remember(name, english);
}

// ---------------------------------------------------------------- Japanese titles → romaji (original)
// Kanji can only be read with a dictionary: kuroshiro + kuromoji (loaded on first use, ~1 s).

let kuro = null;
function kuroshiro() {
  kuro ||= (async () => {
    const K = (await import('kuroshiro')).default;
    const A = (await import('kuroshiro-analyzer-kuromoji')).default;
    const Kuroshiro = K.default || K;
    const Analyzer = A.default || A;
    const k = new Kuroshiro();
    await k.init(new Analyzer({ dictPath: KUROMOJI_DICT }));
    return k;
  })().catch((e) => {
    kuro = null;
    throw e;
  });
  return kuro;
}

const PARTICLES = new Set(['ni', 'no', 'wa', 'ga', 'wo', 'o', 'to', 'de', 'e', 'mo', 'ka', 'ya', 'yo', 'ne', 'na']);
const titleCase = (s) =>
  s.split(' ').map((w, i) => (i > 0 && PARTICLES.has(w.toLowerCase()) ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');

async function toRomaji(text) {
  const k = await kuroshiro();
  const r = (await k.convert(text, { to: 'romaji', mode: 'spaced', romajiSystem: 'hepburn' }))
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.!?:;)\]」』])/g, '$1')
    .replace(/([(\[「『])\s+/g, '$1')
    .trim();
  return r && !isJapanese(r) ? titleCase(r) : null;
}

const titleCache = new Map();
/** "夜に駆ける" → "Yoru ni Kakeru (夜に駆ける)"; anything without Japanese is returned as is. */
export function romanizeTitle(text) {
  if (!isJapanese(text)) return Promise.resolve(text);
  if (!titleCache.has(text)) {
    titleCache.set(
      text,
      toRomaji(text)
        .then((r) => r || romanizeKana(text)) // words the dictionary can't read ("らびゅー")
        .then((r) => (r && r !== text ? `${r} (${text})` : text))
        .catch(() => {
          titleCache.delete(text); // dictionary not available this time: try again later
          return text;
        }),
    );
  }
  return titleCache.get(text);
}

/** The title in Latin letters only ("Yoru ni Kakeru"), or null when it can't be read. */
export async function plainRomaji(text) {
  const romaji = (await romanizeTitle(text)).replace(` (${text})`, '');
  return isJapanese(romaji) ? null : romaji;
}

// ---------------------------------------------------------------- kana → romaji (Hepburn)

const KANA = {
  あ: 'a', い: 'i', う: 'u', え: 'e', お: 'o', か: 'ka', き: 'ki', く: 'ku', け: 'ke', こ: 'ko', さ: 'sa', し: 'shi', す: 'su', せ: 'se', そ: 'so',
  た: 'ta', ち: 'chi', つ: 'tsu', て: 'te', と: 'to', な: 'na', に: 'ni', ぬ: 'nu', ね: 'ne', の: 'no', は: 'ha', ひ: 'hi', ふ: 'fu', へ: 'he', ほ: 'ho',
  ま: 'ma', み: 'mi', む: 'mu', め: 'me', も: 'mo', や: 'ya', ゆ: 'yu', よ: 'yo', ら: 'ra', り: 'ri', る: 'ru', れ: 're', ろ: 'ro', わ: 'wa', を: 'o', ん: 'n',
  が: 'ga', ぎ: 'gi', ぐ: 'gu', げ: 'ge', ご: 'go', ざ: 'za', じ: 'ji', ず: 'zu', ぜ: 'ze', ぞ: 'zo', だ: 'da', ぢ: 'ji', づ: 'zu', で: 'de', ど: 'do',
  ば: 'ba', び: 'bi', ぶ: 'bu', べ: 'be', ぼ: 'bo', ぱ: 'pa', ぴ: 'pi', ぷ: 'pu', ぺ: 'pe', ぽ: 'po', ゔ: 'vu',
  ぁ: 'a', ぃ: 'i', ぅ: 'u', ぇ: 'e', ぉ: 'o',
};
const SMALL_Y = { ゃ: 'ya', ゅ: 'yu', ょ: 'yo' };

/** Kana-only names to romaji ("あいみょん" → "Aimyon"); null if the name has kanji. */
export function romanizeKana(name) {
  const hira = [...name].map((ch) => {
    const c = ch.charCodeAt(0);
    return c >= 0x30a1 && c <= 0x30f6 ? String.fromCharCode(c - 0x60) : ch; // katakana → hiragana
  });
  if (hira.some((ch) => /[㐀-䶿一-鿿]/.test(ch))) return null;
  let out = '';
  for (let i = 0; i < hira.length; i++) {
    const ch = hira[i];
    const next = hira[i + 1];
    if (ch === 'っ' || ch === 'ッ') {
      const r = KANA[next] || '';
      out += r ? (r.startsWith('ch') ? 't' : r[0]) : '';
      continue;
    }
    if (ch === 'ー') {
      out += out.slice(-1).match(/[aeiou]/) ? out.slice(-1) : '';
      continue;
    }
    if (ch === '・' || ch === '　') {
      out += ' ';
      continue;
    }
    const base = KANA[ch];
    if (base && SMALL_Y[next]) {
      // きゃ → kya, しゃ → sha, ちゃ → cha, じゃ → ja
      const y = SMALL_Y[next];
      out += /^(sh|ch|j)/.test(base) ? base.replace(/i$/, '') + y.slice(1) : base.replace(/i$/, '') + y;
      i++;
      continue;
    }
    out += base ?? ch;
  }
  out = out.replace(/[。、]/g, '').trim();
  if (!out || isJapanese(out)) return null;
  return out.replace(/(^|\s)(\p{L})/gu, (m, s, l) => s + l.toUpperCase());
}
