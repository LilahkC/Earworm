import crypto from 'node:crypto';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const uid = (bytes = 16) => crypto.randomBytes(bytes).toString('base64url');

let dice = null; // random bits from the system, a handful at a time
let rolled = 0;
/**
 * A random number from 0 to 1 (1 excluded), like Math.random(), but straight from the computer's
 * own source of randomness: no seed that a launch, or a game, could have in common with another.
 */
export function random() {
  if (!dice || rolled >= dice.length) {
    dice = crypto.getRandomValues(new Uint32Array(512));
    rolled = 0;
  }
  return ((dice[rolled++] >>> 5) * 2 ** 26 + (dice[rolled++] >>> 6)) / 2 ** 53;
}

export function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Lowercase, strip Latin accents and punctuation: "Beyoncé & JAY-Z" -> "beyonce and jay z".
 * Letters of every alphabet are kept ("夜に駆ける" stays itself): before, Japanese titles came
 * out empty, so all of an artist's Japanese songs looked like one single song.
 */
export function norm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .normalize('NFC') // recompose が, ぱ…
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** "Song (feat. X) - 2011 Remaster" -> "Song" */
export function cleanTitle(t) {
  return String(t || '')
    .replace(/\s*[([](feat|ft|with)\.?\s[^)\]]*[)\]]/gi, '')
    .replace(/\s*[([][^)\]]*\b(feat|ft|remaster(ed)?|edit|version|ver|size|remix|mix|live|mono|stereo|from|soundtrack|ost)\b[^)\]]*[)\]]/gi, '') // "(TV Size)", "(Short Ver.)" too
    .replace(/\s+-\s+.*\b(remaster(ed)?|version|edit|mix|live|mono|stereo|from|radio|single|deluxe|bonus)\b.*$/i, '')
    .trim();
}

/** "Song ft. Someone" / "Song feat. Someone" → "Song" (bracketed ones: cleanTitle). */
export const withoutFeat = (title) => String(title || '').replace(/\s+(?:feat\.?|ft\.)\s.*$/i, '') || title;

/** A song's title without any bracketed note or "ft. …", to tell "Pilé", "Pilé (Gospel)" and "Pilé ft. X" are the same song. */
export function baseTitle(t) {
  return norm(withoutFeat(cleanTitle(t)).replace(/\s*[([][^)\]]*[)\]]/g, '')) || norm(t);
}

/** A title in romaji without what changes from one writer to the next: "Kyōhan" and "Kyohan", "Shiwa Awase" and "Shiwaawase (Live)". */
export const romajiKey = (title) => baseTitle(title).replace(/ /g, '').replace(/ou/g, 'o').replace(/([aeiou])\1+/g, '$1');

/** Identity used to dedupe the same song across libraries (different releases share a key). */
export function trackKey(title, artist) {
  return `${norm(cleanTitle(title))}|${norm(artist)}`;
}

/**
 * Spotify track object -> our track shape. Returns null for episodes / local files / unavailable items.
 * Read with market=from_token, Spotify says whether the song can be played in the user's country
 * (greyed out in the app: removed from the catalog, region-locked…): `unplayable` marks those.
 */
export function normalizeSpotifyTrack(t) {
  if (!t || t.is_local || (t.type && t.type !== 'track') || !t.name || !t.artists?.length) return null;
  const artists = t.artists.map((a) => a.name).filter(Boolean);
  if (!artists.length) return null;
  return {
    key: trackKey(t.name, artists[0]),
    title: t.name,
    artists,
    album: t.album?.name || '',
    image: t.album?.images?.[0]?.url || null,
    isrc: t.external_ids?.isrc || null,
    spotifyId: t.id || null,
    durationMs: t.duration_ms || null,
    ...(t.is_playable === false || t.restrictions?.reason ? { unplayable: true } : {}),
  };
}

/** A title without what follows " - ", ":", "/" or "~": "Hero ~希望の歌~" → "Hero". */
const beforeSubtitle = (t) => norm(withoutFeat(cleanTitle(t)).split(/\s[-–—|]\s|\s[-–—](?=\S)|\s*[:：/~〜～]/)[0]);

/**
 * Same song, ignoring "(feat. …)", "- Remastered" and punctuation. One title may have a subtitle
 * or a note in brackets that the other doesn't, but "Stay" isn't "Stay Tonight".
 */
export function sameSong(a, b) {
  const x = norm(cleanTitle(a));
  const y = norm(cleanTitle(b));
  if (!x || !y) return false;
  return x === y || baseTitle(a) === baseTitle(b) || beforeSubtitle(a) === y || x === beforeSubtitle(b);
}

const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;

/**
 * Same artist, also when one name has more in it ("Daft Punk feat. Pharrell"). Only as whole words,
 * and never a single letter: "-M-" is "m" here, and was found in "Lamp", "Minnie" and "M. Pokora".
 * Names written without spaces between words (Japanese…) can start or end anywhere.
 */
export function sameArtist(a, b) {
  const [short, long] = [norm(a), norm(b)].sort((x, y) => x.length - y.length);
  if (!short) return false;
  if (short === long) return true;
  if (short.length < 2) return false;
  return NO_SPACES.test(short) ? long.includes(short) : ` ${long} `.includes(` ${short} `);
}

/**
 * Spotify track ids from pasted text. Copying songs in the Spotify desktop app or web player
 * (Ctrl+A, Ctrl+C) gives one "https://open.spotify.com/track/<id>" link per line.
 */
export function extractTrackIds(text) {
  const ids = new Set();
  const re = /(?:open\.spotify\.com\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?(?:embed\/)?track\/|spotify:track:)([A-Za-z0-9]{22})/g;
  for (const m of String(text || '').matchAll(re)) ids.add(m[1]);
  return [...ids];
}

/** The id of a Spotify playlist link (or spotify:playlist: address) in a text, or null. */
export const spotifyPlaylistId = (text) => spotifyPlaylistIds(text)[0] || null;

/** Every playlist in a pasted text, once each. A one-line box glues the links together: that's fine too. */
export function spotifyPlaylistIds(text) {
  const found = String(text || '').matchAll(/(?:open\.spotify\.com\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?(?:embed\/)?(?:user\/[^/\s]+\/)?playlist\/|spotify:playlist:)([A-Za-z0-9]{22})/g);
  return [...new Set([...found].map((m) => m[1]))];
}

const CODE_LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';
export function roomCode(taken) {
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)];
    if (!taken.has(c)) return c;
  }
}

export function cleanName(name) {
  return String(name || '').replace(/\s+/g, ' ').trim().slice(0, 20);
}

// ---------------------------------------------------------------- sampling big lists
// A game reads a few blocks of songs from each big list (Spotify, Deezer) instead of all of it.
export const BLOCK = 50;
const DECKS_MAX = 500; // lists whose deck is remembered (see spreadOffsets)

/**
 * Shuffle where an item with weight 10 is as likely to come up as ten items with weight 1.
 * Used for songs read from a sample of a long list: each stands for the ones that weren't read.
 */
export function weightedShuffle(list, weightOf) {
  return list
    .map((x) => ({ x, at: Math.log(random()) / Math.max(1, weightOf(x)) }))
    .sort((a, b) => b.at - a.at)
    .map(({ x }) => x);
}

/**
 * A line where some items may come back at any time (`returns`): each keeps the place it got in
 * `drawn` (the whole list, shuffled), and `others` fill the rest in their own order. So it comes
 * up as often as any item of the whole list would, however many of the others are waiting.
 */
export function withReturning(drawn, others, returns) {
  const line = [...others];
  drawn.forEach((x, i) => { if (returns(x)) line.splice(i, 0, x); });
  return line;
}

/**
 * Where each block starts: one random point inside each equal part of the list, so a game mixes
 * every period. Every song has the same chance to be read: a block that starts near the end of
 * the list goes on from its beginning (see blockPages). (Before, a block had to fit inside its
 * part, so the songs at the edges of each part were rarely or never read.)
 *
 * Like a deck of cards, so the next game reads other songs: the list is cut in blocks from a
 * random point, and each call deals one block from each part, never the same twice, until the
 * deck is used up (or the list changed size). Then it's cut again from another point.
 *
 * `decks` is a Map that remembers each list's deck between games, and `key` the list in it.
 */
export function spreadOffsets(total, blocks = 4, decks = new Map(), key = '') {
  let deck = decks.get(key);
  if (!deck?.deals.length || deck.total !== total || deck.blocks !== blocks) {
    const cut = Math.floor(random() * total);
    const perPart = Math.floor(total / BLOCK / blocks); // ≥ 1: smaller lists are read whole
    const parts = Array.from({ length: blocks }, (_, i) => shuffle(Array.from({ length: perPart }, (_, j) => (cut + (i * perPart + j) * BLOCK) % total)));
    deck = { total, blocks, deals: Array.from({ length: perPart }, (_, n) => parts.map((starts) => starts[n])) };
  }
  decks.delete(key); // back at the end: the lists used longest ago are forgotten first
  decks.set(key, deck);
  if (decks.size > DECKS_MAX) decks.delete(decks.keys().next().value);
  return deck.deals.pop();
}

/** The requests for one block of `size` songs from `start` ([offset, count] pairs), wrapping past the end. */
export function blockPages(start, total, size = BLOCK) {
  const first = Math.min(size, total - start);
  return first < size ? [[start, first], [0, size - first]] : [[start, size]];
}
