import crypto from 'node:crypto';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const uid = (bytes = 16) => crypto.randomBytes(bytes).toString('base64url');

export function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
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

/** Same song, ignoring "(feat. …)", "- Remastered" and punctuation. */
export function sameSong(a, b) {
  const x = norm(cleanTitle(a));
  const y = norm(cleanTitle(b));
  return !!x && !!y && (x === y || x.startsWith(y) || y.startsWith(x));
}

export function sameArtist(a, b) {
  const x = norm(a);
  const y = norm(b);
  return !!x && !!y && (x === y || x.includes(y) || y.includes(x));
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

/**
 * Shuffle where an item with weight 10 is as likely to come up as ten items with weight 1.
 * Used for songs read from a sample of a long list: each stands for the ones that weren't read.
 */
export function weightedShuffle(list, weightOf) {
  return list
    .map((x) => ({ x, at: Math.log(Math.random()) / Math.max(1, weightOf(x)) }))
    .sort((a, b) => b.at - a.at)
    .map(({ x }) => x);
}

/**
 * Where each block starts: one random point inside each equal part of the list, so a game mixes
 * every period. Every song has the same chance to be read: a block that starts near the end of
 * the list goes on from its beginning (see blockPages). (Before, a block had to fit inside its
 * part, so the songs at the edges of each part were rarely or never read.)
 */
export function spreadOffsets(total, blocks = 4) {
  const span = total / blocks; // ≥ BLOCK: smaller lists are read whole
  return Array.from({ length: blocks }, (_, i) => Math.floor((i + Math.random()) * span) % total);
}

/** The requests for one block of `size` songs from `start` ([offset, count] pairs), wrapping past the end. */
export function blockPages(start, total, size = BLOCK) {
  const first = Math.min(size, total - start);
  return first < size ? [[start, first], [0, size - first]] : [[start, size]];
}
