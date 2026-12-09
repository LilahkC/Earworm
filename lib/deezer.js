// Audio clips. Spotify no longer returns 30-second previews to new apps, so each Spotify
// track is matched on Deezer's public API (by ISRC first, then by artist + title) to get
// a 30 s MP3 preview. Deezer preview URLs are signed and expire after ~15 minutes, so the
// game re-fetches a fresh URL right before each round.
import { sleep, shuffle, cleanTitle, trackKey, sameSong, sameArtist, baseTitle, BLOCK, spreadOffsets, blockPages } from './util.js';
import { isJapanese, toEnglish } from './names.js';

const API = 'https://api.deezer.com';

// Deezer allows ~50 requests / 5 s. Stay under it and keep concurrency modest.
const WINDOW_MS = 5000;
const MAX_PER_WINDOW = 40;
const MAX_ACTIVE = 6;
const stamps = [];
let active = 0;

async function acquire() {
  for (;;) {
    const now = Date.now();
    while (stamps.length && now - stamps[0] > WINDOW_MS) stamps.shift();
    if (stamps.length < MAX_PER_WINDOW && active < MAX_ACTIVE) {
      stamps.push(now);
      active++;
      return;
    }
    await sleep(stamps.length >= MAX_PER_WINDOW ? WINDOW_MS - (now - stamps[0]) + 20 : 40);
  }
}

/** Raw call: returns Deezer's JSON, including its { error } object, or null on network failure. */
async function dzRaw(path, attempt = 0) {
  await acquire();
  let body;
  try {
    const res = await fetch(API + path, { signal: AbortSignal.timeout(8000) });
    body = await res.json();
  } catch {
    body = null;
  } finally {
    active--;
  }
  if (body?.error?.code === 4 && attempt < 3) {
    // quota exceeded: back off and retry
    await sleep(1500 * (attempt + 1));
    return dzRaw(path, attempt + 1);
  }
  return body;
}

async function dz(path) {
  const body = await dzRaw(path);
  return body?.error ? null : body;
}

const cache = new Map(); // track.key -> { deezerId, preview } | null

/** Find a playable 30 s preview for a track. Returns { deezerId, preview } or null. */
export async function resolvePreview(track) {
  if (track.deezerId && track.preview) return { deezerId: track.deezerId, preview: track.preview };
  if (track.deezerId) {
    // Deezer songs listed without a clip URL (e.g. a user's favorites): ask for it by id.
    const url = await freshPreview(track.deezerId).catch(() => null);
    if (url) return { deezerId: track.deezerId, preview: url };
  }
  if (cache.has(track.key)) return cache.get(track.key);

  let hit = null;
  if (track.isrc) {
    const t = await dz(`/2.0/track/isrc:${encodeURIComponent(track.isrc)}`);
    if (t?.id && t.preview) hit = { deezerId: t.id, preview: t.preview };
  }
  if (!hit) {
    const artist = track.artists[0];
    const title = cleanTitle(track.title);
    const strict = `artist:"${artist.replace(/"/g, '')}" track:"${title.replace(/"/g, '')}"`;
    for (const q of [strict, `${artist} ${title}`]) {
      const r = await dz(`/search?q=${encodeURIComponent(q)}&limit=8`);
      const c = (r?.data || []).find((x) => x.preview && sameSong(x.title, track.title) && sameArtist(x.artist?.name, artist));
      if (c) {
        hit = { deezerId: c.id, preview: c.preview };
        break;
      }
    }
  }
  cache.set(track.key, hit);
  return hit;
}

/** A freshly signed preview URL for a Deezer track id. */
export async function freshPreview(deezerId) {
  const t = await dz(`/track/${encodeURIComponent(deezerId)}`);
  return t?.preview || null;
}

let chart = { at: 0, tracks: [] };

/** Deezer's global top tracks, used as a no-login source and as extra wrong answers. */
export async function chartTracks() {
  if (Date.now() - chart.at < 10 * 60 * 1000 && chart.tracks.length) return chart.tracks;
  const r = await dz('/chart/0/tracks?limit=100');
  const tracks = (r?.data || []).filter((t) => t.preview).map((t) => normalizeDeezerTrack(t)).filter(Boolean);
  if (tracks.length) chart = { at: Date.now(), tracks };
  return tracks;
}

// ---------------------------------------------------------------- Deezer libraries (no login)
// Deezer's public API exposes public profiles, their playlists (including "Loved tracks",
// Deezer's liked songs) and any public playlist or album, without any account or app key.

export function normalizeDeezerTrack(t, fallbackImage = null) {
  if (!t?.id || !t.title || !t.artist?.name || t.readable === false) return null;
  return {
    key: trackKey(t.title, t.artist.name),
    title: t.title,
    artists: [t.artist.name],
    album: t.album?.title || '',
    image: t.album?.cover_xl || t.album?.cover_big || fallbackImage,
    isrc: t.isrc || null,
    spotifyId: null,
    deezerId: t.id,
    preview: t.preview || null,
    durationMs: t.duration ? t.duration * 1000 : null,
  };
}

// ---------------------------------------------------------------- pasted Spotify links, no Spotify app
// A Spotify song page carries link-preview tags (what chat apps read to show a link card):
// title, artist, album, cover, length. No login and no Spotify app request needed. Deezer
// then adds the 30-second clip, found by artist + title.

let previewActive = 0;
const metaTag = (html, attr, name) => {
  const m = html.match(new RegExp(`<meta[^>]+${attr}="${name}"[^>]+content="([^"]*)"`, 'i')) || html.match(new RegExp(`<meta[^>]+content="([^"]*)"[^>]+${attr}="${name}"`, 'i'));
  return m ? decodeEntities(m[1]) : null;
};
const decodeEntities = (s) =>
  s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));

async function spotifyLinkPreview(id) {
  while (previewActive >= 4) await sleep(30);
  previewActive++;
  try {
    const res = await fetch(`https://open.spotify.com/track/${encodeURIComponent(id)}`, {
      signal: AbortSignal.timeout(8000),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; EarwormLinkPreview/1.0)', 'Accept-Language': 'en-US,en;q=0.9' },
    });
    if (!res.ok || !res.body) return null;
    // The tags are in the page's <head>: stop reading once it's done.
    let html = '';
    const decoder = new TextDecoder();
    for await (const chunk of res.body) {
      html += decoder.decode(chunk, { stream: true });
      if (html.includes('</head>') || html.length > 400_000) break;
    }
    const title = metaTag(html, 'property', 'og:title');
    const artist = metaTag(html, 'name', 'music:musician_description') || metaTag(html, 'property', 'og:description')?.split(' · ')[0];
    if (!title || !artist) return null;
    const album = metaTag(html, 'property', 'og:description')?.split(' · ')[1] || '';
    const seconds = Number(metaTag(html, 'name', 'music:duration'));
    return { title, artist, album, image: metaTag(html, 'property', 'og:image'), durationMs: seconds ? seconds * 1000 : null };
  } catch {
    return null;
  } finally {
    previewActive--;
  }
}

/** Songs for pasted Spotify track ids, without any Spotify login. Ids that can't be read are skipped. */
export async function lookupSpotifyIdsPublicly(ids) {
  const found = await Promise.all(
    ids.map(async (id) => {
      const s = await spotifyLinkPreview(id);
      if (!s) return null;
      const track = { key: trackKey(s.title, s.artist), title: s.title, artists: [s.artist], album: s.album, image: s.image, isrc: null, spotifyId: id, durationMs: s.durationMs };
      // Add the clip now when Deezer has it; songs without one still work for Spotify players.
      const clip = await resolvePreview(track).catch(() => null);
      return clip ? { ...track, ...clip } : track;
    }),
  );
  return found.filter(Boolean);
}

const artistCache = new Map(); // normalized artist name -> Promise<track[]>

/**
 * Up to 100 popular songs by the same artist as `track` (public, no login), used for hard
 * wrong answers. The artist is found through the song itself on Deezer (its Deezer id, or the
 * song found by artist + title), so names written differently (Kenshi Yonezu / 米津玄師) still
 * match; a plain name search is the last resort. Songs come back labelled with the artist name
 * the game shows, so a wrong answer never stands out by its spelling. Failed look-ups (Deezer
 * busy, network) aren't remembered: the next game tries again.
 */
export function artistTracks(track) {
  const name = track.artists?.[0];
  if (!name) return Promise.resolve([]);
  const key = name.toLowerCase();
  if (!artistCache.has(key)) {
    const job = (async () => {
      let failed = false;
      const call = async (path) => {
        const body = await dzRaw(path);
        if (!body || body.error?.code === 4) failed = true; // network / Deezer busy: don't remember the miss
        return body?.error ? null : body;
      };
      let artistId = null;
      let deezerId = track.deezerId;
      if (!deezerId) deezerId = (await resolvePreview(track).catch(() => null))?.deezerId;
      // Japanese names: Deezer often lists the artist under the English name only.
      const names = [name];
      if (!deezerId && isJapanese(name)) {
        const english = await toEnglish(name).catch(() => name);
        if (english !== name) {
          names.push(english);
          deezerId = (await resolvePreview({ ...track, artists: [english], key: trackKey(track.title, english) }).catch(() => null))?.deezerId;
        }
      }
      if (deezerId) artistId = (await call(`/track/${encodeURIComponent(deezerId)}`))?.artist?.id || null;
      for (const n of names) {
        if (artistId) break;
        const r = await call(`/search/artist?limit=5&q=${encodeURIComponent(n)}`);
        artistId = (r?.data || []).find((a) => sameArtist(a.name, n))?.id || null;
      }
      const top = artistId ? await call(`/artist/${artistId}/top?limit=100`) : null;
      const raw = [...(top?.data || [])];
      // Small artists: few popular songs, so also read a few of their albums.
      const distinct = new Set(raw.filter((t) => t.artist?.id === artistId).map((t) => baseTitle(t.title)));
      if (artistId && distinct.size < 6) {
        const albums = await call(`/artist/${artistId}/albums?limit=10`);
        for (const al of (albums?.data || []).slice(0, 4)) {
          const songs = await call(`/album/${al.id}/tracks?limit=50`);
          for (const t of songs?.data || []) raw.push({ ...t, artist: t.artist || { id: artistId }, album: { title: al.title, cover_xl: al.cover_xl } });
        }
      }
      const tracks = raw
        // Top songs include collaborations credited to someone else: keep only this artist's own.
        .filter((t) => t.artist?.id === artistId)
        .map((t) => normalizeDeezerTrack(t))
        .filter(Boolean)
        .map((t) => ({ ...t, artists: [name], key: trackKey(t.title, name) }));
      if (failed && !tracks.length) artistCache.delete(key);
      return tracks;
    })().catch(() => {
      artistCache.delete(key);
      return [];
    });
    artistCache.set(key, job);
  }
  return artistCache.get(key);
}

const LINK = /deezer\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(profile|playlist|album|track)\/(\d+)/i;
const SHORT = /https?:\/\/(?:link\.deezer\.com|deezer\.page\.link|dzr\.page\.link)\/[^\s"'<>]+/i;

/** What a pasted Deezer link points to: { kind: 'profile'|'playlist'|'album'|'track', id } or null. */
export async function parseDeezerLink(text) {
  const s = String(text || '');
  const direct = s.match(LINK);
  if (direct) return { kind: direct[1].toLowerCase(), id: direct[2] };
  // Links shared from the Deezer app are short links that redirect to the real page.
  const short = s.match(SHORT)?.[0];
  if (!short) return null;
  try {
    const res = await fetch(short, { redirect: 'follow', signal: AbortSignal.timeout(8000) });
    const hit = res.url.match(LINK) || (await res.text()).slice(0, 200_000).match(LINK);
    return hit ? { kind: hit[1].toLowerCase(), id: hit[2] } : null;
  } catch {
    return null;
  }
}

const picture = (o) => o?.picture_xl || o?.picture_big || o?.picture_medium || o?.cover_xl || o?.cover_big || null;

/** A public profile and its playlists ("Loved tracks" first). */
export async function deezerProfile(id) {
  const user = await dzRaw(`/user/${encodeURIComponent(id)}`);
  if (!user || user.error) return { error: 'That Deezer profile wasn’t found. Copy the link from your profile page.' };
  const lists = await dzRaw(`/user/${encodeURIComponent(id)}/playlists?limit=100`);
  const playlists = (lists?.data || [])
    .filter((p) => p.nb_tracks > 0)
    .map((p) => ({ id: String(p.id), kind: 'playlist', name: p.is_loved_track ? 'Loved tracks' : p.title, total: p.nb_tracks, image: picture(p), loved: !!p.is_loved_track }))
    .sort((a, b) => b.loved - a.loved);
  return { profile: { id: String(user.id), name: user.name, image: picture(user) }, playlists };
}

/** Name, size and cover of a public playlist or album. */
export async function deezerCollection(kind, id) {
  const c = await dzRaw(`/${kind}/${encodeURIComponent(id)}`);
  if (!c || c.error) return { error: `That Deezer ${kind} wasn’t found, or it’s private.` };
  return { id: String(c.id), kind, name: c.title, total: c.nb_tracks ?? c.tracks?.data?.length ?? 0, image: picture(c), loved: !!c.is_loved_track };
}

/** A whole playlist or album, one page of 100 at a time (for "who has this song"). */
export async function* deezerPages(kind, id, { cap = 2000, image = null } = {}) {
  let index = 0;
  while (index < cap) {
    const page = await dzRaw(`/${kind}/${encodeURIComponent(id)}/tracks?limit=100&index=${index}`);
    if (!page || page.error || !page.data?.length) return;
    yield page.data.map((t) => normalizeDeezerTrack(t, image)).filter(Boolean);
    if (!page.next) return;
    index += page.data.length;
  }
}

/** One page of a playlist or album, in order, to look through it in the lobby: { songs, next, total }. */
export async function deezerListPage(kind, id, index = 0, image = null) {
  const i = Math.max(0, Math.floor(Number(index)) || 0);
  const page = await dzRaw(`/${kind}/${encodeURIComponent(id)}/tracks?limit=100&index=${i}`);
  if (!page || page.error) throw new Error(page?.error?.message || 'Deezer didn’t answer');
  const data = page.data || [];
  const songs = data.map((t) => normalizeDeezerTrack(t, image)).filter(Boolean);
  return { songs, next: page.next && data.length ? i + data.length : null, total: page.total ?? songs.length };
}

/** Songs of a playlist or album (paged, capped). Longer lists are sampled from random pages across the whole list. */
export async function deezerCollectionTracks(kind, id, { max = 500, image = null } = {}) {
  const out = [];
  const path = (index) => `/${kind}/${encodeURIComponent(id)}/tracks?limit=100&index=${index}`;
  const add = (page) => {
    for (const t of page.data || []) {
      const n = normalizeDeezerTrack(t, image);
      if (n) out.push(n);
    }
  };
  const first = await dzRaw(path(0));
  if (!first || first.error) throw new Error(first?.error?.message || 'Deezer didn’t answer');
  add(first);
  const total = first.total ?? 0;
  const size = first.data?.length || 100;
  if (total <= max || !first.next) {
    let index = size;
    let next = first.next;
    while (next && out.length < max) {
      const page = await dzRaw(path(index));
      if (!page || page.error || !page.data?.length) break;
      add(page);
      next = page.next;
      index += page.data.length;
    }
    return out.slice(0, max);
  }
  // Bigger than max: blocks of 50 spread over the whole list. The first page is dropped: keeping
  // it would put the same (newest) songs in every game.
  out.length = 0;
  // Every song has the same chance (a block near the end goes on from the beginning).
  const blocks = Math.max(1, Math.floor(max / BLOCK));
  const seen = new Set();
  const requests = spreadOffsets(total, blocks).flatMap((start) => blockPages(start, total));
  const pages = await Promise.all(requests.map(([index, n]) => dzRaw(`/${kind}/${encodeURIComponent(id)}/tracks?limit=${n}&index=${index}`)));
  for (const page of pages) {
    if (!page || page.error) continue;
    for (const t of page.data || []) {
      const n = normalizeDeezerTrack(t, image);
      if (n && !seen.has(n.deezerId)) {
        seen.add(n.deezerId);
        out.push(n);
      }
    }
  }
  return out.slice(0, max);
}
