// The blend: merge every contributor's songs into one play order.
//
//  - Songs are deduped across libraries by title + main artist, and each song remembers
//    who it came from ("owners"). A song two friends both have is a "shared" song.
//  - Each contributor gets an equal share of the rounds (round-robin over per-person
//    shuffled buckets), so someone with 3,000 liked songs doesn't drown out someone with 40.
//  - With preferShared, songs found in 2+ libraries go first (up to maxShared of them).
import { shuffle, weightedShuffle, norm } from './util.js';

const RECENT_SONGS = 30; // artists among the last songs heard wait their turn (see pickBalanced)

const artistOf = (e) => norm(e.artists?.[0] || '');

/**
 * Choose the songs for a game so every contributor gets an equal share of the rounds,
 * whatever the size of their library (2000 songs vs 70 → 5 rounds each out of 10).
 *
 *  - quotas: rounds ÷ contributors each; the leftover rounds go to random contributors
 *  - each contributor's songs are drawn at random from their own library, songs only they have
 *    first; a song two people share counts for whoever it was drawn for
 *  - preferShared: songs in common are drawn first instead, but at most 20% of the game
 *  - a contributor keeps their share: only one without enough different playable songs for this
 *    game (3 songs for 5 rounds, or none that can be played) hands the missing rounds to the others
 *  - the result is shuffled, so rounds don't come grouped by person; with preferShared, the songs
 *    in common (up to the cap) open the game, in random order, and the rest follows shuffled
 *  - songs in `avoid` (already played in this room; a Map key → times played, or a Set) come after
 *    the contributor's unplayed ones. Once those run out, their songs are reshuffled and come back:
 *    the least played first, at random among those played as often, so each song comes back once
 *    before any comes back twice (a new round of their whole list)
 *  - songs in `keep` (the ones players let come back) are drawn as if they had never been played
 *  - artists heard lately (the last ones in `avoid`, when it's a Map) come after the others
 *  - a song read from a sample of a long list weighs as much as the songs it stands for (`odds`):
 *    every song of a library has the same chance, whatever list it's in
 *  - one song per artist per game, as long as other artists are left (a second song by the same
 *    artist still beats a song already played in an earlier game)
 *
 * @param {{playerId: string, tracks: object[]}[]} contribs
 * @param {{want: number, preferShared?: boolean, isPlayable: (t) => Promise<object|null>,
 *          onProgress?: (n: number) => void, maxAttempts?: number}} opts
 * @returns {Promise<{picked: object[], pool: object[]}>}
 */
export async function pickBalanced(contribs, { want, preferShared = false, isPlayable, onProgress = () => {}, maxAttempts = 400, avoid = new Set(), keep = new Set() }) {
  const { pool } = blend(contribs, { preferShared: false });
  const ids = contribs.map((c) => c.playerId);
  const quota = new Map(ids.map((id) => [id, Math.floor(want / ids.length)]));
  for (const id of shuffle(ids).slice(0, want % ids.length)) quota.set(id, quota.get(id) + 1);

  const maxShared = preferShared ? Math.max(1, Math.round(want / 5)) : 0;
  // Each contributor's line of songs: the ones not played in this room yet, then the played ones,
  // reshuffled, the least played first.
  const played = (e) => avoid.has(e.key) && !keep.has(e.key);
  const recent = new Set(avoid instanceof Map ? [...avoid.keys()].slice(-RECENT_SONGS).map((key) => key.split('|').pop()) : []);
  const lately = (e) => recent.has(artistOf(e)) && !keep.has(e.key);
  const queues = new Map();
  for (const id of ids) {
    const drawn = weightedShuffle(pool.filter((e) => e.owners.includes(id)), (e) => e.odds[id]);
    // A song in common that players let come back doesn't wait for the others to run out.
    const isCommon = (e) => e.owners.length > 1 && (preferShared || !keep.has(e.key));
    const common = drawn.filter(isCommon);
    const own = drawn.filter((e) => !isCommon(e));
    // Default: your rounds use songs only you have; songs in common only once those run out.
    const ordered = preferShared ? [...common, ...own] : [...own, ...common];
    // Fewest plays first; among songs played as often, the shuffled order stands (random).
    const times = (e) => (avoid instanceof Map ? avoid.get(e.key) : 1) || 1;
    const again = ordered.filter(played).sort((a, b) => times(a) - times(b));
    // Artists heard lately after the others, but songs in common still after the player's own.
    const fresh = (preferShared ? [common, own] : [own, common]).flatMap((list) => {
      const left = list.filter((e) => !played(e));
      return [...left.filter((e) => !lately(e)), ...left.filter(lately)];
    });
    queues.set(id, [...fresh, ...again]);
  }

  const used = new Set();
  const artists = new Set(); // artists already in this game
  const picked = [];
  // Put a song back in line, after the fresh songs but before the ones played in earlier games.
  const requeue = (q, e) => {
    const at = played(e) ? -1 : q.findIndex(played);
    if (at < 0) q.push(e);
    else q.splice(at, 0, e);
  };
  let shared = 0;
  let attempts = 0;

  // Draw up to `need` playable songs from one contributor's library.
  async function draw(id, need) {
    const q = queues.get(id);
    let found = 0;
    while (found < need && q.length && attempts < maxAttempts) {
      const chunk = [];
      const deferred = [];
      let sharedRoom = preferShared ? maxShared - shared : Infinity;
      while (chunk.length < need - found + 1 && q.length) {
        const e = q.shift();
        if (used.has(e.key)) continue;
        // Past the cap, songs in common go back to the end of the line like any other song.
        if (preferShared && e.owners.length > 1 && sharedRoom <= 0 && !e.deferred) {
          deferred.push({ ...e, deferred: true });
          continue;
        }
        // Artist already in this game: later, unless nothing else is left.
        const other = (x) => !used.has(x.key) && !artists.has(artistOf(x)) && (played(e) || !played(x));
        if (!e.artistOk && artists.has(artistOf(e)) && q.some(other)) {
          requeue(q, { ...e, artistOk: true });
          continue;
        }
        if (e.owners.length > 1) sharedRoom--;
        used.add(e.key);
        artists.add(artistOf(e));
        chunk.push(e);
      }
      q.push(...deferred);
      if (!chunk.length) break;
      attempts += chunk.length;
      const hits = await Promise.all(chunk.map((e) => isPlayable(e).catch(() => null)));
      const spare = [];
      hits.forEach((hit, k) => {
        if (!hit || found >= need) {
          // Not used after all: its artist is free again.
          const a = artistOf(chunk[k]);
          if (!picked.some((p) => artistOf(p) === a)) artists.delete(a);
          // Playable but not needed (one more is always tried, in case one isn't): back in line,
          // not lost (rounds handed over one at a time would otherwise waste a song each time).
          if (hit) {
            used.delete(chunk[k].key);
            spare.push(chunk[k]);
          }
          return;
        }
        picked.push({ ...chunk[k], ...hit, drawnFor: id });
        if (chunk[k].owners.length > 1) shared++;
        found++;
      });
      q.unshift(...spare);
      onProgress(picked.length);
    }
    return found;
  }

  let missing = 0;
  for (const id of shuffle(ids)) missing += quota.get(id) - (await draw(id, quota.get(id)));
  // Someone hasn't enough different playable songs for their share: the others take the rest.
  while (missing > 0 && attempts < maxAttempts) {
    const able = shuffle(ids.filter((id) => queues.get(id).some((e) => !used.has(e.key))));
    if (!able.length) break;
    for (const id of able) {
      if (!missing) break;
      missing -= await draw(id, 1);
    }
  }
  if (!preferShared) return { picked: shuffle(picked), pool };
  // "In common first": the songs in common open the game (any beyond the cap, used only because
  // a library ran out, are mixed in with the rest).
  const opening = shuffle(picked.filter((e) => e.owners.length > 1)).slice(0, maxShared);
  const rest = picked.filter((e) => !opening.includes(e));
  return { picked: [...opening, ...shuffle(rest)], pool };
}

/**
 * @param {{playerId: string, tracks: object[]}[]} contribs
 * @param {{preferShared?: boolean}} opts
 * @returns {{order: object[], pool: object[]}} order = play order, pool = every unique song
 */
export function blend(contribs, { preferShared = true, maxShared = Infinity } = {}) {
  const byKey = new Map();
  for (const c of contribs) {
    for (const t of c.tracks) {
      let e = byKey.get(t.key);
      if (!e) {
        e = { ...t, owners: [], odds: {} };
        byKey.set(t.key, e);
      } else {
        // keep whichever copy carries more matching data
        if (!e.isrc && t.isrc) e.isrc = t.isrc;
        if (!e.image && t.image) e.image = t.image;
        // A copy Spotify can play beats a greyed-out one (same song, another release).
        if (t.spotifyId && (!e.spotifyId || (e.unplayable && !t.unplayable))) Object.assign(e, { spotifyId: t.spotifyId, unplayable: t.unplayable });
        if (!e.deezerId && t.deezerId) Object.assign(e, { deezerId: t.deezerId, preview: t.preview });
        // A song someone has as a file: its clip is a sure way to play it.
        if (!e.preview && t.local) Object.assign(e, { preview: t.preview, local: true, song: t.song });
      }
      if (!e.owners.includes(c.playerId)) e.owners.push(c.playerId);
      // In several of their lists: the one it was surest to be read from counts.
      e.odds[c.playerId] = Math.min(e.odds[c.playerId] ?? Infinity, t.odds || 1);
    }
  }

  const pool = [...byKey.values()];
  const used = new Set();
  const order = [];
  const take = (e) => {
    if (used.has(e.key)) return false;
    used.add(e.key);
    order.push(e);
    return true;
  };

  if (preferShared) {
    // most-shared first, random within the same share count
    const shared = shuffle(pool.filter((e) => e.owners.length > 1)).sort((a, b) => b.owners.length - a.owners.length);
    shared.slice(0, maxShared).forEach(take);
  }

  const buckets = shuffle(contribs).map((c) => shuffle(pool.filter((e) => e.owners.includes(c.playerId))));
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const b of buckets) {
      while (b.length) {
        if (take(b.pop())) {
          progressed = true;
          break;
        }
      }
    }
  }
  return { order, pool };
}
